"""The run journal (spec §7.4): every event is written first to
<JOURNAL_DIR>/journal-<runId>.jsonl (append-only, one RunnerEvent per line),
then uploaded to BIMS in batches of up to 200 with retry and backoff. What was
accepted is kept in journal-<runId>.state.json {uploadedThrough}. A journal
survives a reboot; pending uploads resume when the runner starts.

0.5.0: a run's journal is uploaded once the run has ended, not while it runs
(runner.py pauses the uploader for the run; what BIMS shows live rides the
heartbeat). Journals left from earlier runs upload whenever no run is active.

0.6.6: append() never touches the disk. It queues the line and returns; one
writer thread per journal writes, flushes and fsyncs, in seq order. On B07
2026-12-10 the SD card froze 13 s mid-run and the OT-2 track sat 6.3 s inside
append's flush; now only the writer waits. run_state events (start, pause,
stop, end: never mid-move) still return only once they are on disk, as before.
"""
import glob
import json
import os
import re
import threading
import time
from datetime import datetime, timezone

from stallwatch import WATCH, TimedLock

BATCH_MAX = 200
BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
TERMINAL_STATES = ('completed', 'stopped', 'failed')
_NAME_RE = re.compile(r'^journal-(.+)\.jsonl$')
# BIMS answers that will never change for this journal (run deleted, another
# device's run, a malformed batch): the journal is parked, never retried.
PERMANENT_STATUSES = (400, 403, 404, 410, 422)
REJECTED_SUFFIX = '.rejected'
# A terminal, fully uploaded journal is deleted this long after its last write.
KEEP_DONE_S = 14 * 86400.0


def now_iso(clock=time.time):
    return datetime.fromtimestamp(clock(), timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def safe_run_id(run_id):
    return re.sub(r'[^A-Za-z0-9_.-]', '_', str(run_id))


class Journal(object):
    def __init__(self, directory, run_id, clock=time.time):
        self.dir = directory
        self.run_id = str(run_id)
        self._clock = clock
        # Timed (0.3.10): a slow wait or hold is reported with who held it and where.
        self._lock = TimedLock('journal')
        # 0.3.11: disk waits never hold the journal lock, so a slow SD card can stall
        # only the thread doing the write, never a track recording an event.
        #   _state_lock  the upload-progress file (mark_uploaded's write + rename)
        #   _sync_lock   fsync and close (an fsync never races a close)
        self._state_lock = TimedLock('journal-state')
        self._sync_lock = TimedLock('journal-sync')
        self._closed = False
        os.makedirs(directory, exist_ok=True)
        base = 'journal-%s' % safe_run_id(run_id)
        self.path = os.path.join(directory, base + '.jsonl')
        self.state_path = os.path.join(directory, base + '.state.json')
        self.events = []
        self.uploaded = 0
        self._load()
        # After a power cut the file can lack lines BIMS already accepted (the
        # state file says so): a new event must never reuse an accepted seq.
        last = self.events[-1]['seq'] if self.events else 0
        self._next = max(last, self.uploaded) + 1
        self._state_written = self.uploaded
        torn = self._ends_torn()
        self._f = open(self.path, 'a')
        if torn:
            # The last line was cut mid-write: start the next event on its own line.
            self._f.write('\n')
            self._f.flush()
        # 0.6.6 background writer: (seq, line, durable) in seq order; '' with durable = a sync request.
        self._queue = []
        self._qcond = threading.Condition()
        self._written = self._next - 1   # seq on disk (flushed) through
        self._durable = self._next - 1   # seq fsynced through
        self._stopping = False
        self._writer = threading.Thread(target=self._write_loop, name='journal-writer', daemon=True)
        self._writer.start()

    def _load(self):
        if os.path.exists(self.path):
            with open(self.path, 'r') as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue  # a line torn by a power cut
                    if isinstance(ev, dict) and isinstance(ev.get('seq'), int):
                        self.events.append(ev)
        try:
            with open(self.state_path, 'r') as f:
                self.uploaded = int(json.load(f).get('uploadedThrough') or 0)
        except Exception:
            self.uploaded = 0

    def _ends_torn(self):
        try:
            with open(self.path, 'rb') as f:
                f.seek(0, os.SEEK_END)
                if f.tell() == 0:
                    return False
                f.seek(-1, os.SEEK_END)
                return f.read(1) != b'\n'
        except (IOError, OSError):
            return False

    @property
    def next_seq(self):
        return self._next

    def append(self, track, step_id, kind, ok=True, detail=None, error=None, duration_ms=None):
        with self._lock:
            ev = {'seq': self._next, 'at': now_iso(self._clock), 'track': track, 'stepId': step_id,
                  'kind': kind, 'ok': bool(ok)}
            if duration_ms is not None:
                ev['durationMs'] = int(duration_ms)
            if error:
                ev['error'] = str(error)
            if detail is not None:
                ev['detail'] = detail
            if self._closed:
                raise ValueError('journal %s is closed' % self.run_id)
            line = json.dumps(ev, separators=(',', ':'), default=str) + '\n'
            self._next += 1
            self.events.append(ev)
            # Queued under the journal lock, so the writer sees events in seq order.
            self._enqueue(ev['seq'], line, kind == 'run_state')
        if kind == 'run_state':
            # Durable before this call returns, as before; other threads keep the journal meanwhile.
            self._wait_durable(ev['seq'])
        return ev

    def _enqueue(self, seq, line, durable):
        with self._qcond:
            self._queue.append((seq, line, durable))
            self._qcond.notify_all()

    def _write_loop(self):
        while True:
            with self._qcond:
                while not self._queue and not self._stopping:
                    self._qcond.wait()
                if not self._queue:
                    return
                batch, self._queue = self._queue, []
            data = ''.join(line for (_, line, _) in batch)
            durable = any(d for (_, _, d) in batch)
            t0 = time.monotonic()
            try:
                if data:
                    self._f.write(data)
                    self._f.flush()
                if durable:
                    with self._sync_lock:
                        os.fsync(self._f.fileno())
            except Exception:
                pass
            WATCH.slow('Journal Write', time.monotonic() - t0, events=len(batch))
            with self._qcond:
                self._written = batch[-1][0]
                if durable:
                    self._durable = batch[-1][0]
                self._qcond.notify_all()

    def _wait_durable(self, seq):
        with self._qcond:
            while self._durable < seq and self._writer.is_alive():
                self._qcond.wait(timeout=1.0)

    def sync(self):
        """Everything appended so far is written and fsynced when this returns."""
        with self._lock:
            if self._closed:
                return
            seq = self._next - 1
            self._enqueue(seq, '', True)
        self._wait_durable(seq)

    def pending(self, limit=BATCH_MAX):
        with self._lock:
            return [e for e in self.events if e['seq'] > self.uploaded][:limit]

    def has_pending(self):
        with self._lock:
            return bool(self.events) and self.events[-1]['seq'] > self.uploaded

    def mark_uploaded(self, seq):
        with self._lock:
            if seq <= self.uploaded:
                return
            self.uploaded = seq
        self._write_state()

    def _write_state(self):
        """The upload-progress file, outside the journal lock (0.3.11): on 2026-12-08 a 7 s SD
        stall here, under the journal lock, held a dispense's reply for 7 s."""
        with self._state_lock:
            with self._lock:
                latest = self.uploaded
            if latest == self._state_written:
                return
            tmp = self.state_path + '.tmp'
            try:
                with open(tmp, 'w') as f:
                    json.dump({'runId': self.run_id, 'uploadedThrough': latest}, f)
                os.replace(tmp, self.state_path)
                self._state_written = latest
            except Exception:
                pass

    def last_state(self):
        with self._lock:
            for e in reversed(self.events):
                if e.get('kind') == 'run_state':
                    return (e.get('detail') or {}).get('state')
        return None

    def robot_run_id(self):
        """The robot maintenance run this journal's run created and never deleted, or None."""
        with self._lock:
            for e in reversed(self.events):
                d = e.get('detail') if isinstance(e.get('detail'), dict) else {}
                if 'robotRunId' in d:
                    return d.get('robotRunId') or None
        return None

    def park(self):
        """BIMS refused this journal for good: rename it so no start retries it."""
        self.close()
        try:
            os.replace(self.path, self.path + REJECTED_SUFFIX)
        except Exception:
            pass

    def close(self):
        self.sync()
        with self._lock:
            if self._closed:
                return
            self._closed = True
        with self._qcond:
            self._stopping = True
            self._qcond.notify_all()
        self._writer.join(timeout=60.0)
        with self._sync_lock:
            try:
                self._f.close()
            except Exception:
                pass


def has_journal(directory, run_id):
    """True when this runner already wrote a journal for the run (it ran it, or began to)."""
    path = os.path.join(directory, 'journal-%s.jsonl' % safe_run_id(run_id))
    try:
        return os.path.getsize(path) > 0
    except OSError:
        return False


def recover(directory, clock=time.time, robot=None, log=None, keep_done_s=KEEP_DONE_S):
    """Journals left by an earlier start: a run that never reached a terminal
    state gets run_state failed "Runner Restarted" (and its maintenance run,
    when still on the robot, is deleted: nothing moves after a restart);
    every journal with events BIMS has not accepted is returned for the
    uploader. Terminal, fully uploaded journals older than keep_done_s are deleted."""
    log = log or (lambda msg: None)
    out = []
    for path in sorted(glob.glob(os.path.join(directory, 'journal-*.jsonl'))):
        with open(path, 'r') as f:
            first = None
            for line in f:
                line = line.strip()
                if line:
                    try:
                        first = json.loads(line)
                    except Exception:
                        first = None
                    break
        m = _NAME_RE.match(os.path.basename(path))
        run_id = (first or {}).get('detail', {}).get('runId') if isinstance(first, dict) and isinstance(first.get('detail'), dict) else None
        run_id = run_id or (m.group(1) if m else None)
        if not run_id:
            continue
        j = Journal(directory, run_id, clock)
        if j.events and j.last_state() not in TERMINAL_STATES:
            rid = j.robot_run_id()
            if rid and robot is not None:
                try:
                    if robot.current_maintenance_run() == rid:
                        robot.delete_maintenance_run(rid)
                        j.append('runner', None, 'note', True, {'text': 'Maintenance Run Deleted After Restart',
                                                                 'robotRunId': None})
                except Exception as e:
                    j.append('runner', None, 'note', False, {'text': 'Maintenance Run Not Deleted: %s' % e})
            j.append('runner', None, 'run_state', False, {'state': 'failed', 'reason': 'Runner Restarted'},
                     error='Runner Restarted')
            j.sync()
        if j.has_pending():
            out.append(j)
            continue
        j.close()
        try:
            if j.last_state() in TERMINAL_STATES and clock() - os.path.getmtime(j.path) > keep_done_s:
                os.remove(j.path)
                if os.path.exists(j.state_path):
                    os.remove(j.state_path)
                log('journal %s pruned' % j.path)
        except OSError:
            pass
    return out


class Uploader(threading.Thread):
    """Uploads every journal it holds, the live run's first; never blocks a
    track. Each journal has its own backoff, so one BIMS keeps refusing never
    holds back the others; a journal BIMS refuses for good is parked."""

    def __init__(self, bims, on_control=None, on_link=None, sleep=None, clock=time.monotonic, log=None):
        threading.Thread.__init__(self, name='journal-uploader', daemon=True)
        self.bims = bims
        self.on_control = on_control
        self.on_link = on_link
        self._clock = clock
        self._log = log or (lambda msg: None)
        self._cond = threading.Condition()
        self._journals = []
        self._backoff = {}   # id(journal) -> (fails, retry_at)
        self._stop = False
        self._fails = 0
        self._retry_at = 0.0
        self.bims_up = None
        self.parked = []
        self._paused = False
        self.abort = None
        self.abort_grace_s = 0.0

    def add(self, journal, first=False):
        """first: the live run's journal, uploaded before any left from earlier."""
        with self._cond:
            if journal in self._journals:
                self._journals.remove(journal)
            if first:
                self._journals.insert(0, journal)
            else:
                self._journals.append(journal)
            self._cond.notify_all()

    def pause(self):
        """0.5.0: no uploads while a run is active; its journal goes at the end."""
        with self._cond:
            self._paused = True

    def resume(self):
        with self._cond:
            self._paused = False
            self._cond.notify_all()

    @property
    def paused(self):
        return self._paused

    def poke(self):
        with self._cond:
            self._cond.notify_all()

    def stop(self):
        with self._cond:
            self._stop = True
            self._cond.notify_all()

    def _set_link(self, up):
        if self.bims_up is not up:
            self.bims_up = up
            if self.on_link:
                try:
                    self.on_link(up)
                except Exception:
                    pass

    def _next_retry(self):
        """The soonest time a backed-off journal may be tried again (0 when none waits)."""
        waits = [at for (_, at) in self._backoff.values() if at > 0]
        return min(waits) if waits else 0.0

    def _drop(self, journal):
        with self._cond:
            if journal in self._journals:
                self._journals.remove(journal)
            self._backoff.pop(id(journal), None)

    def upload_once(self, respect_backoff=False):
        """One batch from each journal with pending events, in order; a failed
        journal never stops the ones after it. respect_backoff (the thread's
        loop): skip journals still backing off. True when something was sent."""
        with self._cond:
            journals = list(self._journals)
        sent = False
        now = self._clock()
        for j in journals:
            fails, retry_at = self._backoff.get(id(j), (0, 0.0))
            if respect_backoff and retry_at > now:
                continue
            batch = j.pending(BATCH_MAX)
            if not batch:
                continue
            t_post = time.monotonic()
            try:
                answer = self.bims.events(j.run_id, batch)
            except Exception as e:
                WATCH.slow('Upload Events To BIMS Failed', time.monotonic() - t_post, events=len(batch), error=str(e)[:200])
                status = getattr(e, 'status', None)
                if status in PERMANENT_STATUSES:
                    self._log('journal %s refused by BIMS (%s: %s): parked' % (j.path, status, e))
                    self._drop(j)
                    j.park()
                    self.parked.append(j.run_id)
                    self._set_link(True)
                    continue
                fails += 1
                self._backoff[id(j)] = (fails, now + BACKOFF_S[min(fails - 1, len(BACKOFF_S) - 1)])
                self._set_link(False)
                continue
            WATCH.slow('Upload Events To BIMS', time.monotonic() - t_post, events=len(batch))
            self._backoff.pop(id(j), None)
            self._set_link(True)
            j.mark_uploaded(batch[-1]['seq'])
            sent = True
            ctl = (answer or {}).get('control')
            if ctl and self.on_control:
                try:
                    self.on_control(j.run_id, ctl)
                except Exception:
                    pass
        self._retry_at = self._next_retry()
        self._fails = max([f for (f, _) in self._backoff.values()] or [0])
        return sent

    def pending_run_ids(self):
        """Runs whose journal still holds events BIMS has not accepted."""
        with self._cond:
            return [j.run_id for j in self._journals if j.has_pending()]

    def drained(self, journal):
        return not journal.has_pending()

    def flush(self, journal, timeout_s):
        """Wait for the uploader thread to send all of `journal` (it retries with its backoff).
        True when BIMS has all of it; False at the timeout or at stop(). Once `abort` (an
        Event the runner sets at shutdown) is set, it waits at most abort_grace_s more."""
        deadline = self._clock() + timeout_s
        cut = False
        while journal.has_pending() and self._clock() < deadline and not self._stop:
            if not cut and self.abort is not None and self.abort.is_set():
                cut = True
                deadline = min(deadline, self._clock() + self.abort_grace_s)
                continue
            self.poke()
            time.sleep(0.05)
        return not journal.has_pending()

    def forget_done(self):
        with self._cond:
            keep = []
            for j in self._journals:
                if j.has_pending() or j.last_state() not in TERMINAL_STATES:
                    keep.append(j)
                else:
                    self._backoff.pop(id(j), None)
                    j.close()
            self._journals = keep

    def _ready(self):
        """Seconds until some journal may be uploaded: 0 = now, None = nothing pending (or paused)."""
        if self._paused:
            return None
        now = self._clock()
        best = None
        for j in self._journals:
            if not j.has_pending():
                continue
            at = self._backoff.get(id(j), (0, 0.0))[1]
            wait = max(0.0, at - now)
            best = wait if best is None else min(best, wait)
        return best

    def run(self):
        while True:
            with self._cond:
                if self._stop:
                    return
                wait = self._ready()
                if wait is None or wait > 0:
                    self._cond.wait(timeout=wait if wait else 1.0)
                    if self._stop:
                        return
                    wait = self._ready()
                    if wait is None or wait > 0:
                        continue
            sent = self.upload_once(respect_backoff=True)
            if sent:
                self.forget_done()
