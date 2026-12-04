"""The run journal (spec §7.4): every event is written first to
<JOURNAL_DIR>/journal-<runId>.jsonl (append-only, one RunnerEvent per line),
then uploaded to BIMS in batches of up to 200 with retry and backoff. What was
accepted is kept in journal-<runId>.state.json {uploadedThrough}. A journal
survives a reboot; pending uploads resume when the runner starts.
"""
import glob
import json
import os
import re
import threading
import time
from datetime import datetime, timezone

BATCH_MAX = 200
BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
TERMINAL_STATES = ('completed', 'stopped', 'failed')
_NAME_RE = re.compile(r'^journal-(.+)\.jsonl$')


def now_iso(clock=time.time):
    return datetime.fromtimestamp(clock(), timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def safe_run_id(run_id):
    return re.sub(r'[^A-Za-z0-9_.-]', '_', str(run_id))


class Journal(object):
    def __init__(self, directory, run_id, clock=time.time):
        self.dir = directory
        self.run_id = str(run_id)
        self._clock = clock
        self._lock = threading.Lock()
        os.makedirs(directory, exist_ok=True)
        base = 'journal-%s' % safe_run_id(run_id)
        self.path = os.path.join(directory, base + '.jsonl')
        self.state_path = os.path.join(directory, base + '.state.json')
        self.events = []
        self.uploaded = 0
        self._load()
        self._f = open(self.path, 'a')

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

    @property
    def next_seq(self):
        return (self.events[-1]['seq'] + 1) if self.events else 1

    def append(self, track, step_id, kind, ok=True, detail=None, error=None, duration_ms=None):
        with self._lock:
            ev = {'seq': self.next_seq, 'at': now_iso(self._clock), 'track': track, 'stepId': step_id,
                  'kind': kind, 'ok': bool(ok)}
            if duration_ms is not None:
                ev['durationMs'] = int(duration_ms)
            if error:
                ev['error'] = str(error)
            if detail is not None:
                ev['detail'] = detail
            self._f.write(json.dumps(ev, separators=(',', ':'), default=str) + '\n')
            self._f.flush()
            self.events.append(ev)
            return ev

    def sync(self):
        with self._lock:
            try:
                self._f.flush()
                os.fsync(self._f.fileno())
            except Exception:
                pass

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
            tmp = self.state_path + '.tmp'
            try:
                with open(tmp, 'w') as f:
                    json.dump({'runId': self.run_id, 'uploadedThrough': seq}, f)
                os.replace(tmp, self.state_path)
            except Exception:
                pass

    def last_state(self):
        with self._lock:
            for e in reversed(self.events):
                if e.get('kind') == 'run_state':
                    return (e.get('detail') or {}).get('state')
        return None

    def close(self):
        self.sync()
        with self._lock:
            try:
                self._f.close()
            except Exception:
                pass


def recover(directory, clock=time.time):
    """Journals left by an earlier start: a run that never reached a terminal
    state gets run_state failed "Runner Restarted"; every journal with
    events BIMS has not accepted is returned for the uploader."""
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
            j.append('runner', None, 'run_state', False, {'state': 'failed', 'reason': 'Runner Restarted'},
                     error='Runner Restarted')
            j.sync()
        if j.has_pending():
            out.append(j)
        else:
            j.close()
    return out


class Uploader(threading.Thread):
    """Uploads every journal it holds, oldest first; never blocks a track."""

    def __init__(self, bims, on_control=None, on_link=None, sleep=None, clock=time.monotonic):
        threading.Thread.__init__(self, name='journal-uploader', daemon=True)
        self.bims = bims
        self.on_control = on_control
        self.on_link = on_link
        self._clock = clock
        self._cond = threading.Condition()
        self._journals = []
        self._stop = False
        self._fails = 0
        self._retry_at = 0.0
        self.bims_up = None

    def add(self, journal):
        with self._cond:
            if journal not in self._journals:
                self._journals.append(journal)
            self._cond.notify_all()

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

    def upload_once(self):
        """One batch from the first journal with pending events. True when something was sent."""
        with self._cond:
            journals = list(self._journals)
        for j in journals:
            batch = j.pending(BATCH_MAX)
            if not batch:
                continue
            try:
                answer = self.bims.events(j.run_id, batch)
            except Exception:
                self._fails += 1
                self._retry_at = self._clock() + BACKOFF_S[min(self._fails - 1, len(BACKOFF_S) - 1)]
                self._set_link(False)
                return False
            self._fails = 0
            self._retry_at = 0.0
            self._set_link(True)
            j.mark_uploaded(batch[-1]['seq'])
            ctl = (answer or {}).get('control')
            if ctl and self.on_control:
                try:
                    self.on_control(j.run_id, ctl)
                except Exception:
                    pass
            return True
        return False

    def drained(self, journal):
        return not journal.has_pending()

    def flush(self, journal, timeout_s):
        deadline = self._clock() + timeout_s
        while journal.has_pending() and self._clock() < deadline:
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
                    j.close()
            self._journals = keep

    def run(self):
        while True:
            with self._cond:
                if self._stop:
                    return
                wait = max(0.0, self._retry_at - self._clock())
                if wait > 0 or not any(j.has_pending() for j in self._journals):
                    self._cond.wait(timeout=wait if wait > 0 else 1.0)
                    if self._stop:
                        return
                    if self._retry_at - self._clock() > 0:
                        continue
            sent = self.upload_once()
            if sent:
                self.forget_done()
