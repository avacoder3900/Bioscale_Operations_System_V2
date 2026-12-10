"""Runs one Step Program (spec §7): preflight, setup, the two tracks, pause /
resume / stop, Safe Stop, live guards, the end.

Threads during a run:
  ot2 track, arm track      one each; they meet only at signals
  control poller            long-polls BIMS for pause/resume/stop
  floor link (0.6.0)        floor_helper.py, started by runner.py: posts the summary
                            to the lab iMac's helper and long-polls its local controls
  arm watchdog              1 s poll of the arm Pi; a lost link pauses the run
The journal uploader and the heartbeat live in runner.py and outlive a run.

The robot command each step becomes (the §7.2 mapping; src/lib/step-program/
simulate is the TypeScript twin and the vectors in __vectors__ hold both to
the same sequence) is written out step by step in Executor._ot2_step.
"""
import json
import shutil
import threading
import time

import cart_check
import robot_state
import deck
import program as prog
import tube_model
from arm import ArmError, ArmNotReady
from bims import BimsError
from http_util import LinkError
from journal import now_iso as journal_now
from probe import ProbeRejected, StandInSwitch, calibrate_tip, stand_in_hits
from robot import CLIENT_KEY, CMD_DONE, POLL_QUEUED, CommandFailed, RobotError, RunGone, duration_ms
from stallwatch import WATCH

RUNNER_VERSION = 'ot2-step-runner/0.7.0'  # 0.7.0: reagent programs (meta.fluid reagent, Reagent_Filling_GEN7_ArmStage.py): a tube model per tube with the .py's clamped lookup, the tube ledger per tube (a dispense's `source`), blow-out origin/offset (reagent: tube bottom + 2.4), the Safe Stop's 'held' tube (the one the tip last drew from), probe geometry per program (the p300 tip's start points), the reagent tip tracker file, and each pipette's own last probe adjust (Skip Tip Calibration Error never stands in at another pipette's). 0.6.8: real fills only; a dry program (fluid dry, or a step with draw false) is refused before any motion, and the dry branches are gone. 0.6.7: the lookahead is a sliding window (wait for the oldest queued command, not the whole batch: no robot idle gap between batches); command status reads every 50 ms for the first 1 s then 100 ms at a flush, every 100 ms then 200 ms with commands queued behind (fewer robot-server log lines on the SD card). 0.6.6: the run journal is written by a background thread (journal.py): an SD card stall never holds a track. 0.6.5: a silent robot is asked again for up to 120 s (was 30). 0.6.4: the collision guard covers only the scan zone (§14.23); the stage and calibrator are open to arm plays. 0.6.3: Skip Tip Calibration Error (assignment skipTipCalError): the probe's switches are stood in for at the last real calibration. 0.6.2: a command status read that gets no answer is asked again for up to 30 s (robot.py). 0.6.1: Stop halts the OT-2 mid-move (halt.py, GPIO 18), then a full home and the Safe Stop; heartbeat carries floorLink (Mac Helper Off). Includes 0.4.2: the step-run marker carries 'until' (bridge 1.7.2+ pauses its polls while fresh)

# 0.5.0 pre-run storage check (preflight, before any motion). The journal is written all
# run long and uploaded at the end, so it must fit on the Pi even if the internet is down
# for the whole run. Measured: 310-330 bytes per event on average, 977 the largest, in the
# test runs; a real 2-cart run wrote 703 events (~350 per cart). Needed, generously:
#   STORAGE_FLOOR_BYTES + carts x EVENTS_PER_CART x BYTES_PER_EVENT x STORAGE_SAFETY
STORAGE_FLOOR_BYTES = 50 * 1024 * 1024
EVENTS_PER_CART = 350
BYTES_PER_EVENT = 1024
STORAGE_SAFETY = 20
# The arm Pi keeps its own recordings and logs for the run.
ARM_PI_MIN_FREE_BYTES = 200 * 1024 * 1024


def storage_needed(carts):
    """Bytes the run's journal may need, with the floor and the safety factor."""
    try:
        carts = max(1, int(carts))
    except (TypeError, ValueError):
        carts = 1
    return STORAGE_FLOOR_BYTES + carts * EVENTS_PER_CART * BYTES_PER_EVENT * STORAGE_SAFETY


# 0.5.0: the run states that send the heartbeat early (at most every 2 s, runner.py), so the
# operator sees Pause / Stop / a hold / the end at once; every other change waits for the 10 s one.
EARLY_STATES = ('paused', 'stopping', 'completed', 'stopped', 'failed')


def early_heartbeat(before, after):
    """True when this run_state answers an operator control or ends / holds / resumes the run."""
    state = after.get('state')
    if state in EARLY_STATES:
        return True
    if state == 'running' and (before or {}).get('state') == 'paused':
        return True   # resumed
    if after.get('controlSeq') != (before or {}).get('controlSeq'):
        return True   # a BIMS control answered without a change
    # 0.6.0: a local (floor helper) control answered without a change: BIMS hears of it too.
    return after.get('localControlSeq') != (before or {}).get('localControlSeq')


# 0.6.0 floor helper: how a local control reads in the journal note.
def control_title(action):
    if not isinstance(action, str):
        return 'Unknown'
    if action.startswith('retryTip:'):
        return 'Grab Tip %s' % action.split(':', 1)[1].strip().upper()
    return {'pause': 'Pause', 'resume': 'Resume', 'stop': 'Stop', 'abort': 'Recover'}.get(action, action)


def disk_free(path):
    return shutil.disk_usage(path).free


def _mb(n):
    return int(n // (1024 * 1024))

# The run BIMS ended by Recover (control action 'abort'): the tracks stop after
# their current step and nothing moves after that, no Safe Stop. The operator's
# Recover then force-resets the robot (spec §14.19).
ABORT_REASON = 'Recover'

MOTION_TYPES = ('home', 'lift', 'park', 'move', 'moveToWell', 'pickUpTip', 'dropTip', 'aspirate', 'dispense',
                'dispenseToWell', 'blowOut', 'touchTip')
TIP_NEEDED = ('aspirate', 'dispense', 'dispenseToWell', 'blowOut', 'touchTip')
SAFE_STOP_TYPES = ('lift', 'moveToWell', 'blowOut', 'dropTip', 'home', 'note')
EPS = 1e-6
UNKNOWN = 'unknown'   # gantry position never read yet: treated as possibly in the stage

GO_TO_RATE_HZ = 30
GO_TO_STEPS_PER_S = 300.0
GO_TO_MIN_S, GO_TO_MAX_S, GO_TO_HOLD_S = 1.5, 8.0, 0.5


def _ms_between(a, b):
    """b - a in ms for two ISO times, or None."""
    if not a or not b:
        return None
    try:
        from robot import _iso
        return int(round((_iso(b) - _iso(a)) * 1000))
    except Exception:
        return None


def go_to_pose_frames(start, target):
    """Absolute goals from start to target, smoothstep eased, then held (0.3.5)."""
    far = max([abs(t - a) for a, t in zip(start, target)] or [0.0])
    secs = min(GO_TO_MAX_S, max(GO_TO_MIN_S, far / GO_TO_STEPS_PER_S))
    n = int(round(secs * GO_TO_RATE_HZ))
    out = []
    for k in range(n + 1):
        u = k / float(n)
        e = u * u * (3 - 2 * u)
        out.append([int(round(a + (t - a) * e)) for a, t in zip(start, target)])
    end = [int(round(t)) for t in target]
    out.extend([end] * int(round(GO_TO_HOLD_S * GO_TO_RATE_HZ)))
    return out
TRASH = 'trash'       # at the fixed trash: never the stage


class RunStopped(Exception):
    """The run is stopping (operator Stop or a failure elsewhere); unwind the track."""


class RunFailed(Exception):
    """A failure that ends the run with this short reason."""


class SetupStopped(Exception):
    """0.3.6: a Stop (or Recover) arrived during setup: nothing more is started."""


class Refused(Exception):
    """Preflight / setup refused the run before any motion (short Title Case reason)."""


class SafeStopFailed(Exception):
    pass


# ── control: pause / resume / stop ───────────────────────────────────────────

class Control(object):
    def __init__(self, emit_state):
        self.cond = threading.Condition()
        self.state = 'running'
        self.reason = None
        self.stop_requested = False
        self.stop_reason = None
        self.failure = None
        self.aborted = False
        self._emit_state = emit_state
        self.resume_blocker = None  # callable -> reason string when Resume must be refused

    def pause(self, reason):
        with self.cond:
            if self.stop_requested or self.state == 'paused':
                return False
            self.state = 'paused'
            self.reason = reason
            self.cond.notify_all()
        self._emit_state('paused', reason)
        return True

    def resume(self):
        with self.cond:
            if self.stop_requested or self.state != 'paused':
                return False
            if self.resume_blocker:
                why = self.resume_blocker()
                if why:
                    return why
            self.state = 'running'
            self.reason = None
            self.cond.notify_all()
        self._emit_state('running', None)
        return True

    def stop(self, reason='Operator Stop'):
        with self.cond:
            if self.stop_requested:
                return False
            self.stop_requested = True
            self.stop_reason = reason
            self.state = 'stopping'
            self.cond.notify_all()
        return True

    def abort(self, reason=ABORT_REASON):
        """A stop with no motion after it: no Safe Stop (Recover). Wins over a
        Stop or a failure already in progress (a Safe Stop under way halts
        before its next move)."""
        with self.cond:
            if self.aborted:
                return False
            self.aborted = True
            self.failure = str(reason)
            self.stop_requested = True
            self.stop_reason = str(reason)
            self.state = 'stopping'
            self.cond.notify_all()
        return True

    def fail(self, reason):
        with self.cond:
            if self.failure is None:
                self.failure = str(reason)
            self.stop_requested = True
            self.state = 'stopping'
            self.cond.notify_all()

    def checkpoint(self):
        """Between steps: hold while paused; unwind when stopping."""
        with self.cond:
            while self.state == 'paused' and not self.stop_requested:
                self.cond.wait(0.5)
            if self.stop_requested:
                raise RunStopped()

    def hold(self, reason):
        """A pause the run asks for itself (No Tip Detected, Tiprack Empty …): returns on Resume."""
        self.pause(reason)
        self.checkpoint()

    def sleep(self, seconds):
        """A delay a Stop cuts short (a Pause lets it finish)."""
        end = time.monotonic() + max(0.0, seconds)
        with self.cond:
            while not self.stop_requested:
                left = end - time.monotonic()
                if left <= 0:
                    return
                self.cond.wait(min(left, 0.5))
        raise RunStopped()


# ── the executor ─────────────────────────────────────────────────────────────

class Executor(object):
    def __init__(self, assignment, robot, arm, journal, bims=None, scanner=None, calibrator=None, tracker_factory=None,
                 watchdog_factory=None, log=None, config=None, state_path=None, halt_line=None):
        """assignment: the RunnerAssignment dict. arm: ArmClient whose on_call
        this executor sets. tracker_factory(total) -> TipTracker.
        config: {'delay_scale', 'control_poll', 'wait_poll_s'} (tests).
        state_path: the robot-state file (robot_state.py); None = always home and clear.
        halt_line: halt.HaltLine (0.6.1): an operator Stop pulls the OT-2's halt line; None = Safe Stop."""
        self.assignment = assignment
        self.run_id = str(assignment.get('runId'))
        self.robot = robot
        self.arm = arm
        self.journal = journal
        self.bims = bims
        self.scanner = scanner
        self.calibrator = calibrator
        self.tracker_factory = tracker_factory
        self.watchdog_factory = watchdog_factory
        self._log = log or (lambda msg: None)
        self.config = dict(config or {})
        self.program = None
        self.state = 'preflight'
        self.control = Control(self._emit_run_state)
        self.control.resume_blocker = self._resume_blocker
        self.control_seq = int(assignment.get('controlSeq') or 0)
        # 0.6.0: the floor helper's controls carry its own seq (1, 2, 3 … per run), never
        # compared with BIMS's: each source is tracked apart and each control applied once.
        self.local_control_seq = 0
        self._control_lock = threading.Lock()
        # One control applied at a time, whichever source it came from.
        self._apply_lock = threading.Lock()
        self._live = threading.Lock()
        self._vars = threading.Lock()
        self._drain_lock = threading.Lock()
        self.signals = {}
        self.vars = {}
        self.ids = {}
        self.watchdog = None
        self.arm_link_up = None
        self.track_of = {}
        self.recording_paths = {}
        self.arm_to_start = None   # 0.3.5: the start pose setup must bring the arm to
        self.pending_retry = None  # 0.3.9: Try Again At <well>: the pick-up the probe will use instead of pausing
        self.tip_unverified = False  # 0.3.9: a tip was picked up and the probe has not confirmed it yet
        self.baseline = None
        self._done = threading.Event()
        # live robot state (spec §7.6)
        self.pos = UNKNOWN
        self._at_safe = False   # set by a Safe Travel lift, cleared by the next move (_y_floor_guard)
        self.inflight = []
        self.arm_busy = False
        self.has_tip = False
        self.holding = 0.0
        # The tube ledger (spec §14.1, tube-model.ts): the .py's own bookkeeping
        # that every aspirate / park depth reads. source_volume drops only by
        # cart dispenses; loaded is the last aspirate's volume, cleared by
        # cartOutcome filled, blowOut and dropTip.
        self.loaded = 0.0
        self.source_volume = 0.0
        # 0.7.0: the ledger's source per tube well (wax: the one tube) and the tube the
        # tip last drew from (the Safe Stop's 'held' well).
        self.sources = {}
        self.models = {}
        self.held_well = None
        self.adjust = None
        self.adjust_stood_in = False  # 0.6.3: Skip Tip Calibration Error stood in for the switches
        self.pending = []
        # True inside probeTip: every move waits until done (no lookahead),
        # because each calibrator read must follow the 0.1 mm step it checks.
        self._sync_only = False
        self.tracker = None
        self.robot_run_id = None
        # Cart Check Pre-fetched (spec §14.22): the snapshot came with the assignment;
        # it is aged by this clock from receipt, never by comparing wall clocks.
        snap = assignment.get('cartSnapshot')
        self.cart_snapshot = snap if cart_check.is_snapshot(snap) else None
        self._snapshot_eligible = set(self.cart_snapshot['eligible']) if self.cart_snapshot else None
        self._snapshot_t0 = time.monotonic()
        # The heartbeat thread refreshes the list (0.3.1); _check_cart reads it under this lock.
        self._snapshot_lock = threading.Lock()
        self._filled_barcodes = set()
        # 0.3.12 Home only when needed (robot_state.py).
        self.state_path = state_path
        # 0.6.1 Stop halts the OT-2 at once (halt.py); a full home and the Safe Stop follow.
        self.halt_line = halt_line
        self.halted = False
        self.last_state = None         # the state file as setup read it
        self.home_skipped = False      # setup skipped the full home and the tip clear
        self._probe_rechecked = False  # the first probe after a skipped home was compared
        self.tip_dropped = False       # the last tip this run had was ejected
        self.started_at = None         # when our maintenance run was created
        self.robot_used = False        # preflight ended someone else's maintenance run
        self.end_position = None       # savePosition at a completed run's end
        # 0.5.0: the journal uploads at the end of the run, so what BIMS shows live (state,
        # acknowledged controls, current steps) rides the heartbeat as this small summary.
        self._summary_lock = threading.Lock()
        self._summary = {'state': 'preflight', 'reason': None, 'controlSeq': self.control_seq,
                         'localControlSeq': self.local_control_seq, 'seq': None}
        self._current = {'ot2': None, 'arm': None}
        self._carts = {}         # 0.6.0: cart number -> what the cart events said so far
        self._tips = None        # 0.6.0: the last tips event
        self.on_summary = None   # runner.py: wakes the heartbeat when the summary changes (early ones only)
        self.on_change = None    # runner.py (0.6.0): any summary change, step changes included (floor helper)
        self.disk_free = self.config.get('disk_free') or disk_free

    # ── events ───────────────────────────────────────────────────────────
    def emit(self, track, step_id, kind, ok=True, detail=None, error=None, duration_ms=None):
        try:
            ev = self.journal.append(track, step_id, kind, ok, detail, error, duration_ms)
        except Exception as e:  # the journal never stops motion
            self._log('journal append failed: %s' % e)
            ev = None
        if kind in ('run_state', 'cart', 'tips') or (kind == 'step_start' and track in ('ot2', 'arm')):
            self._note_summary(track, step_id, kind, detail, ev)
        if ev is not None and WATCH.pending_count():
            self.write_stall_reports()
        return ev

    def _note_summary(self, track, step_id, kind, detail, ev):
        d = detail if isinstance(detail, dict) else {}
        wake = False
        with self._summary_lock:
            if kind == 'run_state':
                before = self._summary
                self._summary = {'state': d.get('state'), 'reason': d.get('reason'),
                                 'controlSeq': d.get('controlSeq', self.control_seq),
                                 'localControlSeq': d.get('localControlSeq', self.local_control_seq),
                                 'seq': ev['seq'] if ev else None}
                wake = early_heartbeat(before, self._summary)
            elif kind == 'cart':
                try:
                    n = int(d.get('cart'))
                except (TypeError, ValueError):
                    n = None
                if n is not None:
                    row = dict(self._carts.get(n) or {'cart': n})
                    for k in ('barcode', 'decision', 'outcome', 'reason'):
                        if k in d:
                            row[k] = d[k]
                    self._carts[n] = row
            elif kind == 'tips':
                self._tips = {'nextTipIndex': d.get('nextTipIndex'), 'used': d.get('used')}
            else:
                # Step changes ride the regular 10 s heartbeat: fewer trips to the cloud.
                self._current[track] = {'stepId': step_id, 'label': d.get('label') or step_id,
                                        'at': ev['at'] if ev else journal_now()}
        cb = self.on_summary
        if wake and cb is not None:
            try:
                cb()
            except Exception:
                pass
        self._changed()

    def _changed(self):
        cb = self.on_change
        if cb is not None:
            try:
                cb()
            except Exception:
                pass

    def run_summary(self):
        """What the heartbeat carries while this run is on (0.5.0): the last run_state
        (its journal seq, so BIMS never takes an older state over a newer one), the
        controls it answered, and the step each track is on."""
        with self._summary_lock:
            out = dict(self._summary)
            out['runId'] = self.run_id
            out['current'] = {'ot2': self._current['ot2'], 'arm': self._current['arm']}
            out['carts'] = [dict(self._carts[k]) for k in sorted(self._carts)]
            if self._tips is not None:
                out['tips'] = dict(self._tips)
        return out

    def write_stall_reports(self):
        """Stall reports (stallwatch) into the journal as notes; one thread at a time."""
        if not self._drain_lock.acquire(False):
            return
        try:
            for rep in WATCH.drain():
                try:
                    self.journal.append('runner', None, 'note', True, {'text': rep.get('text', 'Runner Stall'), 'stall': rep})
                except Exception as e:
                    self._log('journal append failed: %s' % e)
        finally:
            self._drain_lock.release()

    def _emit_run_state(self, state, reason, ok=True, error=None):
        self.state = state
        detail = {'state': state, 'runId': self.run_id, 'controlSeq': self.control_seq,
                  'localControlSeq': self.local_control_seq}
        if reason:
            detail['reason'] = reason
        self.emit('runner', None, 'run_state', ok, detail, error)

    def note(self, track, step_id, text):
        self.emit(track, step_id, 'note', True, {'text': text})

    def set_var(self, track, step_id, name, value):
        with self._vars:
            self.vars[name] = value
        self.emit(track, step_id, 'var', True, {'name': name, 'value': value})

    def _on_arm_call(self, method, path, body, status, ms, step_id):
        # Session and conveyor polls are summarised by the step, not one row per 100 ms poll.
        if path in ('/sessions/active', '/conveyor/status') and step_id is not None:
            return
        self.emit(self.track_of.get(step_id, 'runner'), step_id, 'arm_call', status is not None and 200 <= status < 300,
                  {'method': method, 'path': path, 'status': status, 'ms': ms}, None if status else 'No Answer')

    def _log_arrival(self, sid, step, misses):
        """0.3.2: one note per arrival check with each servo's target, position and delta,
        pass or miss, so the margin is in the Movement Log (Protocol mode's Arrival rows)."""
        read = getattr(self.arm, 'last_arrival', None) or {}
        rows = read.get('servos') or []
        parts = []
        for r in rows:
            d = r.get('delta')
            parts.append('S%d %s' % (r['servo'], 'No Read' if d is None else '%+d' % round(d)))
        worst = max([abs(r['delta']) for r in rows if r.get('delta') is not None] or [0])
        text = '%s  %s  Tolerance %s' % ('Arm Arrived' if not misses else 'Arm Missed', '  '.join(parts), step.get('arrivalTolerance'))
        self.emit('arm', sid, 'note', not misses,
                  {'text': text, 'arrival': True, 'servos': rows, 'tolerance': step.get('arrivalTolerance'),
                   'worstDelta': round(worst, 1), 'endPose': step.get('endPose')},
                  None if not misses else 'Arm Did Not Arrive')

    # ── control from BIMS and from the floor helper ──────────────────────
    def handle_control(self, ctl, source='bims'):
        """{seq, action}: applied once, in seq order, per source.

        source 'bims': the BIMS control long-poll and the heartbeat answer (controlSeq).
        source 'local' (0.6.0): the floor helper's long-poll and state answer
        (localControlSeq, its own counter); journalled as a note BIMS turns into the
        same audit row a cloud control writes once the journal uploads."""
        try:
            seq = int(ctl.get('seq'))
        except (TypeError, ValueError, AttributeError):
            return
        action = ctl.get('action')
        local = source == 'local'
        with self._apply_lock:
            with self._control_lock:
                if local:
                    if seq <= self.local_control_seq:
                        return
                    self.local_control_seq = seq
                else:
                    if seq <= self.control_seq:
                        return
                    self.control_seq = seq
            if local:
                by = ctl.get('by') if isinstance(ctl.get('by'), dict) else {}
                who = {'username': str(by.get('username') or '')[:120] or None}
                if by.get('_id'):
                    who['_id'] = str(by['_id'])[:64]
                self.emit('runner', None, 'note', True, {
                    'text': 'Local Control: %s' % control_title(action),
                    'control': {'source': 'local', 'seq': seq, 'action': action, 'by': who,
                                'at': ctl.get('at'), 'state': self.state}})
            self._apply_control(action)

    def _apply_control(self, action):
        # BIMS acknowledges a control only from a run_state event carrying its
        # controlSeq. A control that changes nothing (Resume refused, Pause while
        # already paused, a second Stop) still answers with the current state,
        # or BIMS keeps it pending and refuses the operator's next Resume.
        if action == 'pause':
            if not self.control.pause('Operator Pause'):
                self._emit_run_state(self.state, self.control.reason)
        elif action == 'resume':
            r = self.control.resume()
            if isinstance(r, str):
                self.note('runner', None, 'Resume Refused: %s' % r)
                self._emit_run_state(self.state, 'Resume Refused: %s' % r)
            elif not r:
                self._emit_run_state(self.state, self.control.reason)
        elif action == 'stop':
            if self.control.stop():
                self._halt_robot()
                self._emit_run_state('stopping', 'Operator Stop')
            else:
                self._emit_run_state(self.state, self.control.reason)
        elif isinstance(action, str) and action.startswith('retryTip:'):
            self._handle_retry(action.split(':', 1)[1].strip().upper())
        elif action == 'abort':
            # BIMS ended the run by Recover: stop with no motion (no Safe Stop).
            if self.control.abort(ABORT_REASON):
                self.note('runner', None, 'Ended By Recover: No Safe Stop')
                self._emit_run_state('stopping', ABORT_REASON)
            else:
                self._emit_run_state(self.state, self.control.reason)
        else:
            # An action this runner does not know: answered with the current state, so it is not left pending.
            self._emit_run_state(self.state, self.control.reason)

    def _halt_robot(self):
        """0.6.1: an operator Stop halts the OT-2 mid-move (halt.py). Only while our maintenance
        run exists (before it, nothing of ours moves the robot). A halt that cannot be pulsed
        leaves the run to the Safe Stop, as before 0.6.1."""
        if self.halt_line is None or not self.robot_run_id or self.halted:
            return False
        try:
            ms = self.halt_line.pulse()
        except Exception as e:
            self.note('runner', None, 'Robot Not Halted: %s' % e)
            return False
        self.halted = True
        self.emit('runner', None, 'note', True, {'text': 'Robot Halted: Operator Stop', 'haltMs': ms})
        return True

    def _home_after_halt(self):
        """0.6.1: after a halt the OT-2 knows no position and refuses every move until a full
        home (Z first, then X/Y and the plungers; a plunger homes up, so wax stays in the tip)."""
        if not self.robot_run_id:
            return
        self.note('runner', 'safe.rehome', 'Homing After Halt')
        self.send('safe.rehome', 'home', {}, {'x': 0.0, 'y': 0.0, 'z': float('inf')}, track='runner')

    def _handle_retry(self, well):
        """0.3.9 Try Again At <well> (the operator saw the pick-up miss). Taken from a pick-up
        until the probe confirms the tip; a run paused at No Tip Detected wakes and retries at
        once, otherwise the probe retries instead of pausing when it finds no tip."""
        if not self.tip_wells or well not in self.tip_wells:
            self.note('runner', None, 'Grab Tip Refused: No Slot %s' % well)
            self._emit_run_state(self.state, 'Grab Tip Refused: No Slot %s' % well)
            return
        if not self.tip_unverified:
            self.note('runner', None, 'Grab Tip Refused: Tip Already Checked')
            self._emit_run_state(self.state, 'Grab Tip Refused: Tip Already Checked')
            return
        self.pending_retry = well
        self.note('runner', None, 'Grab Tip From %s' % well)
        if self.control.state == 'paused' and self.control.reason == 'No Tip Detected':
            r = self.control.resume()
            if isinstance(r, str):
                self.note('runner', None, 'Resume Refused: %s' % r)
                self._emit_run_state(self.state, 'Resume Refused: %s' % r)
            elif not r:
                self._emit_run_state(self.state, self.control.reason)
        else:
            self._emit_run_state(self.state, self.control.reason)

    def _retry_pick(self, sid):
        """Lift, clear the tip the robot thinks it holds (nothing is on), pick up at the chosen
        slot. The tracker moves to that slot, so the next tip is the one after it."""
        well, self.pending_retry = self.pending_retry, None
        self.note('ot2', sid, 'Trying Again At %s' % well)
        self.lift(sid)
        if self.has_tip:
            self._drop_tip(sid)
            self.lift(sid)
        if self.tracker is not None:
            self.tracker.index = self.tip_wells.index(well)
            self._pick_up(sid, 'next')
        else:
            self._pick_up(sid, well)

    def _resume_blocker(self):
        if self.watchdog is not None and self.watchdog.up is False:
            return 'Arm Link Down'
        return None

    def _control_poller(self):
        backoff = 1.0
        # An empty answer that comes back at once (BIMS has the run as ended, or
        # cut the long-poll short) waits out this interval before the next poll.
        min_interval = float(self.config.get('control_min_interval_s', 2.0))
        while not self._done.is_set():
            t0 = time.monotonic()
            try:
                ctl = self.bims.control(self.run_id, self.control_seq, int(self.config.get('control_wait_ms', 20000)))
                backoff = 1.0
                if ctl:
                    self.handle_control(ctl)
                else:
                    left = min_interval - (time.monotonic() - t0)
                    if left > 0:
                        self._done.wait(left)
            except Exception:
                self._done.wait(backoff)
                backoff = min(backoff * 2, 15.0)

    # ── arm link ─────────────────────────────────────────────────────────
    def _link_lost(self, snap):
        self.arm_link_up = False
        self.emit('runner', None, 'link', False, dict(peer='arm', **snap))
        self.control.pause('Arm Link Lost')

    def _link_back(self, snap):
        self.arm_link_up = True
        self.emit('runner', None, 'link', True, dict(peer='arm', **snap))

    # ── the run ──────────────────────────────────────────────────────────
    def run(self):
        """The whole lifecycle. Returns the terminal state."""
        self.emit('runner', None, 'run_state', True, {'state': 'preflight', 'runId': self.run_id,
                                                        'controlSeq': self.control_seq, 'version': RUNNER_VERSION})
        programs_json = self.assignment.get('programJson')
        if not isinstance(programs_json, str) or not prog.verify_stamp(programs_json, self.assignment.get('stamp')):
            return self._finish('failed', 'Program Stamp Mismatch')
        try:
            self.program = prog.parse(programs_json)
        except prog.ProgramError as e:
            return self._finish('failed', 'Program Refused: %s' % e)
        for t in ('ot2', 'arm'):
            for s in prog.walk(self.program['tracks'][t]):
                self.track_of[s['id']] = t
        for s in self.program.get('safeStop') or []:
            self.track_of[s['id']] = 'runner'
        self.arm.on_call = self._on_arm_call

        # 0.3.6: listen for Stop / Pause from the start, not only once the tracks run
        # (a Stop pressed during setup used to be heard only after setup had finished,
        # arm move included).
        if self.bims is not None and self.config.get('control_poll', True):
            threading.Thread(target=self._control_poller, name='control-poller', daemon=True).start()

        try:
            self.preflight()
            self.setup()
        except SetupStopped:
            pass  # handled just below, as a Stop before any program step
        except Exception as e:
            if not self.halted:
                self._teardown_robot_run()
                self._close_calibrator()
                return self._finish('failed', str(e) if isinstance(e, Refused) else 'Setup Failed: %s' % e)
            # 0.6.1: the command the halt cut short failed; that is the Stop, handled just below.

        if self.control.stop_requested:
            # Stopped during preflight / setup: no program step ran. Setup's own moves
            # (the tip clear's homes and eject, the arm to its start pose) leave the
            # robot high with the tip ejected or never reach the stage, so no Safe Stop.
            self._done.set()
            error = None
            if self.halted and not self.control.aborted:
                # 0.6.1: halted during setup: no program step ran, so only a full home (the position
                # is lost); the next run's tip clear takes any tip left on.
                try:
                    self._home_after_halt()
                except Exception as e:
                    error = 'Home After Halt Failed: %s' % self._reason(e)
            self._teardown_robot_run()
            self._close_calibrator()
            if self.control.aborted:
                return self._finish('failed', self.control.failure or ABORT_REASON)
            if error:
                return self._finish('failed', self.control.stop_reason or 'Operator Stop', error)
            return self._finish('stopped', self.control.stop_reason or 'Operator Stop')

        if self.watchdog_factory is not None:
            self.watchdog = self.watchdog_factory(self.program['runner']['armLinkLostMs'], self._link_lost, self._link_back)
            if self.watchdog is not None:
                self.watchdog.start()

        if self.control.state != 'paused':
            # A Pause that came in during preflight / setup holds the tracks at
            # their first step; BIMS already has 'paused' and must not see 'running'.
            self._emit_run_state('running', None)
        threads = [threading.Thread(target=self._track, args=(t,), name='track-' + t, daemon=True) for t in ('ot2', 'arm')]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

        failure = self.control.failure
        stopped = self.control.stop_requested
        end_state, reason, error = 'completed', None, None
        if failure or stopped:
            end_state = 'failed' if failure else 'stopped'
            reason = failure or self.control.stop_reason or 'Operator Stop'
            if self.state != 'stopping':
                self._emit_run_state('stopping', reason)
            if self.control.aborted:
                # Recover: the robot is left where it is; BIMS force-resets it.
                end_state, reason = 'failed', self.control.failure or ABORT_REASON
                self.note('runner', None, 'Safe Stop Skipped: Ended By Recover')
            else:
                if self.halted:
                    # 0.6.1: Stop halted the robot; the command it cut short failed because of the Stop,
                    # not the run. The Safe Stop follows, after a full home (the position is lost).
                    end_state, reason = 'stopped', self.control.stop_reason or 'Operator Stop'
                try:
                    self.safe_stop()
                except SafeStopFailed as e:
                    error = '%s; Safe Stop Failed: %s' % (reason, e)
                    end_state = 'failed'
                if self.control.aborted:
                    # Recover came in during the Safe Stop, which halted before its next move.
                    end_state, reason, error = 'failed', self.control.failure or ABORT_REASON, None
        if self.watchdog is not None:
            self.watchdog.stop()
        self._done.set()
        if end_state == 'completed':
            self.end_position = self._read_position('runner')
        self._teardown_robot_run()
        self._close_calibrator()
        return self._finish(end_state, reason, error)

    def _close_calibrator(self):
        if self.calibrator is not None:
            try:
                self.calibrator.close()
            except Exception:
                pass

    def _finish(self, state, reason, error=None):
        self._done.set()
        self._save_robot_state(state, reason)
        ok = state == 'completed' or state == 'stopped'
        self._emit_run_state(state, reason, ok, error or (reason if state == 'failed' else None))
        try:
            self.journal.sync()
        except Exception:
            pass
        return state

    def _teardown_robot_run(self):
        if not self.robot_run_id:
            return
        try:
            current = self.robot.current_maintenance_run()
            if current == self.robot_run_id:
                self._delete_robot_run()
        except Exception as e:
            self.note('runner', None, 'Maintenance Run Not Deleted: %s' % e)
            self.robot_run_id = None
            return
        self.robot_run_id = None
        # The journal's record that no maintenance run of ours is left (journal.recover reads it).
        self.emit('runner', None, 'note', True, {'text': 'Maintenance Run Deleted', 'robotRunId': None})

    def _delete_robot_run(self):
        """0.6.1: after a halt the robot may still be failing the cut-short and queued commands
        (refused as not idle): retried for up to halt_delete_wait_s."""
        wait_s = float(self.config.get('halt_delete_wait_s', 20.0)) if self.halted else 0.0
        poll_s = float(self.config.get('halt_delete_poll_s', 0.5))
        t0 = time.monotonic()
        while True:
            try:
                self.robot.delete_maintenance_run(self.robot_run_id)
                return
            except Exception:
                if time.monotonic() - t0 >= wait_s:
                    raise
                time.sleep(poll_s)

    # ── preflight (§7.1.4) ───────────────────────────────────────────────
    def _cart_count(self):
        meta = self.program.get('meta') if isinstance(self.program, dict) else None
        try:
            n = int((meta or {}).get('carts') or 0)
        except (TypeError, ValueError):
            n = 0
        if n > 0:
            return n
        carts = set()
        for t in ('ot2', 'arm'):
            for st in prog.walk(self.program['tracks'][t]):
                if st.get('cart') is not None:
                    carts.add(st.get('cart'))
        return max(1, len(carts))

    def check_storage(self):
        """0.5.0: before any motion, room for this run's journal here and room on the arm Pi."""
        need = storage_needed(self._cart_count())
        try:
            free = int(self.disk_free(self.journal.dir))
        except Exception as e:
            self._log('storage check failed: %s' % e)
            raise Refused('Storage Unreadable For Run Logs')
        if free < need:
            raise Refused('Not Enough Storage For Run Logs')
        self.note('runner', None, 'Storage Checked: %d MB Free, %d MB Needed' % (_mb(free), _mb(need)))
        try:
            st = self.arm.system_storage()
        except LinkError:
            raise Refused('Arm Not Answering')
        except Exception as e:
            st = None
            self._log('arm Pi storage check: %s' % e)
        arm_free = st.get('free_bytes') if isinstance(st, dict) else None
        if not isinstance(arm_free, int) or isinstance(arm_free, bool):
            self.note('runner', None, 'Arm Pi Storage Check Skipped')
            return
        if arm_free < ARM_PI_MIN_FREE_BYTES:
            raise Refused('Not Enough Storage On Arm Pi')
        self.note('runner', None, 'Arm Pi Storage Checked: %d MB Free' % _mb(arm_free))

    def preflight(self):
        p = self.program
        self.check_storage()
        try:
            if self.robot.active_protocol_run() is not None:
                raise Refused('Protocol Run Active')
            open_run = self.robot.current_maintenance_run()
            if open_run:
                self._end_open_run(open_run)
        except (LinkError, RobotError) as e:
            raise Refused('Robot Not Answering') if not isinstance(e, Refused) else e
        try:
            self.arm.sessions_active()
        except Exception:
            raise Refused('Arm Not Answering')
        first = prog.first_play(p)
        if first is not None:
            try:
                torque_ok, misses = self.arm.at_pose(first['startPose'], 50)
            except Exception:
                raise Refused('Arm Not Answering')
            if not torque_ok:
                # 0.3.3: turn the torque on where the arm stands (no jump), then check again.
                try:
                    self.arm.hold()
                    torque_ok, misses = self.arm.at_pose(first['startPose'], 50)
                except Exception:
                    raise Refused('Arm Torque Off')
                if not torque_ok:
                    raise Refused('Arm Torque Off')
                self.note('runner', None, 'Arm Torque Turned On')
            if misses:
                # 0.3.5: no refusal; setup moves the arm there once the OT-2 is clear (after the tip clear).
                self.arm_to_start = list(first['startPose'])
                self.note('runner', None, 'Arm Not At Start Pose: Will Move There')
        if prog.any_fires(p):
            try:
                if not self.arm.gpio_status().get('replay_fire'):
                    raise Refused('Arm Replay Fire Off')
            except Refused:
                raise
            except Exception:
                raise Refused('Arm Not Answering')
        if 'ot2-scanner' in prog.scan_sources(p):
            if self.scanner is None or not self.scanner.available():
                raise Refused('Scanner Bridge Not Answering')
        if prog.probe_enabled(p):
            if self.calibrator is None or not self.calibrator.find():
                raise Refused('Calibrator Not Found')

    def _end_open_run(self, run_id):
        """0.3.8: Start owns the OT-2. A maintenance run someone left open (the Run tab's Home or
        Jog, a calibration) is ended, not refused: the runner waits for a command still moving
        the robot to finish (never ends a run mid-move), then deletes the run and opens its own,
        so its racks and the arm line's offsets are loaded fresh every time. Still busy after
        takeover_wait_s (default 30 s): refuse "Robot Busy: Command Running"."""
        wait_s = float(self.config.get('takeover_wait_s', 30.0))
        poll_s = float(self.config.get('takeover_poll_s', 0.5))
        t0 = time.monotonic()
        while True:
            if self.control.stop_requested:
                raise SetupStopped()
            cmds = self.robot.maintenance_run_commands(run_id)
            busy = [c for c in cmds if c.get('status') in ('running', 'queued')]
            if not busy:
                break
            if time.monotonic() - t0 >= wait_s:
                raise Refused('Robot Busy: Command Running')
            time.sleep(poll_s)
        last = [{'commandType': c.get('commandType'), 'status': c.get('status'), 'completedAt': c.get('completedAt')}
                for c in cmds[-5:]]
        tail = last[-1] if last else None
        text = 'Ended Open Maintenance Run %s%s' % (
            run_id, (' (Last: %s %s)' % (tail['commandType'], tail['completedAt'] or tail['status'])) if tail else '')
        self.emit('runner', None, 'note', True, {'text': text, 'endedRunId': run_id, 'lastCommands': last,
                                                 'waitedS': round(time.monotonic() - t0, 2)})
        self.robot_used = True  # 0.3.12: someone else had the robot: setup homes
        self.robot.delete_maintenance_run(run_id)
        if self.robot.current_maintenance_run():
            raise Refused('Robot Busy')

    # ── setup (§7.1.5) ───────────────────────────────────────────────────
    def _setup_check(self):
        """0.3.6: between setup actions, stop starting new ones once a Stop has come in."""
        if self.control.stop_requested:
            raise SetupStopped()

    def setup(self):
        p = self.program
        self._setup_check()
        for s in prog.plays(p):
            if s['recording'] in self.recording_paths:
                continue
            meta = {'source': 'step-runner', 'runId': self.run_id, 'stepId': s['id'], 'animation': s.get('animation'),
                    'frameCount': s.get('frameCount'), 'durationS': s.get('durationS'), 'programStamp': self.assignment.get('stamp')}
            try:
                self.recording_paths[s['recording']] = self.arm.restore_recording(s['recording'], s['jsonl'], meta)
            except ArmError as e:
                raise Refused(str(e))
            except LinkError:
                raise Refused('Arm Not Answering')

        self._setup_check()
        self.robot_run_id = self.robot.create_maintenance_run()
        self.started_at = journal_now()
        # Journaled at once: after an unclean exit journal.recover deletes it,
        # or every later run is refused Robot Busy.
        self.emit('runner', None, 'note', True, {'text': 'Maintenance Run Created', 'robotRunId': self.robot_run_id})
        for lw in p['setup']['labware']:
            self.robot.add_labware_definition(lw['definition'])
        for lw in p['setup']['labware']:
            o = lw['offset']
            if any(abs(float(o[a])) > 0 for a in ('x', 'y', 'z')):
                self.robot.add_labware_offset(deck.definition_uri(lw['definition']), lw['slot'], o)
        pip = p['setup']['pipette']
        cmd = self._setup_command('loadPipette', {'pipetteName': pip['name'], 'mount': pip['mount']})
        self.ids['pipette'] = (cmd.get('result') or {}).get('pipetteId')
        if not self.ids['pipette']:
            raise Refused('Pipette Not Loaded')
        for role in ('tiprack', 'tuberack'):
            lw = prog.labware(p, role)
            d = lw['definition']
            params = {'location': {'slotName': str(lw['slot'])}, 'loadName': lw['loadName'],
                      'namespace': d.get('namespace'), 'version': d.get('version')}
            cmd = self._setup_command('loadLabware', params)
            self.ids[role] = (cmd.get('result') or {}).get('labwareId')
            if not self.ids[role]:
                raise Refused('Labware Not Loaded')

        # 0.3.12: home and clear only when needed; else 0.3.3: before any step, clear a tip an
        # earlier run or a hand may have left on.
        why = self._home_decision()
        if why is None:
            self.home_skipped = True
            self.tip_dropped = True
            self.note('runner', None, 'Home Skipped: Robot Untouched Since Last Run')
            self.note('runner', None, 'Tip Clear Skipped: Last Run Dropped Its Tip, Robot Untouched')
        else:
            self._load_other_pipette()
            self._clear_leftover_tip(why)
        # 0.3.5: then, with the OT-2 high over the trash, bring the arm to the first play's start pose.
        if self.arm_to_start:
            self._setup_check()
            self._arm_to_start(self.arm_to_start)

        setup = p['setup']
        tiprack = prog.labware(p, 'tiprack')
        self.tip_wells = deck.well_names(tiprack['definition'])
        total = len(self.tip_wells)
        if 0 < int(setup.get('tipsInRack') or 0) <= total:
            total = int(setup['tipsInRack'])
        kind = setup.get('tipTracker')
        # 0.7.0: the reagent .py's own tracker file (tips.py kind), never the wax one.
        self.tracker = self.tracker_factory(total, kind) if kind else self.tracker_factory(total)
        refilled = bool(self.assignment.get('tiprackRefilled', setup.get('tiprackRefilled')))
        start = self.tracker.start(refilled, setup.get('firstTipIndex'), bool(setup.get('tipIndexExact')))
        self.set_var('runner', None, 'tipIndex', start)
        self.source_volume = float(setup['sourceVolume'])
        self.sources = prog.source_volumes(p)
        self.models = prog.tube_models(p)
        self.held_well = None
        self.set_var('runner', None, 'sourceVolume', self.source_volume)
        self.set_var('runner', None, 'holding', 0.0)

    def _home_decision(self):
        """0.3.12: None when the full home and the tip clear can be skipped (robot_state.decide),
        else the Title Case reason to do both. Only after our maintenance run exists and the
        pipette is loaded: the position is read with savePosition in our own run."""
        self._setup_check()
        self.last_state = robot_state.load(self.state_path) if self.state_path else None
        pip = self.program['setup']['pipette']
        try:
            why, pos = robot_state.decide(self.last_state, {'name': pip['name'], 'mount': pip['mount']}, self.robot_used,
                                          self.robot.latest_protocol_run, self.robot.motors_engaged,
                                          lambda: self._read_position('runner', strict=True))
        except Exception as e:
            why, pos = 'Robot State Unreadable: %s' % e, None
        if why is None:
            with self._live:
                self.pos = dict(pos)
        return why

    def _read_position(self, track, strict=False):
        """The gantry position from the engine's savePosition in our run (fails when the robot
        must home). strict: raise on failure, else None."""
        try:
            if not self.robot_run_id or 'pipette' not in self.ids:
                raise RobotError('No Maintenance Run')
            cmd = self.robot.command('savePosition', {'pipetteId': self._pid()})
            self._emit_command(track, None, cmd, 'savePosition', {'pipetteId': self._pid()})
            pos = (cmd.get('result') or {}).get('position')
            if not isinstance(pos, dict):
                raise RobotError('No Position')
            return {a: float(pos[a]) for a in ('x', 'y', 'z')}
        except Exception as e:
            if isinstance(e, CommandFailed) and e.command:
                self._emit_command(track, None, e.command, 'savePosition', {'pipetteId': self._pid()})
            if strict:
                raise
            self.note(track, None, 'Position Not Read: %s' % e)
            return None

    def _save_robot_state(self, end_state, reason):
        """0.3.12: at every run end, outside the journal lock."""
        if not self.state_path:
            return
        pip = ((self.program or {}).get('setup') or {}).get('pipette') or {}
        clean = end_state == 'completed' and self.tip_dropped and not self.has_tip
        state = {'runId': self.run_id, 'startedAt': self.started_at, 'endedAt': journal_now(), 'endState': end_state,
                 'reason': reason, 'clean': bool(clean), 'tipDropped': bool(self.tip_dropped and not self.has_tip),
                 'position': self.end_position if clean else None,
                 # A stood-in calibration is not a reading: the last real one is kept.
                 'probeAdjust': (self.last_state or {}).get('probeAdjust') if self.adjust_stood_in else self.adjust,
                 'pipette': {'name': pip.get('name'), 'mount': pip.get('mount')}}
        # 0.7.0: each pipette's last real adjust, so a p300 run never stands in at the p20's.
        state['probeAdjusts'] = robot_state.probe_adjusts_after(self.last_state, pip.get('name'),
                                                                None if self.adjust_stood_in else self.adjust)
        if not robot_state.save(self.state_path, state):
            self._log('robot state not written: %s' % self.state_path)

    def _load_other_pipette(self):
        """0.3.7: the pipette on the other mount too, only so the tip clear can eject it."""
        pip = self.program['setup']['pipette']
        other = 'left' if pip['mount'] == 'right' else 'right'
        try:
            others = [i for i in self.robot.instruments() if i['mount'] == other]
        except Exception as e:
            others = []
            self.note('runner', None, 'Other Mount Unreadable: %s' % e)
        if others:
            cmd = self._setup_command('loadPipette', {'pipetteName': others[0]['name'], 'mount': other})
            self.ids['other_pipette'] = (cmd.get('result') or {}).get('pipetteId')
            if not self.ids['other_pipette']:
                raise Refused('Other Pipette Not Loaded')

    def _clear_leftover_tip(self, why=None):
        """The OT-2 has no tip sensor, so when it runs it runs tip or not (an eject with no tip
        does nothing). Same moves as BIMS's dropTipInTrash(unknownTip): home first so the
        travel starts high, stop 40 mm above the trash rim so an unmodelled tip clears the
        bin, eject. 0.3.12: no plunger home after the eject (the engine's aspirate prepares the
        plunger), and skipped altogether when the last run ended clean (_home_decision).
        No home after it (0.3.4): the gantry is already
        high over the trash and every program starts with its own Home step. A failure ends the run as
        Setup Failed before the arm or the program moves."""
        up = {'x': 0.0, 'y': 0.0, 'z': float('inf')}
        self._setup_check()
        self.note('runner', None, 'Homing: %s' % why if why else 'Homing')
        self.note('runner', None, 'Clearing Any Tip Left On: %s' % why if why else 'Clearing Any Tip Left On')
        self.send(None, 'home', {}, up, track='runner')
        self._setup_check()
        self.send(None, 'moveToAddressableAreaForDropTip',
                  {'pipetteId': self._pid(), 'addressableAreaName': 'fixedTrash', 'offset': {'x': 0.0, 'y': 0.0, 'z': 40.0},
                   'forceDirect': False, 'alternateDropLocation': False, 'ignoreTipConfiguration': True}, TRASH, track='runner')
        self.send(None, 'dropTipInPlace', {'pipetteId': self._pid(), 'homeAfter': False}, None, track='runner')
        other = self.ids.get('other_pipette')
        if other:
            # 0.3.7: the other mount's eject right after, with no move between: it sits 34 mm
            # beside, over the same bin, raised. If the robot refuses it there, bring that
            # pipette over the trash itself and eject again.
            try:
                self.send(None, 'dropTipInPlace', {'pipetteId': other, 'homeAfter': False}, None, track='runner')
            except CommandFailed:
                self.note('runner', None, 'Other Mount Eject Refused In Place: Moving It Over The Trash')
                self.send(None, 'moveToAddressableAreaForDropTip',
                          {'pipetteId': other, 'addressableAreaName': 'fixedTrash', 'offset': {'x': 0.0, 'y': 0.0, 'z': 40.0},
                           'forceDirect': False, 'alternateDropLocation': False, 'ignoreTipConfiguration': True}, TRASH, track='runner')
                self.send(None, 'dropTipInPlace', {'pipetteId': other, 'homeAfter': False}, None, track='runner')
        self.tip_dropped = True
        self.has_tip = False
        self.holding = 0.0
        self.loaded = 0.0

    def _arm_to_start(self, target):
        """0.3.5: one smooth play from where the arm is to `target`, like BIMS's Go To Pose: a
        recording of absolute goals (ease in/out at about 300 steps/s, 1.5 to 8 s, held 0.5 s at
        the end), uploaded and played with the Pi's own preflight. Only after the tip clear, so
        the OT-2 is out of the stage and calibrator zone (the collision guard checks it). The arm
        is read again afterwards; still off the pose (or a failed play) refuses the run."""
        try:
            servos = self.arm.servos()
        except Exception:
            raise Refused('Arm Not Answering')
        by = {int(x.get('id')): x for x in servos if x.get('id') is not None}
        start = [float((by.get(i + 1) or {}).get('position', t)) for i, t in enumerate(target)]
        frames = go_to_pose_frames(start, [float(t) for t in target])
        rate = GO_TO_RATE_HZ
        head = {'event': 'header', 'version': '1', 'timestamp': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'rate_hz': rate,
                'joint_names': ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'][:len(target)],
                'follower_neutral': [int(round(v)) for v in start], 'animated': 'Go To Start Pose', 'hold_at_end': True,
                'fires': 0, 'step_program': True, 'step_runner': 'go_to_start'}
        lines = [json.dumps(head, separators=(',', ':'))]
        for i, g in enumerate(frames):
            lines.append(json.dumps({'event': 'frame', 't': round(i / float(rate), 4), 'goal': g}, separators=(',', ':')))
        duration = round((len(frames) - 1) / float(rate), 3)
        lines.append(json.dumps({'event': 'footer', 'duration_s': duration, 'frames': len(frames)}, separators=(',', ':')))
        name = 'step-runner-go-to-start'
        deltas = ['S%d %+d' % (i + 1, round(t - a)) for i, (a, t) in enumerate(zip(start, target))]
        self.note('runner', None, 'Arm To Start Pose  %s  %.1f s' % ('  '.join(deltas), duration))
        try:
            path = self.arm.restore_recording(name, chr(10).join(lines) + chr(10),
                                              {'source': 'step-runner', 'runId': self.run_id, 'purpose': 'go_to_start'})
            self.arm.precheck({'hasFires': False})
        except (ArmError, ArmNotReady) as e:
            raise Refused(str(e))
        except LinkError:
            raise Refused('Arm Not Answering')
        sid = 'setup.arm-to-start'
        self._claim_arm()
        t0 = time.monotonic()
        try:
            self.arm.replay_start(path, step_id=sid)
            waited = self.arm.wait_session_end(duration, step_id=sid)
        except (ArmError, LinkError) as e:
            raise Refused('Arm Move To Start Failed: %s' % e)
        finally:
            self._release_arm()
        self.emit('runner', sid, 'arm_call', True, {'method': 'GET', 'path': '/sessions/active', 'status': 200,
                                                    'ms': int((time.monotonic() - t0) * 1000), 'waitS': round(waited, 2)})
        torque_ok, misses = self.arm.at_pose(target, 50)
        if misses or not torque_ok:
            raise Refused('Arm Not At Start Pose')
        self.note('runner', None, 'Arm At Start Pose')

    def _setup_command(self, command_type, params):
        try:
            cmd = self.robot.command(command_type, params)
        except RunGone as e:
            self._taken_over(e)
        with WATCH.expect('Record Robot Reply %s' % command_type, 1.0):
            self._emit_command('runner', None, cmd, command_type, params)
        return cmd

    def _emit_command(self, track, step_id, cmd, command_type, params):
        cmd = dict(cmd)
        client = cmd.pop(CLIENT_KEY, None)
        detail = {'commandType': command_type, 'params': params, 'status': cmd.get('status'),
                  'robotCommandId': cmd.get('id'), 'command': cmd}
        if client:
            # 0.3.10: sentAt / replyAt on this runner's clock (the robot shares it).
            detail['client'] = client
            lag = _ms_between(cmd.get('completedAt'), client.get('replyAt'))
            # Only when the clocks agree: the robot finished after this runner sent it.
            sent_to_done = _ms_between(client.get('sentAt'), cmd.get('completedAt'))
            if lag is not None and sent_to_done is not None and sent_to_done >= -1000:
                client['replyLagMs'] = lag
                if lag >= 1000:
                    WATCH.report('slow_reply', 'Robot Replied Late To %s' % command_type, lag / 1000.0,
                                 robotCommandId=cmd.get('id'), completedAt=cmd.get('completedAt'), client=client)
        self.emit(track, step_id, 'robot_command', cmd.get('status') != 'failed', detail,
                  ((cmd.get('error') or {}).get('detail') if cmd.get('status') == 'failed' else None), duration_ms(cmd))

    # ── tracks ───────────────────────────────────────────────────────────
    def _track(self, track):
        try:
            self._run_steps(track, self.program['tracks'][track])
            if track == 'ot2':
                self.flush('ot2', None)
        except RunStopped:
            pass
        except Exception as e:
            if self.halted and track == 'ot2':
                return  # 0.6.1: the command the halt cut short (the finally below still settles the queue)
            reason = self._reason(e, track)
            self._log('%s track failed: %s' % (track, reason))
            self.control.fail(reason)
            self._emit_run_state('stopping', reason, False, reason)
        finally:
            if track == 'ot2':
                try:
                    self.flush('ot2', None)
                except Exception as e:
                    if not self.halted:
                        self.control.fail(self._reason(e))

    def _reason(self, e, track=None):
        if isinstance(e, (RunFailed, ArmError, ProbeRejected, tube_model.TubeModelError)):
            return str(e)
        if isinstance(e, LinkError) and track == 'arm':
            return 'Arm Not Answering'
        if isinstance(e, CommandFailed):
            return 'Robot Command Failed: %s' % e
        if isinstance(e, (RobotError, LinkError)):
            return 'Robot Not Answering: %s' % e
        return '%s: %s' % (type(e).__name__, e)

    def _run_steps(self, track, steps):
        for step in steps:
            if track == 'ot2' and step['type'] not in MOTION_TYPES:
                self.flush(track, step['id'])
            if self.control.state == 'paused' or self.control.stop_requested:
                if track == 'ot2':
                    self.flush(track, step['id'])
            self.control.checkpoint()
            self._run_step(track, step)

    def _run_step(self, track, step):
        t = step['type']
        sid = step['id']
        t0 = time.monotonic()
        self.emit(track, sid, 'step_start', True, {'type': t, 'label': step.get('label')})
        ok, err = True, None
        try:
            if t == 'ifDecision':
                decision = self.vars.get('cart.%d.decision' % step['cart'])
                if decision not in ('fill', 'skip'):
                    raise RunFailed('Decision Not Set For Cart %d' % step['cart'])
                self.emit(track, sid, 'step_end', True, {'type': t, 'branch': decision})
                self._run_steps(track, step[decision])
                return
            self._guards(track, step)
            if t in prog.OT2_ONLY:
                self._ot2_step(step)
            elif t in prog.ARM_ONLY:
                self._arm_step(step)
            else:
                self._common_step(track, step)
        except RunStopped:
            ok, err = False, 'Stopped'
            raise
        except Exception as e:
            ok, err = False, self._reason(e, track)
            raise
        finally:
            if t != 'ifDecision':
                self.emit(track, sid, 'step_end', ok, {'type': t}, err, int((time.monotonic() - t0) * 1000))

    # ── live guards (§7.6) ───────────────────────────────────────────────
    def _guards(self, track, step):
        t = step['type']
        setup = self.program['setup']
        if t in TIP_NEEDED or (t == 'probeTip' and step.get('enabled')):
            if not self.has_tip:
                raise RunFailed('Tip State Mismatch: %s Without A Tip' % step.get('label', t))
        if t == 'pickUpTip' and self.has_tip:
            raise RunFailed('Tip State Mismatch: Tip Already On')
        if t == 'dropTip' and not self.has_tip:
            raise RunFailed('Tip State Mismatch: No Tip To Drop')
        if t == 'aspirate':
            after = self.holding + float(step['volume'])
            if after > float(setup['maxPerAspiration']) + EPS or after > float(setup['tipCapacity']) + EPS:
                raise RunFailed('Tip Over Capacity')
        if t in ('dispense', 'dispenseToWell'):
            if float(step['volume']) > self.holding + EPS:
                raise RunFailed('Dispense More Than Held')
        # 0.3.12: no per-step GET current_run; a robot answer that our run is gone or not
        # current (RunGone, on any command) ends the run as Robot Taken Over (_taken_over).

    def _still_ours(self):
        try:
            current = self.robot.current_maintenance_run()
        except Exception as e:
            raise RobotError(str(e))
        if current != self.robot_run_id:
            self.robot_run_id = None  # not ours to delete or move
            raise RunFailed('Robot Taken Over')

    def _taken_over(self, e):
        """0.3.12: the robot answered a command with 'run gone / not current' (RunGone). Confirmed
        with one GET current_run (_still_ours: Robot Taken Over, robot_run_id cleared); a robot that
        still has our run current gets the original failure back."""
        with self._live:
            self.inflight = []
        self._still_ours()
        raise e

    def _in_zone(self, point):
        if point == UNKNOWN:
            return True
        if point is None or point == TRASH:
            return False
        if point.get('z') == float('inf'):
            return False
        if point.get('x') is None or point.get('y') is None:
            return True
        return deck.in_arm_zone(self.program['zones'], self.program['liftedZ'], point)

    def _claim_ot2(self, target):
        """Before an OT-2 command: refuse to enter / leave a guarded zone (the scan)
        low while an arm play runs; then mark the target in flight."""
        with self._live:
            # 0.3.12: with lookahead the move starts from the last queued target, not self.pos.
            if self.arm_busy and (self._in_zone(self.pos) or any(self._in_zone(p) for p in self.inflight)
                                  or self._in_zone(target)):
                raise RunFailed('Collision Guard: Arm Moving')
            self.inflight.append(target)

    def _claim_arm(self):
        with self._live:
            if self._in_zone(self.pos) or any(self._in_zone(p) for p in self.inflight):
                raise RunFailed('Collision Guard: OT-2 In Arm Zone')
            self.arm_busy = True

    def _release_arm(self):
        with self._live:
            self.arm_busy = False

    # ── OT-2 commands ────────────────────────────────────────────────────
    def send(self, step_id, command_type, params, target, track='ot2'):
        """One robot command (lookahead aware). target: where the tip ends up
        (point, UNKNOWN or TRASH; None = unchanged)."""
        self._claim_ot2(target if target is not None else self.pos)
        la = int(self.program['runner'].get('lookahead') or 1)
        if la <= 1 or track != 'ot2' or self._sync_only:
            try:
                cmd = self.robot.command(command_type, params)
            except RunGone as e:
                self._taken_over(e)
            except CommandFailed as e:
                if e.command:
                    self._emit_command(track, step_id, e.command, command_type, params)
                with self._live:
                    self.inflight = []
                raise
            except Exception:
                with self._live:
                    self.inflight = []
                raise
            with WATCH.expect('Record Robot Reply %s' % command_type, 1.0):
                self._emit_command(track, step_id, cmd, command_type, params)
                self._arrived(cmd, target)
            return cmd
        try:
            cmd = self.robot.enqueue(command_type, params)
        except RunGone as e:
            self.pending = []
            self._taken_over(e)
        except Exception:
            with self._live:
                if self.inflight:
                    self.inflight.pop()
            raise
        self.pending.append((cmd, command_type, params, step_id, target))
        # 0.6.7: a sliding window. With la queued, wait for the oldest only, so the robot always
        # has the next la-1 commands to run while this runner reads, records and sends: no gap
        # between batches (before: wait for all la, then send the next, the robot idle meanwhile).
        # At most la commands outstanding, as before.
        while len(self.pending) >= la:
            self._settle_oldest(track)
        return cmd

    def _settle_oldest(self, track):
        """0.6.7: wait for the oldest queued command and record it. A failed one settles the
        rest of the queue first (flush), then raises, exactly as a failure in a flush did."""
        cmd, ct, params, sid, target = self.pending[0]
        try:
            final = cmd if cmd.get('status') in CMD_DONE else self.robot.wait_command(cmd, POLL_QUEUED)
        except RunGone as e:
            self.pending = []
            self._taken_over(e)
        if final.get('status') == 'failed':
            self.pending[0] = (final, ct, params, sid, target)
            self.flush(track, sid)
            self.robot.check(final, ct)   # flush raised already; never returns past here
        self.pending.pop(0)
        with WATCH.expect('Record Robot Reply %s' % ct, 1.0):
            self._emit_command(track, sid, final, ct, params)
            self._arrived(final, target, keep_inflight=True)
        with self._live:
            if self.inflight:
                self.inflight.pop(0)

    def flush(self, track, step_id):
        """Wait until every queued command has settled (lookahead > 1)."""
        if not self.pending:
            return
        pending, self.pending = self.pending, []
        try:
            last = self.robot.wait_command(pending[-1][0])
            with WATCH.expect('Record Robot Replies', 1.0 + 0.5 * len(pending)):
                self._record_flushed(pending, last, track)
        except RunGone as e:
            self._taken_over(e)

    def _record_flushed(self, pending, last, track):
        failed = None
        for i, (cmd, ct, params, sid, target) in enumerate(pending):
            final = last if i == len(pending) - 1 else (cmd if cmd.get('status') in ('succeeded', 'failed') else self.robot.get_command(cmd['id']))
            self._emit_command(track, sid, final, ct, params)
            if final.get('status') == 'failed' and failed is None:
                failed = (final, ct)
            elif failed is None:
                self._arrived(final, target, keep_inflight=True)
        with self._live:
            self.inflight = []
        if failed:
            self.robot.check(failed[0], failed[1])

    def _arrived(self, cmd, target, keep_inflight=False):
        """Where the tip is now: the robot's reported position when it gives
        one, else the target this runner computed."""
        pos = ((cmd.get('result') or {}).get('position'))
        with self._live:
            if isinstance(pos, dict) and all(isinstance(pos.get(a), (int, float)) for a in ('x', 'y', 'z')):
                self.pos = {'x': float(pos['x']), 'y': float(pos['y']), 'z': float(pos['z'])}
            elif target is not None:
                self.pos = target
            if not keep_inflight:
                self.inflight = []

    def _pid(self):
        return self.ids['pipette']

    def _lift_target(self):
        """All the way up over the same x/y (x/y None when they were never known)."""
        if isinstance(self.pos, dict):
            return {'x': self.pos.get('x'), 'y': self.pos.get('y'), 'z': float('inf')}
        return {'x': None, 'y': None, 'z': float('inf')}

    def lift(self, step_id, to_z=None, track='ot2'):
        """The lift rule: Z-only home of the mount; with toZ (safe height) a
        straight rise to toZ at the current x/y (full home when x/y unknown)."""
        mount = self.program['setup']['pipette']['mount']
        axis = 'rightZ' if mount == 'right' else 'leftZ'
        self._at_safe = False
        if to_z is not None:
            self.flush(track, step_id)
            z = self.pos.get('z') if isinstance(self.pos, dict) else None
            if z is not None and z >= float(to_z):
                # Already at or above the height (just homed): no move.
                self.note(track, step_id, 'Already Above Lift Height')
                self._at_safe = True
                return None
            floor = self._safe_min_y()
            y_now = self.pos.get('y') if isinstance(self.pos, dict) else None
            if floor is None:
                self.note(track, step_id, 'Safe Height Has No Y Floor: Full Lift')
                return self.send(step_id, 'home', {'axes': [axis]}, self._lift_target(), track)
            if y_now is not None and float(y_now) < floor:
                self.note(track, step_id, 'Below The Safe Height Y Floor: Full Lift')
                return self.send(step_id, 'home', {'axes': [axis]}, self._lift_target(), track)
            if isinstance(self.pos, dict) and self.pos.get('x') is not None and self.pos.get('y') is not None:
                target = {'x': float(self.pos['x']), 'y': float(self.pos['y']), 'z': float(to_z)}
                self._at_safe = True
                return self.send(step_id, 'moveToCoordinates',
                                 {'pipetteId': self._pid(), 'coordinates': dict(target), 'forceDirect': True}, target, track)
            # x/y unknown (never read since the start): the full lift is always safe.
            self.note(track, step_id, 'Lift To Z Unknown Position: Full Lift')
        return self.send(step_id, 'home', {'axes': [axis]}, self._lift_target(), track)

    def _safe_min_y(self):
        v = self.program.get('safeTravelMinY')
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    def _y_floor_guard(self, step_id, target, track):
        """Safe Height only: the first planned move after a Safe Travel lift that would reach below
        the Y floor (toward the arm) while the gantry is under liftedZ gets a full Z home first.
        Other moves (the probe's, hops) are untouched."""
        at_safe = getattr(self, '_at_safe', False)
        self._at_safe = False
        if not at_safe:
            return
        floor = self._safe_min_y()
        if floor is None or not isinstance(target, dict) or target.get('y') is None:
            return
        if float(target['y']) >= floor:
            return
        self.flush(track, step_id)
        z = self.pos.get('z') if isinstance(self.pos, dict) else None
        if z is not None and z >= float(self.program['liftedZ']):
            return
        mount = self.program['setup']['pipette']['mount']
        axis = 'rightZ' if mount == 'right' else 'leftZ'
        self.note(track, step_id, 'Move Below The Safe Height Y Floor: Full Lift First')
        self.send(step_id, 'home', {'axes': [axis]}, self._lift_target(), track)

    def _well_target(self, role, well, origin, offset):
        try:
            return deck.well_point(prog.labware(self.program, role), well, origin, offset)
        except Exception:
            return UNKNOWN

    def _move_to_well(self, step_id, role, well, origin, offset, speed=None, track='ot2'):
        params = {'pipetteId': self._pid(), 'labwareId': self.ids[role], 'wellName': well,
                  'wellLocation': {'origin': origin, 'offset': {'x': float(offset['x']), 'y': float(offset['y']),
                                                                'z': float(offset['z'])}}}
        if speed is not None:
            params['speed'] = float(speed)
        params['forceDirect'] = False
        target = self._well_target(role, well, origin, offset)
        self._y_floor_guard(step_id, target, track)
        return self.send(step_id, 'moveToWell', params, target, track)

    def _move_to(self, step_id, x, y, z, direct, speed):
        target = {'x': float(x), 'y': float(y), 'z': float(z)}
        params = {'pipetteId': self._pid(), 'coordinates': dict(target), 'forceDirect': bool(direct)}
        if speed is not None:
            params['speed'] = float(speed)
        if direct:
            self._at_safe = False
        else:
            self._y_floor_guard(step_id, target, 'ot2')
        return self.send(step_id, 'moveToCoordinates', params, target)

    def _drop_tip(self, step_id, track='ot2'):
        self.send(step_id, 'moveToAddressableAreaForDropTip',
                  {'pipetteId': self._pid(), 'addressableAreaName': 'fixedTrash', 'offset': {'x': 0.0, 'y': 0.0, 'z': 0.0},
                   'forceDirect': False, 'alternateDropLocation': True, 'ignoreTipConfiguration': True}, TRASH, track)
        # 0.3.12: no plunger home after the eject; the engine's aspirate prepares the plunger.
        self.send(step_id, 'dropTipInPlace', {'pipetteId': self._pid(), 'homeAfter': False}, None, track)
        self.tip_dropped = True
        self.has_tip = False
        self.holding = 0.0
        self.loaded = 0.0

    def _pick_up(self, step_id, well):
        tracked = well == 'next'
        if tracked:
            if self.tracker.exhausted():
                self.flush('ot2', step_id)
                self.control.hold('Tiprack Empty')
                self.tracker.reset_after_refill()
            well = self.tip_wells[self.tracker.index]
        self.send(step_id, 'pickUpTip', {'pipetteId': self._pid(), 'labwareId': self.ids['tiprack'], 'wellName': well,
                                         'wellLocation': {'origin': 'top', 'offset': {'x': 0.0, 'y': 0.0, 'z': 0.0}}},
                  self._well_target('tiprack', well, 'top', {'x': 0, 'y': 0, 'z': 0}))
        self.has_tip = True
        self.tip_dropped = False
        self.holding = 0.0
        self.tip_unverified = True
        if tracked:
            self.tracker.consume()
            self.set_var('ot2', step_id, 'tipIndex', self.tracker.index)
        self.emit('ot2', step_id, 'tips', True, {'used': [well], 'nextTipIndex': self.tracker.index if self.tracker else None})

    def _ot2_step(self, step):
        t = step['type']
        sid = step['id']
        pid = self._pid
        setup = self.program['setup']
        if t == 'home':
            self.send(sid, 'home', {}, self._lift_target())
        elif t == 'lift':
            self.lift(sid, step.get('toZ'))
        elif t == 'move':
            to = step['to']
            x, y = float(to['x']), float(to['y'])
            if step.get('applyAdjust'):
                adj = self.vars.get('adjust')
                if not isinstance(adj, dict):
                    raise RunFailed('Tip Adjust Not Set')
                x, y = x + adj['x'], y + adj['y']
            self._move_to(sid, x, y, float(to['z']), step['direct'], step.get('speed'))
        elif t == 'moveToWell':
            self._move_to_well(sid, step['labware'], step['well'], step['origin'], step['offset'], step.get('speed'))
        elif t == 'pickUpTip':
            self._pick_up(sid, step['well'])
        elif t == 'dropTip':
            self._drop_tip(sid)
        elif t == 'park':
            below = tube_model.park_depth(self._model(step['well']), self._source(step['well']), self.loaded, float(step['remainder']))
            self._move_to_well(sid, 'tuberack', step['well'], 'top', {'x': 0.0, 'y': 0.0, 'z': -below})
        elif t == 'aspirate':
            vol = float(step['volume'])
            if step['depth'] == 'tubeModel':
                below = tube_model.aspirate_depth(self._model(step['well']), self._source(step['well']), vol)
            else:
                below = float(step['depth']['belowTop'])
            at = {'x': 0.0, 'y': 0.0, 'z': -below}
            # The engine's own aspirate at the well location, exactly what the
            # protocol sends: the engine prepares the plunger itself (spec §14.2).
            params = {'pipetteId': pid(), 'labwareId': self.ids['tuberack'], 'wellName': step['well'],
                      'wellLocation': {'origin': 'top', 'offset': dict(at)},
                      'volume': vol, 'flowRate': float(step['flowRate'])}
            self.send(sid, 'aspirate', params, self._well_target('tuberack', step['well'], 'top', at))
            self.holding += vol
            self.set_var('ot2', sid, 'holding', self.holding)
            self.loaded = vol
            self.held_well = step['well']
        elif t == 'dispense':
            vol = float(step['volume'])
            self.send(sid, 'dispenseInPlace', {'pipetteId': pid(), 'volume': vol, 'flowRate': float(step['flowRate'])}, None)
            self.holding = max(0.0, self.holding - vol)
            self.set_var('ot2', sid, 'holding', self.holding)
            # The ledger: the .py's source_volume drops by every cart dispense (its depth model reads it).
            # 0.7.0: the tube it came from (`source`, else the one tube) drops; the variable is the total.
            src = step.get('source') or setup['tubeModel']['well']
            self.sources[src] = self.sources.get(src, 0.0) - vol
            self.source_volume -= vol
            self.set_var('ot2', sid, 'sourceVolume', self.source_volume)
        elif t == 'dispenseToWell':
            o = step['offset']
            params = {'pipetteId': pid(), 'labwareId': self.ids['tuberack'], 'wellName': step['well'],
                      'wellLocation': {'origin': step.get('origin', 'top'),
                                       'offset': {'x': float(o['x']), 'y': float(o['y']), 'z': float(o['z'])}},
                      'volume': float(step['volume']), 'flowRate': float(step['flowRate'])}
            self.send(sid, 'dispense', params, self._well_target('tuberack', step['well'], 'top', o))
            self.holding = max(0.0, self.holding - float(step['volume']))
            self.set_var('ot2', sid, 'holding', self.holding)
        elif t == 'blowOut':
            if self.holding <= EPS:
                # The .py's `if holding` (spec §14.5): nothing to blow out.
                self.note('ot2', sid, 'Blow Out Skipped: Tip Empty')
            else:
                well, origin, off = self._blowout_at(step)
                params = {'pipetteId': pid(), 'labwareId': self.ids['tuberack'], 'wellName': well,
                          'wellLocation': {'origin': origin, 'offset': off}, 'flowRate': float(step['flowRate'])}
                self.send(sid, 'blowout', params, self._well_target('tuberack', well, origin, off))
                self.holding = 0.0
                self.set_var('ot2', sid, 'holding', 0.0)
            # The ledger's holding is cleared by every blowOut step, sent or not.
            self.loaded = 0.0
        elif t == 'touchTip':
            v = float(step['vOffset'])
            params = {'pipetteId': pid(), 'labwareId': self.ids['tuberack'], 'wellName': step['well'],
                      'wellLocation': {'origin': 'top', 'offset': {'x': 0.0, 'y': 0.0, 'z': v}},
                      'radius': float(step.get('radius', 1.0)), 'speed': float(step.get('speed', 60.0))}
            self.send(sid, 'touchTip', params, self._well_target('tuberack', step['well'], 'top', {'x': 0, 'y': 0, 'z': v}))
        elif t == 'probeTip':
            self._probe(step)
        elif t == 'scanBarcode':
            self._scan(step)
        elif t == 'checkCart':
            self._check_cart(step)
        else:
            raise RunFailed('Unknown OT-2 Step %s' % t)

    # ── tubes (0.7.0) ────────────────────────────────────────────────────
    def _model(self, well):
        """The tube model of `well` (reagent: one per tube; wax: the one tube)."""
        m = self.models.get(well)
        if m is None:
            raise RunFailed('No Tube Model For %s' % well)
        return m

    def _source(self, well):
        return float(self.sources.get(well, 0.0))

    def _tube_well(self, well):
        """'held' (Safe Stop) = the tube the tip last drew from, else the first tube."""
        if well == prog.HELD_WELL:
            return self.held_well or self.program['setup']['tubeModel']['well']
        return well

    def _blowout_at(self, step):
        """(well, origin, offset) of a blowOut step: omitted origin / offset = the tube top (wax)."""
        o = step.get('offset') or {}
        off = {'x': float(o.get('x', 0.0)), 'y': float(o.get('y', 0.0)), 'z': float(o.get('z', 0.0))}
        return self._tube_well(step['well']), step.get('origin') or 'top', off

    # ── probe ────────────────────────────────────────────────────────────
    def _probe(self, step):
        sid = step['id']
        if step.get('enabled') and self.baseline is None:
            try:
                self.baseline = self.calibrator.baseline()
                self.note('ot2', sid, 'Offset calibration: x=%s, y=%s' % self.baseline)
            except Exception as e:
                self.note('ot2', sid, 'Could not read offset calibration (%s)' % e)
                self.control.hold('Calibrator Baseline Unreadable')
                self.baseline = (0.0, 0.0)
        ex = self

        class Ops(object):
            def lift(self):
                ex.lift(sid)

            def move(self, x, y, z, direct, speed):
                ex._move_to(sid, x, y, z, direct, speed)
                if stand_in is not None:
                    stand_in.at(x, y)

            def pause(self, reason):
                ex.flush('ot2', sid)
                if ex.pending_retry is None:
                    ex.control.hold(reason)
                else:
                    ex.control.checkpoint()
                if ex.pending_retry is not None:
                    ex._retry_pick(sid)  # 0.3.9 Try Again At: the probe then runs on the new tip

            def has_tip(self):
                return ex.has_tip

            def drop_tip(self):
                ex._drop_tip(sid)

            def pick_up_next(self):
                ex._pick_up(sid, 'next')

            def comment(self, text):
                ex.note('ot2', sid, text)

        stand_in = None
        if step.get('enabled') and self.assignment.get('skipTipCalError'):
            # 0.6.3 Skip Tip Calibration Error: the same moves, the switches stood in for at the last real calibration.
            last = robot_state.last_probe_adjust(self.last_state, self.program['setup']['pipette'].get('name'))
            hx, hy = stand_in_hits(self.baseline or (0.0, 0.0), last)
            cal = step['calibrator']
            stand_in = StandInSwitch(float(cal['x']), float(cal['y']), hx, hy, step.get('geometry'))
            self.adjust_stood_in = True
            self.note('ot2', sid, 'Skip Tip Calibration Error: Switches Stood In At %s' % (
                'Last Calibration x=%s, y=%s' % (last.get('x'), last.get('y')) if isinstance(last, dict) else 'Adjust Nearest 0 (No Earlier Calibration)'))
        ser = stand_in if stand_in is not None else (self.calibrator.ser if (self.calibrator is not None and step.get('enabled')) else None)
        self.flush('ot2', sid)
        self._sync_only = True
        try:
            adj = calibrate_tip(Ops(), ser, step, self.baseline or (0.0, 0.0))
        finally:
            self._sync_only = False
        self.adjust = {'x': float(adj['x']), 'y': float(adj['y'])}
        self.set_var('ot2', sid, 'adjust', self.adjust)
        self.tip_unverified = False
        if self.pending_retry is not None:
            self.note('ot2', sid, 'Grab Tip Not Needed: Tip Found')
            self.pending_retry = None
        self._after_probe(step)

    def _after_probe(self, step):
        """0.3.12: the first probe after a skipped home is compared with the last clean run's
        adjust. Off by more than PROBE_TOL_MM in x or y: the gantry may have lost its place, so
        full home (the tip is empty here) and run the probe step once more."""
        if not self.home_skipped or self._probe_rechecked or not step.get('enabled'):
            return
        self._probe_rechecked = True
        off = robot_state.probe_off_mm(self.adjust, self.last_state, self.program['setup']['pipette'].get('name'))
        if off is None or off <= robot_state.PROBE_TOL_MM:
            return
        sid = step['id']
        self.note('ot2', sid, 'Probe Off By %.1f mm: Homing And Probing Again' % off)
        self.flush('ot2', sid)
        self.send(sid, 'home', {}, self._lift_target())
        self.flush('ot2', sid)
        self._probe(step)

    # ── barcode and cart check ───────────────────────────────────────────
    def _scan(self, step):
        sid = step['id']
        cart = int(step['cart'])
        if step['source'] == 'arm-chute':
            code = self.arm.barcode_scan(step['timeoutMs'], step_id=sid)
        else:
            code = self.scanner.scan(step['timeoutMs'], 'step-run:%s:cart%d' % (self.run_id, cart)) if self.scanner else ''
        code = code or ''
        self.set_var('ot2', sid, 'cart.%d.barcode' % cart, code)
        self.emit('ot2', sid, 'cart', True, {'cart': cart, 'barcode': code})

    # ── Cart Check Pre-fetched: kept fresh on the heartbeat (0.3.1) ──────────
    def carts_hash(self):
        """The sha1 of the Pi's fillable-cart list, sent on the heartbeat; None when
        there is no list to keep fresh (Live or barcode-present-only runs)."""
        with self._snapshot_lock:
            snap = self.cart_snapshot
            if not snap or not snap.get('recordsCarts') or self._snapshot_eligible is None:
                return None
            return cart_check.list_hash(self._snapshot_eligible)

    def apply_cart_refresh(self, upd):
        """BIMS's heartbeat answer. A new list replaces the Pi's; with or without one,
        the list is fresh as of now. Returns True when it was applied."""
        if not isinstance(upd, dict) or upd.get('runId') != self.run_id:
            return False
        with self._snapshot_lock:
            snap = self.cart_snapshot
            if not snap or not snap.get('recordsCarts'):
                return False
            eligible = upd.get('eligible')
            if eligible is not None:
                if not isinstance(eligible, list) or not all(isinstance(b, str) for b in eligible):
                    return False
                if cart_check.list_hash(eligible) != upd.get('hash'):
                    return False
                before = self._snapshot_eligible or set()
                after = set(eligible)
                self.cart_snapshot = dict(snap, eligible=list(eligible), takenAt=upd.get('takenAt') or snap.get('takenAt'),
                                          complete=bool(upd.get('complete', snap.get('complete'))))
                self._snapshot_eligible = after
                self.note('ot2', None, 'Cart List Refreshed: %d Added, %d Removed' % (len(after - before), len(before - after)))
            elif upd.get('hash') != cart_check.list_hash(self._snapshot_eligible or set()):
                return False
            else:
                self.cart_snapshot = dict(snap, takenAt=upd.get('takenAt') or snap.get('takenAt'))
            self._snapshot_t0 = time.monotonic()
        return True

    def _check_cart(self, step):
        sid = step['id']
        cart = int(step['cart'])
        barcode = self.vars.get('cart.%d.barcode' % cart, '')
        prefetch = step.get('prefetch')
        if not isinstance(prefetch, dict):
            # Live (the default): exactly the call and the event of before.
            decision, reason = self._ask_bims_for_cart(step, sid, cart, barcode)
            self.set_var('ot2', sid, 'cart.%d.decision' % cart, decision)
            self.emit('ot2', sid, 'cart', True, {'cart': cart, 'barcode': barcode, 'decision': decision, 'reason': reason})
            return
        with self._snapshot_lock:
            snap = self.cart_snapshot
            eligible_set = self._snapshot_eligible
            age_s = round(time.monotonic() - self._snapshot_t0, 1)
        out = cart_check.decide(snap, barcode, age_s, prefetch.get('maxAgeS'), self._filled_barcodes, eligible_set)
        taken_at = snap.get('takenAt') if snap else None
        if 'fallback' in out:
            self.note('ot2', sid, 'Cart Check Live: %s' % {'no-snapshot': 'No Snapshot', 'stale': 'Snapshot Too Old',
                                                           'unknown-barcode': 'Barcode Not In Snapshot'}[out['fallback']])
            decision, reason = self._ask_bims_for_cart(step, sid, cart, barcode)
            basis = {'mode': 'live', 'why': out['fallback'], 'snapshotTakenAt': taken_at,
                     'snapshotAgeS': age_s if snap else None}
        else:
            decision, reason = out['decision'], out['reason']
            basis = {'mode': 'prefetched', 'rule': out['rule'], 'snapshotTakenAt': taken_at,
                     'snapshotAgeS': age_s if snap else None}
        if decision == 'fill' and barcode:
            self._filled_barcodes.add(barcode.strip())
        self.set_var('ot2', sid, 'cart.%d.decision' % cart, decision)
        self.emit('ot2', sid, 'cart', True, {'cart': cart, 'barcode': barcode, 'decision': decision, 'reason': reason,
                                             'basis': basis})

    def _ask_bims_for_cart(self, step, sid, cart, barcode):
        """The live check-cart call with the step's offline rule. Returns (decision, reason)."""
        while True:
            try:
                if self.bims is None:
                    raise LinkError('no BIMS client')
                ans = self.bims.check_cart(self.run_id, cart, barcode, float(step['timeoutMs']) / 1000.0)
                decision, reason = ans['decision'], ans.get('reason')
                break
            except Exception as e:
                if isinstance(e, BimsError) and e.status == 409:
                    # BIMS has this run as ended. Never decide on our own and move on:
                    # hold (no motion) until the Stop / Recover BIMS queued with the end arrives.
                    self.note('ot2', sid, 'Check Cart Refused: Run Ended In BIMS')
                    self.control.hold('Run Ended In BIMS')
                    continue
                self.note('ot2', sid, 'Check Cart Offline: %s' % e)
                if step['offline'] == 'skip':
                    decision, reason = 'skip', 'BIMS Offline'
                    break
                self.control.hold('BIMS Offline')
        return decision, reason

    # ── arm steps ────────────────────────────────────────────────────────
    def _arm_step(self, step):
        t = step['type']
        sid = step['id']
        if t == 'playArm':
            while True:
                try:
                    self.arm.precheck(step, step_id=sid)
                    break
                except ArmNotReady as e:
                    self.control.hold(str(e))
                except LinkError:
                    # Nothing has moved yet: wait for the link and the operator.
                    self.control.hold('Arm Link Lost')
            source = self.recording_paths.get(step['recording'])
            if not source:
                raise RunFailed('Recording Not Uploaded')
            # The robot's maintenance run must still be ours before the arm moves:
            # a robot force-reset (Recover) deletes it, and no new play may start then,
            # even when BIMS cannot reach this runner to say so.
            self._still_ours()
            self.control.checkpoint()
            self._claim_arm()
            t0 = time.monotonic()
            try:
                self.arm.replay_start(source, step_id=sid)
                waited = self.arm.wait_session_end(step.get('durationS') or 0, step_id=sid,
                                                   stop=lambda: self.control.stop_requested)
            finally:
                self._release_arm()
            self.emit('arm', sid, 'arm_call', True, {'method': 'GET', 'path': '/sessions/active', 'status': 200,
                                                       'ms': int((time.monotonic() - t0) * 1000), 'waitS': round(waited, 2)})
            if self.control.aborted:
                # Recover may have halted the play: no arrival verdict, the track just ends.
                raise RunStopped()
            while True:
                try:
                    misses = self.arm.arrival(step['endPose'], step['arrivalTolerance'], step_id=sid)
                    break
                except LinkError:
                    # The play has ended; only the read failed. A lost cable pauses
                    # the run (spec §7.4); Resume reads the servos again (never replays).
                    self.control.hold('Arm Link Lost')
            self._log_arrival(sid, step, misses)
            if misses:
                raise RunFailed('Arm Did Not Arrive')
        elif t == 'fire':
            self._still_ours()
            self._claim_arm()
            try:
                self.arm.pulse(step['pin'], step['ms'], step_id=sid)
            finally:
                self._release_arm()
        elif t == 'conveyor':
            self._still_ours()
            self._claim_arm()
            try:
                self.arm.conveyor(step['ms'], step_id=sid)
            finally:
                self._release_arm()

    # ── steps on either track ────────────────────────────────────────────
    def _signal_event(self, name):
        with self._vars:
            ev = self.signals.get(name)
            if ev is None:
                ev = self.signals[name] = threading.Event()
            return ev

    def _common_step(self, track, step):
        t = step['type']
        sid = step['id']
        if t == 'signal':
            self._signal_event(step['name']).set()
            self.emit(track, sid, 'signal', True, {'name': step['name']})
        elif t == 'waitFor':
            ev = self._signal_event(step['name'])
            limit = step.get('timeoutS')
            poll = float(self.config.get('wait_poll_s', 0.05))
            # Only running time counts against the limit: a pause has no time
            # limit (spec §7.3), so time spent paused never times a wait out.
            waited = 0.0
            last = time.monotonic()
            while not ev.wait(poll):
                if self.control.stop_requested:
                    raise RunStopped()
                now = time.monotonic()
                if self.control.state != 'paused':
                    waited += now - last
                last = now
                if limit is not None and waited > float(limit):
                    raise RunFailed('Wait Timed Out: %s' % step['name'])
        elif t == 'pausePoint':
            self.control.hold(step.get('message') or 'Pause Point')
        elif t == 'note':
            self.note(track, sid, step.get('text', ''))
        elif t == 'delay':
            self.control.sleep(float(step['seconds']) * float(self.config.get('delay_scale', 1.0)))
        elif t == 'cartOutcome':
            if step['outcome'] == 'filled':
                # The ledger: the .py's park_for(cart, source_volume, 0) after a fill.
                self.loaded = 0.0
            self.emit(track, sid, 'cart', True, {'cart': int(step['cart']), 'outcome': step['outcome']})
        else:
            raise RunFailed('Unknown Step %s' % t)

    # ── Safe Stop (§7.3) ─────────────────────────────────────────────────
    def _default_safe_stop(self):
        tm = self.program['setup']['tubeModel']
        last = None
        for s in prog.walk(self.program['tracks']['ot2']):
            if s['type'] == 'blowOut':
                last = s
        # 0.7.0: several tubes -> the one the tip drew from ('held'), blown out where the program blows out.
        well = prog.HELD_WELL if self.program['setup'].get('tubeModels') else tm['well']
        steps = [{'id': 'safe.lift1', 'type': 'lift', 'label': 'Lift'},
                 {'id': 'safe.tube', 'type': 'moveToWell', 'label': 'Tube Top', 'labware': 'tuberack', 'well': well,
                  'origin': 'top', 'offset': {'x': 0, 'y': 0, 'z': 0}}]
        if last is not None:
            bo = {'id': 'safe.blowout', 'type': 'blowOut', 'label': 'Blow Out', 'labware': 'tuberack',
                  'well': well, 'flowRate': last['flowRate'], 'draw': True}
            for k in ('origin', 'offset'):
                if last.get(k) is not None:
                    bo[k] = last[k]
            steps.append(bo)
        steps += [{'id': 'safe.lift2', 'type': 'lift', 'label': 'Lift'},
                  {'id': 'safe.drop', 'type': 'dropTip', 'label': 'Drop Tip'},
                  {'id': 'safe.home', 'type': 'home', 'label': 'Home'}]
        return steps

    def safe_stop(self):
        """lift -> tube top -> blow out if holding wax -> lift -> drop tip if on -> home,
        from the live state. Raises SafeStopFailed (the robot is left where it is)."""
        if not self.robot_run_id or 'pipette' not in self.ids:
            return
        try:
            self.flush('runner', None)
        except Exception as e:
            if not self.halted:
                raise SafeStopFailed(self._reason(e))
            # 0.6.1: queued commands the halt failed
        try:
            current = self.robot.current_maintenance_run()
        except Exception as e:
            raise SafeStopFailed('Robot Not Answering: %s' % e)
        if current != self.robot_run_id:
            self.robot_run_id = None
            raise SafeStopFailed('Robot Taken Over')
        steps = self.program.get('safeStop') or self._default_safe_stop()
        self._emit_run_state('stopping', 'Safe Stop')
        with self._live:
            self.arm_busy = False
        if self.halted:
            try:
                self._home_after_halt()
            except Exception as e:
                raise SafeStopFailed('Home After Halt: %s' % self._reason(e))
        for s in steps:
            t = s['type']
            sid = s['id']
            if self.control.aborted:
                # Recover: halt here, before the next move.
                self.note('runner', sid, 'Safe Stop Halted: Ended By Recover')
                return
            try:
                if t == 'lift':
                    self.lift(sid, None, track='runner')
                elif t == 'moveToWell':
                    well = self._tube_well(s['well']) if s['labware'] == 'tuberack' else s['well']
                    self._move_to_well(sid, s['labware'], well, s['origin'], s['offset'], s.get('speed'), track='runner')
                elif t == 'blowOut':
                    if self.holding > EPS and self.has_tip:
                        well, origin, off = self._blowout_at(s)
                        params = {'pipetteId': self._pid(), 'labwareId': self.ids['tuberack'], 'wellName': well,
                                  'wellLocation': {'origin': origin, 'offset': off}, 'flowRate': float(s['flowRate'])}
                        self.send(sid, 'blowout', params, None, track='runner')
                        self.holding = 0.0
                elif t == 'dropTip':
                    if self.has_tip:
                        self._drop_tip(sid, track='runner')
                elif t == 'home':
                    self.send(sid, 'home', {}, {'x': 0.0, 'y': 0.0, 'z': float('inf')}, track='runner')
                elif t == 'note':
                    self.note('runner', sid, s.get('text', ''))
            except Exception as e:
                raise SafeStopFailed(self._reason(e))
