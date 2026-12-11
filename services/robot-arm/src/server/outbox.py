"""Durable outbox for BIMS messages during a Step Program run (2026-12-09). Stdlib only
(FastAPI is used only for the route, when it is installed).

Why: during an Experimental "Step Program" run the OT-2 step runner holds
STEP_RUN (step_run.py, POST /ot2/step-run). The owner's rule: while that flag
is on, the Pi sends nothing to the cloud; the session webhook events and the
chute barcode scans are written to disk and sent when the run ends. If the
internet is down then, they stay on disk and go later. Outside a Step Program
run (Protocol mode, teaching, idle) the senders work exactly as before.

Files, under BIMS_OUTBOX_DIR (default ~/.bims-arm/outbox, next to barcode.py's
chute-scans-pending.jsonl):
    held.jsonl    one JSON object per line, appended + fsync'd one at a time:
                  {"id", "held_at", "run_id", "kind", "method", "url",
                   "key_header", "key_env", "body"}
                  key_env names the env var holding the key; the key itself is
                  read at send time and never written to disk.
    held.cursor   byte offset of the first line not yet accepted by BIMS.
    parked.jsonl  entries BIMS refused for good (a 4xx other than 401/403/408/429),
                  {"parked_at", "status", "reason", "entry"}; kept, never re-sent.

Rules:
  * hold_if_needed(...) appends when the flag is on OR anything is still held,
    so a message never overtakes an older held one.
  * The flusher thread sends the head entry only while the flag is off, in
    order: 2xx = accepted (cursor moves on); 401/403/408/429, 5xx or no answer
    = retry with backoff (1 s doubling to 60 s), the head stays put (401/403 and a
    missing key are logged loudly: nothing moves until they are fixed); any other
    4xx = parked with the reason, then the next. Nothing is dropped and there
    is no size cap. When everything is sent the files are removed.
  * A restart re-reads held.jsonl from held.cursor, so sending resumes where it
    stopped. Delivery is at least once (a crash between BIMS's answer and the
    cursor write re-sends one entry; chute scans are deduped by id in BIMS).
  * One service process owns the directory.

Route (key auth injected by the installer, like ot2_link.py):
    GET /system/storage -> {"free_bytes", "held_bytes", "held_entries"}
"""

from __future__ import annotations

import inspect
import json
import os
import shutil
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

try:  # copy step_run.py next to this file (ot2_link's installer does). Missing = never holds.
    from . import step_run as _step_run
except ImportError:  # loaded on its own (tests) or step_run.py not installed
    _step_run = None

try:  # arm_identity.py next to this file (Step 5): x-arm-device + this Pi's signature, added at send time.
    from . import arm_identity as _arm_identity
except ImportError:
    try:
        import arm_identity as _arm_identity  # type: ignore[no-redef]
    except ImportError:
        _arm_identity = None

OUTBOX_DIR = Path(os.environ.get("BIMS_OUTBOX_DIR", str(Path.home() / ".bims-arm" / "outbox")))
DEFAULT_WEBHOOK_URL = "http://localhost:5177/api/robot-arm/webhook"  # app.py's default
RETRY_STATUSES = (401, 403, 408, 429)  # auth or throttling: may clear up, never park
BACKOFF_START_S = 1.0
BACKOFF_MAX_S = 60.0
IDLE_POLL_S = 1.0

#: kind -> resolver for an entry held without a URL (BIMS not configured at the time).
RESOLVERS: dict[str, Callable[[], Optional[str]]] = {}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _fsync_write(path: Path, data: bytes) -> None:
    """Replace path with data atomically (tmp + fsync + rename)."""
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def http_send(method: str, url: str, headers: dict, body: bytes, timeout: float = 10.0) -> tuple[Optional[int], bytes, str]:
    """(status, response body, error). status None = no answer (network, DNS, timeout)."""
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read() or b"", ""
    except urllib.error.HTTPError as exc:
        try:
            text = exc.read() or b""
        except Exception:
            text = b""
        return exc.code, text, f"HTTP {exc.code}"
    except Exception as exc:
        return None, b"", f"{type(exc).__name__}: {exc}"


class Outbox:
    def __init__(
        self,
        directory: Path = OUTBOX_DIR,
        flag=None,
        sender: Callable[..., tuple[Optional[int], bytes, str]] = http_send,
        env: Optional[dict] = None,
    ) -> None:
        self.dir = Path(directory)
        self.held_path = self.dir / "held.jsonl"
        self.cursor_path = self.dir / "held.cursor"
        self.parked_path = self.dir / "parked.jsonl"
        self.flag = flag if flag is not None else (_step_run.STEP_RUN if _step_run is not None else None)
        self.sender = sender
        self.env = env if env is not None else os.environ
        self._lock = threading.RLock()
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self.last_error = ""
        self.last_status: Optional[int] = None
        self.dir.mkdir(parents=True, exist_ok=True)
        self._load()

    # ------------------------------------------------------------ state on disk

    def _load(self) -> None:
        """Read cursor + count what is still held. Repairs a torn last line from a power cut."""
        with self._lock:
            if not self.held_path.exists():
                self._remove(self.cursor_path)
                self._cursor, self._count = 0, 0
                return
            size = self.held_path.stat().st_size
            try:
                cursor = int(self.cursor_path.read_text(encoding="ascii").strip() or "0")
            except (OSError, ValueError):
                cursor = 0
            if cursor < 0 or cursor > size:
                print(f"[outbox] cursor {cursor} outside held.jsonl ({size} B); re-sending from the start", flush=True)
                cursor = 0
            with open(self.held_path, "rb+") as f:
                if size:
                    f.seek(size - 1)
                    if f.read(1) != b"\n":  # torn write: end it, the flusher parks it as unreadable
                        f.write(b"\n")
                        f.flush()
                        os.fsync(f.fileno())
                f.seek(cursor)
                count = sum(1 for line in f if line.strip())
            self._cursor, self._count = cursor, count
            if count:
                print(f"[outbox] {count} held message(s) to send", flush=True)

    @staticmethod
    def _remove(p: Path) -> None:
        try:
            p.unlink()
        except FileNotFoundError:
            pass

    def _flag_active(self) -> bool:
        return bool(self.flag is not None and self.flag.active())

    def should_hold(self) -> bool:
        return self._flag_active() or self._count > 0

    def hold(self, kind: str, url: Optional[str], body, key_header: str, key_env: str, method: str = "POST") -> dict:
        entry = {
            "id": uuid.uuid4().hex,
            "held_at": _now_iso(),
            "run_id": getattr(self.flag, "run_id", None) if self._flag_active() else None,
            "kind": kind,
            "method": method,
            "url": url,
            "key_header": key_header,
            "key_env": key_env,
            "body": body,
        }
        line = (json.dumps(entry, separators=(",", ":")) + "\n").encode()
        with self._lock:
            with open(self.held_path, "ab") as f:
                f.write(line)
                f.flush()
                os.fsync(f.fileno())
            self._count += 1
        return entry

    def hold_if_needed(self, kind: str, url: Optional[str], body, key_header: str, key_env: str) -> bool:
        """Append and return True while a Step Program run is on or older messages are still held."""
        with self._lock:
            if not self.should_hold():
                return False
            self.hold(kind, url, body, key_header, key_env)
            return True

    def _head(self) -> Optional[bytes]:
        with self._lock:
            if self._count <= 0 or not self.held_path.exists():
                return None
            with open(self.held_path, "rb") as f:
                f.seek(self._cursor)
                while True:
                    line = f.readline()
                    if not line:
                        # Count and file disagree (file removed by hand): start clean, never hold forever.
                        print(f"[outbox] {self._count} counted but nothing left to read; resetting", flush=True)
                        self._remove(self.held_path)
                        self._remove(self.cursor_path)
                        self._cursor, self._count = 0, 0
                        return None
                    if line.strip():
                        return line
                    self._cursor += len(line)  # blank line: skip

    def _advance(self, line: bytes) -> None:
        with self._lock:
            self._cursor += len(line)
            self._count = max(0, self._count - 1)
            size = self.held_path.stat().st_size if self.held_path.exists() else 0
            if self._count == 0 or self._cursor >= size:
                # held.jsonl first: a crash in between leaves a cursor with no file, which _load drops.
                self._remove(self.held_path)
                self._remove(self.cursor_path)
                self._cursor, self._count = 0, 0
            else:
                _fsync_write(self.cursor_path, str(self._cursor).encode("ascii"))

    def _park(self, line: bytes, status: Optional[int], reason: str) -> None:
        try:
            entry = json.loads(line)
        except ValueError:
            entry = line.decode("utf-8", errors="replace").rstrip("\n")
        rec = {"parked_at": _now_iso(), "status": status, "reason": reason, "entry": entry}
        with self._lock:
            with open(self.parked_path, "ab") as f:
                f.write((json.dumps(rec) + "\n").encode())
                f.flush()
                os.fsync(f.fileno())
        print(f"[outbox] parked {entry.get('kind') if isinstance(entry, dict) else 'line'}: {reason}", flush=True)

    # ------------------------------------------------------------ sending

    def flush_once(self) -> str:
        """Try the head entry once. 'paused' (flag on), 'empty', 'sent', 'parked' or 'retry'."""
        if self._flag_active():
            return "paused"
        line = self._head()
        if line is None:
            return "empty"
        try:
            e = json.loads(line)
            if not isinstance(e, dict) or "body" not in e:
                raise ValueError("not an outbox entry")
        except ValueError as exc:
            self._park(line, None, f"unreadable line: {exc}")
            self._advance(line)
            return "parked"
        url = e.get("url") or (RESOLVERS[e["kind"]]() if e.get("kind") in RESOLVERS else None)
        key = self.env.get(e.get("key_env") or "", "")
        if not url or not key:
            self.last_error = f"{e.get('kind')}: {'no URL' if not url else e.get('key_env') + ' not set'}"
            return "retry"
        method = e.get("method") or "POST"
        payload = json.dumps(e["body"]).encode()
        headers = {"content-type": "application/json", e.get("key_header") or "x-api-key": key}
        if _arm_identity is not None:  # signed now, not when held: the timestamp must be fresh
            headers.update(_arm_identity.bims_headers(method, url, payload, env=self.env))
        status, resp, err = self.sender(method, url, headers, payload)
        self.last_status = status
        if status is not None and 200 <= status < 300:
            if e.get("kind") == "chute_scans":
                try:
                    ans = json.loads(resp or b"{}")
                except ValueError:
                    ans = {}
                if isinstance(ans, dict) and ans.get("failed"):  # barcode.py retries these too
                    self.last_error = f"chute_scans: BIMS failed {ans.get('failed')} row(s)"
                    return "retry"
            self._advance(line)
            self.last_error = ""
            return "sent"
        if status is not None and 400 <= status < 500 and status not in RETRY_STATUSES:
            self._park(line, status, f"HTTP {status}: {resp[:300].decode('utf-8', errors='replace')}")
            self._advance(line)
            return "parked"
        self.last_error = f"{e.get('kind')}: {err or f'HTTP {status}'}"
        return "retry"

    def run(self, stop: Optional[threading.Event] = None, sleep: Optional[Callable[[float], bool]] = None) -> None:
        """Flusher loop. sleep(s) returns True to stop (an Event.wait)."""
        stop = stop or self._stop
        sleep = sleep or stop.wait
        backoff = BACKOFF_START_S
        while not stop.is_set():
            try:
                r = self.flush_once()
            except Exception as exc:  # a disk error must not kill the thread
                self.last_error = f"{type(exc).__name__}: {exc}"
                r = "retry"
            if r in ("sent", "parked"):
                backoff = BACKOFF_START_S
                continue
            if r == "retry":
                if self.last_status in (401, 403) or "not set" in self.last_error:
                    # Never parked (entries must not be lost), so say it loudly: nothing moves until fixed.
                    print(f"[outbox] !!! BIMS AUTH PROBLEM, {self._count} held message(s) blocked, "
                          f"retry in {backoff:.0f} s: {self.last_error} !!!", flush=True)
                else:
                    print(f"[outbox] send failed, retry in {backoff:.0f} s: {self.last_error}", flush=True)
                if sleep(backoff):
                    return
                backoff = min(backoff * 2, BACKOFF_MAX_S)
                continue
            backoff = BACKOFF_START_S
            if sleep(IDLE_POLL_S):
                return

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self.run, name="bims-outbox-flusher", daemon=True)
            self._thread.start()

    def stop(self, timeout: float = 3.0) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout)

    # ------------------------------------------------------------ status

    def storage(self) -> dict:
        with self._lock:
            size = self.held_path.stat().st_size if self.held_path.exists() else 0
            held_bytes = max(0, size - self._cursor) if self._count else 0
            count = self._count
        return {
            "free_bytes": shutil.disk_usage(self.dir).free,
            "held_bytes": held_bytes,
            "held_entries": count,
        }


# ---------------------------------------------------------------- the service's outbox

_OUTBOX: Optional[Outbox] = None
_OUTBOX_LOCK = threading.Lock()


def get_outbox() -> Outbox:
    global _OUTBOX
    with _OUTBOX_LOCK:
        if _OUTBOX is None:
            _OUTBOX = Outbox()
        return _OUTBOX


def start_flusher() -> None:
    get_outbox().start()


def hold_webhooks(emit: Callable[[dict], None], outbox: Optional[Outbox] = None) -> Callable[[dict], None]:
    """Wrap app.py's _emit_to_bims: hold the event while a Step Program run is on, else emit as before.

    The held entry is the exact POST the drainer would make:
    BIMS_WEBHOOK_URL, {"run_id", "event"}, header x-agent-api-key = $AGENT_API_KEY.
    """
    if getattr(emit, "_outbox_wrapped", False):
        return emit

    def held_emit(event: dict) -> None:
        ob = outbox or get_outbox()
        try:
            url = os.environ.get("BIMS_WEBHOOK_URL", DEFAULT_WEBHOOK_URL)
            if ob.hold_if_needed("webhook", url, {"run_id": event.get("run_id"), "event": event},
                                 "x-agent-api-key", "AGENT_API_KEY"):
                return
        except Exception as exc:  # disk full etc.: fall back to sending now rather than lose it
            print(f"[outbox] could not hold webhook event {event.get('type')}: {exc}; sending now", flush=True)
        emit(event)

    held_emit._outbox_wrapped = True  # type: ignore[attr-defined]
    return held_emit



def hold_bims_client(client, outbox: Optional[Outbox] = None) -> Callable[[str, dict], None]:
    """Wrap the LIVE Pi's BimsClient.send (src/server/bims_client.py, fed by app.py's
    _forward_to_bims logger handler): hold the record while a Step Program run is on.

    Installed as `bims.send = pi_outbox.hold_bims_client(bims)`. The held entry is the
    exact POST BimsClient._post makes: client.webhook_url, {"run_id", "event": record
    with "type" defaulted from "event_type"}, header x-agent-api-key = $BIMS_API_KEY.
    Streaming disabled (no webhook_url) stays a no-op, as before.
    """
    send = client.send
    if getattr(send, "_outbox_wrapped", False):
        return send

    def held_send(run_id: str, record: dict) -> None:
        if getattr(client, "webhook_url", ""):
            ob = outbox or get_outbox()
            try:
                event = dict(record)
                event.setdefault("type", record.get("event_type"))
                if ob.hold_if_needed("webhook", client.webhook_url, {"run_id": run_id, "event": event},
                                     "x-agent-api-key", "BIMS_API_KEY"):
                    return
            except Exception as exc:  # disk full etc.: send now rather than lose it
                print(f"[outbox] could not hold webhook event {record.get('event_type')}: {exc}; sending now", flush=True)
        send(run_id, record)

    held_send._outbox_wrapped = True  # type: ignore[attr-defined]
    return held_send


# ---------------------------------------------------------------- route

# Injected by the installer: app.py's require_api_key(x_api_key). None = open (dev).
require_api_key = None

try:
    from fastapi import APIRouter, Depends, Header
except ImportError:  # tests without FastAPI
    router = None
else:
    async def _key(x_api_key: Optional[str] = Header(None)) -> None:
        # app.py's require_api_key is sync on the live Pi, async in the repo copy: take either.
        if require_api_key is not None:
            r = require_api_key(x_api_key)
            if inspect.isawaitable(r):
                await r

    router = APIRouter(prefix="/system", tags=["system"])

    @router.get("/storage", dependencies=[Depends(_key)])
    def system_storage() -> dict:
        """Free disk where messages are held, and what is held. The step runner checks it before each run."""
        return get_outbox().storage()
