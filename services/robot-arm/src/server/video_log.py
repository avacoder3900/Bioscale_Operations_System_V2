"""
Video and heat log of the arm Pi (2026-12-03).

Why: H.264 video (video.py) runs a software encoder on a fanless Pi 5.
Alejandro tunes resolution / fps / bitrate against heat, and that needs a
history: which stream was open, from when to when, at what settings, what it
cost, and what the Pi's temperature did, plus what else the Pi was doing at
the time. GET /cameras/video/status only knows the present.

    GET /cameras/video/events?since=<iso>&limit=500     (route lives in video.py)
        {events: [...oldest first], boot_id, now}

Each event: {id, at (ISO, UTC), kind, boot_id, ...}. Kinds:
    service_start   the service started (Pi state at that moment)
    stream_start    an encoder started: settings, output size, route, viewer ids,
                    camera exposure/gain (read only), Pi state
    stream_end      an encoder ended: why, how long, frames encoded, fps and bitrate
                    delivered, frames short of the cap, seconds blocked on the
                    network, encoder CPU, temperature start / peak / end, rise C/min
    stream_refused  a start that did not happen: too_hot, max_streams, no_ffmpeg,
                    no_libx264, bad_resolution, no_camera, no_frame, encoder_failed
    auth_refused    a video request without valid access (one row per minute at most)
    sample          every SAMPLE_S while any stream is open: Pi state + each stream
    cooldown        every SAMPLE_S for COOLDOWN_S after the last stream ended
    baseline        every BASELINE_S when no stream is open and the cool-down is over

Pi state = temp_c, clock_mhz, throttled now/since boot, load_1m, service CPU %
(this process, all threads), encoder CPU % (all ffmpeg children), Wi-Fi
(ssid, signal), and context: arm session open, wax-fill loop running, depth
stream running, AprilTag detection running, open video streams.

Bounded: RING_SIZE events in memory, and a JSONL file in ~/.bims-arm rotated
at LOG_MAX_BYTES (one old copy kept). The ring is refilled from the file at
start, so a restart does not lose the history. Stdlib only.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

RING_SIZE = int(os.environ.get("VIDEO_EVENTS_RING", "3000"))
LOG_PATH = Path(os.environ.get("VIDEO_EVENTS_LOG", str(Path.home() / ".bims-arm" / "video-events.jsonl")))
LOG_MAX_BYTES = int(os.environ.get("VIDEO_EVENTS_LOG_MAX_BYTES", str(2 * 1024 * 1024)))
SAMPLE_S = float(os.environ.get("VIDEO_SAMPLE_S", "60"))
COOLDOWN_S = float(os.environ.get("VIDEO_COOLDOWN_S", "300"))
BASELINE_S = float(os.environ.get("VIDEO_BASELINE_S", "600"))
TICK_S = 5.0

BOOT_ID = uuid.uuid4().hex[:8]

_lock = threading.Lock()
_ring: deque = deque(maxlen=RING_SIZE)
_seq = 0
_TEMP = Path("/sys/class/thermal/thermal_zone0/temp")
_CLK = Path("/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq")
_TICK_HZ = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100


def _iso(t: Optional[float] = None) -> str:
    return datetime.fromtimestamp(time.time() if t is None else t, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# -- the log ------------------------------------------------------------------

def _load() -> None:
    for path in (LOG_PATH.with_suffix(".jsonl.1"), LOG_PATH):
        try:
            with path.open("r", encoding="utf-8") as fh:
                for line in fh:
                    try:
                        _ring.append(json.loads(line))
                    except ValueError:
                        pass
        except OSError:
            pass


def _append_file(event: dict) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > LOG_MAX_BYTES:
            LOG_PATH.replace(LOG_PATH.with_suffix(".jsonl.1"))
        with LOG_PATH.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(event, separators=(",", ":")) + "\n")
    except OSError:
        pass  # the ring still has it


def record(kind: str, **fields: Any) -> dict:
    """Add one event; returns it. Never raises."""
    global _seq
    with _lock:
        _seq += 1
        event = {"id": f"{BOOT_ID}-{_seq}", "at": _iso(), "kind": kind, "boot_id": BOOT_ID}
        event.update({k: v for k, v in fields.items() if v is not None})
        _ring.append(event)
        _append_file(event)
    return event


def events(since: Optional[str] = None, limit: int = 500) -> List[dict]:
    """Oldest first; with ``since`` only events strictly after it (ISO)."""
    with _lock:
        rows = list(_ring)
    if since:
        rows = [e for e in rows if str(e.get("at", "")) > since]
    return rows[-max(1, min(int(limit), RING_SIZE)):]


# -- refusals, at most one row per reason per window ----------------------------

_refused_at: Dict[str, float] = {}
_refused_count: Dict[str, int] = {}


def refused(kind: str, reason: str, window_s: float = 60.0, **fields: Any) -> None:
    """A refused start or request. Repeats inside ``window_s`` are counted into the next row."""
    now = time.monotonic()
    key = f"{kind}:{reason}"
    with _lock:
        last = _refused_at.get(key)
        if last is not None and now - last < window_s:
            _refused_count[key] = _refused_count.get(key, 0) + 1
            return
        _refused_at[key] = now
        extra = _refused_count.pop(key, 0)
    record(kind, reason=reason, repeats_before=extra or None, temp_c=temp_c(), **fields)


# -- the Pi's state -------------------------------------------------------------

def temp_c() -> Optional[float]:
    try:
        return round(int(_TEMP.read_text().strip()) / 1000.0, 1)
    except (OSError, ValueError):
        return None


def proc_ticks(pid: int) -> Optional[int]:
    """utime + stime of a process, in clock ticks (all its threads)."""
    try:
        f = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return int(f[11]) + int(f[12])
    except (OSError, IndexError, ValueError):
        return None


class CpuMeter:
    """% of one core a set of processes used since the last reading."""

    def __init__(self) -> None:
        self._last: Optional[tuple[float, int]] = None

    def read(self, pids: List[int]) -> Optional[float]:
        ticks = sum(t for t in (proc_ticks(p) for p in pids) if t is not None)
        now = time.monotonic()
        prev, self._last = self._last, (now, ticks)
        if prev is None or now - prev[0] < 1.0 or ticks < prev[1]:
            return None
        return round(100.0 * (ticks - prev[1]) / _TICK_HZ / (now - prev[0]), 1)


def _sibling(name: str) -> Any:
    """A sibling module already imported by the service (never imports one)."""
    for mod_name, mod in list(sys.modules.items()):
        if mod is not None and (mod_name == name or mod_name.endswith("." + name)):
            return mod
    return None


def context(open_streams: int) -> Dict[str, Any]:
    """What else the Pi is doing. Every probe is best effort."""
    ctx: Dict[str, Any] = {"video_streams": open_streams}
    app = _sibling("server.app") or _sibling("app")
    try:
        ctx["arm_session"] = bool(app.sessions.active()) if app is not None and hasattr(app, "sessions") else None
    except Exception:
        ctx["arm_session"] = None
    ld = _sibling("loop_driver")
    try:
        ctx["loop_running"] = bool(ld.DRIVER.state.get("running")) if ld is not None else None
    except Exception:
        ctx["loop_running"] = None
    dp = _sibling("depth")
    try:
        ctx["depth_running"] = bool(dp.worker.status().get("running")) if dp is not None else None
    except Exception:
        ctx["depth_running"] = None
    at = _sibling("apriltags")
    try:
        ctx["apriltag_detecting"] = bool(at._detect_lock.locked()) if at is not None else None
    except Exception:
        ctx["apriltag_detecting"] = None
    return ctx


def wifi() -> Optional[Dict[str, Any]]:
    th = _sibling("thermal")
    try:
        net = th.network() if th is not None else None
    except Exception:
        return None
    if not isinstance(net, dict):
        return None
    return {k: net.get(k) for k in ("ssid", "signal_pct", "freq_mhz") if net.get(k) is not None} or None


def throttled() -> Dict[str, Any]:
    th = _sibling("thermal")
    try:
        raw = th._read_throttled() if th is not None else None
    except Exception:
        raw = None
    if raw is None:
        return {}
    now_bits = {0: "under_voltage", 1: "freq_capped", 2: "throttled", 3: "soft_temp_limit"}
    boot_bits = {16: "under_voltage", 17: "freq_capped", 18: "throttled", 19: "soft_temp_limit"}
    return {
        "throttled_now": [n for b, n in now_bits.items() if raw & (1 << b)],
        "throttled_since_boot": [n for b, n in boot_bits.items() if raw & (1 << b)],
    }


_service_meter = CpuMeter()
_encoder_meter = CpuMeter()


def pi_state(encoder_pids: List[int], open_streams: int, meters: bool = True) -> Dict[str, Any]:
    """Temperature, clock, throttling, load, CPU (since the last state read) and context."""
    try:
        clock = int(_CLK.read_text().strip()) // 1000
    except (OSError, ValueError):
        clock = None
    try:
        load = round(os.getloadavg()[0], 2)
    except (OSError, AttributeError):
        load = None
    state: Dict[str, Any] = {"temp_c": temp_c(), "clock_mhz": clock, "load_1m": load, **throttled()}
    if meters:
        state["service_cpu_pct"] = _service_meter.read([os.getpid()])
        state["encoder_cpu_pct"] = _encoder_meter.read(encoder_pids) if encoder_pids else 0.0
    state["wifi"] = wifi()
    state["context"] = context(open_streams)
    return state


# -- the sampler ----------------------------------------------------------------

#: video.py registers: () -> list of open stream objects with .snapshot() and .pid and .observe_temp(t)
_streams_provider: Optional[Callable[[], List[Any]]] = None
_last_stream_end: Optional[float] = None
_started = False


def set_streams_provider(fn: Callable[[], List[Any]]) -> None:
    global _streams_provider
    _streams_provider = fn


def stream_ended() -> None:
    global _last_stream_end
    _last_stream_end = time.monotonic()


def _open_streams() -> List[Any]:
    try:
        return list(_streams_provider()) if _streams_provider else []
    except Exception:
        return []


def _sampler() -> None:
    last_sample = 0.0
    last_baseline = time.monotonic()  # service_start is the first baseline
    while True:
        time.sleep(TICK_S)
        try:
            now = time.monotonic()
            streams = _open_streams()
            t = temp_c()
            for s in streams:
                try:
                    s.observe_temp(t)
                except Exception:
                    pass
            pids = [p for p in (getattr(s, "pid", None) for s in streams) if p]
            if streams:
                if now - last_sample >= SAMPLE_S:
                    last_sample = now
                    snaps = []
                    for s in streams:
                        try:
                            snaps.append(s.snapshot())
                        except Exception:
                            pass
                    record("sample", **pi_state(pids, len(streams)), streams=snaps)
            elif _last_stream_end is not None and now - _last_stream_end <= COOLDOWN_S + TICK_S:
                if now - last_sample >= SAMPLE_S:
                    last_sample = now
                    record("cooldown", seconds_after=round(now - _last_stream_end), **pi_state([], 0))
            elif now - last_baseline >= BASELINE_S:
                last_baseline = now
                last_sample = 0.0
                record("baseline", **pi_state([], 0))
        except Exception:
            pass  # the sampler must never die


def start() -> None:
    """Load the history, log the service start, start the sampler (once)."""
    global _started
    with _lock:
        if _started:
            return
        _started = True
        _load()
    record("service_start", **pi_state([], 0, meters=False))
    threading.Thread(target=_sampler, name="video-log-sampler", daemon=True).start()
