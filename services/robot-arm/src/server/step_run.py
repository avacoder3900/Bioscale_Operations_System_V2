"""Step Program run flag for ot2_link.py (2026-12-08). Stdlib only.

The OT-2's step runner (services/ot2-step-runner/stepactive.py) POSTs
/ot2/step-run {run_id, active, ttl_s} every 5 s while a Step Program run is
active, and active=false when it ends. While the flag is on, ot2_link's
command Streamer does not read the robot's run list (GET /runs, ~94 KB on
B07, every 3 s): a step run holds a maintenance run, so there is no protocol
run to stream. The flag expires on its own after ttl_s (capped), so a runner
that dies mid-run silences the Streamer for 15 s at most. Never set (Protocol
mode, or a runner too old to send it) = the Streamer runs exactly as before.
"""

from __future__ import annotations

import threading
import time
from typing import Callable, Optional

DEFAULT_TTL_S = 15.0
MAX_TTL_S = 60.0


class StepRunFlag:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._until = 0.0
        self.run_id: Optional[str] = None
        self.skipped = 0

    def set(self, run_id: Optional[str], active: bool, ttl_s: Optional[float] = None) -> None:
        ttl = DEFAULT_TTL_S if ttl_s is None else min(max(float(ttl_s), 1.0), MAX_TTL_S)
        with self._lock:
            if active:
                self._until = self._clock() + ttl
                self.run_id = run_id
            elif run_id is None or run_id == self.run_id:
                self._until = 0.0
                self.run_id = None

    def active(self) -> bool:
        return self._clock() < self._until

    def note_skip(self) -> None:
        self.skipped += 1

    def snapshot(self) -> dict:
        left = self._until - self._clock()
        return {"active": left > 0, "run_id": self.run_id if left > 0 else None,
                "seconds_left": round(max(left, 0.0), 1), "runs_reads_skipped": self.skipped}


STEP_RUN = StepRunFlag()
