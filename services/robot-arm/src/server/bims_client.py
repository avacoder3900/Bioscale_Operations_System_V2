"""BIMS event-streaming client.

Posts every log event to ``BIMS_WEBHOOK_URL`` as it fires. Designed to
be durable across transient network or BIMS outages:

- A background worker thread consumes an in-memory queue and POSTs
  synchronously. The task thread never blocks on the network.
- On POST failure, the event is persisted to ``logs/pending_stream/
  <run_id>.jsonl``. The worker drains the pending directory on startup
  and on a periodic timer.
- If ``BIMS_WEBHOOK_URL`` is unset, streaming is a no-op — events still
  land in the always-on local JSONL via :class:`JSONLLogger`.

BIMS is the audit-of-record, but this client never blocks the robot
from running. Motion is first-class; telemetry is second-class.

Signed (2026-12-11, PI_IDENTITY.md): each POST also carries this Pi's
x-arm-device and Ed25519 signature from arm_identity.py, signed afresh per
attempt (a retried pending event gets a fresh timestamp and nonce). The body
is sent as the exact bytes signed (content=, not json=). The agent key is
still sent, so a BIMS that does not check signatures takes it as before.
Without arm_identity.py or ARM_DEVICE_ID the POST is the one it always was.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from queue import Empty, Queue
from typing import Any

import httpx

try:  # arm_identity.py next to this file: x-arm-device + this Pi's signature. Missing = sent as before.
    from . import arm_identity as _arm_identity
except ImportError:
    try:
        import arm_identity as _arm_identity  # type: ignore[no-redef]
    except ImportError:
        _arm_identity = None


class BimsClient:
    """Forwards log events to a BIMS webhook with a local retry queue."""

    def __init__(
        self,
        webhook_url: str | None = None,
        api_key: str | None = None,
        pending_dir: Path = Path("logs/pending_stream"),
        client: httpx.Client | None = None,
        start_worker: bool = True,
    ) -> None:
        """Configure endpoint, credentials, and (optionally) start the worker.

        ``client`` is injectable so tests can provide an ``httpx.MockTransport``.
        ``start_worker=False`` keeps the worker thread off for deterministic
        unit tests; call :meth:`drain_once` manually instead.
        """
        self.webhook_url = webhook_url or os.environ.get("BIMS_WEBHOOK_URL") or ""
        self.api_key = api_key or os.environ.get("BIMS_API_KEY") or ""
        self.pending_dir = Path(pending_dir)
        self.pending_dir.mkdir(parents=True, exist_ok=True)
        self._client = client or httpx.Client(timeout=5.0)
        self._owns_client = client is None
        self._queue: Queue[tuple[str, dict[str, Any]]] = Queue()
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None
        if start_worker and self.webhook_url:
            self._worker = threading.Thread(target=self._run, daemon=True)
            self._worker.start()

    def send(self, run_id: str, record: dict[str, Any]) -> None:
        """Enqueue an event for streaming. Non-blocking; safe from any thread."""
        if not self.webhook_url:
            return  # streaming disabled; local JSONL still receives the event
        self._queue.put((run_id, record))

    def _run(self) -> None:
        """Worker loop: drain pending, then consume the queue."""
        self._drain_pending()
        while not self._stop.is_set():
            try:
                run_id, record = self._queue.get(timeout=0.5)
            except Empty:
                continue
            try:
                self._post(run_id, record)
            except Exception:
                self._persist(run_id, record)

    def drain_once(self) -> None:
        """Deterministic single-pass drain for tests. Processes queue + pending."""
        self._drain_pending()
        while True:
            try:
                run_id, record = self._queue.get_nowait()
            except Empty:
                return
            try:
                self._post(run_id, record)
            except Exception:
                self._persist(run_id, record)

    def _drain_pending(self) -> None:
        """Retry every persisted pending event. Clear files on success."""
        for pending_file in sorted(self.pending_dir.glob("*.jsonl")):
            surviving: list[str] = []
            for line in pending_file.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    surviving.append(line)  # keep malformed lines for manual review
                    continue
                try:
                    self._post(item["run_id"], item["record"])
                except Exception:
                    surviving.append(line)
            if surviving:
                pending_file.write_text("\n".join(surviving) + "\n", encoding="utf-8")
            else:
                pending_file.unlink()

    def _post(self, run_id: str, record: dict[str, Any]) -> None:
        """Send a single event to BIMS. Raises on non-2xx."""
        # BIMS keys each event by "type"; the local JSONL logger names the
        # same field "event_type". Send both so the webhook validates and
        # existing log tooling is unaffected.
        event = dict(record)
        event.setdefault("type", record.get("event_type"))
        payload = json.dumps({"run_id": run_id, "event": event}).encode("utf-8")
        headers = {"content-type": "application/json", "x-agent-api-key": self.api_key}
        if _arm_identity is not None:  # signed per attempt: a retry needs a fresh timestamp and nonce
            headers.update(_arm_identity.bims_headers("POST", self.webhook_url, payload))
        resp = self._client.post(self.webhook_url, content=payload, headers=headers)
        resp.raise_for_status()

    def _persist(self, run_id: str, record: dict[str, Any]) -> None:
        """Append an un-deliverable event to the per-run pending file."""
        pending_file = self.pending_dir / f"{run_id}.jsonl"
        with pending_file.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"run_id": run_id, "record": record}) + "\n")

    def stop(self) -> None:
        """Signal the worker to stop and wait briefly for it to finish."""
        self._stop.set()
        if self._worker is not None:
            self._worker.join(timeout=2)
        if self._owns_client:
            self._client.close()
