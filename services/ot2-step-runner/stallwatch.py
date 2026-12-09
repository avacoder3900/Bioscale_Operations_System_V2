"""Stall logging (0.3.10, 2026-12-08): so a pause like run 2TLNEYG9TCQsC18SOjrEi's 7 s
after Dispense X4 names its own cause next time.

  TimedLock      a Lock that times every wait and every hold. A wait or hold of WARN_S
                 or more is reported: who waited, who held it, doing what.
  expect()       marks a section that should be quick ("Record Robot Reply"). One that
                 runs past its limit is reported with where its thread was stuck.
  StallWatch     one thread, every TICK_S: anything stuck STALL_S or more gets its
                 thread's stack, the lock holder's stack, every thread's top frame and
                 the SD card / memory / load / power state captured mid-stall, written
                 to journalctl at once. Its own tick running late = the whole process froze.

A report goes to journalctl at once (log) and waits in a queue; the executor writes the
queue into the run journal as 'note' events (BIMS keeps their detail). Nothing here
touches the journal itself, so a stuck journal can never stop the reporting.
"""
import os
import sys
import threading
import time
import traceback
import weakref
from datetime import datetime, timezone

WARN_S = 0.5
STALL_S = 1.0
TICK_S = 0.25
FREEZE_S = 1.0
SLOW_NET_S = 3.0
MAX_PENDING = 50
STACK_FRAMES = 6

MMC_STAT = '/sys/block/mmcblk0/stat'
THROTTLED = '/sys/devices/platform/soc/soc:firmware/get_throttled'


def iso(t=None):
    t = time.time() if t is None else t
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _read(path):
    try:
        with open(path, 'r') as f:
            return f.read()
    except Exception:
        return None


def system_snapshot():
    """SD card, memory, load and power, as cheap file reads (no subprocess)."""
    out = {'at': iso()}
    s = _read(MMC_STAT)
    if s:
        f = s.split()
        if len(f) >= 10:
            out['sd'] = {'writes': int(f[4]), 'writeMs': int(f[7]), 'inFlight': int(f[8]), 'busyMs': int(f[9])}
    m = _read('/proc/meminfo')
    if m:
        mem = {}
        for line in m.splitlines():
            k, _, v = line.partition(':')
            if k in ('MemAvailable', 'Dirty', 'Writeback'):
                try:
                    mem[k[0].lower() + k[1:] + 'Kb'] = int(v.split()[0])
                except Exception:
                    pass
        out['mem'] = mem
    la = _read('/proc/loadavg')
    if la:
        out['load'] = la.split()[0]
    th = _read(THROTTLED)
    if th is not None:
        out['throttled'] = th.strip()
    return out


def stack_of(ident, frames=STACK_FRAMES):
    f = sys._current_frames().get(ident)
    if f is None:
        return []
    return ['%s:%d %s' % (os.path.basename(s.filename), s.lineno, s.name) for s in traceback.extract_stack(f)[-frames:]]


def where_everyone_is():
    """Every thread's name and innermost frame."""
    names = dict((t.ident, t.name) for t in threading.enumerate())
    out = {}
    for ident, f in sys._current_frames().items():
        out[names.get(ident, str(ident))] = '%s:%d %s' % (os.path.basename(f.f_code.co_filename), f.f_lineno, f.f_code.co_name)
    return out


def _thread_name(ident):
    for t in threading.enumerate():
        if t.ident == ident:
            return t.name
    return str(ident)


class StallWatch(object):
    def __init__(self, log=None, clock=time.monotonic):
        self._log = log or (lambda msg: None)
        self._clock = clock
        self._mu = threading.Lock()  # guards the tables only; never held across I/O or another lock
        self._locks = weakref.WeakSet()
        self._sections = {}
        self._pending = []
        self._next = 0
        self._stop = threading.Event()
        self._thread = None
        self.last_tick = None

    # ── setup ────────────────────────────────────────────────────────────
    def set_log(self, log):
        self._log = log

    def register(self, lock):
        with self._mu:
            self._locks.add(lock)

    def start(self):
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name='stall-watch', daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()

    def _loop(self):
        while not self._stop.wait(TICK_S):
            try:
                self.tick()
            except Exception as e:  # the watch never takes the runner down
                self._log('stall watch tick failed: %s' % e)

    # ── reports ──────────────────────────────────────────────────────────
    def report(self, kind, text, seconds, **extra):
        rep = {'type': kind, 'seconds': round(float(seconds), 2), 'thread': threading.current_thread().name, 'at': iso()}
        rep.update(extra)
        rep['text'] = 'Runner Stall: %s %.1f s' % (text, seconds)
        self._log('%s  %s' % (rep['text'], _short(rep)))
        with self._mu:
            self._pending.append(rep)
            del self._pending[:-MAX_PENDING]
        return rep

    def pending_count(self):
        return len(self._pending)

    def drain(self):
        with self._mu:
            out, self._pending = self._pending, []
        return out

    def slow(self, what, seconds, limit=SLOW_NET_S, **extra):
        """A timed call (a BIMS POST) that took limit or more."""
        if seconds >= limit:
            return self.report('slow_call', what, seconds, **extra)
        return None

    # ── quick sections ───────────────────────────────────────────────────
    def expect(self, label, limit_s=WARN_S):
        return _Section(self, label, limit_s)

    def _open(self, label, limit_s):
        with self._mu:
            self._next += 1
            key = self._next
            self._sections[key] = {'ident': threading.get_ident(), 'label': label, 'start': self._clock(),
                                   'limit': limit_s, 'capture': None}
        return key

    def _close(self, key):
        with self._mu:
            sec = self._sections.pop(key, None)
        if sec is None:
            return
        took = self._clock() - sec['start']
        if took >= sec['limit']:
            extra = {'label': sec['label'], 'limitS': sec['limit']}
            if sec['capture']:
                extra['mid'] = sec['capture']
                extra['end'] = system_snapshot()
            self.report('slow_section', sec['label'], took, **extra)

    # ── the watch ────────────────────────────────────────────────────────
    def tick(self):
        now = self._clock()
        if self.last_tick is not None and now - self.last_tick >= TICK_S + FREEZE_S:
            self.report('process_freeze', 'Whole Runner Frozen', now - self.last_tick - TICK_S, system=system_snapshot())
        self.last_tick = now
        with self._mu:
            locks = list(self._locks)
            sections = list(self._sections.values())
        for lk in locks:
            lk._watch_tick(now, self)
        for sec in sections:
            if sec['capture'] is None and now - sec['start'] >= max(STALL_S, sec['limit']):
                cap = {'stack': stack_of(sec['ident']), 'locks': self._held_locks(now),
                       'threads': where_everyone_is(), 'system': system_snapshot()}
                sec['capture'] = cap
                self._log('Runner Stall In Progress: %s %.1f s  %s' % (sec['label'], now - sec['start'], _short(cap)))

    def _held_locks(self, now):
        out = []
        with self._mu:
            locks = list(self._locks)
        for lk in locks:
            owner, op, since = lk.owner, lk.op, lk.since
            if owner is not None and since is not None:
                out.append({'lock': lk.name, 'heldBy': _thread_name(owner), 'op': op,
                            'heldS': round(now - since, 2), 'stack': stack_of(owner)})
        return out


class _Section(object):
    def __init__(self, watch, label, limit_s):
        self.watch, self.label, self.limit = watch, label, limit_s
        self.key = None

    def __enter__(self):
        self.key = self.watch._open(self.label, self.limit)
        return self

    def __exit__(self, *exc):
        self.watch._close(self.key)
        return False


class TimedLock(object):
    """A non-reentrant Lock, used as `with lock:`, that times waits and holds.
    The op is the calling function's name."""

    def __init__(self, name, watch=None, clock=time.monotonic):
        self._lock = threading.Lock()
        self.name = name
        self._clock = clock
        self._watch = watch or WATCH
        self.owner = None
        self.op = None
        self.since = None
        self._hold_capture = None
        self._waiters = {}        # ident -> [op, start, capture]
        self._last = None         # (thread name, op, held s) of the last release
        self._watch.register(self)

    def __enter__(self):
        op = sys._getframe(1).f_code.co_name
        ident = threading.get_ident()
        t0 = self._clock()
        entry = [op, t0, None]
        self._waiters[ident] = entry
        self._lock.acquire()
        waited = self._clock() - t0
        self._waiters.pop(ident, None)
        self.owner, self.op, self.since, self._hold_capture = ident, op, self._clock(), None
        if waited >= WARN_S:
            last = self._last
            extra = {'lock': self.name, 'op': op}
            if last:
                extra['heldBy'] = {'thread': last[0], 'op': last[1], 'heldS': round(last[2], 2)}
            if entry[2]:
                extra['mid'] = entry[2]
            self._watch.report('lock_wait', 'Waited For %s Lock In %s' % (self.name.title(), op), waited, **extra)
        return self

    def __exit__(self, *exc):
        held = self._clock() - (self.since or self._clock())
        name, op, cap = threading.current_thread().name, self.op, self._hold_capture
        self._last = (name, op, held)
        self.owner, self.op, self.since, self._hold_capture = None, None, None, None
        self._lock.release()
        if held >= WARN_S:
            extra = {'lock': self.name, 'op': op}
            if cap:
                extra['mid'] = cap
                extra['end'] = system_snapshot()
            self._watch.report('lock_hold', 'Held %s Lock In %s' % (self.name.title(), op), held, **extra)
        return False

    def _watch_tick(self, now, watch):
        """Called by the watch thread: capture a long hold or wait while it is still happening."""
        owner, since = self.owner, self.since
        if owner is not None and since is not None and now - since >= STALL_S and self._hold_capture is None:
            cap = {'stack': stack_of(owner), 'threads': where_everyone_is(), 'system': system_snapshot()}
            if owner == self.owner:
                self._hold_capture = cap
            watch._log('Runner Stall In Progress: %s Lock Held %.1f s By %s In %s  %s'
                       % (self.name.title(), now - since, _thread_name(owner), self.op, _short(cap)))
        for ident, entry in list(self._waiters.items()):
            if entry[2] is None and now - entry[1] >= STALL_S:
                cap = {'stack': stack_of(ident), 'system': system_snapshot()}
                if owner is not None:
                    cap['holder'] = {'thread': _thread_name(owner), 'op': self.op, 'stack': stack_of(owner)}
                entry[2] = cap
                watch._log('Runner Stall In Progress: %s Waiting %.1f s For %s Lock  %s'
                           % (_thread_name(ident), now - entry[1], self.name.title(), _short(cap)))


def _short(d):
    import json
    try:
        s = json.dumps(d, separators=(',', ':'), default=str)
    except Exception:
        s = str(d)
    return s[:3000]


WATCH = StallWatch()
