#!/usr/bin/env python3
"""ot2-step-runner — runs BIMS Step Programs on the OT-2's own Pi (STEP-PROGRAM-1 §7).

One process (systemd ot2-step-runner.service), installed to /data/ot2-step-runner/:
  - heartbeat to BIMS every 10 s (robot /health versions, arm link, state);
  - assignment long-poll; each run: verify stamp → preflight → setup → two
    tracks → end (executor.py);
  - the journal uploader, which also resumes uploads left from before a restart.

Configuration comes from the .env next to this file (see .env.example).
Python 3.10, standard library + pyserial.
"""
import logging
import os
import signal
import socket
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import journal as journal_mod  # noqa: E402
import robot_state  # noqa: E402
from arm import ArmClient  # noqa: E402
from bims import BimsClient  # noqa: E402
from calibrator import Calibrator  # noqa: E402
from executor import RUNNER_VERSION, Executor  # noqa: E402
from http_util import LinkError  # noqa: E402
from robot import Robot  # noqa: E402
from scanner import BridgeScanner, read_env_file  # noqa: E402
from stepactive import Keeper as StepActiveKeeper  # noqa: E402
from stallwatch import WATCH  # noqa: E402
from tips import TipTracker  # noqa: E402
from watchdog import ArmWatchdog  # noqa: E402

log = logging.getLogger('ot2-step-runner')

HEARTBEAT_S = 10.0
ASSIGNMENT_WAIT_MS = 20000
ASSIGNMENT_SKIP_WAIT_S = 10.0


def load_config(env_path=None, environ=None):
    """The .env next to runner.py, then the process environment on top."""
    cfg = read_env_file(env_path or os.path.join(HERE, '.env'))
    for k, v in (environ if environ is not None else os.environ).items():
        if k in cfg or k in DEFAULTS or k in REQUIRED:
            cfg[k] = v
    for k, v in DEFAULTS.items():
        if not cfg.get(k):
            cfg[k] = v
    return cfg


DEFAULTS = {
    'OT2_BASE_URL': 'http://localhost:31950',
    'JOURNAL_DIR': '/data/ot2-step-runner',
    'BRIDGE_ENV': '/data/ot2-bridge/.env',
    'ARM_PI_URL': 'http://169.254.42.1:8000',
    'DATA_DIR': '/data',
}
REQUIRED = ('BIMS_BASE_URL', 'BIMS_AGENT_API_KEY', 'ROBOT_ARM_API_KEY', 'RUNNER_DEVICE_ID')


def missing_config(cfg):
    return [k for k in REQUIRED if not cfg.get(k)]


class Runner(object):
    def __init__(self, cfg, http=None, serial_open=None, list_ports=None):
        self.cfg = cfg
        self.http = http
        self.hostname = socket.gethostname()
        self.bims = BimsClient(cfg['BIMS_BASE_URL'], cfg['BIMS_AGENT_API_KEY'], cfg['RUNNER_DEVICE_ID'], http=http)
        self.robot = Robot(cfg['OT2_BASE_URL'], http=http)
        self.serial_open = serial_open
        self.list_ports = list_ports
        self.executor = None
        self._stop = threading.Event()
        self._skipped = set()   # runs this runner already has a journal for: never executed twice
        self.uploader = journal_mod.Uploader(self.bims, on_control=self._piggyback_control, on_link=self._bims_link,
                                             log=lambda m: log.warning(m))
        self._idle_arm = ArmClient(cfg['ARM_PI_URL'], cfg['ROBOT_ARM_API_KEY'], http=http)

    # ── callbacks ────────────────────────────────────────────────────────
    def _piggyback_control(self, run_id, ctl):
        ex = self.executor
        if ex is not None and ex.run_id == run_id:
            ex.handle_control(ctl)

    def _bims_link(self, up):
        ex = self.executor
        if ex is not None:
            ex.emit('runner', None, 'link', bool(up), {'peer': 'bims', 'up': bool(up)})

    # ── heartbeat ────────────────────────────────────────────────────────
    def heartbeat_body(self):
        try:
            robot = self.robot.health_subset()
        except Exception:
            robot = None
        ex = self.executor
        if ex is not None and ex.watchdog is not None:
            arm_link = ex.watchdog.snapshot()
        else:
            t0 = time.monotonic()
            try:
                self._idle_arm.sessions_active(timeout=2.0)
                arm_link = {'up': True, 'rttMs': round((time.monotonic() - t0) * 1000.0, 1), 'clockOffsetMs': None}
            except Exception:
                arm_link = {'up': False, 'rttMs': None, 'clockOffsetMs': None}
        return {
            'deviceId': self.cfg['RUNNER_DEVICE_ID'],
            'version': RUNNER_VERSION,
            'robot': robot,
            'armLink': arm_link,
            'state': ex.state if ex is not None else 'idle',
            'runId': ex.run_id if ex is not None else None,
            # Runs whose journal BIMS has not taken in full yet: BIMS must not
            # call such a run lost while this runner says it is idle.
            'pendingRunIds': self.uploader.pending_run_ids(),
            # Cart Check Pre-fetched (0.3.1): BIMS answers with a new list only when this differs.
            'cartsHash': ex.carts_hash() if ex is not None else None,
        }

    def _heartbeat_loop(self):
        while not self._stop.is_set():
            ex = self.executor
            if ex is None and WATCH.pending_count():
                WATCH.drain()  # no run to write them into: journalctl already has them
            try:
                with WATCH.expect('Build Heartbeat', 1.0):
                    body = self.heartbeat_body()
                t_post = time.monotonic()
                try:
                    res = self.bims.heartbeat(body)
                finally:
                    WATCH.slow('Heartbeat To BIMS', time.monotonic() - t_post)
                ex = self.executor
                if ex is not None and isinstance(res, dict) and res.get('cartRefresh'):
                    ex.apply_cart_refresh(res['cartRefresh'])
            except Exception as e:
                log.debug('heartbeat failed: %s', e)
            self._stop.wait(HEARTBEAT_S)

    # ── a run ────────────────────────────────────────────────────────────
    def make_executor(self, assignment):
        cfg = self.cfg
        j = journal_mod.Journal(cfg['JOURNAL_DIR'], assignment['runId'])
        self.uploader.add(j, first=True)
        arm_url = cfg['ARM_PI_URL']
        try:
            import json
            arm_url = (json.loads(assignment.get('programJson') or '{}').get('runner') or {}).get('armPiUrl') or arm_url
        except Exception:
            pass
        arm = ArmClient(arm_url, cfg['ROBOT_ARM_API_KEY'], http=self.http)
        data_dir = cfg['DATA_DIR']

        def tracker(total):
            return TipTracker(total, data_dir=data_dir, hostname=self.hostname, log=lambda m: log.info(m))

        def watchdog(lost_ms, on_lost, on_back):
            return ArmWatchdog(ArmClient(arm_url, cfg['ROBOT_ARM_API_KEY'], http=self.http), lost_ms, on_lost, on_back)

        return Executor(
            assignment, self.robot, arm, j, bims=self.bims,
            scanner=BridgeScanner(cfg['BRIDGE_ENV'], http=self.http),
            calibrator=Calibrator(data_dir=data_dir, hostname=self.hostname, open_serial=self.serial_open,
                                  list_ports=self.list_ports, log=lambda m: log.info(m), bridge_env=cfg['BRIDGE_ENV']),
            tracker_factory=tracker, watchdog_factory=watchdog, log=lambda m: log.info(m),
            state_path=robot_state.path_in(data_dir),
        ), j

    def run_assignment(self, assignment):
        ex, j = self.make_executor(assignment)
        self.executor = ex
        try:
            # The step-run signal (stepactive.py): the bridge and the arm Pi skip GET /runs while it is fresh.
            with StepActiveKeeper(ex.run_id, ArmClient(ex.arm.base, ex.arm.key, http=self.http),
                                  path=self.cfg.get('STEP_ACTIVE_FILE') or StepActiveKeeper.PATH, log=lambda m: log.info(m)):
                state = ex.run()
            log.info('run %s ended: %s', ex.run_id, state)
        finally:
            self.executor = None
            self.uploader.poke()
            self.uploader.flush(j, 30.0)
        return state

    def stop(self):
        self._stop.set()
        ex = self.executor
        if ex is not None and ex.control.stop('Runner Shutdown'):
            ex._emit_run_state('stopping', 'Runner Shutdown')

    def already_ran(self, assignment):
        """True when this runner has a journal for the assigned run: it ran it
        (or began to) already, and BIMS has not taken that in yet. The run is
        never executed a second time; its journal is uploaded again."""
        run_id = str(assignment.get('runId'))
        if run_id in self._skipped:
            return True
        if not journal_mod.has_journal(self.cfg['JOURNAL_DIR'], run_id):
            return False
        self._skipped.add(run_id)
        log.warning('run %s was assigned again but already has a journal here: not run again', run_id)
        j = journal_mod.Journal(self.cfg['JOURNAL_DIR'], run_id)
        if j.events and j.last_state() not in journal_mod.TERMINAL_STATES:
            j.append('runner', None, 'run_state', False, {'state': 'failed', 'runId': run_id,
                                                          'reason': 'Runner Already Ran This Run'},
                     error='Runner Already Ran This Run')
        # Send it all again: BIMS applies whatever it has not applied yet.
        j.uploaded = 0
        self.uploader.add(j)
        self.uploader.poke()
        return True

    def serve(self):
        for j in journal_mod.recover(self.cfg['JOURNAL_DIR'], robot=self.robot, log=lambda m: log.info(m)):
            log.info('resuming upload of journal %s', j.path)
            self.uploader.add(j)
        self.uploader.start()
        threading.Thread(target=self._heartbeat_loop, name='heartbeat', daemon=True).start()
        backoff = 1.0
        while not self._stop.is_set():
            try:
                assignment = self.bims.assignment(ASSIGNMENT_WAIT_MS)
                backoff = 1.0
            except Exception as e:
                log.warning('assignment poll failed: %s', e)
                self._stop.wait(backoff)
                backoff = min(backoff * 2, 30.0)
                continue
            if assignment and not self._stop.is_set():
                if self.already_ran(assignment):
                    # BIMS still has it queued: do not ask again at once.
                    self._stop.wait(ASSIGNMENT_SKIP_WAIT_S)
                    continue
                self.run_assignment(assignment)
        self.uploader.stop()


def main(argv=None):
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(name)s: %(message)s')
    cfg = load_config()
    missing = missing_config(cfg)
    if missing:
        log.error('missing in .env: %s', ', '.join(missing))
        return 2
    os.makedirs(cfg['JOURNAL_DIR'], exist_ok=True)
    # Stall logging (0.3.10): reports go to journalctl at once and into the run journal.
    WATCH.set_log(lambda m: log.warning(m))
    WATCH.start()
    runner = Runner(cfg)

    def on_term(signum, frame):
        # Only hand off: runner.stop() writes the journal, whose lock the main
        # thread may hold right now (a handler runs on the main thread).
        log.info('signal %s: stopping (a running program gets a Safe Stop)', signum)
        threading.Thread(target=runner.stop, name='stop', daemon=True).start()

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    log.info('%s starting (device %s, robot %s, arm %s)', RUNNER_VERSION, cfg['RUNNER_DEVICE_ID'],
             cfg['OT2_BASE_URL'], cfg['ARM_PI_URL'])
    runner.serve()
    return 0


if __name__ == '__main__':
    sys.exit(main())
