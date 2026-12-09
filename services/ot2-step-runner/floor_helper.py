"""The floor helper link (0.6.0, docs/prds/FLOOR-HELPER-CONTRACT.md).

The lab iMac runs a small helper (services/floor-helper) that the BIMS Run page
talks to over localhost, so Pause / Resume / Stop / Recover / Grab Tip keep
working when the internet is down. This side, on the OT-2 Pi:

  - posts the run summary to POST /runner/state on every change and every 5 s
    during a run, and once more at the end (1 s timeout, its own thread, the
    newest summary wins: nothing queues behind a slow post);
  - long-polls GET /runner/control?after=<localControlSeq> for the operator's
    local controls, alongside the BIMS control poller;
  - hands every local control to Executor.handle_control(ctl, source='local'),
    which applies it once (its own seq, never mixed with the BIMS one) and
    journals it so BIMS records it when the journal uploads.

The run never waits on the helper. Unset FLOOR_HELPER_URL / FLOOR_HELPER_KEY =
off. The helper going down / coming back is journalled once per change.
Python 3.7+, standard library only.
"""
import threading
import time
import urllib.parse

from http_util import LinkError, error_text, urllib_http

STATE_TIMEOUT_S = 1.0
# 0.6.1: the idle heartbeat's reachability check (the Mac off must not slow the heartbeat).
PING_TIMEOUT_S = 0.5
KEEPALIVE_S = 5.0
CONTROL_WAIT_MS = 20000
# An empty long-poll answer that comes back at once waits this long before the next.
CONTROL_MIN_INTERVAL_S = 0.5
CONTROL_BACKOFF_S = (1.0, 2.0, 5.0)
FINAL_JOIN_S = 2.0


class FloorHelperError(RuntimeError):
    pass


class FloorHelperClient(object):
    """The two runner routes of the helper, header x-floor-key."""

    def __init__(self, base_url, key, http=None):
        self.base = (base_url or '').rstrip('/')
        self.key = key or ''
        self._http = http or urllib_http

    def _req(self, method, path, body=None, timeout=STATE_TIMEOUT_S, query=None):
        url = self.base + path
        if query:
            url += '?' + urllib.parse.urlencode(query)
        return self._http(method, url, body, {'x-floor-key': self.key}, timeout)

    def post_state(self, summary, timeout=STATE_TIMEOUT_S):
        """The helper's answer {ok, control}; raises LinkError / FloorHelperError."""
        r = self._req('POST', '/runner/state', summary, timeout=timeout)
        if not r.ok:
            raise FloorHelperError(error_text(r, 'state answered %d' % r.status))
        return r.json if isinstance(r.json, dict) else {}

    def ping(self, timeout=PING_TIMEOUT_S):
        """0.6.1: True when the helper answers the runner route with this key (an empty control
        poll: no wait, no side effect). False on a refusal, a wrong key or no answer."""
        try:
            r = self._req('GET', '/runner/control', timeout=timeout, query={'runId': 'ping', 'after': 0, 'waitMs': 0})
        except Exception:
            return False
        return r.status in (200, 204)

    def control(self, run_id, after, wait_ms=None):
        """{seq, action, by, at} or None (204)."""
        wait_ms = CONTROL_WAIT_MS if wait_ms is None else wait_ms
        r = self._req('GET', '/runner/control', query={'runId': run_id, 'after': int(after), 'waitMs': int(wait_ms)},
                      timeout=wait_ms / 1000.0 + 5.0)
        if r.status == 204:
            return None
        if not r.ok or not isinstance(r.json, dict):
            raise FloorHelperError(error_text(r, 'control answered %d' % r.status))
        return r.json


def client_from_config(cfg, http=None, log=None):
    """A client when both FLOOR_HELPER_URL and FLOOR_HELPER_KEY are set, else None (feature off)."""
    url = (cfg.get('FLOOR_HELPER_URL') or '').strip()
    key = (cfg.get('FLOOR_HELPER_KEY') or '').strip()
    if not url:
        return None
    if not key:
        if log:
            log('FLOOR_HELPER_URL is set without FLOOR_HELPER_KEY: floor helper off')
        return None
    return FloorHelperClient(url, key, http=http)


class FloorLink(object):
    """One run's link to the helper: the state poster and the local control poller.

    summary():  the run summary to post (Executor.run_summary plus deviceId / version / at)
    on_control(ctl): apply a local control (Executor.handle_control(ctl, source='local'))
    local_seq():  the last local control seq applied (the long-poll's after)
    on_link(up):  the helper went down (False) or came back (True); journalled by the caller
    """

    def __init__(self, client, run_id, summary, on_control, local_seq, on_link=None, log=None,
                 keepalive_s=None, control_wait_ms=None):
        self.client = client
        self.run_id = run_id
        self._summary = summary
        self._on_control = on_control
        self._local_seq = local_seq
        self._on_link = on_link
        self._log = log or (lambda m: None)
        self.keepalive_s = KEEPALIVE_S if keepalive_s is None else keepalive_s
        self.control_wait_ms = CONTROL_WAIT_MS if control_wait_ms is None else control_wait_ms
        self._cond = threading.Condition()
        self._dirty = False
        self._final = False
        self._done = threading.Event()
        self._up = None
        self._up_lock = threading.Lock()
        self.posts = 0
        self._threads = []

    # ── up / down, once per change ───────────────────────────────────────
    @property
    def up(self):
        return self._up

    def _set_up(self, up):
        with self._up_lock:
            if self._up is up:
                return
            self._up = up
        cb = self._on_link
        if cb is not None:
            try:
                cb(up)
            except Exception:
                pass

    # ── the state poster ─────────────────────────────────────────────────
    def notify(self):
        """The summary changed: post it now (coalesced; never blocks the caller)."""
        with self._cond:
            self._dirty = True
            self._cond.notify_all()

    def _post(self):
        try:
            body = self._summary()
        except Exception as e:
            self._log('floor helper: summary failed: %s' % e)
            return
        try:
            res = self.client.post_state(body)
        except Exception:
            self._set_up(False)
            return
        self.posts += 1
        self._set_up(True)
        ctl = res.get('control') if isinstance(res, dict) else None
        if isinstance(ctl, dict) and (ctl.get('runId') in (None, self.run_id)):
            self._apply(ctl)

    def _poster(self):
        while True:
            with self._cond:
                deadline = time.monotonic() + self.keepalive_s
                while not self._dirty and not self._final:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        break
                    self._cond.wait(left)
                final = self._final
                self._dirty = False
            self._post()
            if final:
                return

    # ── the local control long-poll ──────────────────────────────────────
    def _apply(self, ctl):
        try:
            self._on_control(ctl)
        except Exception as e:
            self._log('floor helper: control failed: %s' % e)

    def _poller(self):
        backoff = 0
        while not self._done.is_set():
            t0 = time.monotonic()
            try:
                ctl = self.client.control(self.run_id, self._local_seq(), self.control_wait_ms)
            except Exception:
                self._set_up(False)
                steps = CONTROL_BACKOFF_S
                self._done.wait(steps[min(backoff, len(steps) - 1)])
                backoff += 1
                continue
            backoff = 0
            self._set_up(True)
            if self._done.is_set():
                return
            advanced = False
            if ctl:
                before = self._local_seq()
                self._apply(ctl)
                advanced = self._local_seq() > before
            if not advanced:
                # An empty answer, or one already applied: never a tight loop.
                left = CONTROL_MIN_INTERVAL_S - (time.monotonic() - t0)
                if left > 0:
                    self._done.wait(left)

    # ── lifecycle ────────────────────────────────────────────────────────
    def start(self):
        for name, target in (('floor-state', self._poster), ('floor-control', self._poller)):
            th = threading.Thread(target=target, name=name, daemon=True)
            th.start()
            self._threads.append(th)
        self.notify()
        return self

    def finish(self, join_s=None):
        """The run has ended: one last post of the terminal summary, then both threads stop.
        Waits at most join_s for that post (1 s timeout) and never for the long-poll."""
        self._done.set()
        with self._cond:
            self._final = True
            self._cond.notify_all()
        if self._threads:
            self._threads[0].join(FINAL_JOIN_S if join_s is None else join_s)


def stamp_summary(summary, device_id, version, clock=time.time):
    """The contract's state body: the run summary plus deviceId, version and at (epoch ms)."""
    out = dict(summary)
    out['deviceId'] = device_id
    out['version'] = version
    out['at'] = int(clock() * 1000)
    return out


__all__ = ['FloorHelperClient', 'FloorHelperError', 'FloorLink', 'client_from_config', 'stamp_summary', 'LinkError']
