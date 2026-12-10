#!/usr/bin/env python3
"""ot2-step-runner — runs BIMS Step Programs on the OT-2's own Pi (STEP-PROGRAM-1 §7).

One process (systemd ot2-step-runner.service), installed to /data/ot2-step-runner/:
  - heartbeat to BIMS every 10 s (robot /health versions, arm link, state);
    during a run it also carries the run's summary (state, answered controls,
    current steps) and goes early when that changes (0.5.0);
  - assignment long-poll; each run: verify stamp → preflight → setup → two
    tracks → end (executor.py);
  - the journal uploader: a run's journal is written all run long and uploaded
    once the run has ended, before the runner reports idle (0.5.0); journals
    left from before a restart upload whenever no run is active;
  - the floor helper link (0.6.0, floor_helper.py, FLOOR_HELPER_URL/KEY): the run
    summary to the lab iMac's helper on every change and every 5 s, and the
    operator's local controls from it, beside the BIMS ones. Off when unset.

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

import floor_helper  # noqa: E402
import halt  # noqa: E402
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
# 0.5.0: a run state that answers an operator control or ends / holds the run sends the
# heartbeat early, at most this often (executor.early_heartbeat); step changes wait for the 10 s one.
HEARTBEAT_MIN_GAP_S = 2.0
# 0.5.0: how long the end of a run waits for its journal to upload before the runner goes
# idle anyway (BIMS down). The uploader keeps retrying after that, with backoff, until
# BIMS takes it; the heartbeat lists it in pendingRunIds meanwhile.
END_UPLOAD_S = 600.0
END_UPLOAD_STOPPING_S = 30.0
ASSIGNMENT_WAIT_MS = 20000
ASSIGNMENT_SKIP_WAIT_S = 10.0


def load_config(env_path=None, environ=None):
    """The .env next to runner.py, then the process environment on top."""
    cfg = read_env_file(env_path or os.path.join(HERE, '.env'))
    for k, v in (environ if environ is not None else os.environ).items():
        if k in cfg or k in DEFAULTS or k in REQUIRED or k in OPTIONAL:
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
# 0.6.0 floor helper (docs/prds/FLOOR-HELPER-CONTRACT.md): both set = on; unset = off, as 0.5.0.
OPTIONAL = ('FLOOR_HELPER_URL', 'FLOOR_HELPER_KEY',
            # 0.6.1 Stop halts the OT-2 (halt.py): HALT_ON_STOP=0 turns it off (Stop then does the Safe Stop).
            'HALT_ON_STOP', 'HALT_GPIO')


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
        self.uploader.abort = self._stop          # shutdown: the end upload gets END_UPLOAD_STOPPING_S more
        self.uploader.abort_grace_s = END_UPLOAD_STOPPING_S
        self._idle_arm = ArmClient(cfg['ARM_PI_URL'], cfg['ROBOT_ARM_API_KEY'], http=http)
        self._hb_wake = threading.Event()
        self._hb_bims_up = None
        self._health = None          # (monotonic time, robot health subset)
        self.finishing = None        # run id whose journal is uploading at the run's end
        self.floor = floor_helper.client_from_config(cfg, http=http, log=lambda m: log.warning(m))
        self.floor_link = None       # the running run's FloorLink (0.6.0)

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
    def _robot_health(self):
        """The robot /health subset, read at most once per regular heartbeat period."""
        now = time.monotonic()
        if self._health is not None and now - self._health[0] < HEARTBEAT_S - 1.0:
            return self._health[1]
        try:
            robot = self.robot.health_subset()
        except Exception:
            robot = None
        self._health = (now, robot)
        return robot

    def heartbeat_body(self):
        robot = self._robot_health()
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
        finishing = self.finishing
        if ex is not None:
            state, run_id = ex.state, ex.run_id
        elif finishing is not None:
            # 0.5.0: the run has ended and its journal is uploading: not idle yet.
            state, run_id = 'uploading', finishing
        else:
            state, run_id = 'idle', None
        body = {
            'deviceId': self.cfg['RUNNER_DEVICE_ID'],
            'version': RUNNER_VERSION,
            'robot': robot,
            'armLink': arm_link,
            'state': state,
            'runId': run_id,
            # Runs whose journal BIMS has not taken in full yet: BIMS must not
            # call such a run lost while this runner says it is idle.
            'pendingRunIds': self.uploader.pending_run_ids(),
            # Cart Check Pre-fetched (0.3.1): BIMS answers with a new list only when this differs.
            'cartsHash': ex.carts_hash() if ex is not None else None,
        }
        # 0.6.1: whether this runner reaches the lab Mac's floor helper (BIMS shows Mac Helper Off).
        body['floorLink'] = self.floor_link_status()
        if ex is not None:
            # 0.5.0: the run's journal uploads at its end; BIMS takes what it shows live from here.
            body['run'] = ex.run_summary()
        return body

    def floor_link_status(self):
        """None when no floor helper is configured; else {'up': bool}: the running run's link as it
        last found the helper, or a quick check when there is no run (or its link has not tried yet)."""
        if self.floor is None:
            return None
        link = self.floor_link
        up = link.up if link is not None else None
        if up is None:
            up = self.floor.ping()
        return {'up': bool(up)}

    def wake_heartbeat(self):
        self._hb_wake.set()

    def _heartbeat_link(self, up):
        """BIMS reachable or not, as the heartbeat finds it: journalled once per change (0.5.0:
        the uploader is quiet during a run, so the heartbeat is what notices an outage)."""
        if self._hb_bims_up is up:
            return
        self._hb_bims_up = up
        self._bims_link(up)

    def heartbeat_once(self):
        """One heartbeat POST and what its answer carries for the run. True when BIMS answered."""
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
        except Exception as e:
            log.debug('heartbeat failed: %s', e)
            self._heartbeat_link(False)
            return False
        self._heartbeat_link(True)
        ex = self.executor
        if ex is not None and isinstance(res, dict):
            if res.get('cartRefresh'):
                ex.apply_cart_refresh(res['cartRefresh'])
            ctl = res.get('control')
            # The newest operator control, as the events answer carried it before 0.5.0.
            if isinstance(ctl, dict) and ctl.get('runId') == ex.run_id:
                ex.handle_control(ctl)
        return True

    def _heartbeat_loop(self):
        last = None
        while not self._stop.is_set():
            last = time.monotonic()
            self._hb_wake.clear()
            self.heartbeat_once()
            deadline = last + HEARTBEAT_S
            while not self._stop.is_set():
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                if self._hb_wake.wait(left):
                    gap = last + HEARTBEAT_MIN_GAP_S - time.monotonic()
                    if gap > 0:
                        self._stop.wait(gap)
                    break

    # ── a run ────────────────────────────────────────────────────────────
    def make_executor(self, assignment):
        cfg = self.cfg
        j = journal_mod.Journal(cfg['JOURNAL_DIR'], assignment['runId'])
        arm_url = cfg['ARM_PI_URL']
        try:
            import json
            arm_url = (json.loads(assignment.get('programJson') or '{}').get('runner') or {}).get('armPiUrl') or arm_url
        except Exception:
            pass
        arm = ArmClient(arm_url, cfg['ROBOT_ARM_API_KEY'], http=self.http)
        data_dir = cfg['DATA_DIR']

        def tracker(total, kind=None):
            # 0.7.0: kind 'reagent' = the reagent .py's own tracker file.
            return TipTracker(total, data_dir=data_dir, hostname=self.hostname, log=lambda m: log.info(m), kind=kind)

        def watchdog(lost_ms, on_lost, on_back):
            return ArmWatchdog(ArmClient(arm_url, cfg['ROBOT_ARM_API_KEY'], http=self.http), lost_ms, on_lost, on_back)

        return Executor(
            assignment, self.robot, arm, j, bims=self.bims,
            scanner=BridgeScanner(cfg['BRIDGE_ENV'], http=self.http),
            calibrator=Calibrator(data_dir=data_dir, hostname=self.hostname, open_serial=self.serial_open,
                                  list_ports=self.list_ports, log=lambda m: log.info(m), bridge_env=cfg['BRIDGE_ENV']),
            tracker_factory=tracker, watchdog_factory=watchdog, log=lambda m: log.info(m),
            state_path=robot_state.path_in(data_dir),
            halt_line=halt.from_config(cfg),
        ), j

    def run_assignment(self, assignment):
        # 0.5.0: nothing uploads while the run is on; its journal goes once it has ended.
        self.uploader.pause()
        try:
            ex, j = self.make_executor(assignment)
        except Exception:
            self.uploader.resume()
            raise
        ex.on_summary = self.wake_heartbeat
        self.executor = ex
        link = self.start_floor_link(ex)
        try:
            # The step-run signal (stepactive.py): the bridge and the arm Pi skip GET /runs while it is fresh.
            with StepActiveKeeper(ex.run_id, ArmClient(ex.arm.base, ex.arm.key, http=self.http),
                                  path=self.cfg.get('STEP_ACTIVE_FILE') or StepActiveKeeper.PATH, log=lambda m: log.info(m)):
                state = ex.run()
            log.info('run %s ended: %s', ex.run_id, state)
        finally:
            if link is not None:
                # One last post of the terminal state (1 s timeout), then the link closes.
                link.finish()
                ex.on_change = None
                self.floor_link = None
            self.finish_upload(ex.run_id, j)
        return state

    def start_floor_link(self, ex):
        """0.6.0: the run's link to the floor helper, or None when it is not configured.
        The run never waits on it; the helper going down / coming back is journalled once each."""
        if self.floor is None:
            return None
        device_id = self.cfg['RUNNER_DEVICE_ID']

        def on_link(up):
            ex.emit('runner', None, 'link', bool(up), {'peer': 'floor', 'up': bool(up)},
                    None if up else 'Floor Helper Not Answering')

        link = floor_helper.FloorLink(
            self.floor, ex.run_id,
            summary=lambda: floor_helper.stamp_summary(ex.run_summary(), device_id, RUNNER_VERSION),
            on_control=lambda ctl: ex.handle_control(ctl, source='local'),
            local_seq=lambda: ex.local_control_seq,
            on_link=on_link, log=lambda m: log.warning(m))
        ex.on_change = link.notify
        self.floor_link = link
        return link.start()

    def finish_upload(self, run_id, j):
        """0.5.0: the run has ended (or its executor raised): upload its whole journal before the
        runner reports idle. BIMS down: retried with backoff; after END_UPLOAD_S the runner goes
        idle anyway and the uploader keeps trying (pendingRunIds keeps the run from being lost)."""
        self.finishing = run_id
        self.executor = None
        try:
            self.uploader.add(j, first=True)
            self.uploader.resume()
            self.uploader.poke()
            self.wake_heartbeat()
            if not self.uploader.flush(j, END_UPLOAD_S):
                log.warning('run %s: journal not all in BIMS yet; the uploader keeps trying', run_id)
        finally:
            self.finishing = None
            self.wake_heartbeat()

    def stop(self):
        self._stop.set()
        self._hb_wake.set()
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
