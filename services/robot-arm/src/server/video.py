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

  GET /cameras/{name}/video.h264?res=480p|720p|1080p&fps=1..30[&kbps=200..8000]
      Without kbps ("Auto"): constant quality (CRF) under a per-resolution
      ceiling, so a still scene costs little. With kbps: that bitrate is the
      target and the ceiling, chosen by the operator in BIMS.
      Annex-B H.264 byte stream: an access-unit delimiter before every frame,
      SPS/PPS before every keyframe, a keyframe every 2 s. Constrained Baseline
      (no B-frames), so any browser decoder takes it with no reordering delay.
      CORS open (Access-Control-Allow-Origin: *): the browser reads it with
      fetch() + WebCodecs, and the credential is in the query, never a cookie.
  GET /cameras/video/status
      Whether ffmpeg/libx264 are present, the open streams with their measured
      fps and bitrate, the stream cap and the SoC temperature.

Heat guards (the Pi is fanless): no new stream at or above VIDEO_REFUSE_C
(default 82 C); an open stream ends at or above VIDEO_STOP_C (default 84 C),
and the browser falls back to JPEG frames. At most VIDEO_MAX_STREAMS (3)
encoders at once.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse

try:  # pragma: no cover - the Pi package layout
    from . import cameras as _cameras  # type: ignore
except Exception:  # pragma: no cover - standalone import
    _cameras = None  # type: ignore

router = APIRouter()


def _env_float(key: str, default: float) -> float:
    try:
        return float(os.environ.get(key, "") or default)
    except ValueError:
        return default


MAX_STREAMS = int(_env_float("VIDEO_MAX_STREAMS", 3))
REFUSE_C = _env_float("VIDEO_REFUSE_C", 82.0)
STOP_C = _env_float("VIDEO_STOP_C", 84.0)
THREADS = int(_env_float("VIDEO_X264_THREADS", 2))

# Output height per choice; width follows the camera's aspect (scale=-2:h).
RESOLUTIONS = {"480p": 480, "720p": 720, "1080p": 1080}
# Bitrate ceiling per choice (kbit/s) at 30 fps, scaled down with fps. The
# public route measured ~4.5 Mbit/s, so 1080p30 stays under it. A still scene
# encodes far below these; they only bite while the arm moves.
MAX_KBPS = {"480p": 900, "720p": 1800, "1080p": 3500}
CRF = 25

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


class _Stream:
    def __init__(self, camera: str, res: str, fps: int, worker: Any, kbps: Optional[int] = None) -> None:
        self.camera = camera
        self.res = res
        self.fps = fps
        self.kbps = kbps  # None = Auto (CRF under MAX_KBPS)
        self.worker = worker
        self.started_at = time.time()
        self.frames_in = 0
        self.bytes_out = 0
        self.ended: Optional[str] = None
        self._stop = threading.Event()
        self._proc: Optional[subprocess.Popen] = None
        self._stderr: deque[str] = deque(maxlen=20)
        self._recent: deque[tuple[float, int, int]] = deque(maxlen=64)  # (t, frames_in, bytes_out)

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
        if self.kbps:
            kbps = self.kbps
            rate = ["-b:v", f"{kbps}k", "-maxrate", f"{kbps}k", "-bufsize", f"{kbps}k"]
        else:
            kbps = max(200, round(MAX_KBPS[self.res] * max(self.fps, 10) / 30))
            rate = ["-crf", str(CRF), "-maxrate", f"{kbps}k", "-bufsize", f"{kbps}k"]
        info = _ffmpeg()
        vf = f"scale=-2:{out_h}:flags=fast_bilinear,format=yuv420p" if out_h != height else "format=yuv420p"
        cmd = [
            info["path"], "-hide_banner", "-loglevel", "error",
            "-f", "rawvideo", "-pix_fmt", "yuyv422" if fmt == "yuyv" else "bgr24",
            "-video_size", f"{width}x{height}", "-framerate", str(self.fps), "-i", "pipe:0",
            "-an", "-vf", vf, "-filter_threads", "1",
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
            "-profile:v", "baseline", "-threads", str(THREADS),
            *rate,
            "-g", str(self.fps * 2), "-keyint_min", str(self.fps),
            "-x264-params", "aud=1:repeat-headers=1",
            info["fps_flag"], "passthrough" if info["fps_flag"] == "-fps_mode" else "0",
            "-flush_packets", "1", "-f", "h264", "pipe:1",
        ]
        self._proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0
        )
        threading.Thread(target=self._drain_stderr, name=f"video-err-{self.camera}", daemon=True).start()
        # The first frame goes in before the feeder starts: one writer at a time.
        self._feed_frame(fmt, raw)
        threading.Thread(target=self._feed, args=(first.seq,), name=f"video-feed-{self.camera}", daemon=True).start()

    def _feed_frame(self, fmt: str, raw: Any) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise BrokenPipeError
        proc.stdin.write(memoryview(raw).cast("B") if raw.flags["C_CONTIGUOUS"] else raw.tobytes())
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
                    self.ended = "camera stopped producing frames"
                    break
                last_seq = frame.seq
                fmt, raw = frame.raw_frame()
                if (fmt, *frame.shape) != self._in:
                    self.ended = "camera format changed"
                    break
                self._feed_frame(fmt, raw)
                now = time.monotonic()
                if now - last_temp_check > 5.0:
                    last_temp_check = now
                    t = _temp_c()
                    if t is not None and t >= STOP_C:
                        self.ended = f"Pi at {t} C; video stopped"
                        break
        except (BrokenPipeError, OSError, ValueError):
            if self.ended is None:
                self.ended = "encoder exited"
        finally:
            self.close()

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
        if chunk:
            self.bytes_out += len(chunk)
            self._recent.append((time.monotonic(), self.frames_in, self.bytes_out))
        return chunk

    def close(self) -> None:
        self._stop.set()
        proc = self._proc
        if proc is None:
            return
        for pipe in (proc.stdin,):
            try:
                if pipe:
                    pipe.close()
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

    def status(self) -> dict[str, Any]:
        fps = kbps = None
        if len(self._recent) >= 2:
            (t0, f0, b0), (t1, f1, b1) = self._recent[0], self._recent[-1]
            if t1 - t0 > 0.5:
                fps = round((f1 - f0) / (t1 - t0), 1)
                kbps = round((b1 - b0) * 8 / 1000 / (t1 - t0))
        return {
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
            "ended": self.ended,
            "stderr": list(self._stderr)[-3:],
        }


_CORS = {"Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "X-Accel-Buffering": "no"}


def _refuse(status: int, message: str) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status, headers=_CORS)


@router.get("/cameras/video/status")
def video_status() -> JSONResponse:
    info = _ffmpeg()
    with _streams_lock:
        streams = [s.status() for s in _streams.values()]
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
        },
        headers=_CORS,
    )


@router.get("/cameras/{name}/video.h264")
async def video_stream(
    name: str,
    res: str = Query("720p"),
    fps: int = Query(15, ge=1, le=60),
    kbps: Optional[int] = Query(None, ge=200, le=8000),
):
    global _next_id
    if res not in RESOLUTIONS:
        return _refuse(400, f"res must be one of {', '.join(RESOLUTIONS)}")
    info = _ffmpeg()
    if not info["path"]:
        return _refuse(503, "ffmpeg is not installed on the Pi")
    if not info["libx264"]:
        return _refuse(503, "this ffmpeg has no libx264 encoder")
    t = _temp_c()
    if t is not None and t >= REFUSE_C:
        return _refuse(503, f"Pi at {t} C; video refused until it cools below {REFUSE_C} C")
    worker = _worker(name)
    if worker is None:
        return _refuse(404, f"no camera named {name!r}")
    fps = max(1, min(int(fps), int(getattr(worker.spec, "fps", 30) or 30)))

    with _streams_lock:
        if len(_streams) >= MAX_STREAMS:
            return _refuse(429, f"{MAX_STREAMS} video streams already open")
        _next_id += 1
        sid = _next_id
        stream = _Stream(name, res, fps, worker, kbps)
        _streams[sid] = stream

    def _forget() -> None:
        stream.close()
        with _streams_lock:
            _streams.pop(sid, None)

    try:
        await asyncio.to_thread(stream.start)
    except HTTPException as exc:
        _forget()
        return _refuse(exc.status_code, str(exc.detail))
    except Exception as exc:  # ffmpeg failed to start
        _forget()
        return _refuse(500, f"encoder failed to start: {exc}")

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
            _forget()

    return StreamingResponse(body(), media_type="video/h264", headers=_CORS)
