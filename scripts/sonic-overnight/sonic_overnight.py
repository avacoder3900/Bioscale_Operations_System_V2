"""
Unattended Sonic Fingerprint recording session (2026-12-09).

The laptop sits next to the SPUs with the measurement mic (Dayton iMM-6C) plugged
in. For every round, for every SPU in the list, one at a time:

  0. (once, at the start) record 2 min of the room as the quiet baseline, and load
     the Sonic assay A78C7989 fresh onto every online SPU
  1. wait until the unit is idle (BIMS -> Particle get_state)
  1b. listen 15 s: if the room is louder than the baseline, wait (up to 10 min)
  2. start recording (WAV, mono, 48 kHz, 16-bit PCM = lossless)
  3. ask BIMS to start a remote Sonic run (run_screen "2,1,A78C7989")
  4. poll the unit until it is idle again, then record a few more seconds
  5. keep the WAV locally, upload it to BIMS in parts against that SPU
     (BIMS stores it, records the session and analyzes it)

Rounds interleave the units (every SPU once, then every SPU again), so slow changes
in the room over the night are spread across all of them.

Commands:
  python sonic_overnight.py devices            list input devices
  python sonic_overnight.py check              mic level test + every SPU reachable / idle
  python sonic_overnight.py run [--start-at 20:00]
  python sonic_overnight.py upload             retry uploads that did not finish

Settings: sonic-overnight.json next to this script (or --config path).
Endpoints: /api/agent/validation/sonic/run and /upload (agent API key from .env).
"""
from __future__ import annotations

import argparse
import ctypes
import datetime as dt
import hashlib
import json
import os
import queue
import re
import secrets
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
PART_BYTES = 4 * 1024 * 1024  # BIMS takes parts up to 4 MB (Vercel caps bodies at 4.5 MB)

DEFAULTS = {
    "bims": "https://bioscale-operations-system-mongodb.vercel.app",
    "envFile": "C:/Users/pewme/Documents/Brevitest/Repo/Bioscale_Operations_System_V2_master/.env",
    "spus": "auto",
    "candidates": [],
    "runsPerSpu": 3,
    "micName": "",
    "sampleRate": 48000,
    "preRollS": 5,
    "postRollS": 10,
    "pollS": 10,
    "busyWithinS": 120,
    "maxRunMin": 25,
    "idleWaitMin": 15,
    "gapS": 30,
    "loadAssay": True,
    "loadWaitS": 60,
    "ambientStartS": 120,
    "quietListenS": 15,
    "quietMarginDb": 6,
    "quietWaitMin": 10,
    "label": "Overnight Sonic baseline",
    "outDir": "C:/Users/pewme/Documents/Brevitest/Sonic Fingerprint Validation/overnight",
}


# ---------------------------------------------------------------- settings / log


def load_config(path: Path) -> dict:
    cfg = dict(DEFAULTS)
    if path.exists():
        cfg.update(json.loads(path.read_text(encoding="utf-8")))
    if cfg["spus"] != "auto":
        cfg["spus"] = [str(s).strip() for s in cfg["spus"] if str(s).strip()]
    cfg["candidates"] = [str(s).strip() for s in cfg["candidates"] if str(s).strip()]
    return cfg


def discover(cfg: dict, bims: "Bims", say=print) -> list[str]:
    """spus = "auto": every candidate that answers (online). Busy ones are kept; each run waits for idle."""
    if cfg["spus"] != "auto":
        return cfg["spus"]
    online = []
    for spu in cfg["candidates"]:
        st = bims.state(spu)
        if st.get("reachable"):
            online.append(spu)
            say(f"  {spu}: online, {'idle' if st.get('idle') else 'busy (mode %s)' % st.get('mode')}")
        else:
            say(f"  {spu}: offline ({st.get('error')})")
    return online


def agent_key(env_file: str) -> str:
    """AGENT_API_KEY from .env (written as `AGENT_API_KEY = value`, CRLF, maybe quoted)."""
    if os.environ.get("AGENT_API_KEY"):
        return os.environ["AGENT_API_KEY"].strip()
    for line in Path(env_file).read_text(encoding="utf-8").splitlines():
        m = re.match(r'^\s*AGENT_API_KEY\s*=\s*"?([^"\r\n]*)"?', line)
        if m:
            return m.group(1).strip()
    raise SystemExit(f"AGENT_API_KEY not found in {env_file}")


class Log:
    def __init__(self, out_dir: Path):
        out_dir.mkdir(parents=True, exist_ok=True)
        self.text = open(out_dir / "session.log", "a", encoding="utf-8")
        self.events = open(out_dir / "events.jsonl", "a", encoding="utf-8")

    def say(self, msg: str) -> None:
        line = f"{dt.datetime.now():%Y-%m-%d %H:%M:%S}  {msg}"
        print(line, flush=True)
        self.text.write(line + "\n")
        self.text.flush()

    def event(self, kind: str, **data) -> None:
        self.events.write(json.dumps({"at": dt.datetime.now().isoformat(timespec="seconds"), "kind": kind, **data}) + "\n")
        self.events.flush()


def keep_awake() -> None:
    """Belt and braces on top of the power plan: no system sleep while this runs (Windows)."""
    try:
        ES_CONTINUOUS, ES_SYSTEM_REQUIRED = 0x80000000, 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    except Exception:
        pass


# ---------------------------------------------------------------- BIMS


class Bims:
    def __init__(self, base: str, key: str):
        self.base = base.rstrip("/")
        self.key = key

    def call(self, method: str, path: str, body=None, raw: bytes | None = None, timeout=90):
        headers = {"x-api-key": self.key}
        data = None
        if raw is not None:
            data = raw
            headers["content-type"] = "application/octet-stream"
        elif body is not None:
            data = json.dumps(body).encode()
            headers["content-type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            text = e.read().decode("utf-8", "replace")
            try:
                return e.code, json.loads(text)
            except ValueError:
                return e.code, {"error": text[:300]}

    def state(self, spu: str) -> dict:
        try:
            code, j = self.call("GET", f"/api/agent/validation/sonic/run?spu={urllib.parse.quote(spu)}", timeout=40)
        except Exception as e:  # network
            return {"reachable": False, "error": f"BIMS unreachable: {e}"}
        if code != 200:
            return {"reachable": False, "error": f"HTTP {code}: {j.get('error') or j.get('message') or j}"}
        return j

    def start(self, spu: str, note: str) -> tuple[int, dict]:
        return self.call("POST", "/api/agent/validation/sonic/run", {"spu": spu, "note": note}, timeout=60)

    def load_assay(self, spu: str) -> tuple[int, dict]:
        return self.call("POST", "/api/agent/validation/sonic/assay", {"spu": spu}, timeout=60)

    def upload(self, wav: Path, spu: str, notes: str, log: Log) -> dict:
        data = wav.read_bytes()
        sha = hashlib.sha256(data).hexdigest()
        upload_id = "ovn_" + secrets.token_hex(8)
        parts = [data[i : i + PART_BYTES] for i in range(0, len(data), PART_BYTES)]
        for n, chunk in enumerate(parts):
            for attempt in range(1, 5):
                try:
                    code, j = self.call("PUT", f"/api/agent/validation/sonic/upload?uploadId={upload_id}&part={n}", raw=chunk, timeout=120)
                    if code == 200:
                        break
                    err = f"HTTP {code}: {j.get('error') or j}"
                except Exception as e:
                    err = str(e)
                log.say(f"    part {n + 1}/{len(parts)} failed (try {attempt}): {err}")
                time.sleep(10 * attempt)
            else:
                raise RuntimeError(f"part {n + 1} of {len(parts)} would not upload")
        body = {"uploadId": upload_id, "parts": len(parts), "size": len(data), "sha256": sha, "spu": spu, "fileName": wav.name, "notes": notes}
        for attempt in range(1, 5):
            try:
                code, j = self.call("POST", "/api/agent/validation/sonic/upload", body, timeout=120)
                if code == 200:
                    return j
                err = f"HTTP {code}: {j.get('error') or j}"
                if code in (400, 401, 404, 409):
                    raise RuntimeError(err)
            except RuntimeError:
                raise
            except Exception as e:
                err = str(e)
            log.say(f"    finish failed (try {attempt}): {err}")
            time.sleep(15 * attempt)
        raise RuntimeError(f"BIMS would not store the recording: {err}")


# ---------------------------------------------------------------- audio


def sd():
    import sounddevice  # imported late so `--help` works without it

    return sounddevice


def find_mic(name: str) -> tuple[int, dict]:
    """The measurement mic: the configured name, else the one USB-ish input that is not the laptop's own array."""
    devs = [(i, d) for i, d in enumerate(sd().query_devices()) if d["max_input_channels"] > 0]
    hostapis = sd().query_hostapis()
    mme = [(i, d) for i, d in devs if hostapis[d["hostapi"]]["name"] == "MME"] or devs
    if name:
        hits = [(i, d) for i, d in mme if name.lower() in d["name"].lower()]
        if not hits:
            raise RuntimeError(f'no input device matching "{name}" (plug in the mic, or run `devices`)')
        return hits[0]
    builtin = re.compile(r"microphone array|intel|realtek|sound mapper|stereo mix|primary", re.I)
    hits = [(i, d) for i, d in mme if not builtin.search(d["name"])]
    if not hits:
        raise RuntimeError("the measurement mic is not plugged in (only the laptop's own inputs are present)")
    return hits[0]


class Recorder:
    """Streams the mic straight into a WAV file (a crash still leaves everything up to that moment)."""

    def __init__(self, device: int, rate: int, path: Path):
        self.path = path
        self.rate = rate
        self.q: queue.Queue = queue.Queue()
        self.status_flags: list[str] = []
        self.wav = wave.open(str(path), "wb")
        self.wav.setnchannels(1)
        self.wav.setsampwidth(2)
        self.wav.setframerate(rate)
        self.stream = sd().RawInputStream(device=device, samplerate=rate, channels=1, dtype="int16", callback=self._cb, blocksize=0)
        self.writer = threading.Thread(target=self._write, daemon=True)
        self.frames = 0

    def _cb(self, indata, frames, t, status):
        if status:
            self.status_flags.append(str(status))
        self.q.put(bytes(indata))

    def _write(self):
        while True:
            b = self.q.get()
            if b is None:
                return
            self.wav.writeframes(b)
            self.frames += len(b) // 2

    def start(self):
        self.writer.start()
        self.stream.start()

    def stop(self) -> float:
        try:
            self.stream.stop()
            self.stream.close()
        finally:
            self.q.put(None)
            self.writer.join(timeout=30)
            self.wav.close()
        return self.frames / self.rate


def level_test(device: int, rate: int, seconds: float = 5.0) -> tuple[float, float]:
    import numpy as np

    x = sd().rec(int(seconds * rate), samplerate=rate, channels=1, dtype="int16", device=device)
    sd().wait()
    f = x.astype("float64").ravel() / 32768.0
    rms = 20 * np.log10(max(np.sqrt(np.mean(f * f)), 1e-9))
    peak = 20 * np.log10(max(np.max(np.abs(f)), 1e-9))
    return float(rms), float(peak)


def ambient(device: int, rate: int, seconds: float, path: Path | None) -> dict:
    """Record the room (no SPU running). 1 s blocks -> median / 90th pct / loudest block, dBFS RMS."""
    import numpy as np

    x = sd().rec(int(seconds * rate), samplerate=rate, channels=1, dtype="int16", device=device)
    sd().wait()
    if path is not None:
        path.parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(x.tobytes())
    f = x.astype("float64").ravel() / 32768.0
    blocks = f[: len(f) // rate * rate].reshape(-1, rate)
    db = 10 * np.log10(np.maximum((blocks * blocks).mean(axis=1), 1e-18))
    return {
        "median": round(float(np.median(db)), 1),
        "p90": round(float(np.percentile(db, 90)), 1),
        "max": round(float(db.max()), 1),
        "peak": round(float(20 * np.log10(max(np.abs(f).max(), 1e-9))), 1),
    }


def noisy(now: dict, base: dict, margin: float) -> bool:
    """Louder than the baseline: the typical level up by `margin`, or 1 s in 10 up by 2x margin."""
    return now["median"] > base["median"] + margin or now["p90"] > base["median"] + 2 * margin


# ---------------------------------------------------------------- one run


def safe(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", s)


def wait_idle(bims: Bims, spu: str, minutes: float, poll: float, log: Log) -> dict:
    deadline = time.time() + minutes * 60
    while True:
        st = bims.state(spu)
        if st.get("reachable") and st.get("idle"):
            return st
        if time.time() > deadline:
            return st
        time.sleep(poll)


def one_run(cfg: dict, bims: Bims, log: Log, spu: str, rnd: int, out_dir: Path, pending: Path) -> str:
    """Returns 'done' | 'retry' (try again later) | 'skip' (do not retry)."""
    total = cfg["runsPerSpu"]
    tag = f"{spu} round {rnd}/{total}"
    st = wait_idle(bims, spu, cfg["idleWaitMin"], cfg["pollS"], log)
    if not (st.get("reachable") and st.get("idle")):
        log.say(f"{tag}: not ready ({st.get('error') or 'mode %s' % st.get('mode')}), will retry later")
        log.event("not_ready", spu=spu, round=rnd, state=st)
        return "retry"

    try:
        dev, info = find_mic(cfg["micName"])
    except Exception as e:
        log.say(f"{tag}: {e}")
        log.event("mic_missing", spu=spu, round=rnd, error=str(e))
        return "retry"

    noise_note = ""
    base = cfg.get("_baseline")
    if base:
        waited = 0.0
        while True:
            now = ambient(dev, cfg["sampleRate"], cfg["quietListenS"], out_dir / "ambient" / f"{safe(spu)}_r{rnd}_{dt.datetime.now():%H%M%S}.wav")
            log.event("ambient", spu=spu, round=rnd, level=now, baseline=base)
            if not noisy(now, base, cfg["quietMarginDb"]):
                break
            if waited >= cfg["quietWaitMin"] * 60:
                log.say(f"{tag}: room still louder than the baseline after {cfg['quietWaitMin']} min ({now}), running anyway")
                noise_note = " · room louder than baseline before the run"
                break
            log.say(f"{tag}: room louder than the baseline ({now['median']} / {now['p90']} dBFS vs {base['median']}), waiting 1 min")
            time.sleep(60)
            waited += 60 + cfg["quietListenS"]

    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    wav = out_dir / f"{safe(spu)}_r{rnd}_{stamp}.wav"
    note = f"{cfg['label']} · round {rnd}/{total} · remote start run_screen 2,1,A78C7989 · {info['name']} · WAV {cfg['sampleRate']} Hz 16-bit{noise_note}"
    rec = Recorder(dev, cfg["sampleRate"], wav)
    rec.start()
    t0 = time.time()
    log.say(f"{tag}: recording {wav.name}")
    time.sleep(cfg["preRollS"])

    code, r = bims.start(spu, note)
    if not r.get("queued"):
        rec.stop()
        wav.unlink(missing_ok=True)
        err = r.get("error") or f"HTTP {code}"
        retry = r.get("retryable", code >= 500)
        log.say(f"{tag}: run NOT started: {err}{' (will retry)' if retry else ' (skipped)'}")
        log.event("start_refused", spu=spu, round=rnd, code=code, response=r)
        return "retry" if retry else "skip"
    log.say(f"{tag}: run started at {r.get('requestedAt')}")

    # Busy, then idle again = the run is over. Unreachable polls are tolerated (Wi-Fi blips).
    seen_busy = False
    started = time.time()
    end_reason = "timeout"
    while time.time() - started < cfg["maxRunMin"] * 60:
        time.sleep(cfg["pollS"])
        st = bims.state(spu)
        if not st.get("reachable"):
            continue
        if not st.get("idle"):
            seen_busy = True
        elif seen_busy:
            end_reason = "idle"
            break
        elif time.time() - started > cfg["busyWithinS"]:
            end_reason = "never_busy"
            break
    time.sleep(cfg["postRollS"])
    seconds = rec.stop()
    flags = sorted(set(rec.status_flags))
    log.say(f"{tag}: recording stopped ({seconds:.0f} s, end: {end_reason}{', audio flags: ' + ', '.join(flags) if flags else ''})")
    log.event("recorded", spu=spu, round=rnd, file=wav.name, seconds=round(seconds, 1), end=end_reason, audioFlags=flags, runStart=r.get("requestedAt"), t0=t0)

    if end_reason == "never_busy":
        log.say(f"{tag}: the unit never left idle; recording kept locally but not uploaded, will retry the run")
        return "retry"

    upload_and_log(cfg, bims, log, spu, rnd, wav, note + ("" if end_reason == "idle" else f" · ended by {end_reason}"), pending)
    return "done"


def upload_and_log(cfg, bims, log, spu, rnd, wav: Path, notes: str, pending: Path) -> bool:
    try:
        res = bims.upload(wav, spu, notes, log)
        ok = res.get("analyzed")
        log.say(f"    uploaded {wav.name} -> session {res.get('sessionId')} ({'analyzed' if ok else 'analysis: ' + str(res.get('analysisError'))})")
        log.event("uploaded", spu=spu, round=rnd, file=wav.name, result=res)
        return True
    except Exception as e:
        log.say(f"    upload of {wav.name} failed: {e} (kept for `upload`)")
        log.event("upload_failed", spu=spu, round=rnd, file=wav.name, error=str(e))
        with open(pending, "a", encoding="utf-8") as f:
            f.write(json.dumps({"spu": spu, "round": rnd, "file": str(wav), "notes": notes}) + "\n")
        return False


# ---------------------------------------------------------------- commands


def cmd_devices(cfg):
    for i, d in enumerate(sd().query_devices()):
        if d["max_input_channels"] > 0:
            api = sd().query_hostapis()[d["hostapi"]]["name"]
            print(f"{i:3d}  {api:18s}  {d['name']}  ({int(d['default_samplerate'])} Hz)")
    try:
        i, d = find_mic(cfg["micName"])
        print(f"\nMeasurement mic picked: #{i} {d['name']}")
    except Exception as e:
        print(f"\n{e}")


def cmd_check(cfg, bims: Bims) -> bool:
    ok = True
    try:
        dev, info = find_mic(cfg["micName"])
        a = ambient(dev, cfg["sampleRate"], 30, None)
        peak = a["peak"]
        print(f"Mic: {info['name']}")
        print(f"Room, 30 s: typical {a['median']} dBFS, loudest second {a['max']} dBFS, peak {peak} dBFS")
        if a["max"] > a["median"] + 2 * cfg["quietMarginDb"]:
            print("  The room had a loud moment while listening (a sound well above its typical level).")
        if peak > -1:
            print("  WARNING: the input clips; lower the Windows input level for this mic")
    except Exception as e:
        print(f"Mic: {e}")
        ok = False
    if cfg["spus"] == "auto":
        print(f"\nChecking {len(cfg['candidates'])} candidate SPUs (online ones get tested):")
        cfg["spus"] = discover(cfg, bims)
    if not cfg["spus"]:
        print("No SPUs to test.")
        ok = False
    print(f"\n{'SPU':10s} {'reachable':10s} {'idle':6s} detail")
    for spu in cfg["spus"]:
        st = bims.state(spu)
        good = st.get("reachable") and st.get("idle")
        ok = ok and bool(good)
        print(f"{spu:10s} {str(bool(st.get('reachable'))):10s} {str(bool(st.get('idle'))):6s} {st.get('spuUdi') or ''} {st.get('error') or ('mode %s' % st.get('mode'))}")
    n = len(cfg["spus"]) * cfg["runsPerSpu"]
    print(f"\n{n} runs planned ({len(cfg['spus'])} SPUs x {cfg['runsPerSpu']}). Ready: {'yes' if ok else 'NO'}")
    return ok


def cmd_run(cfg, bims: Bims, start_at: str | None):
    out_dir = Path(cfg["outDir"])
    log = Log(out_dir)
    pending = out_dir / "pending-uploads.jsonl"
    keep_awake()
    if start_at:
        h, m = map(int, start_at.split(":"))
        now = dt.datetime.now()
        at = now.replace(hour=h, minute=m, second=0, microsecond=0)
        if at < now:
            at += dt.timedelta(days=1)
        log.say(f"Waiting until {at:%Y-%m-%d %H:%M} to start")
        while dt.datetime.now() < at:
            time.sleep(min(30, max(1, (at - dt.datetime.now()).total_seconds())))
    if cfg["spus"] == "auto":
        log.say(f"Finding online SPUs among {len(cfg['candidates'])} candidates")
        cfg["spus"] = discover(cfg, bims, log.say)
        if not cfg["spus"]:
            log.say("No SPU is online. Nothing to record.")
            return
    try:
        dev, info = find_mic(cfg["micName"])
        base = ambient(dev, cfg["sampleRate"], cfg["ambientStartS"], out_dir / "ambient" / "baseline_start.wav")
        cfg["_baseline"] = base
        log.say(f"Room baseline ({cfg['ambientStartS']} s): typical {base['median']} dBFS, 90% {base['p90']}, loudest second {base['max']}, peak {base['peak']}")
        log.event("baseline", level=base, mic=info["name"])
        if base["max"] > base["median"] + 2 * cfg["quietMarginDb"]:
            log.say("  a loud moment happened during the baseline; the typical level is still used")
    except Exception as e:
        log.say(f"Room baseline failed ({e}); runs will start without the quiet check")
        log.event("baseline_failed", error=str(e))

    if cfg["loadAssay"]:
        log.say("Loading the Sonic assay A78C7989 onto every online SPU")
        for spu in cfg["spus"]:
            ok = False
            for attempt in range(1, 4):
                try:
                    code, r = bims.load_assay(spu)
                except Exception as e:
                    code, r = 0, {"error": str(e)}
                log.event("assay_load", spu=spu, attempt=attempt, code=code, response=r)
                if r.get("requested"):
                    ok = True
                    break
                time.sleep(5)
            log.say(f"  {spu}: {'load requested' if ok else 'load NOT requested: ' + str(r.get('error'))}")
        log.say(f"Waiting {cfg['loadWaitS']} s for the downloads to finish")
        time.sleep(cfg["loadWaitS"])

    log.say(f"Session start: {len(cfg['spus'])} SPUs x {cfg['runsPerSpu']} rounds -> {out_dir}")
    log.event("session_start", config={k: v for k, v in cfg.items() if k != "envFile"})

    done: dict[tuple[str, int], str] = {}
    for rnd in range(1, cfg["runsPerSpu"] + 1):
        queue_ = list(cfg["spus"])
        tries: dict[str, int] = {}
        while queue_:
            spu = queue_.pop(0)
            try:
                outcome = one_run(cfg, bims, log, spu, rnd, out_dir, pending)
            except Exception as e:
                log.say(f"{spu} round {rnd}: error {e}")
                log.event("error", spu=spu, round=rnd, error=str(e), trace=traceback.format_exc())
                outcome = "retry"
            if outcome == "retry":
                tries[spu] = tries.get(spu, 0) + 1
                if tries[spu] < 3:
                    queue_.append(spu)  # later in this round
                else:
                    log.say(f"{spu} round {rnd}: gave up after 3 tries")
                    outcome = "failed"
            done[(spu, rnd)] = outcome
            if queue_:
                time.sleep(cfg["gapS"])

    finished = sum(1 for v in done.values() if v == "done")
    log.say(f"Session end: {finished} of {len(cfg['spus']) * cfg['runsPerSpu']} runs recorded")
    for (spu, rnd), v in sorted(done.items()):
        if v != "done":
            log.say(f"  missing: {spu} round {rnd} ({v})")
    log.event("session_end", results={f"{s}#{r}": v for (s, r), v in done.items()})
    keep_awake()


def cmd_upload(cfg, bims: Bims):
    out_dir = Path(cfg["outDir"])
    log = Log(out_dir)
    pending = out_dir / "pending-uploads.jsonl"
    if not pending.exists():
        print("Nothing pending.")
        return
    rows = [json.loads(l) for l in pending.read_text(encoding="utf-8").splitlines() if l.strip()]
    pending.rename(pending.with_suffix(f".{dt.datetime.now():%H%M%S}.done"))
    for r in rows:
        upload_and_log(cfg, bims, log, r["spu"], r["round"], Path(r["file"]), r["notes"], pending)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["devices", "check", "run", "upload"])
    ap.add_argument("--config", default=str(HERE / "sonic-overnight.json"))
    ap.add_argument("--start-at", help="HH:MM, local time; waits until then")
    a = ap.parse_args()
    cfg = load_config(Path(a.config))
    if a.command == "devices":
        return cmd_devices(cfg)
    bims = Bims(cfg["bims"], agent_key(cfg["envFile"]))
    if a.command == "check":
        sys.exit(0 if cmd_check(cfg, bims) else 1)
    if a.command == "run":
        return cmd_run(cfg, bims, a.start_at)
    if a.command == "upload":
        return cmd_upload(cfg, bims)


if __name__ == "__main__":
    main()
