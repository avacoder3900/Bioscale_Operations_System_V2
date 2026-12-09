"""The "step run active" signal (0.3.12 candidate; RUNNER_VERSION unchanged).

While a Step Program run is active, two pollers on the shared robot would
otherwise keep downloading the robot server's full run list (GET /runs,
~94 KB on B07): the ot2-bridge heartbeat (every 10 s) and the arm Pi's
command streamer (every 3 s). Neither has anything to do during a step run:
a step run holds a maintenance run, and the robot server cannot run a
protocol run at the same time.

So while a run is active this module keeps two short-lived signals fresh:

  1. A marker file on the OT-2's tmpfs (/run/ot2-step-run-active), rewritten
     every REFRESH_S. The bridge (same machine) reads its mtime: active only
     while it is younger than FRESH_S, so a runner that crashes without
     deleting it silences nothing for longer than FRESH_S. /run is tmpfs, so a
     reboot clears it too. Since 0.4.2 the bridge also pauses its scanner
     trigger poll (POST /api/agent/scanner/triggers every 0.5 s) while it is
     fresh, and the marker carries {runId, pid, at, until}: until = at + the
     keeper's ttl, a second stop the bridge honours on top of the mtime rule.
  2. POST /ot2/step-run {active, run_id, ttl_s} to the arm Pi, every
     REFRESH_S. The Pi forgets it after ttl_s; the run's end sends
     active=false so it clears at once. A Pi without the route answers 404,
     which is ignored (it simply keeps polling, as today).

Both are best effort: nothing here can fail, pause or slow a run.
"""
import json
import os
import threading
import time

MARKER_PATH = '/run/ot2-step-run-active'
REFRESH_S = 5.0
FRESH_S = 15.0


def is_active(path=MARKER_PATH, fresh_s=FRESH_S, now=None):
    """True when the marker exists and its mtime is within fresh_s of now.
    A missing file, an unreadable one or an mtime far in the future (a clock
    step) all read as inactive. The bridge carries a copy of this function."""
    try:
        age = (time.time() if now is None else now) - os.path.getmtime(path)
    except Exception:
        return False
    return -fresh_s < age < fresh_s


def write_marker(path, run_id, ttl_s=FRESH_S):
    """Write the marker atomically (temp + rename; its mtime is the freshness).
    until (0.4.2) = now + ttl_s. Returns True on success."""
    try:
        tmp = path + '.tmp'
        at = time.time()
        with open(tmp, 'w') as f:
            json.dump({'runId': run_id, 'pid': os.getpid(), 'at': at, 'until': at + float(ttl_s)}, f)
        os.replace(tmp, path)
        return True
    except Exception:
        return False


def remove_marker(path):
    try:
        os.remove(path)
    except Exception:
        pass


class Keeper(object):
    """Keeps both signals fresh from start() until stop(). Use as a context
    manager around the run: the marker is removed and the Pi told on exit,
    whatever way the run ends."""

    PATH = MARKER_PATH

    def __init__(self, run_id, arm=None, path=MARKER_PATH, refresh_s=REFRESH_S, ttl_s=FRESH_S, log=None):
        self.run_id = str(run_id)
        self.arm = arm
        self.path = path
        self.refresh_s = float(refresh_s)
        self.ttl_s = float(ttl_s)
        self._log = log or (lambda msg: None)
        self._stop = threading.Event()
        self._thread = None

    def _tell_arm(self, active):
        if self.arm is None:
            return
        try:
            self.arm.step_run(self.run_id, active, self.ttl_s)
        except Exception as e:  # LinkError, a 404 from an older Pi: polling just goes on
            self._log('step-run signal to the arm Pi failed: %s' % e)

    def tick(self):
        write_marker(self.path, self.run_id, self.ttl_s)
        self._tell_arm(True)

    def _loop(self):
        self._tell_arm(True)  # here, not in start(): an arm Pi that does not answer never delays the run
        while not self._stop.wait(self.refresh_s):
            self.tick()

    def start(self):
        write_marker(self.path, self.run_id, self.ttl_s)
        self._thread = threading.Thread(target=self._loop, name='step-active', daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(self.refresh_s + 3.0)
        remove_marker(self.path)
        self._tell_arm(False)

    def __enter__(self):
        return self.start()

    def __exit__(self, *exc):
        self.stop()
        return False
