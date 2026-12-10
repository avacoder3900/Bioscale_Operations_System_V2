"""Wires an Executor to the fakes for one run."""
import os
import shutil
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

import fakes  # noqa: E402
import programs  # noqa: E402
from arm import ArmClient  # noqa: E402
from bims import BimsClient  # noqa: E402
from calibrator import Calibrator  # noqa: E402
from executor import Executor  # noqa: E402
from journal import Journal, Uploader  # noqa: E402
from robot import Robot  # noqa: E402
from scanner import BridgeScanner  # noqa: E402
from tips import TipTracker  # noqa: E402


class RecordingArm(ArmClient):
    """An ArmClient that also records (method, path, body, step_id) per call."""

    def __init__(self, *a, **k):
        ArmClient.__init__(self, *a, **k)
        self.log = []
        self._lk = threading.Lock()

    def call(self, method, path, body=None, timeout=5.0, step_id=None):
        with self._lk:
            self.log.append((method, path, body, step_id))
        return ArmClient.call(self, method, path, body, timeout, step_id)


class Harness(object):
    def __init__(self, program, decisions=None, barcodes=None, baseline=(0.0, 0.0), probes=None, tracker=None,
                 refilled=False, config=None, baseline_ok=True, with_bims=True, uploader=False, snapshot=None,
                 state_path=None):
        self.tmp = tempfile.mkdtemp(prefix='steprunner-')
        self.program = program
        self.robot_fake = fakes.FakeRobot()
        first = None
        import program as prog
        fp = prog.first_play(program)
        self.arm_fake = fakes.FakeArm(start_pose=fp['startPose'] if fp else None, polls_active=1)
        self.arm_fake.end_pose_of = programs.end_poses(program)
        self.bridge_fake = fakes.FakeBridge()
        self.bims_fake = fakes.FakeBims()
        self.bims_fake.decisions = dict(decisions or {})
        self.bridge_fake.barcodes = list(barcodes or [])
        self.arm_fake.barcodes = list(barcodes or [])
        self.router = fakes.Router(**{
            fakes.ROBOT_URL: self.robot_fake, fakes.ARM_URL: self.arm_fake, fakes.BRIDGE_URL: self.bridge_fake,
            fakes.BIMS_URL: self.bims_fake})
        with open(os.path.join(self.tmp, 'bridge.env'), 'w') as f:
            f.write('BRIDGE_TOKEN_SECRET = "bridge-secret"\nBRIDGE_DEVICE_ID=ot2-b14-bridge\nBRIDGE_ROBOT_ID=robot-b14\n')
        if tracker is not None:
            kind = ((program or {}).get('setup') or {}).get('tipTracker')
            name = ('tip_tracker_%s_testhost.json' % kind) if kind else 'tip_tracker_testhost.json'
            with open(os.path.join(self.tmp, name), 'w') as f:
                f.write('{"next_tip_index": %d, "hostname": "testhost"}' % tracker)
        self.serial = fakes.FakeSerial(baseline=baseline, probes=probes or [(12, 15)], baseline_ok=baseline_ok)
        self.robot_fake.on_move = self.serial.moved
        self.robot = Robot(fakes.ROBOT_URL, http=self.router)
        self.arm = RecordingArm(fakes.ARM_URL, 'arm-key', http=self.router)
        self.bims = BimsClient(fakes.BIMS_URL, 'agent-key', 'ot2-b14-steprunner', http=self.router) if with_bims else None
        self.journal = Journal(os.path.join(self.tmp, 'journal'), 'run-1')
        self.calibrator = Calibrator(data_dir=self.tmp, hostname='testhost', open_serial=lambda port: self.serial,
                                     list_ports=lambda: ['/dev/ttyACM0'], scanner_link=None, sleep=lambda s: None)
        cfg = {'delay_scale': 0.0, 'control_poll': False, 'wait_poll_s': 0.01}
        cfg.update(config or {})
        self.assignment = programs.assignment_for(program, refilled=refilled, snapshot=snapshot)
        self.watchdog_factory = None
        self.uploader = None
        if uploader:
            self.uploader = Uploader(self.bims)
            self.uploader.add(self.journal)
        self.executor = Executor(
            self.assignment, self.robot, self.arm, self.journal, bims=self.bims,
            scanner=BridgeScanner(os.path.join(self.tmp, 'bridge.env'), http=self.router),
            calibrator=self.calibrator,
            tracker_factory=lambda total, kind=None: TipTracker(total, data_dir=self.tmp, hostname='testhost', kind=kind),
            watchdog_factory=lambda *a: self.watchdog_factory(*a) if self.watchdog_factory else None,
            config=cfg, state_path=state_path)
        self.result = None
        self.thread = None

    def start(self):
        def go():
            self.result = self.executor.run()
        self.thread = threading.Thread(target=go, daemon=True)
        self.thread.start()
        return self

    def wait(self, timeout=30.0):
        self.thread.join(timeout)
        if self.thread.is_alive():
            raise AssertionError('run did not end within %s s (state %s)' % (timeout, self.executor.state))
        return self.result

    def run(self, timeout=30.0):
        return self.start().wait(timeout)

    # ── what happened ──
    def events(self, kind=None):
        return [e for e in self.journal.events if kind is None or e['kind'] == kind]

    def commands(self, step_ids=True):
        """[(commandType, params, stepId)] from the journal's robot_command events."""
        out = []
        for e in self.events('robot_command'):
            if step_ids and e['stepId'] is None:
                continue
            d = e['detail']
            out.append((d['commandType'], d['params'], e['stepId']))
        return out

    def command_types(self):
        return [c[0] for c in self.commands()]

    def states(self):
        return [(e['detail']['state'], e['detail'].get('reason')) for e in self.events('run_state')]

    def var(self, name):
        val = None
        for e in self.events('var'):
            if e['detail']['name'] == name:
                val = e['detail']['value']
        return val

    def cleanup(self):
        try:
            self.journal.close()
        except Exception:
            pass
        if self.uploader:
            self.uploader.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)
