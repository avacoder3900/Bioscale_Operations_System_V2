"""Arm link watchdog (spec §7.4): GET /sessions/active every 1 s over the cable.

No answer for armLinkLostMs -> on_lost() (the executor pauses the run). The
link coming back -> on_back() (the run stays paused until Resume).

Clock offset to the arm Pi, clockOffsetMs = Pi clock - runner clock:
  - preferred: the Pi's own measurement over the same cable, GET /ot2/link
    clock.offset_ms (robot - Pi), read every 60 s, negated (the runner runs on
    the robot, so the robot's clock is ours);
  - otherwise: the Pi's HTTP Date header against the midpoint of the request
    (1 s resolution).
"""
import threading
import time
from email.utils import parsedate_to_datetime

from http_util import LinkError


class ArmWatchdog(threading.Thread):
    def __init__(self, arm, lost_ms=3000, on_lost=None, on_back=None, period_s=1.0, clock=time.time,
                 sleep=None, link_every_s=60.0):
        threading.Thread.__init__(self, name='arm-watchdog', daemon=True)
        self.arm = arm
        self.lost_ms = float(lost_ms)
        self.on_lost = on_lost
        self.on_back = on_back
        self.period_s = period_s
        self._clock = clock
        self._sleep = sleep
        self._stop_evt = threading.Event()
        self.link_every_s = link_every_s
        self.up = None
        self.rtt_ms = None
        self.clock_offset_ms = None
        self.clock_source = None
        self.last_ok = None
        self._started_at = None
        self._last_link_read = None

    def stop(self):
        self._stop_evt.set()

    def snapshot(self):
        return {'up': self.up, 'rttMs': self.rtt_ms, 'clockOffsetMs': self.clock_offset_ms}

    def _date_offset(self, resp, t0, t1):
        date = (resp.headers or {}).get('date') if resp is not None else None
        if not date:
            return None
        try:
            pi = parsedate_to_datetime(date).timestamp()
        except Exception:
            return None
        return round((pi - (t0 + t1) / 2.0) * 1000.0, 1)

    def tick(self):
        """One poll. Returns True when the Pi answered."""
        now = self._clock()
        if self._started_at is None:
            self._started_at = now
        t0 = self._clock()
        resp = None
        try:
            resp = self.arm.call('GET', '/sessions/active', timeout=min(1.0, self.lost_ms / 1000.0))
            ok = resp.ok
        except LinkError:
            ok = False
        t1 = self._clock()
        if ok:
            self.rtt_ms = round((t1 - t0) * 1000.0, 1)
            self.last_ok = t1
            if self._last_link_read is None or t1 - self._last_link_read >= self.link_every_s:
                self._last_link_read = t1
                link = None
                try:
                    link = self.arm.link()
                except Exception:
                    link = None
                clk = (link or {}).get('clock') if isinstance(link, dict) else None
                if isinstance(clk, dict) and isinstance(clk.get('offset_ms'), (int, float)):
                    self.clock_offset_ms = -float(clk['offset_ms'])
                    self.clock_source = 'ot2-link'
            if self.clock_source != 'ot2-link':
                off = self._date_offset(resp, t0, t1)
                if off is not None:
                    self.clock_offset_ms = off
                    self.clock_source = 'date'
            if self.up is not True:
                was = self.up
                self.up = True
                if was is False and self.on_back:
                    self.on_back(self.snapshot())
            return True
        since = self.last_ok if self.last_ok is not None else self._started_at
        if (t1 - since) * 1000.0 >= self.lost_ms and self.up is not False:
            self.up = False
            if self.on_lost:
                self.on_lost(self.snapshot())
        return False

    def run(self):
        while not self._stop_evt.is_set():
            t0 = time.monotonic()
            try:
                self.tick()
            except Exception:
                pass
            left = self.period_s - (time.monotonic() - t0)
            if left > 0:
                self._stop_evt.wait(left)
