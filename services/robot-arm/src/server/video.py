"""H.264 live video of an arm camera, for the BIMS live view (2026-12-03).

Why
---
The BIMS live view pulled one JPEG at a time. Measured 2026-12-03 over the
Pi's public route (Funnel on Starlink, ~4.5 Mbit/s): a 1080p JPEG is ~205 KB,
so the view topped out at ~2.7 fps however it asked; a 960-wide one at ~2 fps
with one request in flight. The camera itself delivers ~30 fps.

H.264 sends mostly what changed between frames, so a still lab scene at 720p
fits in ~1-2 Mbit/s. The Pi 5 has no hardware H.264 encoder, so this is x264
in software at its cheapest setting (ultrafast, zerolatency, 2 threads), and it
runs ONLY while a viewer is connected: one ffmpeg process per open stream,
killed when the viewer goes away. The 1080p capture used for image processing
is untouched; the encoder only reads the frames the capture thread already
holds (raw YUYV, no JPEG round trip).

Routes (mounted with the same view access as snapshot.jpg: ?token=, x-api-key
or the arm_view cookie):

  GET /cameras/{name}/video.h264?res=480p|720p|1080p&fps=1..30[&kbps=200..8000][&ceiling=500..8000]
      Without kbps ("Auto"): constant quality (CRF) under a ceiling, so a still
      scene costs little. The ceiling is the operator's Auto Ceiling from BIMS
      (?ceiling=, kbit/s), else a per-resolution default. With kbps: that
      bitrate is the target and the ceiling, chosen by the operator in BIMS.
      Annex-B H.264 byte stream: an access-unit delimiter before every frame,
      SPS/PPS before every keyframe, a keyframe every 4 s. One slice per frame. Constrained Baseline
      (no B-frames), so any browser decoder takes it with no reordering delay.
      CORS open (Access-Control-Allow-Origin: *): the browser reads it with
      fetch() + WebCodecs, and the credential is in the query, never a cookie.
  GET /cameras/video/status
      Whether ffmpeg/libx264 are present, the open streams with their measured
      fps and bitrate, the stream cap and the SoC temperature.

Every stream, refusal and heat sample is logged by video_log.py (2026-12-03):
  GET /cameras/video/events?since=<iso>&limit=500  -> {events, boot_id, now}
BIMS reads it into the Movement Log (device 'video').

Heat guards (the Pi is fanless): no new stream at or above VIDEO_REFUSE_C
(default 82 C); an open stream ends at or above VIDEO_STOP_C (default 84 C),
and the browser falls back to JPEG frames. At most VIDEO_MAX_STREAMS (3)
encoders at once.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import fcntl
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Query, Request, WebSocket
from fastapi.responses import JSONResponse, StreamingResponse

try:  # pragma: no cover - present on the Pi (cameras.py needs it too)
    import cv2  # type: ignore
except Exception:  # pragma: no cover
    cv2 = None  # type: ignore

try:  # pragma: no cover - the Pi package layout
    from . import cameras as _cameras  # type: ignore
except Exception:  # pragma: no cover - standalone import
    _cameras = None  # type: ignore

try:  # pragma: no cover - the Pi package layout
    from . import video_log as _vlog  # type: ignore
except Exception:  # pragma: no cover - standalone import
    import video_log as _vlog  # type: ignore

router = APIRouter()
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")


def _env_float(key: str, default: float) -> float:
    try:
        return float(os.environ.get(key, "") or default)
    except ValueError:
        return default


MAX_STREAMS = int(_env_float("VIDEO_MAX_STREAMS", 3))
REFUSE_C = _env_float("VIDEO_REFUSE_C", 82.0)
STOP_C = _env_float("VIDEO_STOP_C", 84.0)
# One encoder thread, one slice per frame (2026-12-09). With -tune zerolatency
# x264 used sliced threads: every frame was 2 halves, each with its own share
# of the bits. Moving the camera at 1 Mbit/s 720p, each half ran out of bits
# part-way and x264 repeated the previous picture for the rest (rows identical
# to the previous frame, top slice 1-4 KB, bottom 130-500 bytes): the operator
# saw the lower part of the picture lag behind as a tear. One slice gives rate
# control the whole frame. More threads would be frame threads (+1 frame delay).
THREADS = int(_env_float("VIDEO_X264_THREADS", 1))
# VBV buffer in seconds of the rate (2026-12-09, was 1): lets a burst of motion
# borrow the bits a still moment did not use instead of skipping rows.
VBV_SECONDS = _env_float("VIDEO_VBV_SECONDS", 2.0)
# Seconds between keyframes (2026-12-09, was 2): a 720p keyframe is up to 64 KB,
# half a second of a 1 Mbit/s budget, and the frames after it paid for it.
KEYFRAME_S = _env_float("VIDEO_KEYFRAME_S", 4.0)
# Pipe into ffmpeg (2026-12-04): a 1080p YUYV frame is 4 MB, and through the
# default 64 KB pipe it went over in ~64 hand-offs (feeder + ffmpeg woke ~700-800
# times a second at 30 fps). 1 MiB = /proc/sys/fs/pipe-max-size on arm-pi.
PIPE_BYTES = int(_env_float("VIDEO_PIPE_BYTES", 1 << 20))
# Pre-shrink (2026-12-04): when the output is at most half the camera's height
# (480p from 1080p), the feeder box-averages the YUYV frame 2x (cv2 INTER_AREA on
# Y0-U-Y1-V macropixels, 0.6 ms) so ffmpeg reads 1 MB instead of 4 MB a frame.
# Measured on arm-pi: 480p encode CPU -42 %, picture slightly closer to an
# area-averaged reference (17.4 vs 16.4 dB on a 1-pixel line pattern).
# 720p from 1080p (1.5x) is shrunk straight to the output size with INTER_LINEAR:
# 2.0 ms of CPU vs 9.8 ms for INTER_AREA (OpenCV spreads AREA over 4 cores, which
# hides its cost). arm-pi: 720p encode 64 % -> 39 % of a core + 6 % shrink; on a
# real arm frame 40.9 dB vs 35.5 dB today against an area-averaged reference
# (worse only on 1-pixel line patterns: 14.6 vs 18.9 dB).
PRESHRINK = _env_float("VIDEO_PRESHRINK", 1) != 0 and cv2 is not None

# Output height per choice; width follows the camera's aspect (scale=-2:h).
RESOLUTIONS = {"480p": 480, "720p": 720, "1080p": 1080}
# Bitrate ceiling per choice (kbit/s) at 30 fps, scaled down with fps. The
# public route measured ~4.5 Mbit/s, so 1080p30 stays under it. A still scene
# encodes far below these; they only bite while the arm moves.
MAX_KBPS = {"480p": 900, "720p": 1800, "1080p": 3500}
# Auto's quality target: lower is sharper, ~6 steps doubles the bits.
# 20 = High (Alejandro, 2026-12-09; was 25).
CRF = int(_env_float("VIDEO_CRF", 20))

_TEMP = Path("/sys/class/thermal/thermal_zone0/temp")


def _temp_c() -> Optional[float]:
    try:
        return round(int(_TEMP.read_text().strip()) / 1000.0, 1)
    except (OSError, ValueError):
        return None


# -- ffmpeg discovery (once) --------------------------------------------------

_ffmpeg_info: Optional[dict[str, Any]] = None
_ffmpeg_lock = threading.Lock()


def _ffmpeg() -> dict[str, Any]:
    global _ffmpeg_info
    with _ffmpeg_lock:
        # A miss is not remembered: ffmpeg installed later works without a restart.
        if _ffmpeg_info is not None and _ffmpeg_info["libx264"]:
            return _ffmpeg_info
        path = shutil.which("ffmpeg")
        info: dict[str, Any] = {"path": path, "version": None, "libx264": False, "fps_flag": "-fps_mode"}
        if path:
            try:
                ver = subprocess.run([path, "-hide_banner", "-version"], capture_output=True, text=True, timeout=10).stdout
                m = re.search(r"ffmpeg version (\S+)", ver)
                info["version"] = m.group(1) if m else None
                major = re.match(r"n?(\d+)\.(\d+)", info["version"] or "")
                # -fps_mode arrived in 5.1; older builds only know -vsync.
                if major and (int(major.group(1)), int(major.group(2))) < (5, 1):
                    info["fps_flag"] = "-vsync"
                enc = subprocess.run([path, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=10).stdout
                info["libx264"] = "libx264" in enc
            except (OSError, subprocess.SubprocessError):
                pass
        _ffmpeg_info = info
        return info


def _worker(name: str):
    mgr = _cameras.current() if _cameras is not None else None
    if mgr is None:
        return None
    return mgr.get(name)  # starts the capture thread if nobody had yet


# -- one encoder per open stream ------------------------------------------------

_streams: dict[int, "_Stream"] = {}
_streams_lock = threading.Lock()
_next_id = 0

# Why a stream ended, as logged (code) and as shown (detail).
END_TITLES = {
    "viewer_closed": "viewer closed the stream",
    "heat_stop": "Pi too hot",
    "camera_stopped": "camera stopped producing frames",
    "camera_format_changed": "camera format changed",
    "encoder_exited": "encoder exited",
    "viewer_gone": "nobody read the stream for 30 s",
    "held": "Paused For A Heat Test",
}

# Heat-test hold (2026-12-04): POST /cameras/video/hold ends every open stream and
# refuses new ones with its message until DELETE /cameras/video/hold or it expires,
# so a crashed test never leaves video off for good. POST returns a one-time pass;
# a stream opened with ?hold_pass=<pass> is let through (the heat test's own).
# POST while held extends it and keeps the pass.
HOLD_MESSAGE = "Paused For A Heat Test"
HOLD_MAX_MIN = 240.0
_hold: Optional[dict[str, Any]] = None


def _active_hold() -> Optional[dict[str, Any]]:
    global _hold
    h = _hold
    if h is not None and time.monotonic() >= h["until_mono"]:
        _hold = None
        return None
    return h


def _hold_public() -> Optional[dict[str, Any]]:
    h = _active_hold()
    if h is None:
        return None
    return {"message": h["message"], "since": h["since"], "remaining_s": round(h["until_mono"] - time.monotonic())}
# An encoder nobody has read for this long is ended (a viewer that vanished
# before its response started never runs the cleanup in the route).
UNREAD_S = 30.0


def _clean_id(v: Optional[str]) -> Optional[str]:
    return v if v and _ID_RE.match(v) else None


def _camera_exposure(worker: Any) -> Optional[dict]:
    """Exposure / gain as the camera reports them now. Read only, never written."""
    try:
        from . import camera_controls  # type: ignore
    except Exception:
        return None
    device = getattr(worker, "device", None)
    if not device:
        return None
    try:
        ctrls = camera_controls.read_controls(device)
    except Exception:
        return None
    want = ("auto_exposure", "exposure_time_absolute", "gain", "exposure_dynamic_framerate", "white_balance_automatic")
    out = {c["id"]: c.get("value") for c in ctrls if isinstance(c, dict) and c.get("id") in want}
    return out or None


class _Stream:
    def __init__(self, camera: str, res: str, fps: int, worker: Any, kbps: Optional[int] = None,
                 view: Optional[str] = None, client: Optional[str] = None, route: Optional[str] = None,
                 ceiling: Optional[int] = None) -> None:
        self.sid = _vlog.BOOT_ID + "-" + os.urandom(3).hex()
        self.camera = camera
        self.res = res
        self.fps = fps
        self.kbps = kbps  # None = Auto (CRF under the ceiling)
        self.ceiling = ceiling  # Auto Ceiling from BIMS (kbit/s); None = MAX_KBPS default
        self.view = view
        self.client = client
        self.route = route
        self.worker = worker
        self.started_at = time.time()
        self._t0 = time.monotonic()
        self.frames_in = 0
        self.bytes_out = 0
        self.write_wait_s = 0.0
        self.ended: Optional[str] = None  # an END_TITLES code
        self.ended_detail: Optional[str] = None
        self.out_size: Optional[list[int]] = None
        self.temp_start = _temp_c()
        self.temp_peak = self.temp_start
        self._logged_end = False
        self.last_read = time.monotonic()
        self.on_dead: Optional[Callable[[], None]] = None
        self._cpu = _vlog.CpuMeter()
        self._cpu_t0: Optional[tuple[float, int]] = None
        self._stop = threading.Event()
        self._proc: Optional[subprocess.Popen] = None
        self._stderr: deque[str] = deque(maxlen=20)
        self._recent: deque[tuple[float, int, int]] = deque(maxlen=64)  # (t, frames_in, bytes_out)

    @property
    def pid(self) -> Optional[int]:
        return self._proc.pid if self._proc is not None and self._proc.poll() is None else None

    def observe_temp(self, t: Optional[float]) -> None:
        if t is not None and (self.temp_peak is None or t > self.temp_peak):
            self.temp_peak = t

    def _end(self, code: str, detail: Optional[str] = None) -> None:
        if self.ended is None:
            self.ended = code
            self.ended_detail = detail or END_TITLES.get(code, code)

    # The first frame decides the input format and size; a change later (the
    # camera reopened at another size) ends the stream and the browser reconnects.
    def start(self) -> None:
        first = self.worker.wait_frame(timeout_s=5.0)
        if first is None:
            raise HTTPException(503, "camera produced no frame")
        fmt, raw = first.raw_frame()
        width, height = first.shape
        self._in = (fmt, width, height)
        out_h = min(RESOLUTIONS[self.res], height)
        out_w = round(width * out_h / height / 2) * 2
        self.out_size = [out_w, out_h]
        if self.kbps:
            kbps = self.kbps
            buf = round(kbps * VBV_SECONDS)
            rate = ["-b:v", f"{kbps}k", "-maxrate", f"{kbps}k", "-bufsize", f"{buf}k"]
        else:
            if self.ceiling:
                kbps = self.ceiling
            else:
                kbps = max(200, round(MAX_KBPS[self.res] * max(self.fps, 10) / 30))
            buf = round(kbps * VBV_SECONDS)
            rate = ["-crf", str(CRF), "-maxrate", f"{kbps}k", "-bufsize", f"{buf}k"]
        self.kbps_ceiling = kbps
        info = _ffmpeg()
        # _shrink = (macropixel width, height, interpolation) the feeder resizes to, or None.
        self._shrink = None
        if PRESHRINK and fmt == "yuyv" and width % 4 == 0 and height % 2 == 0 and out_h < height:
            if out_h <= height // 2:
                self._shrink = (width // 4, height // 2, cv2.INTER_AREA)  # exact 2x box
            elif out_w % 2 == 0:
                self._shrink = (out_w // 2, out_h, cv2.INTER_LINEAR)  # straight to the output size
        in_w, in_h = (self._shrink[0] * 2, self._shrink[1]) if self._shrink else (width, height)
        vf = f"scale=-2:{out_h}:flags=fast_bilinear,format=yuv420p" if out_h != in_h else "format=yuv420p"
        cmd = [
            info["path"], "-hide_banner", "-loglevel", "error",
            "-f", "rawvideo", "-pix_fmt", "yuyv422" if fmt == "yuyv" else "bgr24",
            "-video_size", f"{in_w}x{in_h}", "-framerate", str(self.fps), "-i", "pipe:0",
            "-an", "-vf", vf, "-filter_threads", "1",
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
            "-profile:v", "baseline", "-threads", str(THREADS),
            *rate,
            "-g", str(max(1, round(self.fps * KEYFRAME_S))), "-keyint_min", str(self.fps),
            "-x264-params", "aud=1:repeat-headers=1:sliced-threads=0:slices=1",
            info["fps_flag"], "passthrough" if info["fps_flag"] == "-fps_mode" else "0",
            "-flush_packets", "1", "-f", "h264", "pipe:1",
        ]
        self._proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0
        )
        try:
            fcntl.fcntl(self._proc.stdin.fileno(), fcntl.F_SETPIPE_SZ, PIPE_BYTES)
        except (OSError, AttributeError, ValueError):
            pass  # keeps the default pipe; slower, not broken
        t = _vlog.proc_ticks(self._proc.pid)
        self._cpu_t0 = (time.monotonic(), t or 0)
        threading.Thread(target=self._drain_stderr, name=f"video-err-{self.camera}", daemon=True).start()
        # The first frame goes in before the feeder starts: one writer at a time.
        self._feed_frame(fmt, raw)
        threading.Thread(target=self._feed, args=(first.seq,), name=f"video-feed-{self.camera}", daemon=True).start()

    def _feed_frame(self, fmt: str, raw: Any) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise BrokenPipeError
        shrink = getattr(self, "_shrink", None)
        if shrink:
            h, w = raw.shape[:2]
            raw = cv2.resize(raw.reshape(h, w // 2, 4), shrink[:2], interpolation=shrink[2])
        w0 = time.monotonic()
        proc.stdin.write(memoryview(raw).cast("B") if raw.flags["C_CONTIGUOUS"] else raw.tobytes())
        # Time spent here beyond a moment = the encoder waiting on the viewer's network.
        waited = time.monotonic() - w0
        if waited > 0.005:
            self.write_wait_s += waited
        self.frames_in += 1

    def _feed(self, last_seq: int) -> None:
        interval = 1.0 / self.fps
        next_t = time.monotonic() + interval
        last_temp_check = 0.0
        try:
            while not self._stop.is_set():
                delay = next_t - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                next_t = max(next_t + interval, time.monotonic())
                frame = self.worker.wait_frame(timeout_s=5.0, after_seq=last_seq)
                if frame is None:
                    self._end("camera_stopped")
                    break
                last_seq = frame.seq
                fmt, raw = frame.raw_frame()
                if (fmt, *frame.shape) != self._in:
                    self._end("camera_format_changed")
                    break
                self._feed_frame(fmt, raw)
                now = time.monotonic()
                if now - self.last_read > UNREAD_S:
                    self._end("viewer_gone")
                    break
                if now - last_temp_check > 5.0:
                    last_temp_check = now
                    t = _temp_c()
                    self.observe_temp(t)
                    if t is not None and t >= STOP_C:
                        self._end("heat_stop", f"Pi Too Hot ({t:.0f} °C)")
                        break
        except (BrokenPipeError, OSError, ValueError):
            if self.ended is None and not self._stop.is_set():
                last = self._stderr[-1] if self._stderr else None
                self._end("encoder_exited", f"encoder exited{': ' + last if last else ''}")
        finally:
            self.close()
            if self.ended == "viewer_gone" and self.on_dead is not None:
                self.on_dead()

    def _drain_stderr(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        for line in iter(proc.stderr.readline, b""):
            self._stderr.append(line.decode(errors="replace").rstrip())

    def read(self) -> bytes:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return b""
        try:
            chunk = os.read(proc.stdout.fileno(), 65536)
        except OSError:
            return b""
        self.last_read = time.monotonic()
        if chunk:
            self.bytes_out += len(chunk)
            self._recent.append((time.monotonic(), self.frames_in, self.bytes_out))
        return chunk

    def _encoder_cpu_total(self) -> Optional[float]:
        """Encoder CPU % of one core over the whole stream (read before the process is reaped)."""
        if self._proc is None or self._cpu_t0 is None:
            return None
        t = _vlog.proc_ticks(self._proc.pid)
        if t is None:
            return None
        dt = time.monotonic() - self._cpu_t0[0]
        return round(100.0 * (t - self._cpu_t0[1]) / _vlog._TICK_HZ / dt, 1) if dt > 0.5 else None

    def close(self) -> None:
        self._stop.set()
        proc = self._proc
        if proc is None:
            return
        if not hasattr(self, "_cpu_total"):
            self._cpu_total = self._encoder_cpu_total()
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _rates(self) -> tuple[Optional[float], Optional[int]]:
        if len(self._recent) >= 2:
            (t0, f0, b0), (t1, f1, b1) = self._recent[0], self._recent[-1]
            if t1 - t0 > 0.5:
                return round((f1 - f0) / (t1 - t0), 1), round((b1 - b0) * 8 / 1000 / (t1 - t0))
        return None, None

    def snapshot(self) -> dict[str, Any]:
        """For the 60 s heat samples: this stream right now."""
        fps, kbps = self._rates()
        return {
            "sid": self.sid, "res": self.res, "fps_cap": self.fps, "kbps_setting": self.kbps, "ceiling_setting": self.ceiling,
            "seconds": round(time.monotonic() - self._t0), "measured_fps": fps, "measured_kbps": kbps,
            "encoder_cpu_pct": self._cpu.read([self.pid]) if self.pid else None,
            "write_wait_s": round(self.write_wait_s, 1),
        }

    def log_start(self) -> None:
        with _streams_lock:
            open_n = len(_streams)
        _vlog.record(
            "stream_start", sid=self.sid, view=self.view, client=self.client, route=self.route,
            transport=getattr(self, "transport", "http"),
            camera=self.camera, res=self.res, fps_cap=self.fps, kbps_setting=self.kbps, ceiling_setting=self.ceiling,
            kbps_ceiling=getattr(self, "kbps_ceiling", None), out_size=self.out_size,
            camera_controls=_camera_exposure(self.worker),
            **_vlog.pi_state([s.pid for s in _open() if s.pid], open_n, meters=False),
        )

    def log_end(self) -> None:
        if self._logged_end:
            return
        self._logged_end = True
        secs = time.monotonic() - self._t0
        fps_cap = min(self.fps, int(getattr(self.worker.spec, "fps", 30) or 30))
        expected = secs * fps_cap
        temp_end = _temp_c()
        rise = None
        if self.temp_start is not None and temp_end is not None and secs >= 30:
            rise = round((temp_end - self.temp_start) / (secs / 60.0), 2)
        _vlog.record(
            "stream_end", sid=self.sid, view=self.view, client=self.client, route=self.route,
            transport=getattr(self, "transport", "http"),
            camera=self.camera, res=self.res, fps_cap=self.fps, kbps_setting=self.kbps, ceiling_setting=self.ceiling,
            reason=self.ended or "viewer_closed", reason_detail=self.ended_detail or END_TITLES["viewer_closed"],
            seconds=round(secs, 1), frames=self.frames_in, bytes=self.bytes_out,
            avg_fps=round(self.frames_in / secs, 1) if secs > 0 else None,
            avg_kbps=round(self.bytes_out * 8 / 1000 / secs) if secs > 0 else None,
            frames_short=max(0, round(expected - self.frames_in)),
            write_wait_s=round(self.write_wait_s, 1),
            encoder_cpu_pct=getattr(self, "_cpu_total", None),
            temp_start=self.temp_start, temp_peak=self.temp_peak, temp_end=temp_end, temp_rise_c_per_min=rise,
            stderr=list(self._stderr)[-2:] or None,
        )
        _vlog.stream_ended()

    def status(self) -> dict[str, Any]:
        fps, kbps = self._rates()
        return {
            "sid": self.sid,
            "camera": self.camera,
            "res": self.res,
            "fps_cap": self.fps,
            "kbps_setting": self.kbps,
            "started_at": self.started_at,
            "seconds": round(time.time() - self.started_at, 1),
            "frames_in": self.frames_in,
            "bytes_out": self.bytes_out,
            "measured_fps": fps,
            "measured_kbps": kbps,
            "temp_peak": self.temp_peak,
            "ended": self.ended,
            "stderr": list(self._stderr)[-3:],
        }


def _open() -> list[_Stream]:
    with _streams_lock:
        return list(_streams.values())


_vlog.set_streams_provider(_open)
try:
    _vlog.start()
except Exception:  # the log must never stop the service from starting
    pass


_CORS = {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "X-Accel-Buffering": "no"}


def _refuse(status: int, message: str, reason: str, **settings: Any) -> JSONResponse:
    _vlog.refused("stream_refused", reason, detail=message, status=status, **settings)
    return JSONResponse({"error": message}, status_code=status, headers=_CORS)


def guard(dep: Callable[..., Any]) -> Callable[..., Any]:
    """Wrap the service's view-access dependency so refused video requests are
    logged (auth_refused, at most one row a minute with a count). Same
    signature, so FastAPI still reads token / x-api-key / cookie from it."""
    if inspect.iscoroutinefunction(dep):
        @functools.wraps(dep)
        async def wrapped_async(*a: Any, **kw: Any) -> Any:
            try:
                return await dep(*a, **kw)
            except HTTPException as exc:
                _vlog.refused("auth_refused", str(exc.status_code), detail=str(exc.detail))
                raise
        return wrapped_async

    @functools.wraps(dep)
    def wrapped(*a: Any, **kw: Any) -> Any:
        try:
            return dep(*a, **kw)
        except HTTPException as exc:
            _vlog.refused("auth_refused", str(exc.status_code), detail=str(exc.detail))
            raise
    return wrapped


@router.get("/cameras/video/status")
def video_status() -> JSONResponse:
    info = _ffmpeg()
    streams = [s.status() for s in _open()]
    return JSONResponse(
        {
            "available": bool(info["path"] and info["libx264"]),
            "ffmpeg": info["path"],
            "ffmpeg_version": info["version"],
            "libx264": info["libx264"],
            "resolutions": list(RESOLUTIONS),
            "max_streams": MAX_STREAMS,
            "refuse_c": REFUSE_C,
            "stop_c": STOP_C,
            "temp_c": _temp_c(),
            "streams": streams,
            "boot_id": _vlog.BOOT_ID,
            "hold": _hold_public(),
        },
        headers=_CORS,
    )


@router.post("/cameras/video/hold")
def video_hold(
    minutes: float = Query(60.0, gt=0, le=HOLD_MAX_MIN),
    message: Optional[str] = Query(None, max_length=80),
) -> JSONResponse:
    """Close every open stream and refuse new ones until released or expired."""
    global _hold
    text = (message or "").strip() or HOLD_MESSAGE
    with _streams_lock:
        held = _active_hold()
        if held is not None:
            held["until_mono"] = time.monotonic() + minutes * 60
            held["message"] = text
            return JSONResponse({"hold": _hold_public(), "closed": 0, "pass": held["pass"]}, headers=_CORS)
        _hold = {
            "message": text,
            "since": _vlog._iso(),
            "until_mono": time.monotonic() + minutes * 60,
            "pass": secrets.token_urlsafe(16),
        }
        victims = list(_streams.values())
    for stream in victims:
        stream._end("held", text)
        stream.close()  # the route's loop sees EOF, forgets it and logs the end as "held"
    return JSONResponse({"hold": _hold_public(), "closed": len(victims), "pass": _hold["pass"]}, headers=_CORS)


@router.delete("/cameras/video/hold")
def video_release() -> JSONResponse:
    global _hold
    with _streams_lock:
        was = _active_hold() is not None
        _hold = None
    return JSONResponse({"released": was}, headers=_CORS)


@router.get("/cameras/video/events")
def video_events(since: Optional[str] = None, limit: int = Query(500, ge=1, le=3000)) -> JSONResponse:
    return JSONResponse(
        {"events": _vlog.events(since, limit), "boot_id": _vlog.BOOT_ID, "now": _vlog._iso()},
        headers=_CORS,
    )


class _Refused(Exception):
    def __init__(self, status: int, message: str, reason: str) -> None:
        super().__init__(message)
        self.status, self.message, self.reason = status, message, reason


async def _open_stream(
    name: str, res: str, fps: int, kbps: Optional[int], view: Optional[str], client: Optional[str],
    route: Optional[str], transport: str, hold_pass: Optional[str] = None, ceiling: Optional[int] = None,
) -> tuple[_Stream, Callable[[], None]]:
    """Checks, registers and starts one stream; raises _Refused. Shared by the
    HTTP and WebSocket routes, so both refuse and log the same way."""
    global _next_id
    if res not in RESOLUTIONS:
        raise _Refused(400, f"res must be one of {', '.join(RESOLUTIONS)}", "bad_resolution")
    hold = _active_hold()
    if hold is not None and not (hold_pass and secrets.compare_digest(hold_pass, hold["pass"])):
        raise _Refused(423, hold["message"], "held")
    info = _ffmpeg()
    # Messages are shown to the operator as "No Video: <message>" (2026-12-04).
    if not info["path"]:
        raise _Refused(503, "Video Not Installed On The Pi", "no_ffmpeg")
    if not info["libx264"]:
        raise _Refused(503, "Video Not Installed On The Pi", "no_libx264")
    t = _temp_c()
    if t is not None and t >= REFUSE_C:
        raise _Refused(503, f"Pi Too Hot ({t:.0f} °C)", "too_hot")
    worker = _worker(name)
    if worker is None:
        raise _Refused(404, f"no camera named {name!r}", "no_camera")
    fps = max(1, min(int(fps), int(getattr(worker.spec, "fps", 30) or 30)))

    with _streams_lock:
        if len(_streams) >= MAX_STREAMS:
            raise _Refused(
                429, f"{MAX_STREAMS} Viewers Already Watching. Capped At {MAX_STREAMS} To Limit Pi Heat.", "max_streams"
            )
        _next_id += 1
        sid = _next_id
        stream = _Stream(name, res, fps, worker, kbps, view, client, route, ceiling)
        stream.transport = transport
        _streams[sid] = stream

    def forget() -> None:
        stream.close()
        with _streams_lock:
            _streams.pop(sid, None)

    try:
        await asyncio.to_thread(stream.start)
    except HTTPException as exc:
        forget()
        raise _Refused(exc.status_code, str(exc.detail), "no_frame")
    except Exception as exc:  # ffmpeg failed to start
        forget()
        raise _Refused(500, f"encoder failed to start: {exc}", "encoder_failed")
    stream.on_dead = lambda: (forget(), stream.log_end())
    await asyncio.to_thread(stream.log_start)
    return stream, forget


@router.get("/cameras/{name}/video.h264")
async def video_stream(
    name: str,
    res: str = Query("720p"),
    fps: int = Query(15, ge=1, le=60),
    kbps: Optional[int] = Query(None, ge=200, le=8000),
    ceiling: Optional[int] = Query(None, ge=500, le=8000),
    view: Optional[str] = Query(None, max_length=40),
    client: Optional[str] = Query(None, max_length=40),
    route: Optional[str] = Query(None, max_length=40),
    hold_pass: Optional[str] = Query(None, max_length=64),
):
    view, client, route = _clean_id(view), _clean_id(client), _clean_id(route)
    settings = {"camera": name, "res": res, "fps_cap": fps, "kbps_setting": kbps, "ceiling_setting": ceiling, "view": view, "client": client,
                "route": route, "transport": "http"}
    try:
        stream, forget = await _open_stream(name, res, fps, kbps, view, client, route, "http", hold_pass, ceiling)
    except _Refused as r:
        return _refuse(r.status, r.message, r.reason, **settings)

    async def body():
        # Cancelled when the viewer disconnects; finally kills the encoder, so
        # nothing keeps encoding (and heating the Pi) for a closed tab.
        try:
            while True:
                chunk = await asyncio.to_thread(stream.read)
                if not chunk:
                    break
                yield chunk
        finally:
            forget()
            stream.log_end()

    return StreamingResponse(body(), media_type="video/h264", headers=_CORS)


@router.websocket("/cameras/{name}/video.ws")
async def video_ws(
    sock: WebSocket,
    name: str,
    res: str = Query("720p"),
    fps: int = Query(15, ge=1, le=60),
    kbps: Optional[int] = Query(None, ge=200, le=8000),
    ceiling: Optional[int] = Query(None, ge=500, le=8000),
    view: Optional[str] = Query(None, max_length=40),
    client: Optional[str] = Query(None, max_length=40),
    route: Optional[str] = Query(None, max_length=40),
    hold_pass: Optional[str] = Query(None, max_length=64),
):
    """The same H.264 bytes as video.h264, as binary WebSocket messages.

    Why: the Cloudflare quick tunnel holds the first ~30 s of every HTTP
    response back in 64 KB blocks (measured 2026-12-04: 2 s gaps at 0.5 Mbit/s,
    any Content-Type, text/event-stream included), but passes WebSocket
    messages on as they are sent (30 messages/s from the first second).
    A refusal is one text message {"error", "status"} and a close."""
    view, client, route = _clean_id(view), _clean_id(client), _clean_id(route)
    settings = {"camera": name, "res": res, "fps_cap": fps, "kbps_setting": kbps, "ceiling_setting": ceiling, "view": view, "client": client,
                "route": route, "transport": "ws"}
    await sock.accept()
    try:
        stream, forget = await _open_stream(name, res, fps, kbps, view, client, route, "ws", hold_pass, ceiling)
    except _Refused as r:
        _vlog.refused("stream_refused", r.reason, detail=r.message, status=r.status, **settings)
        try:
            await sock.send_text(json.dumps({"error": r.message, "status": r.status}))
            await sock.close(code=4000 + r.status if r.status < 1000 else 4000)
        except Exception:
            pass
        return

    # The viewer sends nothing; this only finishes when the socket closes.
    closed = asyncio.ensure_future(sock.receive())
    try:
        while not closed.done():
            chunk = await asyncio.to_thread(stream.read)
            if not chunk:
                break
            await sock.send_bytes(chunk)
    except Exception:  # viewer gone mid-send
        pass
    finally:
        closed.cancel()
        forget()
        stream.log_end()
        try:
            await sock.close()
        except Exception:
            pass
