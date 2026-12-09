#!/usr/bin/env python3
"""
OT-2 unified bridge daemon (OT2-BRIDGE-1 + OT2-BRIDGE-2).

REPLACES scripts/scanner-bridge.py. Runs on the OT-2's internal Pi at
/data/ot2-bridge/. Outbound-only: the robot polls BIMS, BIMS never dials in.

Three loops (threads):
  1. Command long-poll  — POST /api/agent/ot2/poll, executes claimed commands:
       kind 'http'      → relay request to the local robot HTTP API (:31950)
       kind 'sweep'     → full on-robot scanner sweep (maintenance run + serial
                          scanner), per-slot progress POSTs, pause/cancel honored
       kind 'deck_scan' → single-position move + scan, barcode in the result
     Only ONE command executes at a time; the long-poll resumes afterwards.
  2. Legacy scanner trigger loop — identical to scanner-bridge.py (poll
     /api/agent/scanner/triggers, serial scan, POST /api/agent/scanner/event)
     so per-slot rescans + teach test-scans keep working untouched.
  3. Heartbeat every HEARTBEAT_INTERVAL_S with metadata.health = the robot's
     local GET /health snapshot, and metadata.link = interface / tailscale /
     poll telemetry (OT2-LOG-1; BIMS samples it into robot_link_samples).
  4. (OT2-TAILNET-5 S5, optional) the /bridge job server — a stdlib
     ThreadingHTTPServer on 127.0.0.1:31960 that Tailscale serves at
     https://ot2-<slot>.tailf65a70.ts.net/bridge/. A browser on the tailnet
     submits the SAME job kinds straight to the robot. Direct jobs enter the
     SAME in-process queue as the long-polled commands and run on the SAME
     single worker, through the SAME handlers — so queue and /bridge jobs are
     strictly serial. Only started when BRIDGE_TOKEN_SECRET is set; without it
     the daemon behaves exactly like 1.0 (no listening socket at all). See the
     "Tailnet job server" section below for the endpoint + token contract.

Configuration (env vars; run.sh sources .env):
  BIMS_BASE_URL             e.g. https://bims.brevitest.com         (required)
  BIMS_AGENT_API_KEY        AGENT_API_KEY value from BIMS env       (required)
  BRIDGE_DEVICE_ID          e.g. ot2-b07-bridge                     (required)
  SCANNER_DEVICE_ID         legacy trigger-loop identity, e.g. ot2-b07-scanner
                            (default: BRIDGE_DEVICE_ID with -bridge → -scanner)
  SCANNER_SERIAL_PORT       e.g. /dev/ttyACM0                       (required)
  SCANNER_BAUD              default 9600
  OT2_BASE_URL              default http://localhost:31950
  POLL_WAIT_MS              default 18000 (server-side long-poll hold)
  TRIGGER_POLL_INTERVAL_MS  default 500 (legacy trigger queue poll; paused
                            while a step run is active, 1.7.2)
                            The command long-poll and the heartbeat POST are
                            paused too while a step run is active (1.7.3); the
                            heartbeat's link samples wait in
                            BRIDGE_JOURNAL_DIR/held-samples.jsonl and go up
                            after the run.
  STEP_RUN_MARKER           default /run/ot2-step-run-active (step runner marker)
  HEARTBEAT_INTERVAL_S      default 10
  SCAN_TIMEOUT_S            default 3 (max wait for serial response)
  BRIDGE_TOKEN_SECRET       OT2_BRIDGE_TOKEN_SECRET value from BIMS env. Set =
                            the /bridge job server starts. Unset = no job
                            server (queue line only, byte-identical to 1.0).
  BRIDGE_ROBOT_ID           optional: the robot's BIMS _id. When set, a /bridge
                            token must also carry this robotId (deviceId =
                            BRIDGE_DEVICE_ID is always checked).
  BRIDGE_JOB_SERVER_PORT    default 31960 (bound on 127.0.0.1 only)
  BRIDGE_ALLOWED_ORIGINS    optional comma list of extra exact CORS origins
  ARM_PI_URLS               OPTIONAL (1.7.0), e.g. http://169.254.42.1:8000 — the robot-arm Pi on
                            this robot's USB-B cable. Set ONLY on the OT-2 cabled to the arm Pi
                            (B07 as of 2026-11-06). When set, a thread long-polls the Pi for scan
                            requests (GET /ot2/loop/scan-request), reads the scanner and posts the
                            barcode back over the cable (POST /ot2/loop/scan), and says hello every
                            30 s. Unset (every other robot) = no thread, no change: the daemon
                            behaves exactly as 1.6.0. The queue's read_scanner / scan_at_pause stay.
  BRIDGE_JOURNAL_DIR        default /data/ot2-bridge — journal.jsonl (ring of
                            the last report attempts) + retry.jsonl (failed job
                            reports), OT2-LOG-1. Unwritable = both off, logged
                            once; the daemon runs exactly as before.

Dependencies (Python 3.7+):
  pip install pyserial requests

Run:
  python3 ot2-bridge.py     (normally via run.sh / ot2-bridge.service)
  python3 ot2-bridge.py --mint-token sweep,scan
                            print a 5-min /bridge token signed with
                            BRIDGE_TOKEN_SECRET for THIS robot (curl smoke test)
"""

import os
import sys
import glob
import re
import time
import calendar
import json
import hmac
import base64
import hashlib
import secrets
import signal
import logging
import threading
import subprocess
import urllib.parse
from collections import OrderedDict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional, Tuple

try:
    import serial  # pyserial
except ImportError:
    print("ERROR: pyserial not installed. Run: pip install pyserial requests", file=sys.stderr)
    sys.exit(1)

try:
    import requests
except ImportError:
    print("ERROR: requests not installed. Run: pip install pyserial requests", file=sys.stderr)
    sys.exit(1)


# 1.1 = OT2-TAILNET-5 S5: the optional /bridge job server + the shared worker
# queue. The long-poll, the handlers and every BIMS report are unchanged.
# 1.3 = OT2-LOG-1 L3: heartbeat metadata.link (interface / tailscale / poll
# telemetry) + the local report journal and job-report retry queue. The job
# path and every report's return/error semantics are unchanged.
# 1.4 = ARM-WAX-LOOP-B (docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md §5.5): two queue-line
# commands for the robot-arm wax-fill loop that runs ONE protocol run per loop —
# read_scanner (trigger + read the scanner over serial, no maintenance run, no motion:
# the protocol itself parks the gantry at the scan position) and write_file (the
# instruction record /data/arm_loop.json the running protocol polls after each pause).
VERSION = "ot2-bridge/1.7.3"  # 1.7.3: bridge quiet during a Step Program run: no command long-poll, no heartbeat POST; one link sample a minute held on disk (fsync) and sent in order after the run (protocol mode and idle unchanged); 1.7.2: the scanner trigger poll pauses while a Step Program run is active (same local marker; protocol mode and idle unchanged); 1.7.1: the heartbeat skips GET /runs while a Step Program run is active (stepactive marker; otherwise unchanged); 1.7.0: OPTIONAL barcode over the arm Pi's USB cable (ARM_PI_URLS; unset = off, behaves as 1.6.0); 1.6.0: non-blocking robot-server restart + 'restarting' in the heartbeat (B14 restart storm 2026-11-03); 1.5.0: scan_at_pause (the arm loop's scan read the moment the run pauses at the scan position); 1.4.0: read_scanner + write_file

# Waveshare GM-class trigger command (returns decoded payload over serial).
# 0x7E 0x00 0x08 0x01 0x00 0x02 0x01 0xAB 0xCD
TRIGGER_BYTES = bytes([0x7E, 0x00, 0x08, 0x01, 0x00, 0x02, 0x01, 0xAB, 0xCD])

# Fixed ACK packet the scanner emits in response to TRIGGER_BYTES (manual page 25).
# Always prepended to the decoded barcode bytes — strip it before returning text.
TRIGGER_ACK = bytes([0x02, 0x00, 0x00, 0x01, 0x00, 0x33, 0x31])


def _decoded_payload(buf: bytearray) -> bytes:
    """Bytes after the fixed trigger ACK, whitespace/CRLF-stripped. Empty means
    the scanner ACKed the trigger but hasn't sent the decoded barcode YET — the
    decode lags the ACK by tens of ms, so the read loop must keep waiting until
    this is non-empty (or the deadline), NOT break on the ACK alone."""
    p = buf[len(TRIGGER_ACK):] if buf.startswith(TRIGGER_ACK) else buf
    return bytes(p).strip()

# Configuration ---------------------------------------------------------------
BIMS_BASE_URL = os.environ.get("BIMS_BASE_URL", "").rstrip("/")
API_KEY = os.environ.get("BIMS_AGENT_API_KEY", "")
BRIDGE_DEVICE_ID = os.environ.get("BRIDGE_DEVICE_ID", "")


def _default_scanner_device_id(bridge_id: str) -> str:
    if bridge_id.endswith("-bridge"):
        return bridge_id[: -len("-bridge")] + "-scanner"
    return (bridge_id + "-scanner") if bridge_id else "unknown-scanner"


SCANNER_DEVICE_ID = os.environ.get("SCANNER_DEVICE_ID", "") or _default_scanner_device_id(BRIDGE_DEVICE_ID)
SERIAL_PORT = os.environ.get("SCANNER_SERIAL_PORT", "")
BAUD = int(os.environ.get("SCANNER_BAUD", "9600"))
OT2_BASE_URL = os.environ.get("OT2_BASE_URL", "http://localhost:31950").rstrip("/")
POLL_WAIT_MS = int(os.environ.get("POLL_WAIT_MS", "18000"))
TRIGGER_POLL_INTERVAL = int(os.environ.get("TRIGGER_POLL_INTERVAL_MS", "500")) / 1000.0
HEARTBEAT_INTERVAL = int(os.environ.get("HEARTBEAT_INTERVAL_S", "10"))
# Read window per scan. MUST be >= the scanner's "Single Scanning Time" (5s
# default, see manual Appendix A). In Command Mode each trigger makes the
# scanner scan for up to that long; a 3s window cut off decodes that landed at
# 3-5s (marginally-aimed positions) and reported them as "empty (ACK only)".
SCAN_TIMEOUT = float(os.environ.get("SCAN_TIMEOUT_S", "5.5"))

# /bridge job server (OT2-TAILNET-5 S5). Empty secret = the server never starts.
BRIDGE_TOKEN_SECRET = os.environ.get("BRIDGE_TOKEN_SECRET", "")
BRIDGE_ROBOT_ID = os.environ.get("BRIDGE_ROBOT_ID", "")
JOB_SERVER_HOST = "127.0.0.1"  # never 0.0.0.0 — Tailscale serve is the only way in
JOB_SERVER_PORT = int(os.environ.get("BRIDGE_JOB_SERVER_PORT", "31960"))
# 1.7.0, OPTIONAL: the arm Pi on this robot's USB-B cable. Empty = the feature is off.
ARM_PI_URLS = tuple(u.strip().rstrip("/") for u in os.environ.get("ARM_PI_URLS", "").split(",") if u.strip())
BRIDGE_ALLOWED_ORIGINS = tuple(
    o.strip().rstrip("/") for o in os.environ.get("BRIDGE_ALLOWED_ORIGINS", "").split(",") if o.strip()
)

# A scanner USB re-enumeration (bumped cable, flaky hub) invalidates the open
# file handle. Reads/writes on the dead fd raise termios.error/OSError — NOT
# serial.SerialException — so they must not be treated as "scan didn't decode":
# the handle is dead and udev has likely pointed /dev/scanner at a NEW ttyACM
# node. Any device-level failure therefore drops the handle and reopens. The
# observed disconnect->re-enumerate gap is ~2s, so the ladder spans that.
PORT_OPEN_ATTEMPTS = int(os.environ.get("SCANNER_PORT_OPEN_ATTEMPTS", "3"))
PORT_REOPEN_DELAY_S = float(os.environ.get("SCANNER_PORT_REOPEN_DELAY_S", "1.0"))
# Marks a scan that failed because the PORT is down, as opposed to a scan that
# ran fine but decoded nothing. The two demand opposite responses: a no-decode
# is worth rastering the gantry for, a dead port never is.
PORT_ERROR_PREFIX = "scanner port error: "

# The real "is a maintenance run open" endpoint. NOT "/maintenance_runs/current"
# — that string is captured by the /maintenance_runs/{runId} route as a run
# literally named "current", so it always 404s ("Run current was not found")
# whether or not a run is open. Using it made stale-run detection permanently
# blind, which is how a stuck maintenance run escalated to a wedged engine.
MAINT_CURRENT_RUN = "/maintenance_runs/current_run"

# Search-raster fallback: when the on-point scan fails (barcode placement varies
# + the acrylic deck has optical imperfections), the gantry rasters a small grid
# around the taught point, scanning at each stop (scanner keeps re-triggering).
# First hit wins. dz is applied as z - dz (CLOSER = better focus through acrylic).
# Order = focus-only first (acrylic optics often just need a nearer focus,
# operator-confirmed), then a 3x3 grid in x/y for placement drift. Env-tunable.
SEARCH_STEP_MM = int(os.environ.get("SEARCH_STEP_MM", "4"))      # +/- grid step (x and y)
SEARCH_DWELL_S = float(os.environ.get("SEARCH_DWELL_S", "1.8"))  # listen per grid stop


def _build_search_offsets(step: int) -> list:
    grid = [(dx, dy) for dy in (-step, 0, step) for dx in (-step, 0, step)
            if not (dx == 0 and dy == 0)]  # 8 points around center
    offs = [(0, 0, 8), (0, 0, 16)]              # focus closer, on-center
    offs += [(dx, dy, 0) for (dx, dy) in grid]  # 3x3 grid at taught z
    offs += [(dx, dy, 8) for (dx, dy) in grid]  # 3x3 grid one focus-step closer
    return offs


SEARCH_OFFSETS = _build_search_offsets(SEARCH_STEP_MM)

# How long the BIMS long-poll HTTP request may take end-to-end. Must exceed
# POLL_WAIT_MS (server holds up to 20s) plus network/cold-start headroom.
POLL_HTTP_TIMEOUT_S = 25
# Relay timeout for kind:'http' commands against the local robot API —
# matches proxy.ts's default AbortSignal of 30s.
RELAY_TIMEOUT_S = 30
# Error-backoff for every loop.
ERROR_BACKOFF_S = 2.0
# Pause idle-loop re-post interval (sweep).
PAUSE_POLL_S = 2.0

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("ot2-bridge")


def require_env() -> None:
    missing = [k for k in ("BIMS_BASE_URL", "BIMS_AGENT_API_KEY", "BRIDGE_DEVICE_ID", "SCANNER_SERIAL_PORT")
               if not os.environ.get(k)]
    if missing:
        log.error("Missing required env vars: %s", ", ".join(missing))
        sys.exit(2)


# Link telemetry + report journal (OT2-LOG-1 L3) ------------------------------
# Every outbound BIMS report (command poll, heartbeat, scanner event, job
# progress/result) goes through _bims_post, which appends one line per attempt
# to a local JSONL ring and keeps the counters the heartbeat ships in
# metadata.link. Failed job progress/result posts (network error or 5xx) also
# go to a retry queue that is replayed, in order, after the next heartbeat
# that gets through (B7); polls and heartbeats are never queued. _bims_post
# returns / raises exactly what requests.post did, so no report path changes.
# The legacy 500 ms trigger poll is deliberately NOT journaled (it would churn
# the ring in minutes).
JOURNAL_DIR = os.environ.get("BRIDGE_JOURNAL_DIR", "/data/ot2-bridge")
JOURNAL_PATH = os.path.join(JOURNAL_DIR, "journal.jsonl")
RETRY_PATH = os.path.join(JOURNAL_DIR, "retry.jsonl")
JOURNAL_KEEP = 2000          # lines kept when the ring is rewritten...
JOURNAL_ROTATE_AT = 2500     # ...which happens once it grows past this
RETRY_MAX_ATTEMPTS = 5       # replays per queued post before it is dropped
RETRY_MAX_QUEUED = 300       # oldest queued posts dropped past this
LINK_PROBE_CACHE_S = 30.0    # ip/iw/nmcli/tailscale results reused this long
LINK_PROBE_TIMEOUT_S = 2.0   # per subprocess
LINK_PROBE_BUDGET_S = 3.0    # all subprocess probes of one collection together
TAILSCALE_BIN = "/data/tailscale/tailscale"
TAILSCALE_SOCK = "/data/tailscale/tailscaled.sock"  # ot2-tailscale.service's --socket

_DAEMON_STARTED_AT = time.time()
_LINK_LOCK = threading.Lock()
# pollRttMs = the last EMPTY long-poll's time beyond the server hold (see
# _poll_command); the error counts are since the previous heartbeat was built.
_LINK_COUNTERS = {"pollRttMs": None, "pollErrors": 0, "hbErrors": 0}
_LINK_CACHE = {"at": None, "iface": None, "tailscale": None}
_LINK_WORK = {"queue": None}  # main() drops the WorkQueue here; busy age + depth come from it
_SCRIPT_SHA256 = {}           # {"v": hex | None} once computed


def _url_path(url: str) -> str:
    try:
        return urllib.parse.urlsplit(url).path or url
    except Exception:
        return url


class ReportJournal:
    """Append-only JSONL ring of outbound report attempts. Thread-safe. A
    directory that cannot be created or written turns it into a no-op after
    one warning — a dev box without /data runs exactly as before."""

    def __init__(self, path: str, keep: int, rotate_at: int):
        self.path = path
        self.keep = keep
        self.rotate_at = rotate_at
        self._lock = threading.Lock()
        self._lines = None  # line count; None until the file is first opened
        self._disabled = False

    def _ready(self) -> bool:
        if self._disabled:
            return False
        if self._lines is not None:
            return True
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            n = 0
            if os.path.exists(self.path):
                with open(self.path, "rb") as f:
                    n = sum(1 for _ in f)
            with open(self.path, "a"):
                pass
            self._lines = n
            return True
        except Exception as e:
            self._disabled = True
            log.warning("report journal off (%s not writable: %s)", self.path, e)
            return False

    def append(self, entry: dict) -> None:
        with self._lock:
            if not self._ready():
                return
            try:
                with open(self.path, "a") as f:
                    f.write(json.dumps(entry, separators=(",", ":")) + "\n")
                self._lines += 1
                if self._lines > self.rotate_at:
                    self._rotate()
            except Exception as e:
                self._disabled = True
                log.warning("report journal off (%s: %s)", self.path, e)

    def _rotate(self) -> None:
        with open(self.path, "r") as f:
            tail = f.readlines()[-self.keep:]
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            f.writelines(tail)
        os.replace(tmp, self.path)
        self._lines = len(tail)


class RetryQueue:
    """Failed job progress/result posts, oldest first, replayed after the next
    heartbeat that gets through. File-backed (one JSON line per post) so a
    daemon restart keeps them; same no-op fallback as the journal."""

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._items = None  # None until the file is first read
        self._disabled = False

    def _ready(self) -> bool:
        if self._disabled:
            return False
        if self._items is not None:
            return True
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            items = []
            if os.path.exists(self.path):
                with open(self.path, "r") as f:
                    for line in f:
                        line = line.strip()
                        if line:
                            try:
                                items.append(json.loads(line))
                            except Exception:
                                pass
            with open(self.path, "a"):
                pass
            self._items = items
            if items:
                log.info("retry queue: %d job report(s) queued before this start", len(items))
            return True
        except Exception as e:
            self._disabled = True
            log.warning("retry queue off (%s not writable: %s)", self.path, e)
            return False

    def _rewrite(self) -> None:
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            for it in self._items:
                f.write(json.dumps(it, separators=(",", ":")) + "\n")
        os.replace(tmp, self.path)

    def push(self, kind: str, url: str, body: dict) -> None:
        """Queue one post. The worker thread calls this right after its own
        attempts failed, so the happy path is a single append."""
        entry = {"t": round(time.time(), 3), "kind": kind, "url": _url_path(url), "body": body, "attempts": 0}
        with self._lock:
            if not self._ready():
                return
            try:
                self._items.append(entry)
                if len(self._items) > RETRY_MAX_QUEUED:
                    for it in self._items[:-RETRY_MAX_QUEUED]:
                        _journal_line(it["kind"], it["url"], None, 0.0, "dropped: retry queue full")
                    del self._items[:-RETRY_MAX_QUEUED]
                    self._rewrite()
                else:
                    with open(self.path, "a") as f:
                        f.write(json.dumps(entry, separators=(",", ":")) + "\n")
            except Exception as e:
                self._disabled = True
                log.warning("retry queue off (%s: %s)", self.path, e)

    def depth(self) -> int:
        with self._lock:
            return len(self._items) if self._ready() else 0

    def replay(self) -> None:
        """Heartbeat thread, right after a heartbeat got through. Oldest first;
        the pass stops at the first network/5xx failure (the link is still bad)
        so order is kept for the next pass. A 4xx means BIMS already has the
        result or the job is gone — dropped, exactly as the helpers do."""
        replayed = 0
        while True:
            with self._lock:
                if not self._ready() or not self._items:
                    break
                item = self._items[0]  # only this thread removes items
            status, retry = None, False
            try:
                r = _bims_post(item["kind"], BIMS_BASE_URL + item["url"], item["body"], timeout=10,
                               replay=item.get("attempts", 0) + 1)
                status = r.status_code
                retry = status >= 500
            except Exception:
                retry = True
            with self._lock:
                try:
                    if retry:
                        item["attempts"] = item.get("attempts", 0) + 1
                        if item["attempts"] >= RETRY_MAX_ATTEMPTS:
                            log.warning("dropping queued %s %s after %d replay attempts",
                                        item["kind"], item["url"], item["attempts"])
                            _journal_line(item["kind"], item["url"], status, 0.0,
                                          "dropped after {} replay attempts".format(item["attempts"]))
                            self._items.pop(0)
                    else:
                        replayed += 1
                        self._items.pop(0)
                    self._rewrite()
                except Exception as e:
                    self._disabled = True
                    log.warning("retry queue off (%s: %s)", self.path, e)
                    break
            if retry:
                break
        if replayed:
            log.info("replayed %d queued job report(s)", replayed)


_JOURNAL = ReportJournal(JOURNAL_PATH, JOURNAL_KEEP, JOURNAL_ROTATE_AT)
_RETRY = RetryQueue(RETRY_PATH)


# 1.7.3 — held link samples. While a step run keeps the bridge quiet, BIMS gets
# no heartbeat and so writes no robot_link_samples row. Once every
# HELD_SAMPLE_GAP_S (BIMS's own sampling gap) the heartbeat's link block is
# appended here instead, one JSON line, flushed + fsynced. After the run, every
# heartbeat that gets through also sends what is held, oldest first, in batches
# to POST /api/agent/robot-link/samples as source 'daemon' rows carrying the
# heartbeat metadata; BIMS stores them exactly as the live sampler would have,
# stamped with the time they were taken. Nothing is ever dropped: a failed
# batch (network error or any HTTP error) stays at the head and is retried with
# backoff; a row BIMS refuses on its own (e.g. older than a day) moves to
# held-samples.rejected.jsonl, never deleted. A BIMS that does not take held
# rows yet (answers "paths must be ...") counts as a failure, so the rows wait.
# Separate from RetryQueue on purpose: that one drops after 5 tries / 300 rows.
HELD_SAMPLES_PATH = os.path.join(JOURNAL_DIR, "held-samples.jsonl")
HELD_REJECTED_PATH = os.path.join(JOURNAL_DIR, "held-samples.rejected.jsonl")
HELD_SAMPLE_GAP_S = 55.0
HELD_SEND_BATCH = 100
HELD_BACKOFF_MIN_S = 10.0
HELD_BACKOFF_MAX_S = 300.0
HELD_SAMPLES_ROUTE = "/api/agent/robot-link/samples"


def _append_durable(path: str, lines: list) -> None:
    with open(path, "a") as f:
        for line in lines:
            f.write(line + "\n")
        f.flush()
        os.fsync(f.fileno())


def _iso_utc(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + ".{:03d}Z".format(int((t % 1) * 1000))


class HeldSampleOutbox:
    """Link samples held on disk during a step run, sent in order afterwards.
    Thread-safe. If the file cannot be written the rows are kept in memory
    (one warning), so a dev box without /data still never drops one."""

    def __init__(self, path: str, rejected_path: str):
        self.path = path
        self.rejected_path = rejected_path
        self._lock = threading.Lock()
        self._items = None  # None until the file is first read
        self._file_ok = True
        self._last_held = None  # time.monotonic() of the last held row
        self._failures = 0
        self._next_try = 0.0  # time.monotonic() before which flush() does nothing

    def _ready(self) -> None:
        if self._items is not None:
            return
        items = []
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            if os.path.exists(self.path):
                bad = []
                with open(self.path, "r") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            items.append(json.loads(line))
                        except Exception:
                            bad.append(line)  # a torn last line from a power cut
                if bad:
                    _append_durable(self.rejected_path, [json.dumps({"reason": "unreadable line", "line": b}) for b in bad])
            if items:
                log.info("held samples: %d link sample(s) held before this start", len(items))
        except Exception as e:
            self._file_ok = False
            log.warning("held samples kept in memory only (%s: %s)", self.path, e)
        self._items = items

    def _rewrite(self) -> None:
        if not self._file_ok:
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            for it in self._items:
                f.write(json.dumps(it, separators=(",", ":")) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)

    def depth(self) -> int:
        with self._lock:
            self._ready()
            return len(self._items)

    def hold_due(self, now: Optional[float] = None) -> bool:
        t = time.monotonic() if now is None else now
        return self._last_held is None or t - self._last_held >= HELD_SAMPLE_GAP_S

    def hold(self, row: dict, now: Optional[float] = None) -> None:
        """Append one row (durable before this returns, when the file works)."""
        with self._lock:
            self._ready()
            self._items.append(row)
            self._last_held = time.monotonic() if now is None else now
            if self._file_ok:
                try:
                    _append_durable(self.path, [json.dumps(row, separators=(",", ":"))])
                except Exception as e:
                    self._file_ok = False
                    log.warning("held samples kept in memory only (%s: %s)", self.path, e)

    def _failed(self, why: str) -> None:
        self._failures += 1
        wait = min(HELD_BACKOFF_MAX_S, HELD_BACKOFF_MIN_S * (2 ** (self._failures - 1)))
        self._next_try = time.monotonic() + wait
        log.warning("held samples: send failed (%s); %d held, next try in %.0f s", why, len(self._items), wait)

    def flush(self) -> int:
        """Heartbeat thread, after a heartbeat got through. Sends everything
        held, oldest first; stops at the first failure. Returns rows sent."""
        sent = 0
        with self._lock:
            self._ready()
            if not self._items or time.monotonic() < self._next_try:
                return 0
            while self._items:
                batch = self._items[:HELD_SEND_BATCH]
                try:
                    r = _bims_post("held_samples", BIMS_BASE_URL + HELD_SAMPLES_ROUTE, {"samples": batch}, timeout=15)
                except Exception as e:
                    self._failed("{}: {}".format(type(e).__name__, str(e)[:120]))
                    break
                if r.status_code >= 400:
                    self._failed("HTTP {}".format(r.status_code))
                    break
                try:
                    rejected = (r.json() or {}).get("rejected") or []
                except Exception:
                    rejected = []
                if rejected and any(str(x.get("reason", "")).startswith("paths must be") for x in rejected):
                    self._failed("BIMS does not take held samples yet")
                    break
                try:
                    if rejected:
                        lines = []
                        for x in rejected:
                            i = x.get("index")
                            if isinstance(i, int) and 0 <= i < len(batch):
                                lines.append(json.dumps({"reason": x.get("reason"), "row": batch[i]}))
                        if lines and self._file_ok:
                            _append_durable(self.rejected_path, lines)
                        log.warning("held samples: BIMS refused %d row(s), kept in %s", len(rejected), self.rejected_path)
                    del self._items[:len(batch)]
                    self._rewrite()
                except Exception as e:
                    self._file_ok = False
                    log.warning("held samples kept in memory only (%s: %s)", self.path, e)
                sent += len(batch) - len(rejected)
                self._failures = 0
                self._next_try = 0.0
        if sent:
            log.info("held samples: sent %d link sample(s) held during a step run", sent)
        return sent


def held_sample_row(metadata: dict, at: float) -> dict:
    """The row POST /api/agent/robot-link/samples stores like a live heartbeat
    sample: only what daemonSampleFromHeartbeat reads."""
    engine = metadata.get("engine") or {}
    return {
        "deviceId": BRIDGE_DEVICE_ID,
        "at": _iso_utc(at),
        "source": "daemon",
        "metadata": {
            "link": metadata.get("link") or {},
            "engine": {"engineOk": engine.get("engineOk", True) is not False},
            "health": bool(metadata.get("health")),
            "version": metadata.get("version"),
        },
    }


_HELD = HeldSampleOutbox(HELD_SAMPLES_PATH, HELD_REJECTED_PATH)


def _journal_line(kind: str, url: str, status: Optional[int], ms: float, err: Optional[str],
                  replay: Optional[int] = None) -> None:
    entry = {"t": round(time.time(), 3), "kind": kind, "url": _url_path(url), "status": status,
             "ms": ms, "err": err}
    if replay:
        entry["replay"] = replay
    _JOURNAL.append(entry)


def _bims_post(kind: str, url: str, body: dict, timeout: float, replay: Optional[int] = None):
    """requests.post to BIMS with one journal line per attempt and the link
    counters. Returns the Response or raises exactly like requests.post, so
    every caller keeps its own retry/error rules."""
    t0 = time.monotonic()
    status, err = None, None
    try:
        r = requests.post(url, headers=_bims_headers(), data=json.dumps(body), timeout=timeout)
        status = r.status_code
        return r
    except Exception as e:
        err = "{}: {}".format(type(e).__name__, str(e)[:160])
        raise
    finally:
        ms = round((time.monotonic() - t0) * 1000.0, 1)
        failed = err is not None or (status is not None and status >= 400)
        if failed and kind in ("poll", "heartbeat"):
            with _LINK_LOCK:
                _LINK_COUNTERS["pollErrors" if kind == "poll" else "hbErrors"] += 1
        _journal_line(kind, url, status, ms, err, replay)


def _quiet(fn, default=None):
    """Run a probe; any failure (missing tool, odd output) yields default."""
    try:
        return fn()
    except Exception:
        return default


def _run_probe(argv: list, deadline: float) -> Optional[str]:
    """stdout of a probe command; None when the tool is missing, exits non-zero,
    times out (LINK_PROBE_TIMEOUT_S) or the collection budget is already spent."""
    remaining = deadline - time.monotonic()
    if remaining <= 0.05:
        return None
    try:
        p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=min(LINK_PROBE_TIMEOUT_S, remaining))
    except Exception:
        return None
    if p.returncode != 0:
        return None
    return p.stdout.decode("utf-8", "replace")


def _read_file(path: str) -> Optional[str]:
    try:
        with open(path, "r") as f:
            return f.read()
    except Exception:
        return None


def _null_iface() -> dict:
    return {"default": None, "eth0": {"carrier": None, "ip": None},
            "wlan0": {"ip": None, "rssi": None, "freq": None}}


def _null_tailscale() -> dict:
    return {"direct": None, "relay": None, "curAddr": None, "handshakeAgeS": None}


def _probe_iface(deadline: float) -> dict:
    out = _null_iface()
    # BusyBox ip (no -br): "default via 192.168.1.1 dev wlan0  src 192.168.1.59 ..."
    route = _run_probe(["ip", "route", "show", "default"], deadline)
    if route:
        m = re.search(r"\bdev\s+(\S+)", route)
        if m:
            out["default"] = m.group(1)
    # "1" = cable up. The read fails (EINVAL) while the interface is admin-down.
    carrier = _read_file("/sys/class/net/eth0/carrier")
    if carrier is not None:
        out["eth0"]["carrier"] = carrier.strip() == "1"
    elif os.path.isdir("/sys/class/net/eth0"):
        out["eth0"]["carrier"] = False
    # "2: eth0: <...>" then "    inet 169.254.199.218/16 ..." — one call, both ifaces.
    addrs = _run_probe(["ip", "-4", "addr", "show"], deadline)
    if addrs:
        cur = None
        for line in addrs.splitlines():
            m = re.match(r"^\d+:\s+([^:@\s]+)", line)
            if m:
                cur = m.group(1)
                continue
            m = re.match(r"^\s+inet\s+(\d+\.\d+\.\d+\.\d+)", line)
            if m and cur in ("eth0", "wlan0") and out[cur]["ip"] is None:
                out[cur]["ip"] = m.group(1)
    # iw: "signal: -54 dBm" + "freq: 2462" in one call (nmcli's SIGNAL is a %).
    link = _run_probe(["iw", "dev", "wlan0", "link"], deadline)
    if link:
        m = re.search(r"^\s*signal:\s*(-?\d+)\s*dBm", link, re.M)
        if m:
            out["wlan0"]["rssi"] = int(m.group(1))
        m = re.search(r"^\s*freq:\s*(\d+)", link, re.M)
        if m:
            out["wlan0"]["freq"] = int(m.group(1))
    if out["wlan0"]["rssi"] is None:
        # " wlan0: 0000   56.  -54.  -256 ..." = status, link quality, level (dBm), noise
        m = re.search(r"^\s*wlan0:\s*\S+\s+-?\d+\.?\s+(-?\d+)\.?", _read_file("/proc/net/wireless") or "", re.M)
        if m:
            out["wlan0"]["rssi"] = int(m.group(1))
    if out["wlan0"]["freq"] is None:
        # "*:72:2462 MHz" for the AP in use. --rescan no: never stall the radio.
        wifi = _run_probe(["nmcli", "-t", "-f", "IN-USE,SIGNAL,FREQ", "dev", "wifi", "list", "--rescan", "no"],
                          deadline)
        for line in (wifi or "").splitlines():
            m = re.match(r"^\*:\d*:(\d+)", line)
            if m:
                out["wlan0"]["freq"] = int(m.group(1))
                break
    return out


_GO_TIME_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$")


def _go_time_to_epoch(s) -> Optional[float]:
    """RFC 3339 as Go prints it (fractional seconds, Z or ±hh:mm). Go's zero
    time (0001-01-01) means 'never' → None."""
    m = _GO_TIME_RE.match(s or "")
    if not m or s.startswith("0001-"):
        return None
    t = calendar.timegm(time.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S"))
    tz = m.group(2) or "Z"
    if tz != "Z":
        off = int(tz[1:3]) * 3600 + int(tz[4:6]) * 60
        t -= off if tz[0] == "+" else -off
    return float(t)


def _probe_tailscale(deadline: float) -> dict:
    out = _null_tailscale()
    raw = _run_probe([TAILSCALE_BIN, "--socket=" + TAILSCALE_SOCK, "status", "--json"], deadline)
    if not raw:
        return out
    st = _quiet(lambda: json.loads(raw)) or {}
    me = st.get("Self") or {}
    out["relay"] = me.get("Relay") or None  # home DERP region, e.g. "dfw"
    # CurAddr / LastHandshake describe the path TO a node, so on Self they are
    # always "" / zero. The live path is the Active peer with the newest
    # handshake (the iMac, or a browser on the tailnet): CurAddr set = direct
    # UDP, empty = through DERP.
    best, best_t = None, None
    for p in [me] + list((st.get("Peer") or {}).values()):
        if not isinstance(p, dict) or (p is not me and not p.get("Active")):
            continue
        t = _go_time_to_epoch(p.get("LastHandshake"))
        if t is not None and (best_t is None or t > best_t):
            best, best_t = p, t
    if best is not None:
        out["curAddr"] = best.get("CurAddr") or None
        out["direct"] = bool(best.get("CurAddr"))
        out["handshakeAgeS"] = round(max(0.0, time.time() - best_t), 1)
    return out


def _script_sha256() -> Optional[str]:
    """sha256 of this script as started (computed once) — the connectivity page
    keys daemon changes on it, next to VERSION."""
    if "v" not in _SCRIPT_SHA256:
        def digest():
            with open(os.path.abspath(__file__), "rb") as f:
                return hashlib.sha256(f.read()).hexdigest()
        _SCRIPT_SHA256["v"] = _quiet(digest)
    return _SCRIPT_SHA256["v"]


def collect_link_telemetry() -> dict:
    """metadata.link for the heartbeat (OT2-LOG-1 §2/§3, source 'daemon').
    Heartbeat thread only — never the worker. The subprocess probes (ip, iw,
    nmcli, tailscale) share one LINK_PROBE_BUDGET_S budget and their result is
    reused for LINK_PROBE_CACHE_S, so a 10 s heartbeat does not fork them every
    time; the counters are fresh and reset here, i.e. they count since the
    previous heartbeat was built. Every field degrades to null — a dev box
    without NetworkManager / iw / tailscale yields nulls, never an exception."""
    now = time.monotonic()
    if _LINK_CACHE["at"] is None or now - _LINK_CACHE["at"] >= LINK_PROBE_CACHE_S:
        deadline = now + LINK_PROBE_BUDGET_S
        _LINK_CACHE["iface"] = _quiet(lambda: _probe_iface(deadline)) or _null_iface()
        _LINK_CACHE["tailscale"] = _quiet(lambda: _probe_tailscale(deadline)) or _null_tailscale()
        _LINK_CACHE["at"] = now
    with _LINK_LOCK:
        bims = dict(_LINK_COUNTERS)
        _LINK_COUNTERS["pollErrors"] = 0
        _LINK_COUNTERS["hbErrors"] = 0
    work = _LINK_WORK["queue"]
    worker = _quiet(work.link_stats) if work is not None else None
    return {
        "iface": _LINK_CACHE["iface"],
        "tailscale": _LINK_CACHE["tailscale"],
        "bims": bims,
        "worker": worker or {"busyAgeS": None, "queueDepth": None},
        "daemon": {
            "version": VERSION,
            "sha256": _script_sha256(),
            "uptimeS": round(time.time() - _DAEMON_STARTED_AT, 1),
            "journalBacklog": _quiet(_RETRY.depth, 0),
        },
    }


# BIMS HTTP helpers -----------------------------------------------------------
def _bims_headers() -> dict:
    return {"x-agent-api-key": API_KEY, "Content-Type": "application/json"}


def _post_event(payload: dict) -> bool:
    kind = "heartbeat" if payload.get("eventType") == "heartbeat" else "event"
    try:
        r = _bims_post(kind, "{}/api/agent/scanner/event".format(BIMS_BASE_URL), payload, timeout=10)
        if r.status_code >= 400:
            log.warning("event POST %s: %s", r.status_code, r.text[:200])
            return False
        return True
    except Exception as e:
        log.warning("event POST failed: %s", e)
        return False


def _claim_triggers(max_n: int = 5) -> list:
    try:
        r = requests.post(
            "{}/api/agent/scanner/triggers".format(BIMS_BASE_URL),
            headers=_bims_headers(),
            data=json.dumps({"deviceId": SCANNER_DEVICE_ID, "max": max_n}),
            timeout=10,
        )
        if r.status_code >= 400:
            log.warning("trigger poll %s: %s", r.status_code, r.text[:200])
            return []
        body = r.json() or {}
        return body.get("triggers", []) or []
    except Exception as e:
        log.warning("trigger poll failed: %s", e)
        return []


def _poll_command() -> Optional[dict]:
    """Long-poll BIMS for the next command. Raises on network failure."""
    t0 = time.monotonic()
    r = _bims_post("poll", "{}/api/agent/ot2/poll".format(BIMS_BASE_URL),
                   {"deviceId": BRIDGE_DEVICE_ID, "waitMs": POLL_WAIT_MS}, timeout=POLL_HTTP_TIMEOUT_S)
    if r.status_code >= 400:
        log.warning("command poll %s: %s", r.status_code, r.text[:200])
        return None
    body = r.json() or {}
    cmd = body.get("command")
    if cmd is None:
        # An empty poll was held server-side for ~POLL_WAIT_MS, so what is
        # left beyond the hold is the real round trip: network + Atlas + any
        # cold start. The route re-checks every 250 ms and gives up within one
        # step of its deadline, so the hold is waitMs - 125 ms ± 125 ms. A poll
        # that returns a command ended at an unknown point in the hold, so it
        # says nothing about the link and is not measured.
        with _LINK_LOCK:
            _LINK_COUNTERS["pollRttMs"] = round(
                max(0.0, (time.monotonic() - t0) * 1000.0 - (POLL_WAIT_MS - 125)), 1)
    return cmd


def _post_result(command_id: str, payload: dict) -> bool:
    """Complete/fail a command. Retries a couple of times — losing a result
    leaves the BIMS caller hanging until its own timeout."""
    # A /bridge job running on the worker reports to its own sibling endpoint
    # (and its local job record). Queue commands never match — this is a
    # thread-local lookup that is None outside a direct job.
    job = _direct_job_for(command_id)
    if job is not None:
        return _report_direct_result(job, payload)
    url = "{}/api/agent/ot2/commands/{}/result".format(BIMS_BASE_URL, command_id)
    for attempt in range(3):
        try:
            r = _bims_post("job_result", url, payload, timeout=10)
            if r.status_code < 500:
                if r.status_code >= 400:
                    # 404/409 = command already terminal (expired) — stop retrying.
                    log.warning("result POST %s for %s: %s", r.status_code, command_id, r.text[:200])
                return r.status_code < 400
        except Exception as e:
            log.warning("result POST failed (attempt %d): %s", attempt + 1, e)
        time.sleep(2)
    # Every attempt was a network error or 5xx: queue it for replay after the
    # next heartbeat that gets through (BIMS de-duplicates results).
    _RETRY.push("job_result", url, payload)
    return False


def _post_progress(command_id: str, payload: dict) -> Tuple[bool, bool]:
    """POST sweep progress; returns (pauseRequested, cancelRequested) echoed
    by BIMS. A 409 means the command went terminal server-side — treat as
    cancel. Network blips return (False, False) so one drop doesn't abort."""
    job = _direct_job_for(command_id)
    if job is not None:
        return _report_direct_progress(job, payload)
    url = "{}/api/agent/ot2/commands/{}/progress".format(BIMS_BASE_URL, command_id)
    try:
        r = _bims_post("job_progress", url, payload, timeout=10)
        try:
            body = r.json() or {}
        except Exception:
            body = {}
        if r.status_code >= 400:
            log.warning("progress POST %s: %s", r.status_code, r.text[:200])
            if r.status_code >= 500:
                _RETRY.push("job_progress", url, payload)
            return bool(body.get("pauseRequested")), bool(body.get("cancelRequested", True))
        return bool(body.get("pauseRequested")), bool(body.get("cancelRequested"))
    except Exception as e:
        log.warning("progress POST failed: %s", e)
        _RETRY.push("job_progress", url, payload)
        return False, False


# OT-2 local HTTP API ----------------------------------------------------------
class RobotCommandError(Exception):
    pass


def ot2_request(method: str, path: str, body=None, timeout: float = RELAY_TIMEOUT_S):
    """Issue a request against the local robot API with the opentrons-version
    header (the robot rejects unversioned requests)."""
    if not path.startswith("/"):
        path = "/" + path
    headers = {"opentrons-version": "3"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body)
    return requests.request(method.upper(), OT2_BASE_URL + path, headers=headers, data=data, timeout=timeout)


def robot_health() -> Optional[dict]:
    try:
        r = ot2_request("GET", "/health", timeout=5)
        if r.status_code >= 400:
            return None
        return r.json()
    except Exception:
        return None


def engine_health() -> dict:
    """Readiness probe BEYOND /health. /health stays 200 even when the run
    engine is hung (a gantry command blocked at the hardware level), so we poke
    the run endpoints with short timeouts — a timeout/5xx here is the signal of
    a hung server, and we report any non-idle run so the UI can show 'busy'.

    Returns: {engineOk, protocolRun: status|None, maintenanceRun: status|None}.
    engineOk=False means the engine did not answer promptly = needs a restart."""
    if step_run_active():
        return _engine_health_during_step_run()
    out = {"engineOk": True, "protocolRun": None, "maintenanceRun": None}
    try:
        r = ot2_request("GET", "/runs", timeout=5)
        if r.status_code < 400:
            body = r.json() or {}
            href = ((body.get("links") or {}).get("current") or {}).get("href") or ""
            cid = href.rsplit("/", 1)[-1] if href else None
            if cid:
                for run in (body.get("data") or []):
                    if run.get("id") == cid:
                        out["protocolRun"] = run.get("status")
        else:
            out["engineOk"] = False
    except Exception:
        out["engineOk"] = False
    try:
        r = ot2_request("GET", MAINT_CURRENT_RUN, timeout=5)
        if r.status_code == 404:
            out["maintenanceRun"] = None
        elif r.status_code < 400:
            out["maintenanceRun"] = ((r.json() or {}).get("data") or {}).get("status", "open")
        else:
            out["engineOk"] = False
    except Exception:
        out["engineOk"] = False
    out["restarting"] = restart_state()  # 1.6.0: BIMS shows "Restarting" instead of "Engine hung"
    return out


# 1.7.1 — Step Program runs (services/ot2-step-runner, same machine). While one
# is active the runner rewrites this tmpfs marker every 5 s (stepactive.py) and
# deletes it when the run ends. A step run holds a maintenance run, so no
# protocol run can be running: the heartbeat skips GET /runs (~94 KB on B07)
# and repeats the last protocolRun it read. Only a marker younger than
# STEP_RUN_FRESH_S counts, so a runner that dies without deleting it stops the
# skip within 15 s. No marker (every Protocol-mode heartbeat) = engine_health
# exactly as in 1.7.0.
STEP_RUN_MARKER = os.environ.get("STEP_RUN_MARKER", "/run/ot2-step-run-active")
STEP_RUN_FRESH_S = 15.0


def step_run_active(now: Optional[float] = None) -> bool:
    """True while the step runner's marker is fresh. Same rule as stepactive.is_active."""
    try:
        age = (time.time() if now is None else now) - os.path.getmtime(STEP_RUN_MARKER)
    except Exception:
        return False
    return -STEP_RUN_FRESH_S < age < STEP_RUN_FRESH_S


# 1.7.2 — the legacy trigger loop (POST /api/agent/scanner/triggers every
# TRIGGER_POLL_INTERVAL, the largest single source of floor traffic) pauses
# while the same marker says a step run holds the robot. Stricter than the
# heartbeat rule: the marker must also parse as a JSON object, and its 'until'
# (runner 0.4.2+), when present, must be in the future. The mtime window stays
# the hard limit, so a runner that crashes silences the poll for at most
# STEP_RUN_FRESH_S and a bogus 'until' can never silence it longer. Missing,
# stale or garbled marker = poll exactly as in 1.7.1. Local file only.
STEP_RUN_TRIGGER_PAUSE_S = 2.0
_TRIGGER_PAUSE = {"paused": False, "runId": None}


def step_run_pauses_triggers(now: Optional[float] = None) -> Optional[str]:
    """The step run's id (or "?") while the trigger poll should pause, else None."""
    t = time.time() if now is None else now
    if not step_run_active(now=t):
        return None
    try:
        with open(STEP_RUN_MARKER) as f:
            body = json.load(f)
    except Exception:
        return None
    if not isinstance(body, dict):
        return None
    until = body.get("until")
    if until is not None:
        try:
            if float(until) <= t:
                return None
        except Exception:
            return None
    return str(body.get("runId") or "?")


def _step_run_pause(state: dict, what: str) -> bool:
    """True = this loop skips its BIMS call now (step_run_pauses_triggers). Logs
    one line when the pause starts and one when it ends, never per cycle. Each
    loop keeps its own state dict, so each logs its own pause/resume."""
    run_id = step_run_pauses_triggers()
    if run_id is not None:
        if not state["paused"]:
            log.info("%s paused: step run %s is active", what, run_id)
        state["paused"], state["runId"] = True, run_id
        return True
    if state["paused"]:
        log.info("%s resumed: step run %s ended", what, state["runId"])
        state["paused"], state["runId"] = False, None
    return False


def _trigger_poll_paused() -> bool:
    """True = skip this trigger poll."""
    return _step_run_pause(_TRIGGER_PAUSE, "trigger poll")


# 1.7.3 — BRIDGE QUIET. While the same marker says a step run is active, the
# daemon makes no routine cloud call at all: the command long-poll
# (POST /api/agent/ot2/poll, held ~18 s) is not started, and the heartbeat is
# built (the local /bridge/health cache stays live) but not POSTed. The step
# runner drives the robot locally and talks to BIMS on its own wire
# (/api/agent/step-runner/*); nothing in a step run goes through this queue.
# A long-poll already in flight when the run starts is never cut: it returns
# (or times out) on its own and its command runs as before; only the next one
# waits. The pause is re-read every STEP_RUN_POLL_PAUSE_S, so both resume
# within seconds of the marker going stale or away. BIMS reads the robot as
# busy from the runner's own heartbeat meanwhile (health.ts stepRunHealth).
# The history BIMS keeps from the heartbeat (robot_link_samples, ~1/min) is not
# lost: HeldSampleOutbox below.
STEP_RUN_POLL_PAUSE_S = 2.0
_POLL_PAUSE = {"paused": False, "runId": None}
_HB_PAUSE = {"paused": False, "runId": None}


def _command_poll_paused() -> bool:
    """True = do not start a command long-poll now."""
    return _step_run_pause(_POLL_PAUSE, "command poll")


def _heartbeat_quiet() -> bool:
    """True = build the heartbeat but do not POST it; hold its link sample."""
    return _step_run_pause(_HB_PAUSE, "heartbeat")


def _engine_health_during_step_run() -> dict:
    """engine_health() without GET /runs. protocolRun is the last value a real
    read reported (None before any); the maintenance-run probe still runs, so
    a hung engine still reads engineOk=False, and BIMS shows the step run's
    maintenance run as 'Busy' exactly as before. stepRun=True marks the skip."""
    prev = (_LAST_HEARTBEAT.get("metadata") or {}).get("engine") or {}
    out = {"engineOk": True, "protocolRun": prev.get("protocolRun"), "maintenanceRun": None, "stepRun": True}
    try:
        r = ot2_request("GET", MAINT_CURRENT_RUN, timeout=5)
        if r.status_code == 404:
            out["maintenanceRun"] = None
        elif r.status_code < 400:
            out["maintenanceRun"] = ((r.json() or {}).get("data") or {}).get("status", "open")
        else:
            out["engineOk"] = False
    except Exception:
        out["engineOk"] = False
    out["restarting"] = restart_state()
    return out


# 1.6.0 — a robot-server restart in flight. B14 2026-11-03: every Recover press
# blocked this one worker for ~3 min (90 s in systemctl + the come-back wait),
# the next batch's deck scan expired in the queue, BIMS showed "Engine hung"
# for the whole boot and invited another press. Now the heartbeat carries the
# restart (BIMS says "Restarting"), the manual restart runs on its own thread,
# and robot-bound commands answer at once while it is set.
_RESTART = {"since": None, "reason": None}
_RESTART_LOCK = threading.Lock()
RESTART_BOOT_MAX_S = float(os.environ.get("RESTART_BOOT_MAX_S", "300"))  # the server boots in 2-3 min
RESTART_POLL_S = 2.0
RESTART_SETTLE_S = 3.0  # let the hardware controller settle once /health answers


def restart_state() -> Optional[dict]:
    """{since, secondsAgo, reason} while a restart is in flight, else None."""
    with _RESTART_LOCK:
        since = _RESTART["since"]
        if since is None:
            return None
        age = time.time() - since
        if age > RESTART_BOOT_MAX_S + 30:  # a watcher that died must not report forever
            _RESTART["since"] = _RESTART["reason"] = None
            return None
        return {"since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(since)),
                "secondsAgo": int(age), "reason": _RESTART["reason"]}


def _begin_restart(reason: str) -> None:
    with _RESTART_LOCK:
        _RESTART["since"], _RESTART["reason"] = time.time(), reason


def _end_restart() -> None:
    with _RESTART_LOCK:
        _RESTART["since"], _RESTART["reason"] = None, None


def _unit_main_pid() -> int:
    """MainPID of opentrons-robot-server (0 = not running, -1 = unreadable)."""
    try:
        out = subprocess.run(["systemctl", "show", "-p", "MainPID", "--value", "opentrons-robot-server"],
                             capture_output=True, text=True, timeout=10).stdout.strip()
        return int(out or 0)
    except Exception:
        return -1


def _wait_server_back(old_pid: int, deadline: float) -> bool:
    """True once a NEW robot-server process answers /health. After a --no-block
    restart the old process may keep answering for a few seconds, so the pid
    must change first (unless it cannot be read at all)."""
    while time.time() < deadline:
        pid = _unit_main_pid()
        if pid < 0 or (pid != old_pid and pid != 0):
            try:
                r = ot2_request("GET", "/health", timeout=4)
                if r.status_code < 400:
                    return True
            except Exception:
                pass
        time.sleep(RESTART_POLL_S)
    return False


def _restart_and_wait(reason: str) -> bool:
    """Issue the restart without blocking on systemd (the stop + boot take 2-3
    min on this Pi; the old blocking call hit its own 90 s timeout and reported
    a false 'did not come back'), then wait for a new server to answer."""
    _begin_restart(reason)
    try:
        old_pid = _unit_main_pid()
        try:
            subprocess.run(["systemctl", "restart", "--no-block", "opentrons-robot-server"],
                           timeout=30, check=False)
        except Exception as e:
            log.error("robot-server restart command failed: %s", e)
            return False
        if _wait_server_back(old_pid, time.time() + RESTART_BOOT_MAX_S):
            log.info("robot-server back up after restart")
            time.sleep(RESTART_SETTLE_S)
            return True
        log.error("robot-server did not come back within %.0fs after restart", RESTART_BOOT_MAX_S)
        return False
    finally:
        _end_restart()


_last_restart_at = 0.0
RESTART_COOLDOWN_S = 120.0


def restart_robot_server(reason: str = "", force: bool = False) -> bool:
    """Restart the OT-2's opentrons-robot-server (the uvicorn process that runs
    the protocol/maintenance engine). This is the reliable fix when the engine
    is hung. Cooldown-guarded so an auto-heal loop can't thrash; force=True (the
    manual UI button) bypasses the cooldown."""
    global _last_restart_at
    # RUN-INTEGRITY GUARD (2026-09-30): restarting robot-server kills whatever
    # protocol run it holds. The auto-heal path (force=False) restarts only when
    # it can SEE the engine holds no live run — an unreadable /runs is not proof
    # of a dead engine on a busy Pi 3, so it refuses then too. The manual button
    # (force=True) is the recovery for a truly hung engine, so an unreadable
    # /runs is allowed there, but a readable live run still refuses.
    blocker = _live_run_blocking_restart(unreadable_blocks=not force)
    if blocker:
        log.warning("robot-server restart REFUSED (%s) — reason given: %s", blocker, reason)
        return False
    if not force and (time.time() - _last_restart_at) < RESTART_COOLDOWN_S:
        log.warning("robot-server restart suppressed (cooldown %.0fs) — reason: %s",
                    RESTART_COOLDOWN_S - (time.time() - _last_restart_at), reason)
        return False
    _last_restart_at = time.time()
    log.warning("RESTARTING opentrons-robot-server — reason: %s", reason)
    return _restart_and_wait(reason)


def clear_stale_maintenance_run() -> Optional[dict]:
    """Delete a leftover maintenance run that's blocking a new one. Best-effort
    — if the server is hung this DELETE will also time out (the restart ladder
    handles that case)."""
    try:
        r = ot2_request("GET", MAINT_CURRENT_RUN, timeout=5)
    except Exception:
        return None
    if r.status_code == 404 or r.status_code >= 500:
        return None
    mid = ((r.json() or {}).get("data") or {}).get("id") if r.status_code < 400 else None
    if not mid:
        return None
    log.warning("clearing stale maintenance run %s", mid)
    try:
        close_maintenance_run(mid)  # retries while the run is still winding down
    except Exception as e:
        log.warning("delete maintenance run %s failed: %s", mid, e)
    return {"id": mid, "action": "cleared"}


# A protocol run that never reached a terminal state (commonly a `paused` run
# left over from the off-deck initial pause) keeps holding the OT-2 run engine,
# so the robot refuses new maintenance runs with this error. We auto-clear it.
PROTOCOL_RUN_CONFLICT = "protocol run is active"
ACTIVE_RUN_STATES = {"running", "finishing"}
TERMINAL_RUN_STATES = {"stopped", "failed", "succeeded"}


def _run_actions(run_data: dict) -> list:
    """The run's action log — the play/pause/stop COMMANDS issued against it."""
    return (run_data or {}).get("actions") or []


def pause_was_commanded(run_data: dict) -> bool:
    """True if the run is paused because somebody asked for it.

    This is the one reliable way to tell the two kinds of `paused` apart:

      - The engine's own start-of-run pause (off-deck labware, "confirm deck
        loaded") is a protocol-level wait. Nothing appears in run.actions except
        the `play` that started the run.
      - An operator pressing Pause in BIMS goes out as POST /runs/<id>/actions
        with actionType 'pause'. The OT-2 API documents run.actions as
        "client-initiated run control actions, ordered oldest to newest", so
        that — and only that — lands in the log.

    We look at the LATEST action rather than "has ever been paused", because the
    log is append-only: a run that was paused and then resumed would otherwise
    stay flagged for the rest of its life, and a genuinely stale off-deck pause
    later in that run could never be cleared. Latest action 'pause' means the
    operator's most recent instruction was stop; anything else means it was go.
    """
    for action in reversed(_run_actions(run_data)):
        kind = (action.get("actionType") or "").lower()
        if kind in ("play", "pause", "stop"):
            return kind == "pause"
    return False


def _fetch_run(run_id: str, timeout: float = 6) -> Optional[dict]:
    """GET /runs/<id> -> the `data` object, or None if it can't be read."""
    try:
        r = ot2_request("GET", "/runs/{}".format(run_id), timeout=timeout)
        if r.status_code >= 400:
            return None
        return ((r.json() or {}).get("data")) or None
    except Exception:
        return None


_UNREADABLE = object()  # sentinel: GET /runs itself failed


def _read_current_protocol_run():
    """The current protocol run as {'id','status','pauseCommanded','createdAt'},
    None when the engine holds no current run, or _UNREADABLE when /runs could
    not be read (hung or overloaded server) — callers that protect a live run
    must treat that as 'maybe running', never as 'nothing there'."""
    try:
        r = ot2_request("GET", "/runs", timeout=8)
        if r.status_code >= 400:
            return _UNREADABLE
        body = r.json() or {}
    except Exception:
        return _UNREADABLE
    href = ((body.get("links") or {}).get("current") or {}).get("href") or ""
    cur_id = href.rsplit("/", 1)[-1] if href else None
    if not cur_id:
        return None
    for run in (body.get("data") or []):
        if run.get("id") == cur_id:
            return {"id": cur_id, "status": run.get("status"),
                    "pauseCommanded": pause_was_commanded(run),
                    "createdAt": run.get("createdAt")}
    return {"id": cur_id, "status": None, "pauseCommanded": False, "createdAt": None}


def _current_protocol_run() -> Optional[dict]:
    """Return {'id','status','pauseCommanded'} for the current protocol run."""
    run = _read_current_protocol_run()
    return None if run is _UNREADABLE else run


def _live_run_blocking_restart(unreadable_blocks: bool) -> Optional[str]:
    """Why robot-server must NOT be restarted right now, or None if it may be.
    Any non-terminal current run blocks — running, paused (operator OR protocol
    pause, e.g. 'tiprack exhausted'), awaiting-recovery, blocked-by-open-door."""
    run = _read_current_protocol_run()
    if run is _UNREADABLE:
        return "cannot read /runs to confirm no live run" if unreadable_blocks else None
    if not run:
        return None
    status = (run.get("status") or "").lower()
    if status in TERMINAL_RUN_STATES:
        return None
    return "protocol run {} is {}".format(run["id"], status or "in an unknown state")


# An idle run (created, never played) younger than this may be a start that is
# mid-flight in someone's browser (create -> play), so it is never auto-cleared.
IDLE_RUN_CLEAR_AFTER_S = 600


def _run_age_s(created_at: Optional[str]) -> Optional[float]:
    if not created_at:
        return None
    try:
        from datetime import datetime
        t = datetime.fromisoformat(str(created_at).replace("Z", "+00:00"))
        return time.time() - t.timestamp()
    except Exception:
        return None


def clear_stale_protocol_run() -> Optional[dict]:
    """Free the run engine when a non-terminal protocol run is blocking a
    maintenance run. Returns a dict describing what was cleared, or None if
    nothing was blocking. Raises RobotCommandError if the blocking run is
    genuinely ACTIVE (running/finishing) — we never silently kill a live run."""
    run = _current_protocol_run()
    if not run:
        return None
    status = (run.get("status") or "").lower()
    if status in TERMINAL_RUN_STATES:
        return None  # terminal-but-current doesn't block a new run
    if status in ACTIVE_RUN_STATES:
        raise RobotCommandError(
            "Robot has an ACTIVE protocol run (status={}) — refusing to "
            "auto-clear it. Stop that run before scanning.".format(status))
    # RUN-INTEGRITY (2026-09-30): only a run that is already on its way out
    # (stop-requested) or an idle run nobody has played for IDLE_RUN_CLEAR_AFTER_S
    # is a leftover. Every PAUSED run is protected — an operator pause, the
    # start-of-run off-deck pause (auto-resume may simply not have fired yet),
    # and the protocol's own mid-run protocol.pause() ("tiprack exhausted"),
    # which carries no 'pause' action and used to look exactly like a stale run.
    # Same for awaiting-recovery / blocked-by-open-door: a live run waiting on a human.
    clearable = status == "stop-requested"
    if status == "idle":
        age = _run_age_s(run.get("createdAt"))
        clearable = age is not None and age > IDLE_RUN_CLEAR_AFTER_S
    if not clearable:
        raise RobotCommandError(
            "Robot has a protocol run that is {} (run {}) — refusing to auto-clear it. "
            "Resume or finish it, or stop it explicitly, before this "
            "operation.".format(status or "in an unknown state", run.get("id")))
    # Stale: stop-requested, or idle and old
    run_id = run["id"]
    log.warning("clearing stale protocol run %s (status=%s) blocking maintenance op",
                run_id, status)
    try:
        ot2_request("POST", "/runs/{}/actions".format(run_id),
                    {"data": {"actionType": "stop"}}, timeout=10)
    except Exception as e:
        log.warning("stop action on %s failed: %s", run_id, e)
    for _ in range(12):  # ~6s for stop to reach terminal
        cur = _current_protocol_run()
        if not cur or (cur.get("status") or "").lower() in TERMINAL_RUN_STATES:
            break
        time.sleep(0.5)
    try:
        ot2_request("DELETE", "/runs/{}".format(run_id), timeout=10)
    except Exception as e:
        log.warning("delete run %s failed: %s", run_id, e)
    return {"id": run_id, "priorStatus": status, "action": "cleared"}


# Conflict hints that mean a leftover run is blocking a new maintenance run.
MAINT_CONFLICT_HINTS = ("protocol run is active", "not idle or stopped", "run is not idle")


# Maintenance-run helpers — mirrors src/lib/server/opentrons/maintenance.ts ----
def open_maintenance_run(_attempt: int = 0) -> str:
    """Open a maintenance run, with a 3-tier auto-heal ladder:
      attempt 0: on a run-conflict, clear stale protocol + maintenance runs, retry
      attempt 1: still conflicting, or the POST itself hung -> restart the
                 robot-server (it's wedged), retry
      attempt 2: give up and raise.
    A genuinely-ACTIVE protocol run is never auto-killed (clear_stale_protocol_run
    raises) — that surfaces as a loud error instead."""
    # JSON:API style — requires the `data` envelope even with no attributes.
    try:
        r = ot2_request("POST", "/maintenance_runs", {"data": {}})
    except Exception as e:
        # The HTTP call itself failed (server hung / unreachable) — restart once.
        if _attempt <= 1 and restart_robot_server("maintenance POST failed: {}".format(e)):
            return open_maintenance_run(_attempt=2)
        raise RobotCommandError("robot server unreachable: {}".format(e))

    body = {}
    try:
        body = r.json() or {}
    except Exception:
        pass
    if r.status_code >= 400:
        detail = _first_error_detail(body) or "Robot returned {} on /maintenance_runs".format(r.status_code)
        low = (detail or "").lower()
        is_conflict = any(h in low for h in MAINT_CONFLICT_HINTS)
        if _attempt == 0 and is_conflict:
            # Tier 1 — clear leftover runs (protocol then maintenance) and retry.
            clear_stale_protocol_run()  # raises if genuinely active
            clear_stale_maintenance_run()
            log.info("auto-recovered (cleared stale runs) before maintenance run")
            return open_maintenance_run(_attempt=1)
        if _attempt <= 1 and (is_conflict or r.status_code >= 500):
            # Tier 2 — still wedged: the server is hung, restart it and retry.
            if restart_robot_server("maintenance-run conflict persists: {}".format(detail)):
                return open_maintenance_run(_attempt=2)
        raise RobotCommandError(detail)
    run_id = (body.get("data") or {}).get("id")
    if not run_id:
        raise RobotCommandError("Robot did not return a maintenance run id")
    return run_id


# The robot refuses to DELETE a maintenance run while a command is still in
# flight: "Run is currently active. Allow the run to finish or stop it with a
# `stop` action". There is no stop action to take — the robot's own OpenAPI spec
# exposes only GET and DELETE on /maintenance_runs/{runId} — so the only recourse
# is to let the in-flight command land and re-DELETE. This matters: a maintenance
# run we fail to delete wedges the run engine, and every later maintenance op
# 500s with RunConflictError until someone restarts the robot-server by hand.
CLOSE_ACTIVE_HINTS = ("currently active", "not idle", "allow the run to finish")
CLOSE_ATTEMPTS = int(os.environ.get("MAINT_CLOSE_ATTEMPTS", "6"))
CLOSE_RETRY_DELAY_S = float(os.environ.get("MAINT_CLOSE_RETRY_DELAY_S", "2.0"))


def close_maintenance_run(run_id: str) -> None:
    """Delete a maintenance run. Does not raise on 404. Retries while the run is
    still active — see CLOSE_ACTIVE_HINTS above for why giving up here is what
    wedges the engine."""
    detail = None
    for attempt in range(CLOSE_ATTEMPTS):
        r = ot2_request("DELETE", "/maintenance_runs/{}".format(run_id))
        if r.status_code < 400 or r.status_code == 404:
            return
        body = {}
        try:
            body = r.json() or {}
        except Exception:
            pass
        detail = _first_error_detail(body) or "Robot returned {} on close maintenance run".format(r.status_code)
        if not any(h in (detail or "").lower() for h in CLOSE_ACTIVE_HINTS):
            raise RobotCommandError(detail)  # a real failure, not a wind-down race
        if attempt < CLOSE_ATTEMPTS - 1:
            log.warning("maintenance run %s still active — re-deleting in %.0fs (%d/%d)",
                        run_id, CLOSE_RETRY_DELAY_S, attempt + 1, CLOSE_ATTEMPTS)
            time.sleep(CLOSE_RETRY_DELAY_S)
    raise RobotCommandError(detail or "could not close maintenance run {}".format(run_id))


def _first_error_detail(body: dict) -> Optional[str]:
    try:
        errors = body.get("errors") or []
        if errors and isinstance(errors[0], dict):
            return errors[0].get("detail")
    except Exception:
        pass
    return None


def send_maintenance_command(run_id: str, command_type: str, params: dict,
                             timeout_s: float = 30.0) -> dict:
    """POST a setup-intent command with waitUntilComplete=true.

    CRITICAL OT-2 gotcha: the robot returns HTTP 201 even when the inner
    command FAILED — the per-command status lives at body.data.status. A
    'failed' status with no http error is the difference between a sweep that
    silently no-ops the gantry and one that fails loudly. Detect it.
    """
    qs = "waitUntilComplete=true&timeout={}".format(int(timeout_s * 1000))
    path = "/maintenance_runs/{}/commands?{}".format(run_id, qs)
    r = ot2_request("POST", path,
                    {"data": {"commandType": command_type, "intent": "setup", "params": params}},
                    timeout=timeout_s + 10)
    body = {}
    try:
        body = r.json() or {}
    except Exception:
        pass
    if r.status_code >= 400:
        detail = _first_error_detail(body) or "Robot returned {} on command {}".format(r.status_code, command_type)
        raise RobotCommandError(detail)
    inner = (body.get("data") or {})
    if inner.get("status") == "failed":
        err = inner.get("error") or {}
        detail = err.get("detail") or err.get("errorType") or "unknown command failure"
        prefix = "[{}] ".format(err["errorType"]) if err.get("errorType") else ""
        raise RobotCommandError("{} failed: {}{}".format(command_type, prefix, detail))
    return body


def discover_pipette(preferred_mount: Optional[str]) -> Optional[Tuple[str, str]]:
    """Resolve the canonical pipette name from the live robot. Returns
    (pipetteName, mount) or None. Prefers `name` over `model` like
    maintenance.ts discoverPipette."""
    try:
        r = ot2_request("GET", "/pipettes", timeout=10)
        if r.status_code >= 400:
            return None
        body = r.json() or {}
    except Exception as e:
        log.warning("discover_pipette failed: %s", e)
        return None
    if preferred_mount == "right":
        mounts = ["right", "left"]
    else:
        mounts = ["left", "right"]
    for key in ("name", "model"):
        for m in mounts:
            entry = body.get(m) or {}
            if isinstance(entry, dict) and entry.get(key):
                return entry[key], m
    return None


def load_pipette_in_run(run_id: str, pipette_name: str, mount: str) -> str:
    body = send_maintenance_command(run_id, "loadPipette",
                                    {"pipetteName": pipette_name, "mount": mount})
    pid = ((body.get("data") or {}).get("result") or {}).get("pipetteId")
    if not pid:
        raise RobotCommandError("loadPipette did not return a pipetteId")
    return pid


# Skip redundant re-homes: the OT-2 keeps absolute position across maintenance
# runs, so a deck-scan immediately followed by a cartridge sweep does not need
# to home again between them (each home is ~30-60s; back-to-back scans were
# costing ~2 min). Track the last home and skip if still fresh. _last_home_at
# starts at 0 so a fresh deck-scan / standalone sweep / daemon-restart homes.
_last_home_at = 0.0
HOME_FRESH_S = 180.0


# A home BIMS itself issued (the robot-arm wax-fill line homes over the legacy
# POST /robot/home before every arm move) counts too: same hardware controller,
# same known position. The sweep payload carries gantryHomedAgoS, measured by
# BIMS when it enqueued the command; queue latency is a few seconds, so only a
# young value is adopted.
BIMS_HOME_FRESH_S = 120.0


def note_bims_home(homed_ago_s) -> bool:
    """Adopt a BIMS-side gantry home into the freshness tracker. Returns True
    when adopted (home_gantry will then skip); junk / stale values are ignored."""
    global _last_home_at
    try:
        ago = float(homed_ago_s)
    except (TypeError, ValueError):
        return False
    if not (0.0 <= ago < BIMS_HOME_FRESH_S):
        return False
    _last_home_at = max(_last_home_at, time.time() - ago)
    return True


def home_gantry(run_id: str, force: bool = False) -> bool:
    """Full home unless one is still fresh. Returns True when it homed."""
    global _last_home_at
    age = time.time() - _last_home_at
    if not force and age < HOME_FRESH_S:
        log.info("Skipping home — gantry homed %.0fs ago (still fresh)", age)
        return False
    send_maintenance_command(run_id, "home", {}, timeout_s=60.0)
    _last_home_at = time.time()
    return True


# The mount of the pipette loaded by _setup_pipette ('left' | 'right'); lift_z
# needs it to name the Z axis.
_pipette_mount = None  # type: Optional[str]


def lift_z(run_id: str) -> None:
    """ALL THE WAY UP: home only the pipette's Z axis (top of travel).

    The robot-arm wax-fill line asks for this (payload liftBeforeMove) before
    EVERY gantry move: the arm and its single-cart stage stand above anything
    the OT-2's motion planner knows about, so travel happens at the top of Z.
    A PLANNED move after it (forceDirect=False) runs as XY at the top and then
    straight down at the target — never a diagonal through the arm."""
    axis = "rightZ" if _pipette_mount == "right" else "leftZ"
    send_maintenance_command(run_id, "home", {"axes": [axis]}, timeout_s=60.0)


def move_to_coordinates(run_id: str, pipette_id: str, x: float, y: float, z: float,
                        speed: Optional[float] = None, force_direct: bool = True) -> None:
    # forceDirect — sweeps carry no tips/liquid; direct point-to-point cuts
    # ~0.5-1s off every slot transition (same rationale as maintenance.ts).
    # speed (mm/s) lets the tip-calibration probe creep slowly onto the limit
    # switch; omitted = the robot's default (fast) gantry speed for sweeps/scans.
    params = {"pipetteId": pipette_id,
              "coordinates": {"x": x, "y": y, "z": z},
              "forceDirect": force_direct}
    if speed is not None:
        params["speed"] = speed
    send_maintenance_command(run_id, "moveToCoordinates", params, timeout_s=30.0)


def get_current_position(run_id: str, pipette_id: str) -> dict:
    """Read the pipette's current gantry position (savePosition)."""
    body = send_maintenance_command(run_id, "savePosition", {"pipetteId": pipette_id})
    pos = ((body.get("data") or {}).get("result") or {}).get("position") or {}
    return {"x": pos.get("x"), "y": pos.get("y"), "z": pos.get("z")}


# Serial port management ------------------------------------------------------
class ScannerPort:
    """Thin wrapper that auto-reconnects on failure. The internal lock is the
    shared guard between the legacy trigger loop and the sweep/deck-scan
    executor — the two never use the scanner simultaneously."""

    def __init__(self, port: str, baud: int):
        self.port = port
        self.baud = baud
        self.ser = None  # type: Optional[serial.Serial]
        self.lock = threading.Lock()

    def open(self) -> None:
        try:
            # Short read timeout; trigger_and_read enforces the overall
            # deadline itself so it can honor per-command scanTimeoutS.
            self.ser = serial.Serial(self.port, self.baud, timeout=0.2)
            log.info("Opened serial port %s @ %d baud", self.port, self.baud)
        except Exception as e:
            self.ser = None
            log.warning("Cannot open %s: %s", self.port, e)

    def is_open(self) -> bool:
        return self.ser is not None and self.ser.is_open

    def close(self) -> None:
        if self.ser:
            try:
                self.ser.close()
            except Exception:
                pass
            self.ser = None

    def _scan_window(self, wait_s: float) -> Tuple[Optional[str], Optional[str], Optional[str]]:
        """One scan window against the currently-open handle. Returns the same
        (text, raw, error) triple as trigger_and_read for scan outcomes, and
        RAISES for device-level failures so the caller can reopen the port."""
        assert self.ser is not None
        SETTLE_S = 0.15          # rest before each (re)trigger so the engine resets
        RETRIGGER_EVERY_S = 1.0  # listen this long per burst before re-poking
        deadline = time.time() + wait_s
        last_raw: Optional[str] = None
        got_any = False
        while time.time() < deadline:
            # Rest, flush, fire one burst.
            time.sleep(SETTLE_S)
            self.ser.reset_input_buffer()
            self.ser.write(TRIGGER_BYTES)
            self.ser.flush()
            burst_deadline = min(deadline, time.time() + RETRIGGER_EVERY_S)
            buf = bytearray()
            while time.time() < burst_deadline:
                chunk = self.ser.read(256)
                if chunk:
                    got_any = True
                    buf.extend(chunk)
                    time.sleep(0.03)  # let a piecewise payload finish arriving
                    if _decoded_payload(buf):
                        break
                elif _decoded_payload(buf):
                    break
            if buf:
                last_raw = buf.hex()
            decoded = _decoded_payload(buf)
            if decoded:
                return decoded.decode("utf-8", errors="replace").strip(), last_raw, None
            # else: this burst only ACKed (or was silent) — re-poke.
        if not got_any:
            return None, None, "no response within timeout"
        return None, last_raw, "empty payload (ACK only)"

    def trigger_and_read(self, timeout_s: Optional[float] = None, clamp: bool = True) -> Tuple[Optional[str], Optional[str], Optional[str]]:
        """Fire the scanner repeatedly until it decodes or the window expires;
        return (decoded_text, raw_hex, error). Reopens the port and retries if
        the device errors out mid-scan (see PORT_OPEN_ATTEMPTS).

        In Command Mode ONE trigger = ONE short scan burst (the module's
        "Single Scanning Time"), then it ACKs and goes idle. A single trigger +
        passive wait therefore reports "empty (ACK only)" whenever the decode
        didn't land in that one burst — which is exactly the intermittent
        per-slot failure we saw. So instead we RE-TRIGGER (re-poke) every
        ~RETRIGGER_EVERY_S across the whole window, with a short rest before each
        poke so the scanner settles after the previous burst / gantry move.
        Each burst gets a clean buffer (reset before the trigger) so stale ACKs
        from a prior poke can't masquerade as a payload."""
        wait_s = timeout_s if timeout_s and timeout_s > 0 else SCAN_TIMEOUT
        if clamp:
            wait_s = max(wait_s, SCAN_TIMEOUT)   # on-point scans get the full window
        with self.lock:
            detail = None
            for attempt in range(PORT_OPEN_ATTEMPTS):
                if not self.is_open():
                    self.open()
                if not self.is_open():
                    detail = "cannot open {}".format(self.port)
                else:
                    try:
                        return self._scan_window(wait_s)
                    except Exception as e:
                        # serial.SerialException, OSError, or the bare
                        # termios.error that a re-enumerated USB node throws from
                        # reset_input_buffer(). All of them mean the same thing:
                        # this handle is dead. Drop it — is_open() would happily
                        # keep reporting True — so the next attempt opens whatever
                        # /dev/scanner points at NOW.
                        self.close()
                        detail = str(e) or e.__class__.__name__
                if attempt < PORT_OPEN_ATTEMPTS - 1:
                    log.warning("scanner port %s failed (%s) — reopening (%d/%d)",
                                self.port, detail, attempt + 2, PORT_OPEN_ATTEMPTS)
                    time.sleep(PORT_REOPEN_DELAY_S)
            return None, None, PORT_ERROR_PREFIX + (detail or "unknown")


def is_port_error(err: Optional[str]) -> bool:
    """True when a scan failed because the serial port is DOWN, as opposed to a
    scan that ran fine and simply decoded nothing. Callers use this to skip the
    gantry raster: moving the head around cannot fix a dead scanner."""
    return bool(err) and err.startswith(PORT_ERROR_PREFIX)


def scan_with_retry(port: ScannerPort, timeout_s: float, retry_once: bool) -> dict:
    """One trigger+read, retried once on failure when retry_once. Returns
    {barcode, rawPayload, error, attempts}."""
    text, raw, err = port.trigger_and_read(timeout_s)
    attempts = 1
    # A port error already exhausted the reopen ladder inside trigger_and_read;
    # an immediate re-scan would just repeat it. Only retry a genuine no-decode.
    if (err or not text) and retry_once and not is_port_error(err):
        log.info("Scan attempt 1 failed (%s) — retrying", err or "no barcode")
        text, raw, err = port.trigger_and_read(timeout_s)
        attempts = 2
    return {"barcode": text, "rawPayload": raw, "error": err, "attempts": attempts}


def search_scan(port: ScannerPort, run_id: str, pipette_id: str,
                x: float, y: float, z: float) -> dict:
    """Fallback when the on-point scan fails: raster SEARCH_OFFSETS around the
    taught point, scanning (short dwell, scanner re-triggering) at each stop.
    Compensates for barcode-placement variance and acrylic-deck optics. Returns
    a scan dict; the first stop that decodes wins."""
    last = {"barcode": None, "rawPayload": None, "error": "search found nothing", "attempts": 0}
    for i, (dx, dy, dz) in enumerate(SEARCH_OFFSETS):
        try:
            move_to_coordinates(run_id, pipette_id, x + dx, y + dy, z - dz)
        except Exception as e:
            log.warning("search move (dx=%+d dy=%+d dz=-%d) failed: %s", dx, dy, dz, e)
            continue
        text, raw, err = port.trigger_and_read(SEARCH_DWELL_S, clamp=False)
        last = {"barcode": text, "rawPayload": raw, "error": err, "attempts": 1}
        if text:
            log.info("search hit at dx=%+d dy=%+d dz=-%d", dx, dy, dz)
            return last
        if is_port_error(err):
            # The scanner is down, not mis-aimed. Every remaining stop would be a
            # gantry move feeding a dead port — minutes of motion that cannot
            # succeed, while the single command worker blocks everything behind it.
            log.warning("search aborted after %d/%d stop(s) — scanner port is down (%s)",
                        i + 1, len(SEARCH_OFFSETS), err)
            return last
    return last


# Command executors -----------------------------------------------------------
def execute_http(command_id: str, request_spec: dict) -> None:
    method = (request_spec.get("method") or "GET").upper()
    path = request_spec.get("path") or "/"
    body = request_spec.get("body")
    log.info("http command %s: %s %s", command_id, method, path)
    try:
        r = ot2_request(method, path, body, timeout=RELAY_TIMEOUT_S)
        try:
            parsed = r.json()
        except Exception:
            parsed = None
        _post_result(command_id, {"ok": True, "status": r.status_code, "body": parsed})
        log.info("http command %s done: robot %s", command_id, r.status_code)
    except Exception as e:
        log.warning("http command %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})


# How long to wait for on-robot protocol analysis after an upload (OT2-BRIDGE-3).
UPLOAD_ANALYSIS_TIMEOUT_S = 60


def execute_upload_protocol(command_id: str, payload: dict) -> None:
    """OT2-BRIDGE-3: receive a base64 .py over the bridge, multipart-upload it to
    the local robot /protocols, then poll the on-robot analysis (the daemon is
    local so this is fast) and return the protocol id + analyzed metadata."""
    file_name = payload.get("fileName") or "protocol.py"
    file_b64 = payload.get("fileB64") or ""
    log.info("upload_protocol %s: %s (%d b64 chars)", command_id, file_name, len(file_b64))
    try:
        file_bytes = base64.b64decode(file_b64)
        # The .py first, then every bundled custom-labware .json under the same
        # multipart field "files" (a list of tuples — dict can't repeat a key).
        files = [("files", (file_name, file_bytes, "text/x-python"))]
        for lw in (payload.get("labware") or []):
            try:
                lw_bytes = base64.b64decode(lw.get("b64") or "")
                files.append(("files", (lw.get("fileName") or "labware.json", lw_bytes, "application/json")))
            except Exception:
                pass
        log.info("upload_protocol %s: bundling %d labware def(s)", command_id, len(files) - 1)
        r = requests.post(
            OT2_BASE_URL + "/protocols",
            headers={"opentrons-version": "*"},
            files=files,
            timeout=120,
        )
        if r.status_code >= 400:
            _post_result(command_id, {"ok": False, "error": "robot upload {}: {}".format(r.status_code, r.text[:300])})
            return
        pid = (((r.json() or {}).get("data")) or {}).get("id")
        if not pid:
            _post_result(command_id, {"ok": False, "error": "robot returned no protocol id"})
            return

        analysis_status = "pending"
        params = labware = pipettes = None
        deadline = time.time() + UPLOAD_ANALYSIS_TIMEOUT_S
        while time.time() < deadline:
            time.sleep(2)
            try:
                ar = ot2_request("GET", "/protocols/{}/analyses".format(pid), timeout=15)
                analyses = (ar.json() or {}).get("data") or []
            except Exception:
                continue
            if not analyses:
                continue
            latest = analyses[-1]
            if not isinstance(latest, dict):
                continue
            st = latest.get("status")
            if st == "completed":
                detail = latest
                try:
                    dr = ot2_request("GET", "/protocols/{}/analyses/{}".format(pid, latest.get("id")), timeout=15)
                    dd = (dr.json() or {}).get("data")
                    if isinstance(dd, dict):
                        detail = dd
                except Exception:
                    pass
                # The analysis fields (runTimeParameters/labware/pipettes) are at
                # the TOP LEVEL; `result` is a string verdict, not a nested object.
                res = detail.get("result")
                body = res if isinstance(res, dict) else detail
                params = body.get("runTimeParameters")
                labware = body.get("labware")
                pipettes = body.get("pipettes")
                analysis_status = "completed"
                break
            if st == "failed":
                analysis_status = "failed"
                break

        _post_result(command_id, {"ok": True, "status": 200, "body": {
            "opentronsProtocolId": pid,
            "analysisStatus": analysis_status,
            "parametersSchema": params,
            "labwareDefinitions": labware,
            "pipettesRequired": pipettes,
        }})
        log.info("upload_protocol %s done: id=%s analysis=%s", command_id, pid, analysis_status)
    except Exception as e:
        log.warning("upload_protocol %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})


def _setup_pipette(run_id: str, payload: dict) -> str:
    """Discover + load the pipette for a sweep/deck-scan run; returns the
    run-scoped pipetteId."""
    preferred_mount = payload.get("pipetteMount")
    discovered = discover_pipette(preferred_mount)
    if not discovered and payload.get("pipetteName") and preferred_mount:
        # Live discovery failed but BIMS supplied a name — try it as-is.
        discovered = (payload["pipetteName"], preferred_mount)
    if not discovered:
        raise RobotCommandError(
            "No pipette mounted on the robot — sweep requires a pipette as the "
            "motion reference axis. Mount a pipette on the OT-2 first."
        )
    pipette_name, mount = discovered
    log.info("Pipette: %s on %s mount", pipette_name, mount)
    pipette_id = load_pipette_in_run(run_id, pipette_name, mount)
    global _pipette_mount
    _pipette_mount = mount
    return pipette_id


def execute_sweep(command_id: str, payload: dict, port: ScannerPort) -> None:
    sweep_run_id = payload.get("sweepRunId")
    positions = sorted(payload.get("positions") or [], key=lambda p: p.get("slotIndex", 0))
    scan_timeout = float(payload.get("scanTimeoutS") or SCAN_TIMEOUT)
    retry_once = bool(payload.get("retryOnce", True))
    # Robot-arm wax fill: lift all the way up before every move, then a planned
    # move (see lift_z). Production sweeps leave this off and move direct.
    lift_before_move = bool(payload.get("liftBeforeMove", False))

    log.info("sweep command %s: run=%s slots=%d lift_before_move=%s",
             command_id, sweep_run_id, len(positions), lift_before_move)

    maint_run_id = None
    slots_done = 0
    scan_count = 0
    error_count = 0
    abort_reason = None  # type: Optional[str]
    cancelled = False
    pause_req = False
    cancel_req = False

    def progress(extra: dict) -> Tuple[bool, bool]:
        body = {"sweepRunId": sweep_run_id, "slotsDone": slots_done}
        body.update(extra)
        return _post_progress(command_id, body)

    try:
        maint_run_id = open_maintenance_run()
        log.info("Maintenance run open: %s", maint_run_id)
        pipette_id = _setup_pipette(maint_run_id, payload)
        homed_ago = payload.get("gantryHomedAgoS")
        if note_bims_home(homed_ago):
            log.info("BIMS homed the gantry %ss before enqueueing this sweep (robot-arm line) — skipping the sweep's own home", homed_ago)
        else:
            log.info("Homing gantry before sweep")
        homed_now = home_gantry(maint_run_id)
        home_note = "home complete" if homed_now else "home skipped (gantry homed {:.0f}s ago)".format(time.time() - _last_home_at)
        pause_req, cancel_req = progress({"log": [
            {"level": "info", "message": "Bridge: maintenance run {} open, pipette loaded, {}. Walking taught positions.".format(maint_run_id, home_note)}
        ]})

        for pos in positions:
            slot_index = int(pos.get("slotIndex", 0))

            # Honor pause / cancel between slots (flags echoed on the last
            # progress POST).
            if cancel_req:
                cancelled = True
                break
            while pause_req and not cancel_req:
                log.info("Paused — idling (slot %d next)", slot_index + 1)
                time.sleep(PAUSE_POLL_S)
                pause_req, cancel_req = progress({"currentSlotIndex": slot_index})
            if cancel_req:
                cancelled = True
                break

            log.info("Slot %d: %smoving to (%.1f, %.1f, %.1f)", slot_index + 1,
                     "lifting Z all the way up, then " if lift_before_move else "",
                     pos.get("x", 0), pos.get("y", 0), pos.get("z", 0))
            try:
                if lift_before_move:
                    lift_z(maint_run_id)
                    move_to_coordinates(maint_run_id, pipette_id, pos["x"], pos["y"], pos["z"],
                                        force_direct=False)
                else:
                    move_to_coordinates(maint_run_id, pipette_id, pos["x"], pos["y"], pos["z"])
            except Exception as e:
                msg = "move-to failed: {}".format(e)
                log.warning("Slot %d: %s", slot_index + 1, msg)
                error_count += 1
                slots_done += 1
                pause_req, cancel_req = progress({
                    "currentSlotIndex": slot_index,
                    "slotError": {"slotIndex": slot_index, "message": msg, "attempts": 0}
                })
                continue

            scan = scan_with_retry(port, scan_timeout, retry_once)
            # On failure, raster a small grid around the taught point (placement
            # variance + acrylic optics) — first stop that decodes wins. But only
            # when the scanner actually WORKED and just didn't decode; rastering a
            # dead port is pure dead time.
            if not scan["barcode"] and not is_port_error(scan["error"]):
                log.info("Slot %d: on-point scan failed — searching grid", slot_index + 1)
                scan = search_scan(port, maint_run_id, pipette_id, pos["x"], pos["y"], pos["z"])
                if scan["barcode"]:
                    log.info("Slot %d: recovered via grid search", slot_index + 1)
            elif not scan["barcode"]:
                log.warning("Slot %d: scanner port is down (%s) — skipping grid search",
                            slot_index + 1, scan["error"])
            slots_done += 1
            if scan["barcode"]:
                scan_count += 1
                log.info("Slot %d: scanned \"%s\" (%d attempt%s)", slot_index + 1,
                         scan["barcode"], scan["attempts"], "" if scan["attempts"] == 1 else "s")
                pause_req, cancel_req = progress({
                    "currentSlotIndex": slot_index,
                    "scan": {
                        "slotIndex": slot_index,
                        "barcode": scan["barcode"],
                        "rawPayload": scan["rawPayload"],
                        "x": pos.get("x"), "y": pos.get("y"), "z": pos.get("z"),
                        "attempts": scan["attempts"]
                    }
                })
            else:
                msg = "{} (after {} attempts)".format(scan["error"] or "unknown scanner failure", scan["attempts"])
                log.warning("Slot %d: %s", slot_index + 1, msg)
                error_count += 1
                pause_req, cancel_req = progress({
                    "currentSlotIndex": slot_index,
                    "slotError": {"slotIndex": slot_index, "message": msg, "attempts": scan["attempts"]}
                })
    except Exception as e:
        abort_reason = str(e)
        log.error("Sweep aborted: %s", abort_reason)

    # Wind down: close the maintenance run regardless of outcome. No wind-down
    # home — the protocol run that follows homes at its own start, so homing
    # here just added dead time.
    if maint_run_id:
        try:
            close_maintenance_run(maint_run_id)
            log.info("Maintenance run closed")
        except Exception as e:
            log.warning("close maintenance run failed: %s", e)

    if cancelled:
        final = {"status": "cancelled", "abortReason": "cancelled by operator"}
    elif abort_reason:
        final = {"status": "errored", "abortReason": abort_reason}
    else:
        final = {"status": "completed"}
    progress({
        "final": final,
        "log": [{"level": "info" if final["status"] == "completed" else "warn",
                 "message": "Sweep {}. {} scan(s), {} error(s).".format(final["status"], scan_count, error_count)}]
    })

    if abort_reason and not cancelled:
        _post_result(command_id, {"ok": False, "error": abort_reason})
    else:
        _post_result(command_id, {"ok": True, "status": 200, "body": {
            "slotsDone": slots_done,
            "scanCount": scan_count,
            "errorCount": error_count,
            "status": final["status"]
        }})
    log.info("sweep command %s finished: %s (%d scans, %d errors)",
             command_id, final["status"], scan_count, error_count)


def execute_deck_scan(command_id: str, payload: dict, port: ScannerPort) -> None:
    pos = payload.get("position") or {}
    scan_timeout = float(payload.get("scanTimeoutS") or SCAN_TIMEOUT)
    log.info("deck_scan command %s: position=(%.1f, %.1f, %.1f)", command_id,
             pos.get("x", 0), pos.get("y", 0), pos.get("z", 0))

    maint_run_id = None
    try:
        maint_run_id = open_maintenance_run()
        pipette_id = _setup_pipette(maint_run_id, payload)
        # Force a home at the start of a deck scan — it's the entry point of the
        # deck->sweep flow, so this is the one home for the whole sequence; the
        # following sweep skips its home (gantry still fresh).
        home_gantry(maint_run_id, force=True)
        move_to_coordinates(maint_run_id, pipette_id, pos["x"], pos["y"], pos["z"])
        scan = scan_with_retry(port, scan_timeout, True)
        # Same grid-search fallback as the sweep if the deck QR didn't decode —
        # and, as there, only when the scanner itself is alive.
        if not scan["barcode"] and not is_port_error(scan["error"]):
            log.info("deck_scan: on-point scan failed — searching grid")
            scan = search_scan(port, maint_run_id, pipette_id, pos["x"], pos["y"], pos["z"])
        elif not scan["barcode"]:
            log.warning("deck_scan: scanner port is down (%s) — skipping grid search", scan["error"])
        if scan["barcode"]:
            _post_result(command_id, {"ok": True, "status": 200, "body": {
                "barcode": scan["barcode"],
                "rawPayload": scan["rawPayload"]
            }})
            log.info("deck_scan command %s: scanned \"%s\"", command_id, scan["barcode"])
        else:
            err = "{} (after {} attempts)".format(scan["error"] or "unknown scanner failure", scan["attempts"])
            _post_result(command_id, {"ok": False, "error": err})
            log.warning("deck_scan command %s failed: %s", command_id, err)
    except Exception as e:
        log.warning("deck_scan command %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})
    finally:
        if maint_run_id:
            # No wind-down home here — a cartridge sweep (or the protocol run)
            # follows immediately and will home if needed. Homing between the
            # deck scan and the cartridge scan was the redundant ~1-2 min delay.
            try:
                close_maintenance_run(maint_run_id)
            except Exception as e:
                log.warning("close maintenance run failed: %s", e)


def execute_restart_robot_server(command_id: str) -> None:
    """Manual recovery (UI button): restart the OT-2 robot-server. Bypasses the
    auto-heal cooldown.

    RESTART-STORM GUARD (2026-08-25, B07): this robot-server takes ~2-3 min to
    boot, and while it boots BIMS shows "Engine hung" — which invites another
    restart press. Each queued restart killed the boot of the previous one, so
    the server sat in 'activating' for 40 minutes. If the service is currently
    starting (or this daemon's own restart is still in flight), do NOT kill it.

    1.6.0: the restart runs on its own thread and this command answers at once,
    so the worker stays free; BIMS reads 'restarting' from the heartbeat."""
    try:
        state = subprocess.run(["systemctl", "is-active", "opentrons-robot-server"],
                               capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        state = "unknown"
    in_flight = restart_state()
    if state == "activating" or in_flight:
        ago = " (issued {} s ago)".format(in_flight["secondsAgo"]) if in_flight else ""
        log.info("restart_robot_server %s: server is BOOTING%s — refusing to kill it (restart-storm guard)", command_id, ago)
        _post_result(command_id, {"ok": True, "status": 200, "body": {
            "restarted": False, "alreadyStarting": True, "restarting": in_flight,
            "message": "Robot server is already starting up{} (boot takes ~2-3 min on this robot). "
                       "No restart issued — wait for it to finish instead of pressing restart again.".format(ago)}})
        return
    blocker = _live_run_blocking_restart(unreadable_blocks=False)
    if blocker:
        log.info("restart_robot_server %s: refused — %s", command_id, blocker)
        _post_result(command_id, {"ok": True, "status": 200, "body": {
            "restarted": False, "liveRun": True,
            "message": "Not restarted: {} — restarting would kill it. Stop the run "
                       "first if it really is stuck.".format(blocker)}})
        return
    global _last_restart_at
    _last_restart_at = time.time()
    log.info("restart_robot_server command %s: restarting on operator request", command_id)
    _begin_restart("manual restart via BIMS")  # in the next heartbeat even before the thread runs
    threading.Thread(target=_restart_and_wait, args=("manual restart via BIMS",),
                     name="robot-server-restart", daemon=True).start()
    _post_result(command_id, {"ok": True, "status": 200, "body": {
        "restarted": True, "async": True,
        "message": "Restart issued — the robot server takes ~2-3 min to boot. The health badge shows "
                   "'Restarting' until it answers; scans and run starts are refused until then."}})


AUTO_RESUME_TIMEOUT_S = float(os.environ.get("AUTO_RESUME_TIMEOUT_S", "75"))


def _initial_pause_already_resumed(run_data: dict) -> bool:
    """True once somebody has already cleared the start-of-run pause: the run's
    action log holds more than the one 'play' that started it. Makes
    auto_resume_run idempotent — a duplicate (tailnet submit + queue fallback,
    or a retried start) must never resume a LATER, protocol-level pause such as
    'tiprack exhausted', which also carries no 'pause' action."""
    plays = [a for a in _run_actions(run_data) if (a.get("actionType") or "").lower() == "play"]
    return len(plays) > 1


def _auto_resume_watch(command_id: str, run_id: str) -> None:
    log.info("auto_resume_run %s: watching run %s for the initial pause", command_id, run_id)
    deadline = time.time() + AUTO_RESUME_TIMEOUT_S
    resumed = False
    declined = False
    while time.time() < deadline:
        time.sleep(1.0)
        data = _fetch_run(run_id)
        if data is None:
            continue
        if _initial_pause_already_resumed(data):
            declined = True
            log.info("auto_resume_run %s: run %s already past its initial pause — nothing to do",
                     command_id, run_id)
            break
        status = data.get("status")
        if status == "paused":
            # Only the engine's own start-of-run pause is ours to clear. If the
            # pause was COMMANDED, an operator asked for it — leave it alone.
            # Without this the daemon would undo a Pause pressed inside the
            # AUTO_RESUME_TIMEOUT_S window, which is the same bug the browser had.
            if pause_was_commanded(data):
                declined = True
                log.info("auto_resume_run %s: run %s was paused on purpose — not resuming",
                         command_id, run_id)
                break
            try:
                ot2_request("POST", "/runs/{}/actions".format(run_id),
                            {"data": {"actionType": "play"}}, timeout=10)
                resumed = True
                log.info("auto_resume_run %s: resumed initial pause on %s", command_id, run_id)
            except Exception as e:
                log.warning("auto_resume_run %s: resume failed: %s", command_id, e)
            break
        if status in ("succeeded", "failed", "stopped"):
            log.info("auto_resume_run %s: run %s ended (%s) before pausing", command_id, run_id, status)
            break
        # 'running' / 'idle' / None -> keep waiting for the initial pause
    _post_result(command_id, {"ok": True, "status": 200,
                              "body": {"resumed": resumed, "declined": declined}})


def execute_auto_resume_run(command_id: str, payload: dict) -> None:
    """Auto-resume the protocol's initial off-deck / 'confirm deck loaded' pause
    so the operator can start the scan and walk away (they're routed to the
    gallery, not the run page). Waits for the FIRST pause after play and resumes
    it once with 'play' (the OT-2 has no 'resume' action). Leaves any later pause
    or error-recovery state alone.

    The watch touches only the robot HTTP API (no scanner, no calibrator), so it
    runs on its OWN thread: holding the single serial worker for up to
    AUTO_RESUME_TIMEOUT_S used to make a queue-line Pause/Stop pressed in the
    first ~75 s of a run wait behind it. A direct job's report routing is
    thread-local, so the watcher re-binds it and the worker is told not to close
    the job early (job.detached)."""
    run_id = (payload or {}).get("runId")
    if not run_id:
        _post_result(command_id, {"ok": False, "error": "auto_resume_run: no runId"})
        return
    job = _direct_job_for(command_id)
    if job is not None:
        job.detached = True

    def _watch():
        _worker_ctx.direct_job = job
        try:
            _auto_resume_watch(command_id, run_id)
        except Exception as e:
            log.error("auto_resume_run %s: watcher raised: %s", command_id, e)
            _post_result(command_id, {"ok": False, "error": str(e)})
        finally:
            _worker_ctx.direct_job = None

    threading.Thread(target=_watch, name="auto-resume-" + str(run_id)[:8], daemon=True).start()


# Tip calibration (NATIVE-CALIBRATION-SYSTEM PRD 4) -------------------------
# Replicates the protocols' pick_up_and_calibrate_tip(): pick up a tip, touch it
# against the calibrator's limit switches over serial, and return the per-tip
# {x,y} "adjust" (how far the bent tip is off nominal). BIMS triggers this BEFORE
# jog-tuning so captured geometry is tip-zeroed, and applies the adjust to every
# subsequent move-to during tuning.
#
# The motion is driven over the maintenance API (move_to_coordinates, forceDirect
# like the .py); the serial probe + the offset math are carried VERBATIM from
# Wax_Filling_GEN7_Cartridge.py. Two things are robot-validation-gated and noted
# inline: (a) the calibrator serial fixture is a SECOND /dev/ttyACM device (not
# the scanner on SCANNER_SERIAL_PORT); (b) the carriage-frame constants
# (150.536 / 177.0) and the calibrator nominal (125.181, 173.247) are the .py's —
# absolute probe points are derived by translating the .py recipe onto the
# BIMS-supplied absolute calibrator point, so adjust stays frame-independent.
CAL_NOMINAL_X = 125.181  # .py calibrator approach point in the carriage frame
CAL_NOMINAL_Y = 173.247

# The X probe does NOT start from the same place in the two fill protocols, and
# the measured adjust is a function of how far the tip travels before it trips
# the switch — so the start point is part of the measurement, not a detail.
#
#   Wax_Filling_GEN7_Cartridge.py:697   x_pos = cal_x - 0.6 ; y_pos = cal_y - 6.5
#   Reagent_Filling_GEN7.py:617         x_pos = cal_x - 1.4 ; y_pos = cal_y - 7.0
#
# This daemon used to hardcode the WAX numbers for every profile. The Studio
# therefore taught every deck — wax holes AND reagent holes — against the wax
# probe, while a reagent fill measured against the reagent probe. Starting 0.8mm
# further left means 0.8mm less travel to the switch, so the fill's adjust came
# out ~0.8mm less negative than the one the deck was taught with, and every
# reagent hole landed ~0.8mm to the RIGHT. Hole radius is 0.9mm, so it missed.
# (Wax was self-consistent by accident: its recipe *is* the hardcoded one.)
#
# Deltas are held relative to the nominal point so they translate onto whatever
# absolute calibrator location BIMS supplies, exactly like the .py does.
CAL_PROBE_RECIPES = {
    "wax":     {"x_dx": -0.6, "x_dy": -6.5},
    "reagent": {"x_dx": -1.4, "x_dy": -7.0},
}
CAL_PROBE_Y_DX = 8.829   # Y probe start — identical in both protocols
CAL_PROBE_Y_DY = -7.5


def _resolve_cal_profile(payload: dict, tip: dict) -> str:
    """Which fill's probe recipe to use: 'wax' or 'reagent'.

    Prefers the explicit profile BIMS sends. Falls back to the tiprack loadName,
    which is unambiguous (20uL rack = wax / p20, 200uL Biotix = reagent / p300).
    Deliberately does NOT infer from z_cal: B07's zCalWax is 40.15, close enough
    to reagent's 40.8 to guess wrong.
    """
    explicit = str((payload or {}).get("profile") or "").strip().lower()
    if explicit in CAL_PROBE_RECIPES:
        return explicit
    load_name = str((tip or {}).get("loadName") or "").lower()
    if "200ul" in load_name or "biotix" in load_name:
        return "reagent"
    if "20ul" in load_name:
        return "wax"
    return "wax"  # historical default


_BEND_RE = re.compile(rb"(-?\d+(?:\.\d+)?)\s*:\s*(-?\d+(?:\.\d+)?)")


def _parse_bend(raw: bytes):
    """Parse the calibrator's 'C' reply → {x,y} or None. Regex, not positional
    slicing: some calibrator fixtures prefix the value (B07 answers
    b'= -0.2:2.3\\r\\n' where R04/B14 answer bare b'-4.5:0.8\\r\\n'), and the
    old str(bytes)[2:] slicing choked on the prefix — so the daemon skipped the
    real calibrator and reported "fixture not found" with it plugged in fine."""
    if not raw:
        return None
    m = _BEND_RE.search(raw)
    if not m:
        return None
    try:
        return {"x": float(m.group(1)), "y": float(m.group(2))}
    except Exception:
        return None


def _open_calibrator_serial():
    """Find + open the calibrator limit-switch fixture by PROBING each /dev/ttyACM
    with 'C' — the calibrator replies with its bend string ('x:y'); the barcode
    scanner (and anything else) does not. This is robust to port ordering and to
    SCANNER_SERIAL_PORT being a udev symlink (e.g. /dev/scanner → ttyACMn), which
    the old raw-string compare missed — so it was opening the SCANNER, the arm
    bytes went nowhere, and the probe never saw a limit hit. Skips the scanner's
    resolved device. Returns (serial, bend_dict) or (None, None)."""
    try:
        scanner_real = os.path.realpath(SERIAL_PORT) if SERIAL_PORT else None
    except Exception:
        scanner_real = None
    for dev in sorted(glob.glob("/dev/ttyACM?")):
        try:
            if scanner_real and os.path.realpath(dev) == scanner_real:
                log.info("calibrate_tip: %s is the scanner — skipping", dev)
                continue
        except Exception:
            pass
        try:
            s = serial.Serial(port=dev, baudrate=115200, timeout=0.5)
            time.sleep(0.2)
            s.reset_input_buffer()
            s.reset_output_buffer()
            s.write(b"C")
            s.flush()
            time.sleep(0.2)
            bend = _parse_bend(s.readline())
            if bend is not None:
                log.info("calibrate_tip: calibrator found on %s (bend x=%s y=%s)", dev, bend["x"], bend["y"])
                return s, bend
            log.info("calibrate_tip: %s did not answer 'C' — not the calibrator", dev)
            s.close()
        except Exception as e:
            log.warning("calibrate_tip: probe %s failed: %s", dev, e)
    return None, None


def _cal_write(s: "serial.Serial", data: bytes, retries: int = 3) -> None:
    last = None
    for _ in range(retries):
        try:
            s.reset_output_buffer()
            s.write(data)
            s.flush()
            return
        except serial.SerialException as e:
            last = e
            time.sleep(0.1)
    raise serial.SerialException("calibrator write failed: {}".format(last))


def register_labware_definition(run_id: str, definition: dict) -> None:
    r = ot2_request("POST", "/maintenance_runs/{}/labware_definitions".format(run_id),
                    {"data": definition}, timeout=20)
    if r.status_code >= 400:
        body = {}
        try:
            body = r.json() or {}
        except Exception:
            pass
        raise RobotCommandError(_first_error_detail(body) or
                                "Robot returned {} registering labware def".format(r.status_code))


def load_labware_in_run(run_id: str, namespace: str, load_name: str, version: int, slot: str) -> str:
    body = send_maintenance_command(run_id, "loadLabware", {
        "location": {"slotName": str(slot)},
        "loadName": load_name,
        "namespace": namespace,
        "version": int(version or 1),
    })
    lid = ((body.get("data") or {}).get("result") or {}).get("labwareId")
    if not lid:
        raise RobotCommandError("loadLabware did not return a labwareId")
    return lid


def pick_up_tip_in_run(run_id: str, pipette_id: str, labware_id: str, well: str) -> None:
    send_maintenance_command(run_id, "pickUpTip", {
        "pipetteId": pipette_id, "labwareId": labware_id, "wellName": well,
        "wellLocation": {"origin": "top", "offset": {"x": 0, "y": 0, "z": 0}},
    })


def drop_tip_in_run(run_id: str, pipette_id: str, labware_id: str, well: str) -> None:
    try:
        send_maintenance_command(run_id, "dropTip", {
            "pipetteId": pipette_id, "labwareId": labware_id, "wellName": well,
        })
    except Exception as e:
        log.warning("calibrate_tip: drop tip failed (continuing): %s", e)


# Tip-calibration motion speeds (mm/s) — ~1/3 of the .py's (approach 20, probe 5)
# so the operator can watch the probe creep onto the limit switch. Tune here.
CAL_APPROACH_SPEED = 7.0
CAL_PROBE_SPEED = 2.0


def _probe_axis(run_id: str, pipette_id: str, ser: "serial.Serial",
                axis: str, start_x: float, start_y: float, z: float,
                arm_byte: bytes) -> Tuple[float, bool]:
    """Step the tip 0.1mm/iter along `axis` (-x or -y) until the limit switch
    replies arm_byte, mirroring the .py. Returns (shift_at_limit, reached)."""
    move_to_coordinates(run_id, pipette_id, start_x, start_y, z, speed=CAL_APPROACH_SPEED)
    # Same read rule as the fill protocols (2026-10-26): the calibrator's USB
    # line also carries the Particle system log, so drop whatever is queued
    # right before arming and scan every waiting byte for the reply.
    try:
        ser.reset_input_buffer()
    except Exception:
        pass
    _cal_write(ser, arm_byte)
    pending = bytearray()
    shift = 0.1
    reached = False
    while not reached:
        if axis == "x":
            move_to_coordinates(run_id, pipette_id, start_x - shift, start_y, z, speed=CAL_PROBE_SPEED)
        else:
            move_to_coordinates(run_id, pipette_id, start_x, start_y - shift, z, speed=CAL_PROBE_SPEED)
        shift += 0.1
        if shift > 5:
            log.warning("calibrate_tip: %s axis hit 5mm travel without limit", axis)
            break
        reached = _switch_hit(ser, arm_byte, pending)
    return shift, reached


def _switch_hit(ser: "serial.Serial", target: bytes, pending: bytearray) -> bool:
    """True once the calibrator has answered `target` (b'X' / b'Y'). Reads every
    waiting byte, not one: a queued Particle system-log line (60+ bytes, starts
    with a timestamp) used to hide the reply until the 5 mm walk ran out with
    the lever pressed. Only a reply segment that STARTS with the target byte,
    followed by nothing / whitespace / a digit, counts — log text never does."""
    original = ser.timeout
    ser.timeout = 0.01
    try:
        waiting = ser.in_waiting
        data = ser.read(waiting if waiting else 1)
    finally:
        ser.timeout = original
    if data:
        pending.extend(data)
    t = target[0]
    for seg in bytes(pending).split(b"\n"):
        s = seg.strip(b"\r")
        if s and s[0] == t and (len(s) == 1 or chr(s[1]).isdigit() or chr(s[1]).isspace()):
            return True
    last_nl = pending.rfind(b"\n")
    if last_nl >= 0:
        del pending[:last_nl + 1]
    return False


def execute_calibrate_tip(command_id: str, payload: dict) -> None:
    """PRD 4: probe the tip on the calibrator, return adjust{x,y}. KEEPS the tip on.

    Two modes:
      ATTACHED (payload has runId + pipetteId): probe inside the STUDIO's existing
        maintenance run with the tip already picked up there — the tip + run stay
        live afterward so the operator tunes the deck with that same calibrated tip.
        We do NOT pick up, drop, home, or close in this mode.
      STANDALONE (no runId): open our own run, pick up a tip, probe, keep the tip,
        close the run. (Used if ever triggered outside the studio.)

    payload:
      runId / pipetteId                — studio session to probe inside (ATTACHED)
      pipetteMount / pipetteName       — pipette selection (STANDALONE)
      tiprack: { definition, namespace, loadName, version, slot, tipWell }
      calibrator: { x, y, z }          — ABSOLUTE approach point (BIMS fixture);
                                         z is the per-tip z_cal (34.491 wax / 40.8 reagent)
    """
    cal = (payload or {}).get("calibrator") or {}
    tip = (payload or {}).get("tiprack") or {}
    cal_profile = _resolve_cal_profile(payload, tip)
    try:
        cal_x = float(cal["x"]); cal_y = float(cal["y"]); z_cal = float(cal["z"])
    except Exception:
        _post_result(command_id, {"ok": False, "error": "calibrate_tip: calibrator {x,y,z} required"})
        return


    attached_run = (payload or {}).get("runId")
    attached_pip = (payload or {}).get("pipetteId")
    attached = bool(attached_run and attached_pip)

    run_id = None
    own_run = not attached  # only close a run we opened ourselves
    ser = None
    try:
        if attached:
            run_id = attached_run
            pipette_id = attached_pip
            log.info("calibrate_tip %s: ATTACHED to studio run %s (tip already on)", command_id, run_id)
        else:
            run_id = open_maintenance_run()
            log.info("calibrate_tip %s: STANDALONE run %s", command_id, run_id)
            pipette_id = _setup_pipette(run_id, payload)
            home_gantry(run_id)
            if tip.get("definition"):
                register_labware_definition(run_id, tip["definition"])
            lid = load_labware_in_run(run_id, tip.get("namespace", ""), tip.get("loadName", ""),
                                      tip.get("version", 1), tip.get("slot", "11"))
            pick_up_tip_in_run(run_id, pipette_id, lid, tip.get("tipWell", "A1"))

        # Find + open the calibrator fixture by probing 'C' (returns its bend).
        ser, bend = _open_calibrator_serial()
        if not ser:
            raise RobotCommandError("calibrator fixture not found — no /dev/ttyACM device "
                                    "answered the 'C' bend query (scanner skipped)")
        if bend is None:
            bend = {"x": 0.0, "y": 0.0}
        log.info("calibrate_tip: bend x=%s y=%s", bend["x"], bend["y"])

        # Where to probe from. ATTACHED: keep the tip's CURRENT X/Y as the
        # reference (the operator may have jogged onto the fixture) but ALWAYS
        # probe at the fill's z_cal for this mount (reagent 40.8 / wax 34.491).
        # Probing at the tip's current Z instead (e.g. the studio's 38.5 park
        # height) pressed the switch levers 2.3mm+ away from where every fill
        # probes them, biasing the measured adjust between the teach frame and
        # the fill frame — a persistent studio-vs-fill offset no amount of deck
        # re-teaching could remove. STANDALONE: saved point, approach first.
        if attached:
            cur = get_current_position(run_id, pipette_id)
            ref_x = cur["x"] if cur["x"] is not None else cal_x
            ref_y = cur["y"] if cur["y"] is not None else cal_y
            z_probe = z_cal
            if cur["z"] is None or abs(cur["z"] - z_cal) > 1e-6:
                move_to_coordinates(run_id, pipette_id, ref_x, ref_y, z_cal, speed=CAL_APPROACH_SPEED)
            log.info("calibrate_tip: probing from x=%s y=%s at z_cal=%s (tip was at z=%s)",
                     ref_x, ref_y, z_cal, cur["z"])
        else:
            ref_x, ref_y, z_probe = cal_x, cal_y, z_cal
            move_to_coordinates(run_id, pipette_id, cal_x, cal_y, z_cal, speed=CAL_APPROACH_SPEED)

        # Translate the .py probe recipe onto the start reference.
        ptx = ref_x - CAL_NOMINAL_X
        pty = ref_y - CAL_NOMINAL_Y

        # X probe — start point comes from THIS fill's recipe, not a hardcoded
        # one. Using the wax start for a reagent tip biases the adjust by 0.8mm,
        # which is wider than a 1.8mm hole's radius. See CAL_PROBE_RECIPES.
        recipe = CAL_PROBE_RECIPES[cal_profile]
        x_start = CAL_NOMINAL_X + recipe["x_dx"] + ptx
        y_start = CAL_NOMINAL_Y + recipe["x_dy"] + pty
        log.info("calibrate_tip: %s recipe — X probe from x=%.3f y=%.3f",
                 cal_profile, x_start, y_start)
        x_shift, x_ok = _probe_axis(run_id, pipette_id, ser, "x",
                                    x_start, y_start, z_probe, b"X")
        # adjust = (calibrator C-string baseline) - travel-to-switch. The old
        # hardcoded position constant (150.536/177.0) that produced a ~32mm jump
        # is GONE — the C string is now the baseline the operator dials in.
        x_offset = round(bend["x"] - x_shift, 1)

        # Y probe — identical recipe in both protocols (cal_x + 8.829, cal_y - 7.5).
        y_shift, y_ok = _probe_axis(run_id, pipette_id, ser, "y",
                                    CAL_NOMINAL_X + CAL_PROBE_Y_DX + ptx,
                                    CAL_NOMINAL_Y + CAL_PROBE_Y_DY + pty, z_probe, b"Y")
        y_offset = round(bend["y"] - y_shift, 1)

        # Retract (slow, lift off the fixture). KEEP THE TIP ON — the operator
        # uses it to tune the deck next. (No drop_tip.)
        move_to_coordinates(run_id, pipette_id, 127.181 + ptx, 174.247 + pty, z_probe + 20, speed=CAL_APPROACH_SPEED)

        # If an axis never tripped its limit switch, the probe is INVALID — the
        # computed offset is garbage (full 5mm travel). Fail loudly so BIMS does
        # NOT store/apply a bogus adjust to the deck tuning.
        if not (x_ok and y_ok):
            bad = ", ".join(a for a, ok in (("X", x_ok), ("Y", y_ok)) if not ok)
            raise RobotCommandError(
                "tip calibration failed: {} limit switch not reached within 5mm — "
                "tip didn't contact the fixture (check z_cal / calibrator position). "
                "No adjust applied.".format(bad)
            )

        result = {
            "adjust": {"x": x_offset, "y": y_offset},
            "bend": bend,
            "limitReached": {"x": x_ok, "y": y_ok},
            "zCal": z_cal,
            "tipKept": True,
            "attached": attached,
        }
        log.info("calibrate_tip %s: adjust x=%s y=%s (limit x=%s y=%s, attached=%s, tip kept)",
                 command_id, x_offset, y_offset, x_ok, y_ok, attached)
        _post_result(command_id, {"ok": True, "status": 200, "body": result})
    except Exception as e:
        log.error("calibrate_tip %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})
    finally:
        if ser:
            try:
                ser.close()
            except Exception:
                pass
        # Leave the studio's run open in ATTACHED mode (tip stays on for tuning).
        if own_run and run_id:
            try:
                close_maintenance_run(run_id)
            except Exception as e:
                log.warning("calibrate_tip: close run failed: %s", e)


TIP_SWAP_REQUEST_PATH = "/data/ot2-bridge/tip-swap-request.json"

# ARM-WAX-LOOP-B §5.1: the one instruction record BIMS writes (through write_file)
# for the running arm stage protocol — the ONLY path write_file may touch.
ARM_LOOP_FILE_PATH = "/data/arm_loop.json"


def execute_read_scanner(command_id: str, payload: dict, port: ScannerPort) -> None:
    """ARM-WAX-LOOP-B §5.5: trigger + read the barcode scanner over serial, nothing
    else — no maintenance run, no home, no motion. The arm stage protocol has
    already parked the gantry at the taught scan position and paused (ARM AT_SCAN);
    BIMS asks for the read here, exactly the trigger/parse/retry a sweep slot uses
    (scan_with_retry), minus the grid search (moving would need a run).
    payload: { timeoutS?: number }  →  { barcode: str|null, raw: str|null, error: str|null, attempts: n }"""
    try:
        try:
            timeout_s = float(payload.get("timeoutS") or SCAN_TIMEOUT)
        except (TypeError, ValueError):
            timeout_s = SCAN_TIMEOUT
        if timeout_s <= 0:
            timeout_s = SCAN_TIMEOUT
        scan = scan_with_retry(port, timeout_s, True)
        if scan["barcode"]:
            log.info("read_scanner %s: \"%s\" (%d attempt%s)", command_id, scan["barcode"],
                     scan["attempts"], "" if scan["attempts"] == 1 else "s")
        else:
            log.warning("read_scanner %s: no barcode (%s, %d attempts)", command_id,
                        scan["error"] or "unknown", scan["attempts"])
        _post_result(command_id, {"ok": True, "status": 200, "body": {
            "barcode": scan["barcode"] or None,
            "raw": scan["rawPayload"],
            "error": scan["error"],
            "attempts": scan["attempts"],
        }})
    except Exception as e:
        log.error("read_scanner %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})


# ARM-WAX-LOOP-B (1.5.0): scan_at_pause — watch the loop's run LOCALLY for its
# 'ARM AT_SCAN <cart>' pause and read the scanner the moment it lands. One
# queue command replaces BIMS's relayed polling of the run plus a second
# read_scanner command (each hop through the queue cost seconds; 2026-10-30
# the scan took 8–17 s after the resume). Runs on its own thread, like
# auto_resume_run, so the single worker stays free; the scanner port's own
# lock serialises the read against a sweep.
SCAN_AT_PAUSE_POLL_S = 0.2
SCAN_AT_PAUSE_TIMEOUT_S = float(os.environ.get("SCAN_AT_PAUSE_TIMEOUT_S", "90"))


def _current_pause_message(run_id: str) -> Optional[str]:
    """The message of the waitForResume the run is paused at, from the commands
    page the robot centres on its current command. None when it cannot be read
    or the run is not at a waitForResume."""
    try:
        r = ot2_request("GET", "/runs/{}/commands?pageLength=20".format(run_id), timeout=6)
        if r.status_code >= 400:
            return None
        cmds = ((r.json() or {}).get("data")) or []
    except Exception:
        return None
    waits = [c for c in cmds if (c or {}).get("commandType") == "waitForResume"]
    cur = next((c for c in waits if c.get("status") == "running"), waits[-1] if waits else None)
    if not cur:
        return None
    msg = (cur.get("params") or {}).get("message")
    return str(msg) if msg is not None else ""


def _scan_at_pause_watch(command_id: str, run_id: str, cart: int, pause_timeout_s: float,
                         scan_timeout_s: float, port: ScannerPort) -> None:
    want = "ARM AT_SCAN {}".format(cart)
    want_re = re.compile(r"^\s*" + re.escape(want) + r"\b")
    t0 = time.time()
    deadline = t0 + pause_timeout_s
    last_msg = None

    def _body(**kw):
        body = {"barcode": None, "raw": None, "error": None, "attempts": 0, "pause": None,
                "runStatus": None, "waitedMs": int((time.time() - t0) * 1000)}
        body.update(kw)
        return body

    while time.time() < deadline:
        data = _fetch_run(run_id)
        status = data.get("status") if data else None
        if status in TERMINAL_RUN_STATES:
            _post_result(command_id, {"ok": True, "status": 200, "body": _body(
                error="the run ended {} before reaching the scan position".format(status), runStatus=status)})
            return
        if status == "paused":
            msg = _current_pause_message(run_id)
            if msg is not None:
                last_msg = msg
            if msg is not None and want_re.match(msg):
                scan = scan_with_retry(port, scan_timeout_s, True)
                log.info("scan_at_pause %s: %s after %.1fs -> %s", command_id, want, time.time() - t0,
                         scan["barcode"] or scan["error"])
                _post_result(command_id, {"ok": True, "status": 200, "body": _body(
                    barcode=scan["barcode"] or None, raw=scan["rawPayload"], error=scan["error"],
                    attempts=scan["attempts"], pause=msg, runStatus=status)})
                return
            if msg is not None and msg.strip() and not msg.lstrip().startswith("ARM "):
                # An operator / engine pause (tip tracker, no tip, ...): not ours to wait out.
                _post_result(command_id, {"ok": True, "status": 200, "body": _body(
                    error="the run is paused at \"{}\", not at the scan position".format(msg[:120]),
                    runStatus=status)})
                return
        time.sleep(SCAN_AT_PAUSE_POLL_S)
    _post_result(command_id, {"ok": True, "status": 200, "body": _body(
        error="the run did not reach {} within {:.0f} s (last pause: {})".format(want, pause_timeout_s, last_msg or "none"))})


# 1.7.0 — the barcode over the arm Pi's USB cable (OPTIONAL: only with ARM_PI_URLS).
# The arm Pi raises a scan request the moment the loop's run reaches ARM AT_SCAN <i>
# (the protocol announces it to the Pi, or the Pi reads the run); this thread is
# long-polling the Pi for it over the cable, reads the scanner (the same
# scan_with_retry a queue read_scanner uses) and posts the barcode straight back.
# No BIMS queue hop either way. Requests to the Pi never use a proxy.
ARM_PI_HELLO_S = 30.0
ARM_PI_POLL_WAIT_S = 20.0


def _arm_pi_session():
    s = requests.Session()
    s.trust_env = False  # never through HTTP(S)_PROXY: the Pi is on the cable
    return s


def _wait_at_scan(run_id: str, cart: int, max_s: float = 3.0) -> Optional[str]:
    """The pause message once the run is paused at ARM AT_SCAN <cart> (the
    announcement comes a moment before the pause itself), else None."""
    want = re.compile(r"^\s*ARM\s+AT_SCAN\s+{}\b".format(int(cart)))
    deadline = time.time() + max_s
    while True:
        data = _fetch_run(run_id, timeout=4)
        if data and data.get("status") == "paused":
            msg = _current_pause_message(run_id)
            if msg and want.match(msg):
                return msg
        if time.time() >= deadline:
            return None
        time.sleep(0.1)


def arm_pi_scan_loop(port: "ScannerPort", stop: threading.Event) -> None:
    if not ARM_PI_URLS:
        return
    sess = _arm_pi_session()
    url_i = 0
    last_hello = 0.0
    log.info("arm Pi scan link on: %s", ", ".join(ARM_PI_URLS))
    while not stop.is_set():
        base = ARM_PI_URLS[url_i % len(ARM_PI_URLS)]
        try:
            if time.time() - last_hello >= ARM_PI_HELLO_S:
                sess.post(base + "/ot2/loop/scanner-hello", json={"version": VERSION, "device": BRIDGE_DEVICE_ID}, timeout=3)
                last_hello = time.time()
            r = sess.get(base + "/ot2/loop/scan-request", params={"wait_s": ARM_PI_POLL_WAIT_S}, timeout=ARM_PI_POLL_WAIT_S + 5)
            if r.status_code == 204:
                continue
            r.raise_for_status()
            req = r.json() or {}
            run_id, cart = str(req.get("run_id") or ""), int(req.get("cart") or 0)
            if not run_id or cart < 1:
                continue
            t0 = time.time()
            pause = _wait_at_scan(run_id, cart)
            if pause is None:
                body = {"req_id": req.get("req_id"), "run_id": run_id, "cart": cart, "barcode": None, "raw": None,
                        "error": "the run is not paused at ARM AT_SCAN {}".format(cart), "attempts": 0}
            else:
                scan = scan_with_retry(port, SCAN_TIMEOUT, True)
                body = {"req_id": req.get("req_id"), "run_id": run_id, "cart": cart, "barcode": scan["barcode"] or None,
                        "raw": scan["rawPayload"], "error": scan["error"], "attempts": scan["attempts"],
                        "scan_ms": round((time.time() - t0) * 1000, 1), "pause": pause}
            log.info("arm Pi scan %s cart %d: %s (%.1fs)", run_id[:8], cart, body["barcode"] or body["error"], time.time() - t0)
            sess.post(base + "/ot2/loop/scan", json=body, timeout=5)
        except Exception as e:
            log.warning("arm Pi scan link (%s): %s", base, e)
            url_i += 1
            stop.wait(2.0)


def execute_scan_at_pause(command_id: str, payload: dict, port: ScannerPort, _sync: bool = False) -> None:
    """payload: { runId, cart, pauseTimeoutS?, scanTimeoutS? } -> body { barcode | null,
    raw, error, attempts, pause (the AT_SCAN message when it was read there, else
    null), runStatus, waitedMs }. Detached: the watch runs on its own thread and
    posts the result itself (_sync=True runs it inline, for tests)."""
    run_id = (payload or {}).get("runId")
    try:
        cart = int((payload or {}).get("cart"))
    except (TypeError, ValueError):
        cart = 0
    if not run_id or cart < 1:
        _post_result(command_id, {"ok": False, "error": "scan_at_pause: runId and cart (>= 1) are required"})
        return
    try:
        pause_timeout_s = float(payload.get("pauseTimeoutS") or SCAN_AT_PAUSE_TIMEOUT_S)
    except (TypeError, ValueError):
        pause_timeout_s = SCAN_AT_PAUSE_TIMEOUT_S
    try:
        scan_timeout_s = float(payload.get("scanTimeoutS") or SCAN_TIMEOUT)
    except (TypeError, ValueError):
        scan_timeout_s = SCAN_TIMEOUT
    job = _direct_job_for(command_id)
    if job is not None:
        job.detached = True

    def _watch():
        _worker_ctx.direct_job = job
        try:
            _scan_at_pause_watch(command_id, run_id, cart, pause_timeout_s, scan_timeout_s, port)
        except Exception as e:
            log.error("scan_at_pause %s: watcher raised: %s", command_id, e)
            _post_result(command_id, {"ok": False, "error": str(e)})
        finally:
            _worker_ctx.direct_job = None

    if _sync:
        _watch()
        return
    threading.Thread(target=_watch, name="scan-at-pause-" + str(run_id)[:8], daemon=True).start()


def execute_write_file(command_id: str, payload: dict) -> None:
    """ARM-WAX-LOOP-B §5.5: write the loop instruction record. Only ARM_LOOP_FILE_PATH
    is allowed — this is a channel into ONE file the protocol polls, not a general
    file writer. Atomic (temp file + os.replace) so the protocol never reads a torn
    record. payload: { path: "/data/arm_loop.json", json: {...} }
    →  { written: true, bytes: n, path }"""
    try:
        path = str(payload.get("path") or "")
        if os.path.normpath(path) != os.path.normpath(ARM_LOOP_FILE_PATH):
            raise ValueError("write_file: only {} is allowed (got {!r})".format(ARM_LOOP_FILE_PATH, path))
        record = payload.get("json")
        if not isinstance(record, dict):
            raise ValueError("write_file: json must be an object")
        data = json.dumps(record, separators=(",", ":"), sort_keys=True)
        target = ARM_LOOP_FILE_PATH
        os.makedirs(os.path.dirname(target), exist_ok=True)
        tmp = target + ".tmp"
        with open(tmp, "w") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
        log.info("write_file %s: %d bytes -> %s (seq=%s action=%s)", command_id, len(data), target,
                 record.get("seq"), record.get("action"))
        _post_result(command_id, {"ok": True, "status": 200, "body": {"written": True, "bytes": len(data), "path": target}})
    except Exception as e:
        log.error("write_file %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})


def execute_tip_swap_request(command_id: str, payload: dict) -> None:
    """Operator pressed "Swap tip" on the BIMS wax run page. The running wax
    protocol polls TIP_SWAP_REQUEST_PATH before every dispense; when it finds
    the file it empties the tip into the source, swaps the tip (mode 'rack' =
    robot takes the next tracked tip; 'hand' = pauses for the operator to push
    one on), re-probes it on the calibrator, re-aspirates and continues at the
    very well it was about to fill. The protocol deletes the file when it acts.
    payload: { mode: 'rack'|'hand', cancel?: bool }"""
    try:
        if payload.get("cancel"):
            try:
                os.remove(TIP_SWAP_REQUEST_PATH)
                log.info("tip_swap_request %s: cancelled (file removed)", command_id)
            except FileNotFoundError:
                pass
            _post_result(command_id, {"ok": True, "status": 200, "body": {"cancelled": True}})
            return
        # 'bump' (2026-10-12): home + re-probe the same tip after the robot was knocked.
        _m = str(payload.get("mode") or "rack")
        mode = _m if _m in ("hand", "bump") else "rack"
        os.makedirs(os.path.dirname(TIP_SWAP_REQUEST_PATH), exist_ok=True)
        tmp = TIP_SWAP_REQUEST_PATH + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"mode": mode, "requestedAt": time.time(),
                       "requestedBy": payload.get("requestedBy"), "runId": payload.get("runId")}, f)
        os.replace(tmp, TIP_SWAP_REQUEST_PATH)
        log.info("tip_swap_request %s: mode=%s written to %s", command_id, mode, TIP_SWAP_REQUEST_PATH)
        _post_result(command_id, {"ok": True, "status": 200, "body": {"mode": mode, "path": TIP_SWAP_REQUEST_PATH}})
    except Exception as e:
        log.error("tip_swap_request %s failed: %s", command_id, e)
        _post_result(command_id, {"ok": False, "error": str(e)})


# Everything that needs the robot server (not restart itself, the serial-only
# read_scanner, or write_file).
ROBOT_BOUND_KINDS = frozenset({"http", "sweep", "deck_scan", "upload_protocol", "auto_resume_run",
                               "calibrate_tip", "tip_swap_request", "scan_at_pause"})


def execute_command(cmd: dict, port: ScannerPort) -> None:
    command_id = cmd.get("_id")
    kind = cmd.get("kind")
    if not command_id:
        log.warning("Claimed command without _id: %s", json.dumps(cmd)[:200])
        return
    in_flight = restart_state()
    if in_flight and kind in ROBOT_BOUND_KINDS:
        # 1.6.0: answer now instead of trying a server that is booting — the
        # command used to sit here until BIMS expired it.
        msg = ("robot server is restarting (issued {} s ago; boot takes ~2-3 min) — "
               "try again when the health badge is green".format(in_flight["secondsAgo"]))
        log.info("%s command %s refused: %s", kind, command_id, msg)
        _post_result(command_id, {"ok": False, "error": msg, "restarting": in_flight})
        return
    if kind == "http":
        execute_http(command_id, cmd.get("request") or {})
    elif kind == "sweep":
        execute_sweep(command_id, cmd.get("payload") or {}, port)
    elif kind == "deck_scan":
        execute_deck_scan(command_id, cmd.get("payload") or {}, port)
    elif kind == "upload_protocol":
        execute_upload_protocol(command_id, cmd.get("payload") or {})
    elif kind == "restart_robot_server":
        execute_restart_robot_server(command_id)
    elif kind == "auto_resume_run":
        execute_auto_resume_run(command_id, cmd.get("payload") or {})
    elif kind == "calibrate_tip":
        execute_calibrate_tip(command_id, cmd.get("payload") or {})
    elif kind == "tip_swap_request":
        execute_tip_swap_request(command_id, cmd.get("payload") or {})
    elif kind == "read_scanner":
        execute_read_scanner(command_id, cmd.get("payload") or {}, port)
    elif kind == "write_file":
        execute_write_file(command_id, cmd.get("payload") or {})
    elif kind == "scan_at_pause":
        execute_scan_at_pause(command_id, cmd.get("payload") or {}, port)
    else:
        log.warning("Unknown command kind '%s' (id=%s)", kind, command_id)
        _post_result(command_id, {"ok": False, "error": "unknown command kind: {}".format(kind)})


# Tailnet job server (OT2-TAILNET-5 S5) ----------------------------------------
#
# A browser on the tailnet reaches this daemon through Tailscale serve:
#
#   tailscale serve --bg --https=443 --set-path=/bridge http://127.0.0.1:31960
#
# Tailscale strips the mount point before proxying (…/bridge/jobs arrives here
# as /jobs), but this server accepts BOTH forms — with and without the /bridge
# prefix — so a serve config that forwards the full path works too.
#
# Endpoints (all JSON; all need `Authorization: Bearer <token>`):
#   GET  /bridge/health               cached heartbeat body + daemon version + queue
#   POST /bridge/jobs                 {kind, payload, jobId?} -> 202 {jobId, status, position}
#   GET  /bridge/jobs/<id>            -> {jobId, kind, status, progress, result, error, …}
#   POST /bridge/jobs/<id>/control    {action: pause|resume|cancel} -> the job snapshot
#   POST /bridge/scan                 {source?, contextRef?} -> {barcode, rawPayload, error}
#   OPTIONS *                         CORS preflight (no token needed)
#
# Status codes: 401 missing/bad/expired token · 403 token valid but wrong robot
# or kind (scope), or a disallowed Origin · 404 unknown path/job · 409 control
# not possible in the job's state · 413 body too large · 503 BRIDGE_TOKEN_SECRET
# unset (the server is not normally started at all in that case).
#
# TOKEN WIRE FORMAT — must match src/lib/server/opentrons/bridge-token.ts:
#   a compact JWS / JWT, HS256:
#     token   = B64U(header) "." B64U(claims) "." B64U(HMAC_SHA256(secret, B64U(header) "." B64U(claims)))
#     header  = {"alg":"HS256","typ":"JWT"}   (exactly these bytes when BIMS signs)
#     claims  = {"aud":"ot2-bridge","robotId":<BIMS robot _id>,"deviceId":<bridge device id>,
#                "kinds":[<job kinds>],"sub":<username>,"iat":<unix s>,"exp":<unix s>,"jti":<id>}
#   B64U = base64url, no "=" padding; JSON is compact (no spaces); secret is the
#   UTF-8 bytes of BRIDGE_TOKEN_SECRET (= BIMS OT2_BRIDGE_TOKEN_SECRET). The
#   signature is checked over the token's own bytes, so key order never matters
#   to the verifier. Checks: signature (hmac.compare_digest), alg == HS256,
#   aud == "ot2-bridge", exp (+30 s clock leeway), deviceId == BRIDGE_DEVICE_ID,
#   robotId == BRIDGE_ROBOT_ID when that is set, and the requested kind in kinds.
#   The shared test vector lives in both test files (test_ot2_bridge_server.py,
#   bridge-token.test.ts).

# read_scanner / write_file (1.4.0) are QUEUE-LINE ONLY (execute_command): BIMS
# drives the arm wax-fill loop server-side, so they are deliberately not direct
# /bridge job kinds and no browser token can carry them.
DIRECT_JOB_KINDS = ("sweep", "deck_scan", "calibrate_tip", "tip_swap_request",
                    "restart_robot_server", "auto_resume_run")
# 'scan' is the /bridge/scan test-scan; it is a token kind, not a queued job.
TOKEN_KINDS = DIRECT_JOB_KINDS + ("scan",)
TOKEN_AUDIENCE = "ot2-bridge"
TOKEN_TTL_S = 300
TOKEN_LEEWAY_S = 30
JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
MAX_BODY_BYTES = 2 * 1024 * 1024  # calibrate_tip carries a tiprack definition
FINISHED_JOBS_KEPT = 50
JOB_TERMINAL = ("completed", "failed", "cancelled")
PROGRESS_LOG_KEPT = 200

# The last heartbeat body (heartbeat_loop fills it); /bridge/health serves it.
_LAST_HEARTBEAT = {"at": None, "metadata": None}

# Set on the worker thread while a DIRECT job executes; the report hooks at the
# top of _post_result/_post_progress read it. Queue commands never see it.
_worker_ctx = threading.local()


def _direct_job_for(command_id: str):
    job = getattr(_worker_ctx, "direct_job", None)
    if job is not None and job.id == command_id:
        return job
    return None


class DirectJob:
    """One /bridge job: its local, browser-pollable state. The authoritative
    record is still BIMS (OpentronsScannerSweepRun / AuditLog via the jobs
    endpoints) — this is the no-Vercel-hop live view."""

    def __init__(self, job_id: str, kind: str, payload: dict, requested_by: Optional[str] = None):
        self.id = job_id
        self.kind = kind
        self.payload = payload or {}
        self.requested_by = requested_by
        self.status = "queued"
        self.progress = {"slotsDone": 0, "currentSlotIndex": None, "scans": [],
                         "slotErrors": [], "log": [], "final": None, "updates": 0}
        self.result = None
        self.error = None
        self.created_at = time.time()
        self.started_at = None
        self.finished_at = None
        self.pause_requested = False
        self.cancel_requested = False
        self.lock = threading.Lock()

    def is_terminal(self) -> bool:
        return self.status in JOB_TERMINAL

    def mark_running(self) -> None:
        with self.lock:
            self.status = "running"
            self.started_at = time.time()

    def record_progress(self, payload: dict) -> None:
        with self.lock:
            p = self.progress
            p["updates"] += 1
            if isinstance(payload.get("slotsDone"), int):
                p["slotsDone"] = payload["slotsDone"]
            if isinstance(payload.get("currentSlotIndex"), int):
                p["currentSlotIndex"] = payload["currentSlotIndex"]
            if isinstance(payload.get("scan"), dict):
                p["scans"].append(payload["scan"])
            if isinstance(payload.get("slotError"), dict):
                p["slotErrors"].append(payload["slotError"])
            for entry in (payload.get("log") or [])[:20]:
                if isinstance(entry, dict):
                    p["log"].append({"ts": time.time(), "level": entry.get("level", "info"),
                                     "message": entry.get("message", "")})
            del p["log"][:-PROGRESS_LOG_KEPT]
            if isinstance(payload.get("final"), dict):
                p["final"] = payload["final"]

    def record_result(self, payload: dict) -> None:
        with self.lock:
            if payload.get("ok"):
                body = payload.get("body")
                self.result = body
                self.error = None
                cancelled = isinstance(body, dict) and body.get("status") == "cancelled"
                self.status = "cancelled" if cancelled else "completed"
            else:
                self.error = str(payload.get("error") or "failed")
                self.status = "failed"
            self.finished_at = time.time()

    def snapshot(self, position: Optional[int] = None) -> dict:
        with self.lock:
            return {
                "jobId": self.id, "kind": self.kind, "status": self.status,
                "progress": json.loads(json.dumps(self.progress)),
                "result": self.result, "error": self.error,
                "pauseRequested": self.pause_requested, "cancelRequested": self.cancel_requested,
                "queuePosition": position,
                "createdAt": self.created_at, "startedAt": self.started_at, "finishedAt": self.finished_at,
                "requestedBy": self.requested_by,
            }


class JobRegistry:
    def __init__(self):
        self._jobs = OrderedDict()
        self._lock = threading.Lock()

    def add(self, job: DirectJob) -> Tuple[DirectJob, bool]:
        """Register; returns (job, duplicate). A re-submit of a known jobId gets
        the EXISTING job back and never runs twice."""
        with self._lock:
            existing = self._jobs.get(job.id)
            if existing is not None:
                return existing, True
            self._jobs[job.id] = job
            self._prune()
            return job, False

    def get(self, job_id: str) -> Optional[DirectJob]:
        with self._lock:
            return self._jobs.get(job_id)

    def _prune(self) -> None:
        finished = [j for j in self._jobs.values() if j.is_terminal()]
        for j in finished[:max(0, len(finished) - FINISHED_JOBS_KEPT)]:
            self._jobs.pop(j.id, None)


DIRECT_JOBS = JobRegistry()


def _jobs_url(job_id: str, leaf: str) -> str:
    return "{}/api/agent/ot2/jobs/{}/{}".format(BIMS_BASE_URL, urllib.parse.quote(job_id, safe=""), leaf)


def _report_direct_progress(job: DirectJob, payload: dict) -> Tuple[bool, bool]:
    """A direct job's progress: update the local record (what the browser polls
    on /bridge/jobs/<id>), then post the SAME body to BIMS
    /api/agent/ot2/jobs/<id>/progress so OpentronsScannerSweepRun keeps updating
    with the browser closed. Pause/cancel = local /control flags OR BIMS flags,
    with the same error semantics as _post_progress."""
    job.record_progress(payload)
    bims_pause, bims_cancel = False, False
    if BIMS_BASE_URL:
        body = dict(payload)
        body.update({"deviceId": BRIDGE_DEVICE_ID, "kind": job.kind})
        url = _jobs_url(job.id, "progress")
        try:
            r = _bims_post("job_progress", url, body, timeout=10)
            try:
                rb = r.json() or {}
            except Exception:
                rb = {}
            if r.status_code >= 400:
                # Only an EXPLICIT cancel from BIMS stops the job (the jobs route
                # answers 409 {cancelRequested:true} once the sweep run is
                # terminal). A 401/404/5xx means BIMS_BASE_URL is the wrong
                # deployment or down — the browser still drives and can cancel
                # through /bridge/jobs/<id>/control, so keep scanning.
                log.warning("job progress POST %s: %s", r.status_code, r.text[:200])
                if r.status_code >= 500:
                    _RETRY.push("job_progress", url, body)
                bims_pause, bims_cancel = bool(rb.get("pauseRequested")), rb.get("cancelRequested") is True
            else:
                bims_pause, bims_cancel = bool(rb.get("pauseRequested")), bool(rb.get("cancelRequested"))
        except Exception as e:
            log.warning("job progress POST failed: %s", e)
            _RETRY.push("job_progress", url, body)
    if bims_cancel:
        job.cancel_requested = True
    return (job.pause_requested or bims_pause), (job.cancel_requested or bims_cancel)


def _report_direct_result(job: DirectJob, payload: dict) -> bool:
    """A direct job's result: local record first (the browser sees it at once),
    then BIMS /api/agent/ot2/jobs/<id>/result with _post_result's retry rules."""
    job.record_result(payload)
    if not BIMS_BASE_URL:
        return True
    body = dict(payload)
    body.update({"deviceId": BRIDGE_DEVICE_ID, "kind": job.kind})
    url = _jobs_url(job.id, "result")
    for attempt in range(3):
        try:
            r = _bims_post("job_result", url, body, timeout=10)
            if r.status_code < 500:
                if r.status_code >= 400:
                    log.warning("job result POST %s for %s: %s", r.status_code, job.id, r.text[:200])
                return r.status_code < 400
        except Exception as e:
            log.warning("job result POST failed (attempt %d): %s", attempt + 1, e)
        time.sleep(2)
    # Same as _post_result: network error / 5xx throughout → replay later.
    _RETRY.push("job_result", url, body)
    return False


def _finish_cancelled_before_start(job: DirectJob) -> None:
    """A job cancelled while still queued never touches the robot. A sweep still
    closes its BIMS SweepRun (it was created 'running' by the prepare half)."""
    log.info("direct job %s (%s) cancelled before start", job.id, job.kind)
    if job.kind == "sweep":
        _report_direct_progress(job, {
            "sweepRunId": (job.payload or {}).get("sweepRunId"), "slotsDone": 0,
            "final": {"status": "cancelled", "abortReason": "cancelled before start"},
            "log": [{"level": "warn", "message": "Sweep cancelled before it started."}],
        })
    _report_direct_result(job, {"ok": True, "status": 200,
                                "body": {"status": "cancelled", "cancelledBeforeStart": True}})


# Token ---------------------------------------------------------------------
class TokenError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


_JWT_HEADER_JSON = '{"alg":"HS256","typ":"JWT"}'
_B64U_RE = re.compile(r"^[A-Za-z0-9_-]*$")


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(seg: str) -> bytes:
    if not isinstance(seg, str) or not _B64U_RE.match(seg):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(seg + "=" * (-len(seg) % 4))


def sign_bridge_token(claims: dict, secret: str) -> str:
    """Byte-for-byte the same as BIMS signBridgeToken (bridge-token.ts) for the
    same claims in the same key order. BIMS mints real tokens; this exists for
    the shared test vector and the --mint-token smoke test."""
    header = _b64url_encode(_JWT_HEADER_JSON.encode("ascii"))
    body = _b64url_encode(json.dumps(claims, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    signing_input = header + "." + body
    sig = hmac.new(secret.encode("utf-8"), signing_input.encode("ascii"), hashlib.sha256).digest()
    return signing_input + "." + _b64url_encode(sig)


def verify_bridge_token(token: str, secret: str, device_id: str, robot_id: Optional[str] = None,
                        kind: Optional[str] = None, now: Optional[float] = None) -> dict:
    """Return the claims, or raise TokenError(401|403|503). 401 = no/bad/expired
    token; 403 = a genuine token scoped to another robot or other kinds."""
    if not secret:
        raise TokenError(503, "job server disabled (BRIDGE_TOKEN_SECRET unset)")
    if not token:
        raise TokenError(401, "missing bearer token")
    parts = token.split(".")
    if len(parts) != 3:
        raise TokenError(401, "malformed token")
    head, body, sig = parts
    try:
        expected = hmac.new(secret.encode("utf-8"), (head + "." + body).encode("ascii"), hashlib.sha256).digest()
        given = _b64url_decode(sig)
    except Exception:
        raise TokenError(401, "malformed token")
    if not hmac.compare_digest(expected, given):
        raise TokenError(401, "bad token signature")
    try:
        header = json.loads(_b64url_decode(head).decode("utf-8"))
        claims = json.loads(_b64url_decode(body).decode("utf-8"))
    except Exception:
        raise TokenError(401, "malformed token")
    if not isinstance(header, dict) or header.get("alg") != "HS256" or not isinstance(claims, dict):
        raise TokenError(401, "malformed token")
    if claims.get("aud") != TOKEN_AUDIENCE:
        raise TokenError(401, "token is not a bridge token")
    exp = claims.get("exp")
    if isinstance(exp, bool) or not isinstance(exp, (int, float)):
        raise TokenError(401, "token has no exp")
    if (time.time() if now is None else now) > exp + TOKEN_LEEWAY_S:
        raise TokenError(401, "token expired")
    kinds = claims.get("kinds")
    if not isinstance(kinds, list):
        raise TokenError(401, "token has no kinds")
    if claims.get("deviceId") != device_id or (robot_id and claims.get("robotId") != robot_id):
        raise TokenError(403, "token is for another robot")
    if kind is not None and kind not in kinds:
        raise TokenError(403, "token does not allow '{}'".format(kind))
    return claims


# CORS ----------------------------------------------------------------------
# Only BIMS may read /bridge responses from a browser. The token is the real
# gate (a page must hold a BIMS session to mint one); this is defence in depth.
_ORIGIN_PATTERNS = (
    re.compile(r"^https://bioscale-operations-system-mongodb\.vercel\.app$"),  # production
    re.compile(r"^https://[a-z0-9-]+-brevitest\.vercel\.app$"),                # previews (team brevitest)
    re.compile(r"^http://localhost(:[0-9]{1,5})?$"),                           # local dev
)


def _bims_origin() -> Optional[str]:
    """The origin of BIMS_BASE_URL — whatever BIMS this daemon reports to."""
    try:
        u = urllib.parse.urlsplit(BIMS_BASE_URL)
        if u.scheme in ("http", "https") and u.netloc:
            return "{}://{}".format(u.scheme, u.netloc)
    except Exception:
        pass
    return None


def origin_allowed(origin: Optional[str], extra: tuple = ()) -> bool:
    if not origin:
        return False
    origin = origin.strip()
    if origin in extra:
        return True
    return any(p.match(origin) for p in _ORIGIN_PATTERNS)


# HTTP server ---------------------------------------------------------------
class JobServerContext:
    """Everything the request handler needs; built once in main() (and by the
    tests with fakes)."""

    def __init__(self, work: "WorkQueue", port, secret: str, device_id: str, robot_id: str = "",
                 scanner_device_id: str = "", extra_origins: tuple = (), registry: Optional[JobRegistry] = None):
        self.work = work
        self.port = port
        self.secret = secret
        self.device_id = device_id
        self.robot_id = robot_id or None
        self.scanner_device_id = scanner_device_id
        self.extra_origins = tuple(extra_origins)
        self.registry = registry or DIRECT_JOBS

    def submit(self, kind: str, payload: dict, job_id: Optional[str], requested_by: Optional[str]) -> Tuple[DirectJob, bool, Optional[int]]:
        job, duplicate = self.registry.add(DirectJob(job_id or ("job_" + secrets.token_hex(10)),
                                                    kind, payload, requested_by))
        if duplicate:
            return job, True, self.position(job)
        position = self.work.put({"source": "direct", "job": job})
        log.info("/bridge job %s (%s) queued at position %d by %s", job.id, kind, position, requested_by)
        return job, False, position

    def position(self, job: DirectJob) -> Optional[int]:
        return self.work.position(lambda i: i.get("source") == "direct" and i.get("job") is job)

    def control(self, job: DirectJob, action: str) -> Tuple[int, dict]:
        if job.is_terminal():
            return 409, {"error": "job is already {}".format(job.status)}
        if action == "cancel":
            removed = self.work.remove(lambda i: i.get("source") == "direct" and i.get("job") is job)
            job.cancel_requested = True
            job.pause_requested = False
            if removed is not None:
                # Never started: it is cancelled NOW for the browser; the BIMS
                # reports (sweep final + job result) go out off the request thread.
                job.record_result({"ok": True, "status": 200,
                                   "body": {"status": "cancelled", "cancelledBeforeStart": True}})
                threading.Thread(target=self._finish_removed, args=(job,), daemon=True).start()
            elif job.status == "running" and job.kind != "sweep":
                job.cancel_requested = False
                return 409, {"error": "a running {} cannot be interrupted".format(job.kind)}
            return 200, job.snapshot(self.position(job))
        if job.kind != "sweep":
            return 409, {"error": "{} only applies to a sweep".format(action)}
        job.pause_requested = (action == "pause")
        return 200, job.snapshot(self.position(job))

    @staticmethod
    def _finish_removed(job: DirectJob) -> None:
        _worker_ctx.direct_job = job
        try:
            _finish_cancelled_before_start(job)
        finally:
            _worker_ctx.direct_job = None

    def health(self) -> dict:
        hb = dict(_LAST_HEARTBEAT)
        return {
            "ok": True, "service": "ot2-bridge", "version": VERSION, "jobServer": True,
            "deviceId": self.device_id, "robotId": self.robot_id,
            "heartbeat": hb.get("metadata"),
            "heartbeatAgeS": (round(time.time() - hb["at"], 1) if hb.get("at") else None),
            "serialOpen": bool(self.port.is_open()) if self.port is not None else False,
            "serialPort": getattr(self.port, "port", None),
            "queue": self.work.describe(),
        }

    def test_scan(self, body: dict) -> dict:
        """The trigger loop's test-scan, on demand. Same ScannerPort (so the same
        lock — never concurrent with a sweep's scan), same ScannerEvent report
        to BIMS; metadata carries the scan id instead of a triggerId."""
        source = body.get("source") if body.get("source") in ("test", "wax_filling", "reagent_filling", "manual") else "test"
        ctx_ref = body.get("contextRef") if isinstance(body.get("contextRef"), str) else None
        scan_id = "scan_" + secrets.token_hex(8)
        text, raw, err = self.port.trigger_and_read()
        event = {
            "deviceId": self.scanner_device_id,
            "source": source,
            "contextRef": ctx_ref,
            "rawPayload": raw,
            "metadata": {"bridgeScanId": scan_id, "line": "tailnet"},
        }
        if err:
            event.update({"eventType": "error", "errorMessage": err})
        else:
            event.update({"eventType": "scan", "barcode": text})
        posted = _post_event(event) if BIMS_BASE_URL else False
        return {"scanId": scan_id, "barcode": text, "rawPayload": raw, "error": err, "eventPosted": posted}


class BridgeRequestHandler(BaseHTTPRequestHandler):
    server_version = "ot2-bridge"

    @property
    def ctx(self) -> JobServerContext:
        return self.server.ctx  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):  # route http.server's stderr log into ours
        log.info("bridge-http " + fmt, *args)

    def _path(self) -> str:
        path = urllib.parse.urlsplit(self.path).path
        if path == "/bridge" or path.startswith("/bridge/"):
            path = path[len("/bridge"):]
        return path.rstrip("/") or "/"

    def _origin_ok(self) -> bool:
        return origin_allowed(self.headers.get("Origin"), self.ctx.extra_origins)

    def _send(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if self._origin_ok():
            self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin").strip())
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(data)

    def _preamble(self) -> bool:
        """Origin + enabled checks shared by every non-preflight request. A
        request with no Origin (curl, scripts) passes — the token still gates it."""
        if self.headers.get("Origin") and not self._origin_ok():
            self._send(403, {"error": "origin not allowed", "service": "ot2-bridge"})
            return False
        if not self.ctx.secret:
            self._send(503, {"error": "job server disabled (BRIDGE_TOKEN_SECRET unset)", "service": "ot2-bridge"})
            return False
        return True

    def _auth(self, kind: Optional[str] = None) -> Optional[dict]:
        header = self.headers.get("Authorization") or ""
        token = header[7:].strip() if header[:7].lower() == "bearer " else ""
        try:
            return verify_bridge_token(token, self.ctx.secret, self.ctx.device_id, self.ctx.robot_id, kind)
        except TokenError as e:
            self._send(e.status, {"error": e.message, "service": "ot2-bridge"})
            return None

    def _scope(self, claims: dict, kind: str) -> bool:
        if kind in (claims.get("kinds") or []):
            return True
        self._send(403, {"error": "token does not allow '{}'".format(kind), "service": "ot2-bridge"})
        return False

    def _json_body(self) -> Optional[dict]:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY_BYTES:
            self._send(413 if length > 0 else 400, {"error": "bad or oversized body"})
            return None
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send(400, {"error": "invalid JSON body"})
            return None
        if not isinstance(body, dict):
            self._send(400, {"error": "JSON body must be an object"})
            return None
        return body

    def do_OPTIONS(self):
        if not self._origin_ok():
            self._send(403, {"error": "origin not allowed", "service": "ot2-bridge"})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin").strip())
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        # Chrome Private/Local Network Access preflight (public site -> 100.x).
        if (self.headers.get("Access-Control-Request-Private-Network") or "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self._path()
        if path == "/health":
            if not self._preamble():
                return
            if self._auth() is None:
                return
            self._send(200, self.ctx.health())
            return
        m = re.match(r"^/jobs/([A-Za-z0-9_-]{1,64})$", path)
        if m:
            if not self._preamble():
                return
            claims = self._auth()
            if claims is None:
                return
            job = self.ctx.registry.get(m.group(1))
            if job is None:
                self._send(404, {"error": "unknown job"})
                return
            if not self._scope(claims, job.kind):
                return
            self._send(200, job.snapshot(self.ctx.position(job)))
            return
        self._send(404, {"error": "not found", "service": "ot2-bridge"})

    def do_POST(self):
        path = self._path()
        m = re.match(r"^/jobs/([A-Za-z0-9_-]{1,64})/control$", path)
        if path not in ("/jobs", "/scan") and not m:
            self._send(404, {"error": "not found", "service": "ot2-bridge"})
            return
        if not self._preamble():
            return
        claims = self._auth()
        if claims is None:
            return
        body = self._json_body()
        if body is None:
            return

        if path == "/jobs":
            kind = body.get("kind")
            if kind not in DIRECT_JOB_KINDS:
                self._send(400, {"error": "kind must be one of {}".format(", ".join(DIRECT_JOB_KINDS))})
                return
            if not self._scope(claims, kind):
                return
            payload = body.get("payload") if body.get("payload") is not None else {}
            if not isinstance(payload, dict):
                self._send(400, {"error": "payload must be an object"})
                return
            job_id = body.get("jobId")
            if job_id is not None and (not isinstance(job_id, str) or not JOB_ID_RE.match(job_id)):
                self._send(400, {"error": "jobId must match [A-Za-z0-9_-]{6,64}"})
                return
            job, duplicate, position = self.ctx.submit(kind, payload, job_id, claims.get("sub"))
            if duplicate and job.kind != kind:
                self._send(409, {"error": "jobId already used for a {} job".format(job.kind)})
                return
            self._send(200 if duplicate else 202, {"jobId": job.id, "kind": job.kind, "status": job.status,
                                                   "position": position, "duplicate": duplicate})
            return

        if path == "/scan":
            if not self._scope(claims, "scan"):
                return
            self._send(200, self.ctx.test_scan(body))
            return

        job = self.ctx.registry.get(m.group(1))
        if job is None:
            self._send(404, {"error": "unknown job"})
            return
        if not self._scope(claims, job.kind):
            return
        action = body.get("action")
        if action not in ("pause", "resume", "cancel"):
            self._send(400, {"error": "action must be pause, resume or cancel"})
            return
        status, out = self.ctx.control(job, action)
        self._send(status, out)


class BridgeJobServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, ctx: JobServerContext):
        super().__init__(address, BridgeRequestHandler)
        self.ctx = ctx


def start_job_server(ctx: JobServerContext, host: str = JOB_SERVER_HOST,
                     port: int = JOB_SERVER_PORT) -> Optional[BridgeJobServer]:
    """Start the /bridge server on its own thread. A bind failure is logged and
    swallowed — the queue line must keep working whatever happens here."""
    if not ctx.secret:
        log.info("/bridge job server not started: BRIDGE_TOKEN_SECRET unset")
        return None
    try:
        server = BridgeJobServer((host, port), ctx)
    except Exception as e:
        log.error("/bridge job server failed to bind %s:%d: %s — queue line unaffected", host, port, e)
        return None
    threading.Thread(target=server.serve_forever, name="bridge-http", daemon=True).start()
    log.info("/bridge job server listening on http://%s:%d (tailscale serve --set-path=/bridge)",
             host, server.server_address[1])
    return server


# Main loops ------------------------------------------------------------------
class WorkQueue:
    """The ONE queue feeding the ONE command worker (OT2-TAILNET-5 §7.3).

    Long-polled Ot2BridgeCommands and /bridge direct jobs are both items here,
    run FIFO by arrival by a single worker thread — so a queue command and a
    direct job can never execute concurrently, which is the property the 1.0
    single-threaded command loop gave us.

    The long-poll only asks BIMS for the next command when the worker is idle
    AND nothing is waiting here (wait_idle), exactly like 1.0 polled only after
    the previous command returned — so a claimed command never sits in this
    queue behind a long local backlog while BIMS thinks it is running. The one
    residual overlap: a direct job submitted while a long-poll is already held
    open runs first, and a command that poll then returns waits behind it.
    """

    def __init__(self):
        self._cv = threading.Condition()
        self._items = deque()
        self._busy = None  # the item the worker is executing, or None
        self._busy_since = None  # time.time() the worker took _busy (link telemetry)

    def put(self, item: dict) -> int:
        """Append; returns the 1-based position (1 = next to run)."""
        with self._cv:
            self._items.append(item)
            self._cv.notify_all()
            return len(self._items)

    def take(self, stop: threading.Event, wait_s: float = 0.5) -> Optional[dict]:
        with self._cv:
            while not self._items and not stop.is_set():
                self._cv.wait(wait_s)
            if not self._items:
                return None
            item = self._items.popleft()
            self._busy = item
            self._busy_since = time.time()
            return item

    def task_done(self) -> None:
        with self._cv:
            self._busy = None
            self._busy_since = None
            self._cv.notify_all()

    def link_stats(self) -> dict:
        """metadata.link.worker: how long the one worker has been on its current
        item (None = idle) and how many items wait behind it."""
        with self._cv:
            since = self._busy_since
            return {"busyAgeS": (round(time.time() - since, 1) if since is not None else None),
                    "queueDepth": len(self._items)}

    def remove(self, predicate) -> Optional[dict]:
        """Remove (and return) the first WAITING item matching predicate. The
        running item is never removed."""
        with self._cv:
            for item in list(self._items):
                if predicate(item):
                    self._items.remove(item)
                    self._cv.notify_all()
                    return item
            return None

    def position(self, predicate) -> Optional[int]:
        """0 = running now, n = n-th waiting, None = not here."""
        with self._cv:
            if self._busy is not None and predicate(self._busy):
                return 0
            for i, item in enumerate(self._items):
                if predicate(item):
                    return i + 1
            return None

    def idle(self) -> bool:
        with self._cv:
            return self._busy is None and not self._items

    def wait_idle(self, stop: threading.Event, timeout: float = 1.0) -> bool:
        deadline = time.time() + timeout
        with self._cv:
            while (self._busy is not None or self._items) and not stop.is_set():
                remaining = deadline - time.time()
                if remaining <= 0:
                    return False
                self._cv.wait(min(remaining, 0.5))
            return self._busy is None and not self._items

    def describe(self) -> dict:
        with self._cv:
            def one(item):
                if item is None:
                    return None
                if item.get("source") == "direct":
                    return {"source": "direct", "id": item["job"].id, "kind": item["job"].kind}
                cmd = item.get("cmd") or {}
                return {"source": "queue", "id": cmd.get("_id"), "kind": cmd.get("kind")}
            return {"busy": one(self._busy), "waiting": [one(i) for i in self._items]}


def command_poll_loop(work: WorkQueue, stop: threading.Event) -> None:
    """The long-poll half of 1.0's command_loop: ask BIMS for the next command
    only when the worker is idle, hand it to the ONE worker."""
    while not stop.is_set():
        if not work.wait_idle(stop, timeout=1.0):
            continue
        if stop.is_set():
            break
        if _command_poll_paused():  # 1.7.3: no long-poll during a step run
            stop.wait(STEP_RUN_POLL_PAUSE_S)
            continue
        try:
            cmd = _poll_command()
            if cmd:
                work.put({"source": "queue", "cmd": cmd})
        except Exception as e:
            log.warning("command loop error: %s", e)
            stop.wait(ERROR_BACKOFF_S)


def run_work_item(item: dict, port: ScannerPort) -> None:
    """Execute one queue item on the worker thread. Queue commands go through
    execute_command exactly as in 1.0; direct jobs go through the SAME
    execute_command with the job id as the command id, and the thread-local
    marker routes that job's _post_result/_post_progress to the jobs endpoints."""
    if item.get("source") != "direct":
        execute_command(item["cmd"], port)
        return
    job = item["job"]
    _worker_ctx.direct_job = job
    try:
        if job.cancel_requested:
            _finish_cancelled_before_start(job)
            return
        job.mark_running()
        try:
            execute_command({"_id": job.id, "kind": job.kind, "payload": job.payload}, port)
        except Exception as e:
            log.error("direct job %s (%s) raised: %s", job.id, job.kind, e)
            _post_result(job.id, {"ok": False, "error": str(e)})
        if not job.is_terminal() and not getattr(job, "detached", False):
            # Every handler posts a result (a detached one — auto_resume_run's
            # watcher thread — posts it later, from its own thread); this is a belt-and-braces close so a
            # browser polling /bridge/jobs/<id> never waits forever.
            job.record_result({"ok": False, "error": "handler returned without a result"})
    finally:
        _worker_ctx.direct_job = None


def command_worker_loop(port: ScannerPort, work: WorkQueue, stop: threading.Event) -> None:
    """The ONE worker: one item (queue command or direct job) at a time."""
    while not stop.is_set():
        item = work.take(stop)
        if item is None:
            continue
        try:
            run_work_item(item, port)
        except Exception as e:
            log.warning("command loop error: %s", e)
            stop.wait(ERROR_BACKOFF_S)
        finally:
            work.task_done()


def command_loop(port: ScannerPort, stop: threading.Event, work: Optional["WorkQueue"] = None) -> None:
    """1.0-compatible entry point: long-poll + one worker over one queue."""
    work = work or WorkQueue()
    _LINK_WORK["queue"] = work
    poller = threading.Thread(target=command_poll_loop, args=(work, stop), name="command-poll", daemon=True)
    poller.start()
    command_worker_loop(port, work, stop)
    poller.join(timeout=2)


def trigger_loop(port: ScannerPort, stop: threading.Event) -> None:
    """Legacy scanner-bridge behavior — per-slot rescans + teach test-scans."""
    while not stop.is_set():
        try:
            if not port.is_open():
                port.open()
                if not port.is_open():
                    stop.wait(ERROR_BACKOFF_S)
                    continue

            if _trigger_poll_paused():  # 1.7.2: no trigger poll during a step run
                stop.wait(STEP_RUN_TRIGGER_PAUSE_S)
                continue

            triggers = _claim_triggers(max_n=5)
            for t in triggers:
                trigger_id = t.get("_id")
                source = t.get("source") or "test"
                ctx = t.get("contextRef")
                log.info("Trigger %s (source=%s)", trigger_id, source)

                text, raw, err = port.trigger_and_read()
                if err:
                    _post_event({
                        "deviceId": SCANNER_DEVICE_ID,
                        "eventType": "error",
                        "source": source,
                        "contextRef": ctx,
                        "errorMessage": err,
                        "rawPayload": raw,
                        "metadata": {"triggerId": trigger_id}
                    })
                    log.warning("Scan failed: %s", err)
                else:
                    _post_event({
                        "deviceId": SCANNER_DEVICE_ID,
                        "eventType": "scan",
                        "barcode": text,
                        "rawPayload": raw,
                        "source": source,
                        "contextRef": ctx,
                        "metadata": {"triggerId": trigger_id}
                    })
                    log.info("Scan: %s", text)

            stop.wait(TRIGGER_POLL_INTERVAL)
        except Exception as e:
            log.warning("trigger loop error: %s", e)
            stop.wait(ERROR_BACKOFF_S)


def heartbeat_loop(port: ScannerPort, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            metadata = {
                "health": robot_health(),
                "engine": engine_health(),
                "version": VERSION,
                "serialOpen": port.is_open(),
                "serialPort": port.port,
                # OT2-LOG-1: link telemetry; BIMS samples it into robot_link_samples.
                "link": collect_link_telemetry(),
            }
            # GET /bridge/health answers from this cache — instant, and the
            # same body BIMS sees — instead of re-probing the robot per request.
            _LAST_HEARTBEAT.update({"at": time.time(), "metadata": metadata})
            if _heartbeat_quiet():
                # 1.7.3: a step run is active: no POST; hold one link sample a
                # minute on disk, sent after the run (HeldSampleOutbox).
                if _HELD.hold_due():
                    _HELD.hold(held_sample_row(metadata, time.time()))
            elif _post_event({
                "deviceId": BRIDGE_DEVICE_ID,
                "eventType": "heartbeat",
                "metadata": metadata
            }):
                # A heartbeat got through = the link is back: drain the job
                # report retry queue and the held link samples (no-op when empty).
                _RETRY.replay()
                _HELD.flush()
        except Exception as e:
            log.warning("heartbeat loop error: %s", e)
        stop.wait(HEARTBEAT_INTERVAL)


def main() -> None:
    require_env()
    log.info("%s starting", VERSION)
    log.info("  bridge=%s  scanner=%s  port=%s  bims=%s  robot=%s",
             BRIDGE_DEVICE_ID, SCANNER_DEVICE_ID, SERIAL_PORT, BIMS_BASE_URL, OT2_BASE_URL)

    port = ScannerPort(SERIAL_PORT, BAUD)
    port.open()

    stop = threading.Event()

    def _shutdown(signum, _frame):
        log.info("Signal %s — shutting down", signum)
        stop.set()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    work = WorkQueue()
    _LINK_WORK["queue"] = work
    threads = [
        threading.Thread(target=command_poll_loop, args=(work, stop), name="command-poll", daemon=True),
        threading.Thread(target=command_worker_loop, args=(port, work, stop), name="command", daemon=True),
        threading.Thread(target=trigger_loop, args=(port, stop), name="trigger", daemon=True),
        threading.Thread(target=heartbeat_loop, args=(port, stop), name="heartbeat", daemon=True),
    ]
    if ARM_PI_URLS:  # 1.7.0, optional: only the OT-2 on the arm Pi's cable
        threads.append(threading.Thread(target=arm_pi_scan_loop, args=(port, stop), name="arm-pi-scan", daemon=True))
    for t in threads:
        t.start()

    job_server = None
    if BRIDGE_TOKEN_SECRET:
        job_server = start_job_server(JobServerContext(
            work=work, port=port, secret=BRIDGE_TOKEN_SECRET, device_id=BRIDGE_DEVICE_ID,
            robot_id=BRIDGE_ROBOT_ID, scanner_device_id=SCANNER_DEVICE_ID,
            extra_origins=BRIDGE_ALLOWED_ORIGINS + tuple(o for o in (_bims_origin(),) if o)))
    else:
        log.info("/bridge job server disabled (BRIDGE_TOKEN_SECRET unset) — queue line only")

    try:
        while not stop.is_set():
            time.sleep(0.5)
    except KeyboardInterrupt:
        stop.set()

    log.info("Shutting down")
    if job_server is not None:
        try:
            job_server.shutdown()
            job_server.server_close()
        except Exception:
            pass
    port.close()
    for t in threads:
        t.join(timeout=2)
    log.info("Stopped")


def mint_token_cli(argv: list) -> int:
    """`ot2-bridge.py --mint-token sweep,scan [ttl_s]` — print a token for THIS
    robot signed with BRIDGE_TOKEN_SECRET. For the curl smoke test only; BIMS
    mints the real ones (GET /api/opentrons-lab/robots/<id>/bridge-token)."""
    if not BRIDGE_TOKEN_SECRET or not BRIDGE_DEVICE_ID:
        print("BRIDGE_TOKEN_SECRET and BRIDGE_DEVICE_ID must be set (source .env first)", file=sys.stderr)
        return 2
    kinds = [k for k in (argv[0] if argv else "").split(",") if k]
    bad = [k for k in kinds if k not in TOKEN_KINDS]
    if bad:
        print("unknown kind(s): {} (allowed: {})".format(",".join(bad), ",".join(TOKEN_KINDS)), file=sys.stderr)
        return 2
    ttl = int(argv[1]) if len(argv) > 1 else TOKEN_TTL_S
    now = int(time.time())
    print(sign_bridge_token(OrderedDict([
        ("aud", TOKEN_AUDIENCE), ("robotId", BRIDGE_ROBOT_ID), ("deviceId", BRIDGE_DEVICE_ID),
        ("kinds", kinds), ("sub", "cli-smoke-test"), ("iat", now), ("exp", now + ttl),
        ("jti", secrets.token_hex(8)),
    ]), BRIDGE_TOKEN_SECRET))
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--mint-token":
        sys.exit(mint_token_cli(sys.argv[2:]))
    main()
