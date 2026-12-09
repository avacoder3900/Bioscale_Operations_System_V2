"""Arm Pi client over the USB cable (spec §7.2): header x-api-key.

Every call is reported through `on_call(method, path, body, status, ms, track_hint)`
so the executor can journal it as an arm_call event. The watchdog uses its
own ArmClient (report=False) so its 1 s polls never reach the journal.
"""
import time

from http_util import LinkError, error_text, urllib_http

PLAY_POLL_S = 0.1          # loop_driver.py PLAY_POLL_S
PLAY_APPEAR_S = 2.0        # loop_driver.py: a play that never shows up as active ends after 2 s
PLAY_GRACE_S = 20.0        # loop_driver.py PLAY_GRACE_S
MAX_SERVO_TEMP_C = 70
TRIGGERED_BY = {'_id': 'step-runner', 'username': 'Step Runner'}


class ArmError(RuntimeError):
    """An arm failure that ends the run (short Title Case reason first)."""


class ArmNotReady(RuntimeError):
    """A pre-check the operator can fix (torque, heat, replay_fire): pause, then re-check."""


class ArmClient(object):
    def __init__(self, base_url, api_key, http=None, on_call=None, sleep=None, clock=None):
        self.base = base_url.rstrip('/')
        self.key = api_key or ''
        self._http = http or urllib_http
        self.on_call = on_call
        self._sleep = sleep or time.sleep
        self._clock = clock or time.monotonic

    def call(self, method, path, body=None, timeout=5.0, step_id=None):
        t0 = time.monotonic()
        status = None
        try:
            r = self._http(method, self.base + path, body, {'x-api-key': self.key}, timeout)
            status = r.status
            return r
        finally:
            if self.on_call:
                self.on_call(method, path, body, status, int((time.monotonic() - t0) * 1000), step_id)

    # ── reads ────────────────────────────────────────────────────────────
    def sessions_active(self, timeout=2.0, step_id=None):
        """The active session dict or None. Raises LinkError when the Pi does not answer."""
        r = self.call('GET', '/sessions/active', timeout=timeout, step_id=step_id)
        if not r.ok:
            raise LinkError('sessions/active answered %d' % r.status)
        return (r.json or {}).get('active')

    def hold(self, step_id=None):
        """Torque on WITHOUT a jump (0.3.3): the Pi's /servos/hold writes goal = present on every
        servo, then enables torque, so the arm stays where it is. A Pi without the route (404)
        raises ArmError: a plain torque-on would drive every servo to its last goal."""
        r = self.call('POST', '/servos/hold', timeout=8.0, step_id=step_id)
        if not r.ok:
            raise ArmError('Arm Torque Hold Failed (HTTP %s)' % r.status)
        return r.json

    def servos(self, step_id=None):
        r = self.call('GET', '/servos', timeout=5.0, step_id=step_id)
        if not r.ok or not isinstance(r.json, list):
            raise ArmError('Arm Servos Unreadable')
        return r.json

    def gpio_status(self, step_id=None):
        r = self.call('GET', '/gpio/status', timeout=5.0, step_id=step_id)
        if not r.ok or not isinstance(r.json, dict):
            raise ArmError('Arm GPIO Unreadable')
        return r.json

    def link(self):
        """GET /ot2/link (its clock block), or None when the route is missing."""
        try:
            r = self.call('GET', '/ot2/link', timeout=2.0)
        except LinkError:
            return None
        return r.json if r.ok and isinstance(r.json, dict) else None

    def system_storage(self):
        """0.5.0 pre-run storage check: GET /system/storage -> {'free_bytes', 'held_bytes'}.
        None when the Pi lacks the route (404: not updated yet). Raises LinkError when the
        Pi does not answer and ArmError for any other refusal."""
        r = self.call('GET', '/system/storage', timeout=5.0)
        if r.status == 404:
            return None
        if not r.ok or not isinstance(r.json, dict):
            raise ArmError('Arm Storage Unreadable (HTTP %s)' % r.status)
        return r.json

    def step_run(self, run_id, active, ttl_s):
        """stepactive.Keeper: tell the Pi a step run is (or no longer is) active, so its
        command streamer stops reading the robot's run list. A Pi without the route
        answers 404; the caller ignores that."""
        r = self.call('POST', '/ot2/step-run', {'run_id': run_id, 'active': bool(active), 'ttl_s': ttl_s}, timeout=2.0)
        if not r.ok:
            raise ArmError('Step Run Signal Refused (HTTP %s)' % r.status)
        return r.json

    # ── recordings ───────────────────────────────────────────────────────
    def restore_recording(self, name, jsonl, meta):
        r = self.call('POST', '/recordings/restore', {'name': name, 'jsonl': jsonl, 'meta': meta, 'replace': True},
                      timeout=30.0)
        if not r.ok:
            raise ArmError('Recording Upload Failed: %s' % error_text(r, str(r.status)))
        path = (r.json or {}).get('path')
        if not path:
            raise ArmError('Recording Upload Failed: no path')
        return path

    # ── a play ───────────────────────────────────────────────────────────
    def precheck(self, step, step_id=None):
        """Torque on and temperatures under 70 C; replay_fire on when the play fires."""
        servos = self.servos(step_id)
        off = [s.get('id') for s in servos if not s.get('torque')]
        if off:
            # 0.3.3: torque on in place, then read again.
            try:
                self.hold(step_id)
                servos = self.servos(step_id)
            except ArmError:
                raise ArmNotReady('Arm Torque Off')
            if [s.get('id') for s in servos if not s.get('torque')]:
                raise ArmNotReady('Arm Torque Off')
        hot = [s.get('id') for s in servos if float(s.get('temperature') or 0) >= MAX_SERVO_TEMP_C]
        if hot:
            raise ArmNotReady('Arm Too Hot')
        if step.get('hasFires'):
            if not self.gpio_status(step_id).get('replay_fire'):
                raise ArmNotReady('Arm Replay Fire Off')

    def replay_start(self, source, step_id=None):
        body = {'source': source, 'loops': 1, 'triggered_by': dict(TRIGGERED_BY),
                'enforce_preflight': True, 'preflight_tolerance_steps': 50}
        r = self.call('POST', '/replay/start', body, timeout=10.0, step_id=step_id)
        if r.status == 409:
            # 409 is either the enforced preflight (detail.preflight_failed) or
            # another session already playing on the Pi.
            detail = (r.json or {}).get('detail') if isinstance(r.json, dict) else None
            if isinstance(detail, dict) and detail.get('preflight_failed'):
                raise ArmError('Arm Not At Start Pose')
            raise ArmError('Arm Busy: %s' % error_text(r, '409'))
        if not r.ok:
            raise ArmError('Arm Play Refused: %s' % error_text(r, str(r.status)))
        return r.json or {}

    def wait_session_end(self, duration_s, step_id=None, stop=None):
        """loop_driver.play's wait: poll /sessions/active every 100 ms until it
        reads null; a play never seen active ends after 2 s. A failed poll
        counts as still playing, and the time the link is down does not count
        against the grace: a lost link pauses the run (the watchdog), it never
        fails it. Past duration + 20 s grace of answered polls the run fails.
        stop(): True once the run is stopping; while the link is down that
        ends the wait (ArmError 'Arm Link Lost')."""
        limit = float(duration_s or 0) + PLAY_GRACE_S
        t0 = self._clock()
        last = t0
        counted = 0.0
        seen = False
        while True:
            try:
                on = bool(self.sessions_active(timeout=2.0, step_id=step_id))
                link_up = True
            except LinkError:
                on = True
                link_up = False
            now = self._clock()
            if link_up:
                counted += now - last
            last = now
            seen = seen or (on and link_up)
            if not on and (seen or counted > PLAY_APPEAR_S):
                return now - t0
            if not link_up and stop is not None and stop():
                raise ArmError('Arm Link Lost')
            if counted > limit:
                raise ArmError('Arm Play Did Not End')
            self._sleep(PLAY_POLL_S)

    def arrival(self, end_pose, tolerance, step_id=None):
        """Servos 1-5 within tolerance of endPose. Returns the misses {id: delta}.

        0.3.2: the whole read is kept on self.last_arrival (positions, target, delta per
        servo, tolerance) so the executor can log the margin of every arrival, pass or miss.
        """
        self.last_arrival = None
        servos = self.servos(step_id)
        pos = {int(s.get('id')): s.get('position') for s in servos if s.get('id') is not None}
        misses = {}
        rows = []
        for sid in range(1, 6):
            want = end_pose[sid - 1]
            have = pos.get(sid)
            delta = None if have is None else float(have) - float(want)
            miss = have is None or abs(delta) > float(tolerance)
            if miss:
                misses[sid] = delta
            rows.append({'servo': sid, 'target': want, 'position': have, 'delta': delta, 'miss': miss})
        self.last_arrival = {'servos': rows, 'tolerance': tolerance}
        return misses

    def at_pose(self, pose, tolerance=50, step_id=None):
        """Preflight: every servo the pose names within tolerance. Returns (torque_ok, misses)."""
        servos = self.servos(step_id)
        by = {int(s.get('id')): s for s in servos if s.get('id') is not None}
        torque_ok = all(bool(s.get('torque')) for s in servos) and bool(servos)
        misses = {}
        for i, want in enumerate(pose):
            s = by.get(i + 1)
            if s is None or abs(float(s.get('position') or 0) - float(want)) > tolerance:
                misses[i + 1] = None if s is None else float(s.get('position') or 0) - float(want)
        return torque_ok, misses

    # ── other arm steps ──────────────────────────────────────────────────
    def pulse(self, pin, ms, step_id=None):
        r = self.call('POST', '/gpio/pulse', {'pin': int(pin), 'ms': int(ms)}, timeout=ms / 1000.0 + 10.0, step_id=step_id)
        if not r.ok:
            raise ArmError('Trapdoor Fire Failed: %s' % error_text(r, str(r.status)))
        return r.json or {}

    def conveyor(self, ms, step_id=None, poll_s=0.1):
        r = self.call('POST', '/conveyor/pulse', {'ms': int(ms)}, timeout=10.0, step_id=step_id)
        if not r.ok:
            raise ArmError('Conveyor Failed: %s' % error_text(r, str(r.status)))
        limit = self._clock() + ms / 1000.0 + 15.0
        while True:
            s = self.call('GET', '/conveyor/status', timeout=5.0, step_id=step_id)
            if s.ok and isinstance(s.json, dict) and not s.json.get('running'):
                return
            if self._clock() > limit:
                raise ArmError('Conveyor Did Not Stop')
            self._sleep(poll_s)

    def barcode_scan(self, timeout_ms, step_id=None):
        """The arm chute scanner. '' when nothing was read (or the scanner was busy)."""
        try:
            r = self.call('POST', '/barcode/scan', {'timeout_ms': int(timeout_ms)}, timeout=timeout_ms / 1000.0 + 10.0,
                          step_id=step_id)
        except LinkError:
            return ''
        if not r.ok or not isinstance(r.json, dict):
            return ''
        return str(r.json.get('code') or '') if r.json.get('ok') else ''
