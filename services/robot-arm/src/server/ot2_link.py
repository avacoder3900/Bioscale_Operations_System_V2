"""
Direct arm-pi <-> OT-2 link over the USB-B cable (2026-11-06).

The OT-2's side USB-B port is a USB Ethernet adapter: cabled to the arm Pi it
shows up as `eth1` here and `eth0` on the robot (169.254.x.x link-local on
the robot's side; this Pi's eth1 is given a fixed 169.254.42.1/16). A request
over it answers in ~2 ms instead of ~8 ms over Wi-Fi, and keeps working when
the office Wi-Fi or the Starlink uplink does not. Until now every exchange
between the two machines went up to BIMS and back down through the OT-2's
Mongo command queue (0.8-3 s a hop); this module lets BIMS, and the stage
protocol running on the robot, talk through the cable instead.

Endpoints (auth is noted per route; `require_api_key` is injected by
scripts/install_ot2_link_router.py so this module never imports app.py):

    GET  /ot2/link                       (key)  which path is up (cable / lan), rtt, the robot, our own addresses
    POST /ot2/link/discover              (key)  probe again now
    ANY  /ot2/api/{path}                 (key)  forward the request to the robot's HTTP API over the best path
                                                 (?timeout_s= is ours, the rest of the query goes through);
                                                 the answer carries x-ot2-link and x-ot2-ms
    GET  /ot2/run/{id}/pause             (key)  the run's status, current ARM pause and last two ARM markers
    GET  /ot2/run/{id}/wait?fp=&timeout_s=  (key)  long-poll: returns as soon as that read changes (or the run ends)
    POST /ot2/loop/instruction           (key)  BIMS sets the next instruction for the protocol {seq, loop, cart, action, barcode}
    GET  /ot2/loop/instruction?loop=&after=&wait_s=   (key, or the robot itself over the cable / LAN)
                                                 the protocol long-polls its next instruction; 204 when none within wait_s
    POST /ot2/loop/announce              (key, or the robot)  the protocol reports a marker the moment it reaches it
    GET  /ot2/loop/state                 (key)  the stored instruction, our addresses, the last announcements
    GET  /ot2/loop/events?limit=         (key)  announcements and served instructions, newest first, with timestamps
    GET  /ot2/calls?limit=               (key)  journal of every call this module made to the robot (ms per hop)
    POST /ot2/step-run {run_id, active, ttl_s}  (key)  the OT-2 step runner: a Step Program run is active
                                                 (every 5 s, expires after ttl_s); the command stream skips GET /runs
    GET  /ot2/step-run                   (key)  that flag and how many run-list reads it saved (step_run.py)

  The barcode over the cable (2026-11-06): the OT-2's bridge daemon (1.7.0, ARM_PI_URLS set)
  long-polls the scan requests here and posts the barcode back over the cable.
    POST /ot2/loop/scanner-hello         (key or robot)  the daemon says it is there (every 30 s)
    GET  /ot2/loop/scan-request?wait_s=  (key or robot)  the daemon's long-poll: {req_id, run_id, cart} or 204
    POST /ot2/loop/scan                  (key or robot)  the daemon's result {req_id, run_id, cart, barcode, raw, error, attempts}
    GET  /ot2/loop/scan?run_id=&cart=&wait_s=  (key)     BIMS's long-poll for that result; while it waits the
                                                 request is raised the moment the run reaches ARM AT_SCAN <cart>
                                                 (the protocol's announcement, or this module's own run read)
  Live timing (2026-11-06):
    the robot's clock is measured against ours every 60 s over the cable (GET /system/time,
    offset = robot − midpoint of our send/receive): GET /ot2/link → clock {offset_ms, rtt_ms, at}.
    While a protocol run is current, its ended commands are pushed to BIMS every ~1 s
    (POST {BIMS}/api/robot-arm/ot2-commands, key ROBOT_ARM_API_KEY) so the Movement Log
    fills in live; BIMS derives from BIMS_CHANGES_URL. GET /ot2/stream shows its state.
  The loop driver (OPTIONAL, BIMS Setup "Arm Pi Drives The Loop"): /ot2/loop-driver/* —
    see loop_driver.py.
  The instruction file over the cable (2026-11-06):
    POST /ot2/loop/file {json}           (key)  write /data/arm_loop.json on the robot over SSH (cable first)

The robot is trusted without a key only from its own addresses (the cable's
169.254/16, IPv6 link-local, or its known LAN address), and only on the two
protocol routes. Nothing here moves the arm or touches the servo bus.

State survives a service restart in ~/.bims-arm/ot2_link.json (the learned
addresses) and ~/.bims-arm/arm_loop_instruction.json (the last instruction).
"""

from __future__ import annotations

import http.client
import inspect
import shlex
import ipaddress
import json
import os
import re
import subprocess
import threading
import time
from collections import deque
from typing import Any, Optional

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

router = APIRouter(prefix="/ot2", tags=["ot2-link"])

# ---------------------------------------------------------------- config

CABLE_IFACE = os.environ.get("OT2_CABLE_IFACE", "eth1")
LAN_IFACE = os.environ.get("OT2_LAN_IFACE", "wlan0")
PORT = int(os.environ.get("OT2_PORT", "31950"))
STATE_DIR = os.path.expanduser(os.environ.get("BIMS_ARM_STATE_DIR", "~/.bims-arm"))
STATE_FILE = os.path.join(STATE_DIR, "ot2_link.json")
INSTRUCTION_FILE = os.path.join(STATE_DIR, "arm_loop_instruction.json")
HEADERS = {"opentrons-version": "*"}
PROBE_TIMEOUT_S = 1.5
CHECK_UP_S = float(os.environ.get("OT2_LINK_CHECK_UP_S", "15"))
CHECK_DOWN_S = float(os.environ.get("OT2_LINK_CHECK_DOWN_S", "3"))
MAX_WAIT_S = 25.0
SSH_KEY = os.path.expanduser(os.environ.get("OT2_SSH_KEY", "~/.ssh/id_rsa_ot2"))
ARM_LOOP_FILE = "/data/arm_loop.json"
SCANNER_FRESH_S = 90.0
LINK_LOCAL_V4 = ipaddress.ip_network("169.254.0.0/16")

# Injected by the installer: app.py's require_api_key(x_api_key). None = open (dev).
require_api_key = None


async def _key(x_api_key: Optional[str] = Header(None)) -> None:
    # app.py's require_api_key is sync on the live Pi, async in the repo copy: take either.
    if require_api_key is not None:
        r = require_api_key(x_api_key)
        if inspect.isawaitable(r):
            await r


def _peer_is_robot(host: Optional[str]) -> bool:
    """The robot itself: on the cable (169.254/16 or fe80::/10) or at its known LAN address."""
    if not host:
        return False
    bare = host.split("%")[0]
    try:
        ip = ipaddress.ip_address(bare)
    except ValueError:
        return False
    if ip.version == 4 and ip in LINK_LOCAL_V4:
        return True
    if ip.version == 6 and ip.is_link_local:
        return True
    lan = LINK.lan.get("addr")
    return bool(lan) and bare == lan


async def _key_or_robot(request: Request, x_api_key: Optional[str] = Header(None)) -> None:
    if request.client and _peer_is_robot(request.client.host):
        return
    await _key(x_api_key)


# ---------------------------------------------------------------- helpers

def _now() -> float:
    return time.time()


def _run(argv: list[str], timeout: float = 2.0) -> str:
    try:
        p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    except Exception:
        return ""
    return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else ""


def _iface_up(iface: str) -> bool:
    try:
        with open(f"/sys/class/net/{iface}/carrier") as f:
            return f.read().strip() == "1"
    except OSError:
        return False


def _iface_ipv4(iface: str) -> Optional[str]:
    out = _run(["ip", "-4", "-o", "addr", "show", "dev", iface])
    m = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)", out)
    return m.group(1) if m else None


def _load_json(path: str) -> Optional[dict]:
    try:
        with open(path) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except Exception:
        return None


def _save_json(path: str, data: dict) -> None:
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except Exception:
        pass


# ---------------------------------------------------------------- the link

class _Journal:
    def __init__(self, n: int = 500):
        self.rows: deque = deque(maxlen=n)
        self.lock = threading.Lock()

    def add(self, **row: Any) -> None:
        row.setdefault("at", _now())
        with self.lock:
            self.rows.append(row)

    def last(self, limit: int = 100) -> list[dict]:
        with self.lock:
            rows = list(self.rows)
        return list(reversed(rows))[: max(1, min(limit, len(rows) or 1))] if rows else []


CALLS = _Journal(500)


class Link:
    """Where the robot is and which path answers; probed by a background thread."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        saved = _load_json(STATE_FILE) or {}
        self.cable: dict = {"addr": os.environ.get("OT2_CABLE_ADDR") or saved.get("cable_addr"), "up": False, "rtt_ms": None, "checked_at": None, "error": None}
        self.lan: dict = {"addr": os.environ.get("OT2_LAN_ADDR") or saved.get("lan_addr"), "up": False, "rtt_ms": None, "checked_at": None, "error": None}
        self.robot: dict = {"name": saved.get("robot_name"), "serial": saved.get("robot_serial")}
        self.self_addrs: dict = {"cable": None, "lan": None}
        self.clock: Optional[dict] = None
        self.client = httpx.Client(headers=HEADERS, timeout=PROBE_TIMEOUT_S)
        self._wake = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="ot2-link", daemon=True)
        self._thread.start()

    # ---- state ----
    def snapshot(self) -> dict:
        with self.lock:
            active = "cable" if self.cable["up"] else "lan" if self.lan["up"] else None
            return {
                "active": active,
                "cable": dict(self.cable, iface=CABLE_IFACE, carrier=_iface_up(CABLE_IFACE)),
                "lan": dict(self.lan, iface=LAN_IFACE),
                "robot": dict(self.robot),
                "self": dict(self.self_addrs),
                "port": PORT,
                "scanner": SCANS.scanner_view(),
                "clock": dict(self.clock) if self.clock else None,
            }

    def _persist(self) -> None:
        _save_json(STATE_FILE, {"cable_addr": self.cable["addr"], "lan_addr": self.lan["addr"], "robot_name": self.robot["name"], "robot_serial": self.robot["serial"]})

    def base(self) -> tuple[str, str]:
        """(name, base_url) of the best path, or 503."""
        with self.lock:
            if self.cable["up"] and self.cable["addr"]:
                return "cable", f"http://{self.cable['addr']}:{PORT}"
            if self.lan["up"] and self.lan["addr"]:
                return "lan", f"http://{self.lan['addr']}:{PORT}"
        raise HTTPException(status_code=503, detail="OT-2 unreachable over the cable and the LAN")

    def mark_down(self, name: str, error: str) -> None:
        with self.lock:
            d = self.cable if name == "cable" else self.lan
            d.update(up=False, error=error[:200], checked_at=_now())
        self._wake.set()

    # ---- probing ----
    def _probe(self, addr: str) -> tuple[bool, Optional[float], Optional[str], Optional[dict]]:
        t0 = time.perf_counter()
        try:
            r = self.client.get(f"http://{addr}:{PORT}/health")
            ms = (time.perf_counter() - t0) * 1000
            if r.status_code != 200:
                return False, ms, f"HTTP {r.status_code}", None
            return True, ms, None, r.json()
        except Exception as e:
            return False, None, f"{type(e).__name__}: {e}"[:200], None

    def _networking_status(self, addr: str) -> Optional[dict]:
        try:
            r = self.client.get(f"http://{addr}:{PORT}/networking/status")
            return r.json() if r.status_code == 200 else None
        except Exception:
            return None

    def _ipv6_neighbours(self) -> list[str]:
        """Link-local IPv6 neighbours on the cable: one multicast ping, then the neighbour table."""
        _run(["ping", "-6", "-c", "1", "-W", "1", f"ff02::1%{CABLE_IFACE}"], timeout=3)
        out = _run(["ip", "-6", "neigh", "show", "dev", CABLE_IFACE])
        found = []
        for line in out.splitlines():
            m = re.match(r"^(fe80:[0-9a-f:]+)\s", line, re.I)
            if m and "FAILED" not in line:
                found.append(m.group(1))
        return found

    def _ipv4_neighbours(self) -> list[str]:
        out = _run(["ip", "-4", "neigh", "show", "dev", CABLE_IFACE])
        return [m.group(1) for m in re.finditer(r"^(169\.254\.\d+\.\d+)\s", out, re.M) if "FAILED" not in out]

    def _ipv6_networking_status(self, v6: str) -> Optional[dict]:
        """GET /networking/status over a scoped link-local IPv6 address (http.client handles the zone id)."""
        try:
            c = http.client.HTTPConnection(f"{v6}%{CABLE_IFACE}", PORT, timeout=PROBE_TIMEOUT_S)
            c.request("GET", "/networking/status", headers=HEADERS)
            r = c.getresponse()
            data = json.loads(r.read().decode("utf-8")) if r.status == 200 else None
            c.close()
            return data
        except Exception:
            return None

    def _discover_cable(self) -> Optional[str]:
        """The robot's IPv4 on the cable, or None. Tries the known address, then IPv4 and IPv6 neighbours."""
        if not _iface_up(CABLE_IFACE):
            return None
        candidates: list[str] = []
        if self.cable["addr"]:
            candidates.append(self.cable["addr"])
        candidates += [a for a in self._ipv4_neighbours() if a not in candidates]
        for a in candidates:
            ok, _ms, _err, _h = self._probe(a)
            if ok:
                return a
        for v6 in self._ipv6_neighbours():
            st = self._ipv6_networking_status(v6)
            ip = (((st or {}).get("interfaces") or {}).get("eth0") or {}).get("ipAddress")
            if ip:
                ip = str(ip).split("/")[0]
                ok, _ms, _err, _h = self._probe(ip)
                if ok:
                    return ip
        return None

    def check(self) -> None:
        now = _now()
        self.self_addrs = {"cable": _iface_ipv4(CABLE_IFACE), "lan": _iface_ipv4(LAN_IFACE)}
        # Cable
        addr = self.cable["addr"]
        ok = False
        ms = err = health = None
        if addr and _iface_up(CABLE_IFACE):
            ok, ms, err, health = self._probe(addr)
        if not ok:
            found = self._discover_cable()
            if found:
                addr = found
                ok, ms, err, health = self._probe(addr)
        with self.lock:
            if ok:
                self.cable.update(addr=addr, up=True, rtt_ms=round(ms, 2) if ms else None, checked_at=now, error=None)
            else:
                self.cable.update(up=False, rtt_ms=None, checked_at=now, error=err or ("no carrier" if not _iface_up(CABLE_IFACE) else "not found"))
        if health:
            with self.lock:
                self.robot.update(name=health.get("name"), serial=health.get("robot_serial"))
        # LAN: the configured address, else what the robot says its wlan0 is.
        lan = self.lan["addr"]
        if not lan and ok:
            st = self._networking_status(addr)
            w = (((st or {}).get("interfaces") or {}).get("wlan0") or {}).get("ipAddress")
            if w:
                lan = str(w).split("/")[0]
        lok = lms = lerr = None
        if lan:
            lok, lms, lerr, lh = self._probe(lan)
            if lh and not health:
                with self.lock:
                    self.robot.update(name=lh.get("name"), serial=lh.get("robot_serial"))
        with self.lock:
            self.lan.update(addr=lan, up=bool(lok), rtt_ms=round(lms, 2) if lms else None, checked_at=now, error=None if lok else (lerr or "no address"))
        self._persist()

    def measure_clock(self) -> None:
        """The robot's clock against ours over the best path: offset = robot − midpoint (ms)."""
        try:
            name, base = self.base()
        except HTTPException:
            return
        best = None
        for _ in range(3):
            t0 = time.time()
            try:
                r = self.client.get(base + "/system/time", timeout=2.0)
            except Exception:
                continue
            t1 = time.time()
            if r.status_code != 200:
                continue
            iso = ((r.json() or {}).get("data") or {}).get("systemTime")
            if not iso:
                continue
            from datetime import datetime
            robot = datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp()
            rtt = (t1 - t0) * 1000
            off = (robot - (t0 + t1) / 2) * 1000
            if best is None or rtt < best[1]:
                best = (off, rtt)
        if best:
            with self.lock:
                self.clock = {"offset_ms": round(best[0], 1), "rtt_ms": round(best[1], 1), "at": _now(), "via": name}

    def _loop(self) -> None:
        last_clock = 0.0
        while True:
            try:
                self.check()
                if self.cable["up"] or self.lan["up"]:
                    if _now() - last_clock >= 60:
                        self.measure_clock()
                        last_clock = _now()
            except Exception:
                pass
            self._wake.wait(CHECK_UP_S if self.cable["up"] else CHECK_DOWN_S)
            self._wake.clear()

    def discover_now(self) -> dict:
        self.check()
        return self.snapshot()

    # ---- requests ----
    def request(self, method: str, path: str, *, content: Optional[bytes] = None, json_body: Any = None, timeout_s: float = 10.0, by: str = "bims", content_type: Optional[str] = None) -> tuple[httpx.Response, str, float]:
        """One request to the robot over the best path; a cable failure falls back to the LAN once."""
        tried: list[str] = []
        last_err: Optional[Exception] = None
        for _attempt in range(2):
            name, base = self.base()
            if name in tried:
                break
            tried.append(name)
            t0 = time.perf_counter()
            try:
                hdrs = {"Content-Type": content_type or "application/json"} if (content or json_body is not None) else None
                r = self.client.request(method, base + path, content=content, json=json_body, timeout=timeout_s, headers=hdrs)
                ms = (time.perf_counter() - t0) * 1000
                CALLS.add(method=method, path=path, status=r.status_code, ms=round(ms, 1), link=name, by=by)
                return r, name, ms
            except Exception as e:
                ms = (time.perf_counter() - t0) * 1000
                last_err = e
                CALLS.add(method=method, path=path, status=None, ms=round(ms, 1), link=name, by=by, error=f"{type(e).__name__}: {e}"[:200])
                self.mark_down(name, f"{type(e).__name__}: {e}")
        raise HTTPException(status_code=502, detail=f"OT-2 request failed: {type(last_err).__name__}: {last_err}" if last_err else "OT-2 unreachable")


LINK = Link()


# ---------------------------------------------------------------- run reads

PAUSE_RE = re.compile(r"^\s*ARM\s+(PARKED|AT_SCAN|NO_INSTRUCTION)\s+(\d+)\b")
COMMENT_RE = re.compile(r"^\s*ARM\s+(PROBING|CALIBRATED|CLEAR|FILLED)(?:\s+(\d+))?\b")
TERMINAL = {"succeeded", "failed", "stopped"}
PAGE = 50


def _marker_str(m: Optional[dict]) -> str:
    return f"{m['kind']}:{m['cart']}:{int(m['paused'])}" if m else "-"


def read_pause(run_id: str, by: str = "bims") -> dict:
    """The same read BIMS's readRunPause makes, from here: status, the pause the
    run is at, the last two ARM markers in its command log, and a fingerprint
    that changes whenever any of that does."""
    t0 = time.perf_counter()
    r, link, _ms = LINK.request("GET", f"/runs/{run_id}", by=by)
    if r.status_code != 200:
        raise HTTPException(status_code=502, detail=f"GET /runs/{run_id} -> HTTP {r.status_code}")
    run = (r.json() or {}).get("data") or {}
    status = str(run.get("status") or "unknown")
    out: dict = {"status": status, "message": None, "pause": None, "last": None, "prev": None, "link": link}
    if status in ("paused", "running"):
        cmds: list = []
        try:
            p, _l, _m = LINK.request("GET", f"/runs/{run_id}/commands?pageLength={PAGE}", by=by)
            page = p.json() if p.status_code == 200 else {}
            cmds = page.get("data") or []
            meta = page.get("meta") or {}
            total = int(meta.get("totalLength") or 0)
            end = int(meta.get("cursor") or 0) + len(cmds)
            if total > 0 and end < total:
                p, _l, _m = LINK.request("GET", f"/runs/{run_id}/commands?cursor={max(0, total - PAGE)}&pageLength={PAGE}", by=by)
                page = p.json() if p.status_code == 200 else {}
                cmds = page.get("data") or []
        except HTTPException:
            cmds = []
        waits = [c for c in cmds if c.get("commandType") == "waitForResume"]
        cur = None
        if status == "paused":
            cur = next((c for c in waits if c.get("status") == "running"), waits[-1] if waits else None)
        msg = ((cur or {}).get("params") or {}).get("message")
        out["message"] = str(msg) if isinstance(msg, str) else None
        m = PAUSE_RE.match(out["message"] or "")
        out["pause"] = {"kind": m.group(1), "cart": int(m.group(2))} if m else None
        last = prev = None
        for c in cmds:
            mk = None
            text = ((c.get("params") or {}).get("message"))
            if c.get("commandType") == "waitForResume":
                m = PAUSE_RE.match(text or "")
                if m:
                    mk = {"kind": m.group(1), "cart": int(m.group(2)), "paused": c.get("status") == "running"}
            elif c.get("commandType") == "comment":
                m = COMMENT_RE.match(text or "")
                if m:
                    mk = {"kind": m.group(1), "cart": int(m.group(2)) if m.group(2) else 0, "paused": False}
            if mk:
                prev, last = last, mk
        out["last"], out["prev"] = last, prev
    out["fp"] = f"{status}|{out['message'] or ''}|{_marker_str(out['last'])}|{_marker_str(out['prev'])}"
    out["read_ms"] = round((time.perf_counter() - t0) * 1000, 1)
    return out


# ---------------------------------------------------------------- the broker

class Broker:
    """The instruction BIMS wants the protocol to act on next, and what the protocol announces."""

    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.rec: Optional[dict] = _load_json(INSTRUCTION_FILE)
        self.events: deque = deque(maxlen=2000)

    def set(self, rec: dict) -> None:
        with self.cond:
            self.rec = rec
            self.cond.notify_all()
        _save_json(INSTRUCTION_FILE, rec)
        self.event("instruction_set", loop=rec.get("loop"), cart=rec.get("cart"), seq=rec.get("seq"), action=rec.get("action"))

    def _fresh(self, loop: str, after: int) -> Optional[dict]:
        r = self.rec
        if r and str(r.get("loop")) == loop:
            try:
                if int(r.get("seq")) > after:
                    return r
            except (TypeError, ValueError):
                return None
        return None

    def wait(self, loop: str, after: int, wait_s: float) -> Optional[dict]:
        deadline = time.monotonic() + wait_s
        with self.cond:
            while True:
                r = self._fresh(loop, after)
                if r:
                    return r
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self.cond.wait(min(left, 1.0))

    def event(self, kind: str, **data: Any) -> dict:
        row = {"at": _now(), "kind": kind, **data}
        with self.cond:
            self.events.append(row)
        return row

    def last_events(self, limit: int) -> list[dict]:
        with self.cond:
            rows = list(self.events)
        return list(reversed(rows))[:limit]


BROKER = Broker()


# ---------------------------------------------------------------- routes

@router.get("/link", dependencies=[Depends(_key)])
async def link_status() -> dict:
    return LINK.snapshot()


@router.post("/link/discover", dependencies=[Depends(_key)])
async def link_discover() -> dict:
    return await run_in_threadpool(LINK.discover_now)


@router.get("/calls", dependencies=[Depends(_key)])
async def calls(limit: int = Query(100, ge=1, le=500)) -> dict:
    return {"calls": CALLS.last(limit)}


@router.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], dependencies=[Depends(_key)])
async def proxy(path: str, request: Request, timeout_s: float = Query(10.0, ge=0.5, le=60.0)) -> Response:
    """Forward to the robot's HTTP API as-is (body, method, query minus timeout_s)."""
    body = await request.body()
    qs = "&".join(f"{k}={v}" for k, v in request.query_params.multi_items() if k != "timeout_s")
    target = "/" + path + (f"?{qs}" if qs else "")

    ctype = request.headers.get("content-type")

    def go():
        return LINK.request(request.method, target, content=body or None, timeout_s=timeout_s, content_type=ctype)

    r, link, ms = await run_in_threadpool(go)
    return Response(
        content=r.content,
        status_code=r.status_code,
        media_type=r.headers.get("content-type", "application/json"),
        headers={"x-ot2-link": link, "x-ot2-ms": f"{ms:.1f}"},
    )


@router.get("/run/{run_id}/pause", dependencies=[Depends(_key)])
async def run_pause(run_id: str) -> dict:
    return await run_in_threadpool(read_pause, run_id)


@router.get("/run/{run_id}/wait", dependencies=[Depends(_key)])
async def run_wait(run_id: str, fp: Optional[str] = None, timeout_s: float = Query(20.0, ge=0.0, le=MAX_WAIT_S), poll_ms: int = Query(150, ge=50, le=2000)) -> dict:
    """Return the run read as soon as it differs from `fp` (or at once when fp is
    empty), when the run ends, or after timeout_s. BIMS keeps the gate logic;
    this only removes the queue's seconds from every poll."""

    def go():
        t0 = time.perf_counter()
        polls = 0
        while True:
            r = read_pause(run_id)
            polls += 1
            changed = r["fp"] != (fp or "")
            if changed or r["status"] in TERMINAL or (time.perf_counter() - t0) >= timeout_s:
                r["changed"] = changed
                r["waited_ms"] = round((time.perf_counter() - t0) * 1000, 1)
                r["polls"] = polls
                return r
            time.sleep(poll_ms / 1000.0)

    return await run_in_threadpool(go)


class Instruction(BaseModel):
    seq: int = Field(ge=0)
    loop: str = Field(min_length=1, max_length=64)
    cart: int = Field(ge=0)
    action: str = Field(pattern=r"^(start|scan|fill|skip|end)$")
    barcode: Optional[str] = None
    run_id: Optional[str] = None


@router.post("/loop/instruction", dependencies=[Depends(_key)])
async def loop_instruction_set(body: Instruction) -> dict:
    rec = body.model_dump()
    rec["set_at"] = _now()
    BROKER.set(rec)
    return {"ok": True, "instruction": rec}


@router.get("/loop/instruction", dependencies=[Depends(_key_or_robot)])
async def loop_instruction_get(request: Request, loop: str = Query(min_length=1), after: int = Query(-1), wait_s: float = Query(5.0, ge=0.0, le=MAX_WAIT_S)) -> Response:
    """The protocol's long-poll: the stored instruction when it is for `loop` and
    newer than `after`, else 204 once wait_s is up."""
    rec = await run_in_threadpool(BROKER.wait, loop, after, wait_s)
    if rec is None:
        return Response(status_code=204)
    BROKER.event("instruction_served", loop=loop, cart=rec.get("cart"), seq=rec.get("seq"), action=rec.get("action"), peer=request.client.host if request.client else None)
    return Response(content=json.dumps(rec), media_type="application/json")


class Announce(BaseModel):
    loop: Optional[str] = None
    kind: str = Field(min_length=1, max_length=32)
    cart: Optional[int] = None
    run_id: Optional[str] = None
    note: Optional[str] = Field(default=None, max_length=200)


@router.post("/loop/announce", dependencies=[Depends(_key_or_robot)])
async def loop_announce(body: Announce, request: Request) -> dict:
    row = BROKER.event("announce", loop=body.loop, marker=body.kind.upper(), cart=body.cart, run_id=body.run_id, note=body.note, peer=request.client.host if request.client else None)
    if body.kind.upper() == "AT_SCAN" and body.cart and body.run_id:
        SCANS.request(str(body.run_id), int(body.cart), why="announce")
    return {"ok": True, "at": row["at"]}


@router.get("/loop/state", dependencies=[Depends(_key)])
async def loop_state() -> dict:
    with BROKER.cond:
        rec = dict(BROKER.rec) if BROKER.rec else None
    return {"instruction": rec, "self": LINK.snapshot()["self"], "events": BROKER.last_events(50)}


@router.get("/loop/events", dependencies=[Depends(_key)])
async def loop_events(limit: int = Query(200, ge=1, le=2000)) -> dict:
    return {"events": BROKER.last_events(limit)}


# ---------------------------------------------------------------- the barcode over the cable

class Scans:
    """Scan requests for the OT-2's daemon and its results, keyed by (run, cart)."""

    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.pending: deque = deque()
        self.requested: dict = {}
        self.results: dict = {}
        self.hello: Optional[dict] = None

    def scanner_view(self) -> Optional[dict]:
        h = self.hello
        if not h:
            return None
        age = _now() - h["at"]
        return {"version": h.get("version"), "at": h["at"], "age_s": round(age, 1), "fresh": age < SCANNER_FRESH_S}

    def say_hello(self, info: dict) -> None:
        self.hello = {**info, "at": _now()}

    def request(self, run_id: str, cart: int, why: str) -> Optional[str]:
        key = (run_id, cart)
        with self.cond:
            if key in self.requested or key in self.results:
                return None
            req = {"req_id": f"{run_id[:8]}-{cart}-{int(_now() * 1000) % 100000}", "run_id": run_id, "cart": cart, "at": _now(), "why": why}
            self.requested[key] = req
            self.pending.append(req)
            self.cond.notify_all()
        BROKER.event("scan_requested", run_id=run_id, cart=cart, why=why, req_id=req["req_id"])
        return req["req_id"]

    def next_request(self, wait_s: float) -> Optional[dict]:
        deadline = time.monotonic() + wait_s
        with self.cond:
            while not self.pending:
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self.cond.wait(min(left, 1.0))
            return self.pending.popleft()

    def put_result(self, res: dict) -> None:
        key = (str(res.get("run_id")), int(res.get("cart") or 0))
        with self.cond:
            self.results[key] = {**res, "at": _now()}
            req = self.requested.get(key)
            self.cond.notify_all()
        took = round((_now() - req["at"]) * 1000) if req else None
        BROKER.event("scan_result", run_id=key[0], cart=key[1], barcode=res.get("barcode"), error=res.get("error"), attempts=res.get("attempts"), ms_from_request=took)

    def result(self, run_id: str, cart: int) -> Optional[dict]:
        with self.cond:
            return self.results.get((run_id, cart))

    def wait_result(self, run_id: str, cart: int, seconds: float) -> Optional[dict]:
        deadline = time.monotonic() + seconds
        with self.cond:
            while True:
                r = self.results.get((run_id, cart))
                if r:
                    return r
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self.cond.wait(min(left, 0.3))


SCANS = Scans()


class Hello(BaseModel):
    version: Optional[str] = None
    device: Optional[str] = None


@router.post("/loop/scanner-hello", dependencies=[Depends(_key_or_robot)])
async def scanner_hello(body: Hello, request: Request) -> dict:
    SCANS.say_hello({"version": body.version, "device": body.device, "peer": request.client.host if request.client else None})
    return {"ok": True}


@router.get("/loop/scan-request", dependencies=[Depends(_key_or_robot)])
async def scan_request(wait_s: float = Query(20.0, ge=0.0, le=MAX_WAIT_S)) -> Response:
    req = await run_in_threadpool(SCANS.next_request, wait_s)
    if req is None:
        return Response(status_code=204)
    return Response(content=json.dumps(req), media_type="application/json")


class ScanResult(BaseModel):
    req_id: Optional[str] = None
    run_id: str
    cart: int
    barcode: Optional[str] = None
    raw: Optional[str] = None
    error: Optional[str] = None
    attempts: Optional[int] = None
    scan_ms: Optional[float] = None
    pause: Optional[str] = None


@router.post("/loop/scan", dependencies=[Depends(_key_or_robot)])
async def scan_result(body: ScanResult) -> dict:
    SCANS.put_result(body.model_dump())
    return {"ok": True}


@router.get("/loop/scan", dependencies=[Depends(_key)])
async def scan_wait(run_id: str = Query(min_length=1), cart: int = Query(ge=1), wait_s: float = Query(20.0, ge=0.0, le=MAX_WAIT_S)) -> dict:
    """BIMS's long-poll for (run, cart)'s barcode. While waiting, the run is read every
    ~0.3 s so the scan is requested the moment the run pauses at ARM AT_SCAN <cart>,
    whether or not the protocol announced it."""

    def go():
        t0 = time.perf_counter()
        status = None
        at_scan = False
        while True:
            r = SCANS.result(run_id, cart)
            if r:
                return {"result": r, "run_status": status, "at_scan": True, "requested": True, "waited_ms": round((time.perf_counter() - t0) * 1000, 1)}
            try:
                rd = read_pause(run_id, by="scan-wait")
                status = rd["status"]
                p = rd.get("pause") or {}
                at_scan = p.get("kind") == "AT_SCAN" and p.get("cart") == cart
                last = rd.get("last") or {}
                if not at_scan and last.get("kind") == "NO_INSTRUCTION" and (rd.get("prev") or {}).get("kind") == "AT_SCAN":
                    at_scan = (rd.get("prev") or {}).get("cart") == cart
            except HTTPException:
                pass
            if at_scan:
                SCANS.request(run_id, cart, why="run read")
            if status in TERMINAL:
                return {"result": None, "run_status": status, "at_scan": False, "requested": (run_id, cart) in SCANS.requested, "waited_ms": round((time.perf_counter() - t0) * 1000, 1)}
            if (time.perf_counter() - t0) >= wait_s:
                return {"result": None, "run_status": status, "at_scan": at_scan, "requested": (run_id, cart) in SCANS.requested, "waited_ms": round((time.perf_counter() - t0) * 1000, 1)}
            got = SCANS.wait_result(run_id, cart, 0.3)
            if got:
                continue

    return await run_in_threadpool(go)


# ---------------------------------------------------------------- the instruction file over the cable

class LoopFile(BaseModel):
    json_body: dict = Field(alias="json")


def write_robot_file(data: dict) -> dict:
    """Write /data/arm_loop.json on the robot over SSH (the cable's address first, then the LAN)."""
    payload = json.dumps(data)
    tried = []
    snap = LINK.snapshot()
    hosts = [h for h in ((snap["cable"]["addr"] if snap["cable"]["up"] else None), (snap["lan"]["addr"] if snap["lan"]["up"] else None)) if h]
    for host in hosts:
        t0 = time.perf_counter()
        tmp = ARM_LOOP_FILE + ".tmp"
        cmd = ["ssh", "-i", SSH_KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=accept-new",
               f"root@{host}", f"cat > {shlex.quote(tmp)} && mv {shlex.quote(tmp)} {shlex.quote(ARM_LOOP_FILE)}"]
        try:
            p = subprocess.run(cmd, input=payload.encode("utf-8"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8)
            ms = round((time.perf_counter() - t0) * 1000, 1)
            if p.returncode == 0:
                CALLS.add(method="SSH", path=ARM_LOOP_FILE, status=0, ms=ms, link="cable" if host == snap["cable"]["addr"] else "lan", by="bims")
                return {"ok": True, "host": host, "ms": ms}
            tried.append(f"{host}: exit {p.returncode} {p.stderr.decode('utf-8', 'replace')[:120]}")
        except Exception as e:
            tried.append(f"{host}: {type(e).__name__}: {e}"[:160])
    raise HTTPException(status_code=502, detail="could not write the file on the robot: " + ("; ".join(tried) or "no path up"))


@router.post("/loop/file", dependencies=[Depends(_key)])
async def loop_file(body: LoopFile) -> dict:
    out = await run_in_threadpool(write_robot_file, body.json_body)
    BROKER.event("file_written", ms=out["ms"], host=out["host"], seq=body.json_body.get("seq"), action=body.json_body.get("action"))
    return out


# ---------------------------------------------------------------- live command stream to BIMS

STREAM_PAGE = 100

try:  # stdlib only; copy step_run.py next to this file. Missing = no flag, the stream runs as before.
    from . import step_run as _step_run  # noqa: E402
except ImportError:  # pragma: no cover
    _step_run = None


def _bims_base() -> Optional[str]:
    u = os.environ.get("BIMS_BASE_URL") or os.environ.get("BIMS_CHANGES_URL") or ""
    if not u:
        return None
    for tail in ("/api/robot-arm/changes",):
        if u.endswith(tail):
            u = u[: -len(tail)]
    return u.rstrip("/") or None


class Streamer:
    """While a protocol run is current on the robot, push its ended commands to BIMS (~1 s behind)."""

    def __init__(self) -> None:
        self.state: dict = {"run_id": None, "cursor": 0, "pushed": 0, "last_push": None, "error": None, "bims": None}
        self.finished: set = set()
        self.http = httpx.Client(timeout=10.0)
        threading.Thread(target=self._loop, name="ot2-stream", daemon=True).start()

    def _current_run(self) -> Optional[dict]:
        r, _l, _m = LINK.request("GET", "/runs", by="stream", timeout_s=6)
        if r.status_code != 200:
            return None
        cur = [x for x in (r.json() or {}).get("data") or [] if x.get("current")]
        return cur[0] if cur else None

    def _push(self, run: dict, start_seq: int, commands: list) -> bool:
        base = _bims_base()
        self.state["bims"] = base
        if not base:
            self.state["error"] = "no BIMS_CHANGES_URL / BIMS_BASE_URL in .env"
            return False
        body = {"robotName": LINK.snapshot()["robot"]["name"], "run": run, "startSeq": start_seq, "commands": commands,
                "clockOffsetMs": (LINK.clock or {}).get("offset_ms")}
        try:
            res = self.http.post(base + "/api/robot-arm/ot2-commands", json=body, headers={"x-api-key": os.environ.get("ROBOT_ARM_API_KEY", "")})
            if res.status_code >= 400:
                self.state["error"] = f"BIMS {res.status_code}: {res.text[:160]}"
                return False
            self.state.update(error=None, last_push=_now())
            self.state["pushed"] += len(commands)
            return True
        except Exception as e:
            self.state["error"] = f"{type(e).__name__}: {e}"[:200]
            return False

    def _loop(self) -> None:
        backoff = 1.0
        while True:
            time.sleep(backoff)
            try:
                if not (LINK.cable["up"] or LINK.lan["up"]):
                    backoff = 5.0
                    continue
                if _step_run is not None and _step_run.STEP_RUN.active():
                    # A Step Program run holds the robot (step_run.py): no protocol run to stream, skip GET /runs.
                    _step_run.STEP_RUN.note_skip()
                    backoff = 3.0
                    continue
                cur = self._current_run()
                # Nothing current, a run fully pushed already, or one that ended before we saw it run: idle.
                if not cur or str(cur.get("id")) in self.finished or (cur.get("status") in TERMINAL and self.state["run_id"] != cur.get("id")):
                    backoff = 3.0
                    continue
                rid = str(cur["id"])
                if self.state["run_id"] != rid:
                    self.state.update(run_id=rid, cursor=0)
                rr, _l, _m = LINK.request("GET", f"/runs/{rid}", by="stream", timeout_s=6)
                run = (rr.json() or {}).get("data") or {} if rr.status_code == 200 else {}
                pr, _l, _m = LINK.request("GET", f"/runs/{rid}/commands?cursor={self.state['cursor']}&pageLength={STREAM_PAGE}", by="stream", timeout_s=8)
                page = pr.json() if pr.status_code == 200 else {}
                cmds = page.get("data") or []
                ended = []
                for c in cmds:
                    if c.get("status") in ("succeeded", "failed"):
                        ended.append(c)
                    elif not (run.get("status") in TERMINAL and c.get("status") != "running"):
                        break
                run_slim = {k: run.get(k) for k in ("id", "status", "createdAt", "protocolId", "labware", "pipettes")}
                if ended and self._push(run_slim, self.state["cursor"], ended):
                    self.state["cursor"] += len(ended)
                done = run.get("status") in TERMINAL and self.state["cursor"] >= int((page.get("meta") or {}).get("totalLength") or 0)
                if done or (run.get("status") in TERMINAL and not ended and not cmds):
                    self.finished.add(rid)
                backoff = 0.2 if len(ended) == STREAM_PAGE else (3.0 if done else 1.0)
            except Exception as e:
                self.state["error"] = f"{type(e).__name__}: {e}"[:200]
                backoff = 5.0


STREAM = Streamer()


@router.get("/stream", dependencies=[Depends(_key)])
async def stream_state() -> dict:
    return dict(STREAM.state)


class StepRunBody(BaseModel):
    run_id: Optional[str] = Field(default=None, max_length=64)
    active: bool
    ttl_s: Optional[float] = None


@router.post("/step-run", dependencies=[Depends(_key)])
async def step_run_set(body: StepRunBody) -> dict:
    """The OT-2 step runner: a Step Program run is (or no longer is) active (step_run.py)."""
    if _step_run is None:
        raise HTTPException(status_code=404, detail="step_run.py is not installed")
    _step_run.STEP_RUN.set(body.run_id, body.active, body.ttl_s)
    return _step_run.STEP_RUN.snapshot()


@router.get("/step-run", dependencies=[Depends(_key)])
async def step_run_state() -> dict:
    if _step_run is None:
        raise HTTPException(status_code=404, detail="step_run.py is not installed")
    return _step_run.STEP_RUN.snapshot()


# ---------------------------------------------------------------- the loop driver (optional)

from . import loop_driver as _loop_driver  # noqa: E402


class DriverStart(BaseModel):
    loop_id: str = Field(min_length=1, max_length=64)
    bims_url: str = Field(min_length=8, max_length=300)


class DriverStop(BaseModel):
    loop_id: Optional[str] = None


@router.post("/loop-driver/start", dependencies=[Depends(_key)])
async def loop_driver_start(body: DriverStart) -> dict:
    try:
        return await run_in_threadpool(_loop_driver.DRIVER.start, body.loop_id, body.bims_url)
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/loop-driver/stop", dependencies=[Depends(_key)])
async def loop_driver_stop(body: DriverStop) -> dict:
    return _loop_driver.DRIVER.stop(body.loop_id)


@router.get("/loop-driver/status", dependencies=[Depends(_key)])
async def loop_driver_status() -> dict:
    return _loop_driver.DRIVER.status()
