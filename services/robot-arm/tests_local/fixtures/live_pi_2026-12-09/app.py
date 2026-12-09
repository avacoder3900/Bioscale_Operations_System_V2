"""FastAPI HTTP server for the robot-arm.

Exposes a small API for BIMS (or any authenticated caller) to:

- ``GET  /health``              — heartbeat (no auth)
- ``GET  /tasks``               — list registered protocols
- ``POST /tasks/{name}/run``    — start a run, returns ``run_id`` immediately
- ``GET  /runs``                — list known runs (summary)
- ``GET  /runs/{run_id}``       — single run status + metadata
- ``GET  /runs/{run_id}/log``   — full event timeline for a run

All endpoints except ``/health`` require ``x-api-key`` matching
``ROBOT_ARM_API_KEY`` in the environment.

Runs execute in a background thread (one at a time — the physical arm
cannot parallelize). Every event emitted during a run is both:

1. Written to the always-on local JSONL (``logs/<date>.jsonl``) via
   :class:`JSONLLogger`
2. Streamed to BIMS via :class:`BimsClient` (with local retry queue)

Both paths are independent — a BIMS outage never blocks a run.
"""

from __future__ import annotations

import os
import secrets
import time
from pathlib import Path
from typing import Any

import yaml
from fastapi import (
    BackgroundTasks,
    Cookie,
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
)
from . import video as pi_video
from . import barcode as pi_barcode
from . import ot2_link as pi_ot2_link
from . import bims_changes as pi_bims_changes
from . import servo_config as pi_servo_config
from . import fires as pi_fires
from . import conveyor as pi_conveyor
from . import camera_controls
from . import hold as pi_hold
from . import move as pi_move
from . import thermal as pi_thermal
from . import apriltags as camera_apriltags
from . import depth as camera_depth
from . import recordings_admin
from . import gpio as solenoid_gpio
import fastapi as _fastapi
from fastapi.responses import HTMLResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from src.production.runner import run_task
from src.server import calibration as calib
from src.server import manual_control as manual
from . import bus_lock as pi_bus_lock
pi_bus_lock.wrap_module(manual, pi_bus_lock.MANUAL_FUNCTIONS)
pi_bus_lock.wrap_module(calib, pi_bus_lock.CALIBRATION_FUNCTIONS)
from src.server.bims_client import BimsClient
from src.server.cameras import CameraManager
from src.server.run_registry import RunRegistry
from src.server.sessions import SessionManager
from src.hardware import replay_settle as _replay_settle
_replay_settle.install()
from src.utils.logging import add_event_handler, set_current_run_id

TASKS_CONFIG = Path("src/config/tasks.yaml")

app = FastAPI(title="SO-ARM101 robot-arm server", version="0.1.0")
registry = RunRegistry()
bims = BimsClient()
sessions = SessionManager(registry)


def _load_hardware_config() -> dict[str, Any]:
    """Read hardware.yaml for the camera block. Missing file is not fatal —
    the server must still boot (and serve /health) on a host with no config."""
    try:
        return yaml.safe_load(Path("src/config/hardware.yaml").read_text()) or {}
    except (OSError, yaml.YAMLError):
        return {}


cameras = CameraManager.from_config(_load_hardware_config())


def _forward_to_bims(record: dict[str, Any]) -> None:
    """Logger handler: forward events tagged with a ``run_id`` to BIMS.

    Events without a ``run_id`` (e.g. server boot, health checks) are
    skipped — they have no run to attach to.
    """
    run_id = record.get("run_id")
    if isinstance(run_id, str):
        registry.append_event(run_id, record)
        bims.send(run_id, record)


add_event_handler(_forward_to_bims)


def require_api_key(x_api_key: str | None = Header(None, alias="x-api-key")) -> None:
    """FastAPI dependency that rejects requests missing the configured key."""
    expected = os.environ.get("ROBOT_ARM_API_KEY")
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="ROBOT_ARM_API_KEY is not set on the server — refusing all requests",
        )
    if x_api_key != expected:
        raise HTTPException(status_code=401, detail="Unauthorized")


class RunRequest(BaseModel):
    """Body for ``POST /tasks/{name}/run``."""

    lot_id: str | None = Field(default=None, description="Optional manufacturing lot.")
    triggered_by: dict[str, str] | None = Field(
        default=None,
        description="Identifier of the caller (e.g. BIMS user). Opaque — stored as-is.",
    )
    auto_confirm: bool = Field(
        default=True,
        description="Skip interactive trajectory confirmation (runner default for HTTP-driven runs).",
    )


@app.get("/health")
def health() -> dict[str, str]:
    """Heartbeat. No auth. Used by BIMS to detect connectivity."""
    return {"status": "ok", "service": "robot-arm", "version": app.version}


# CH343 USB-to-serial bus controllers used by the BusLinker boards.
# VID/PID are constant; the per-board USB serial is fixed in EEPROM and
# is what lets us tell leader from follower even when Windows reshuffles
# COM numbers.
_CH343_VID_PID = "1A86:55D3"
_KNOWN_ARM_SERIALS = {
    # Leader BusLinker: the board physically on arm-pi reports 5C4C125867.
    # Re-verified 2026-08-19 via `udevadm info -q property` on the Pi:
    # /dev/ttyACM1 -> ID_SERIAL_SHORT=5C4C125867, VID/PID 1a86:55d3, and
    # all 6 STS3215 servos answer on that bus at ~12.4 V.
    #
    # This supersedes 5C4C128110, recorded on 2026-08-18, which matches no
    # board currently attached — see docs/pi-deployment.md board history.
    "5C4C125867": "leader",
    # Follower BusLinker was swapped at some point before 2026-07-30; the
    # board physically on arm-pi reports 5C4C126808, not the 5C4C128050
    # listed in the PRD inventory. Verified via `udevadm info -q property`
    # on the Pi: /dev/ttyACM0 -> ID_SERIAL_SHORT=5C4C126808, VID/PID 1a86:55d3.
    # Keep this in sync with deploy/pi/udev/99-buslinker.rules.
    "5C4C126808": "follower",
}


def _enumerate_bus_candidates() -> list[dict[str, Any]]:
    """Return every CH343-class serial port currently enumerated on the host.

    Each entry includes the OS port name, the USB serial number (stable
    across COM renumbering), and which role the serial maps to per the
    PRD inventory (or ``None`` if it's an unknown board).
    """
    import serial.tools.list_ports

    out: list[dict[str, Any]] = []
    for p in serial.tools.list_ports.comports():
        vid_pid = (
            f"{p.vid:04X}:{p.pid:04X}"
            if p.vid is not None and p.pid is not None
            else None
        )
        if vid_pid != _CH343_VID_PID:
            continue
        serial_number = p.serial_number or ""
        out.append(
            {
                "port": p.device,
                "serial_number": serial_number,
                "vid_pid": vid_pid,
                "description": p.description or "",
                "expected_role": _KNOWN_ARM_SERIALS.get(serial_number),
            }
        )
    return out


def _port_present(cfg: str, present_devices: set[str]) -> bool:
    """True if ``cfg`` names a serial device that is actually present.

    ``serial.tools.list_ports.comports()`` enumerates real device nodes only
    (/dev/ttyACM0, COM3, ...). On the Pi we deliberately point LEADER_PORT and
    FOLLOWER_PORT at the udev symlinks created by
    deploy/pi/udev/99-buslinker.rules (/dev/buslinker-leader, ...), because
    ttyACM* numbering is order-of-enumeration and swaps between the two arms
    on reboot. Those symlinks are perfectly openable but never appear in the
    enumeration, so a plain ``cfg in present_devices`` test reports a
    correctly-configured Pi as broken — and _diagnose_ports then advises
    reverting to the unstable names, which is the opposite of what
    docs/pi-deployment.md prescribes.

    Resolving the symlink before comparing fixes both the check and the advice.
    """
    if not cfg:
        return False
    if cfg in present_devices:
        return True
    try:
        resolved = os.path.realpath(cfg)
    except OSError:
        return False
    return resolved != cfg and resolved in present_devices


def _diagnose_ports(
    leader_cfg: str,
    follower_cfg: str,
    candidates: list[dict[str, Any]],
    present_devices: set[str],
) -> str:
    """Compose a human-readable hint when configured ports are missing or
    misassigned. Empty string = nothing to say.

    The intent is that BIMS can render this text verbatim and the
    operator can act on it without checking Device Manager.
    """
    leader_ok = _port_present(leader_cfg, present_devices)
    follower_ok = _port_present(follower_cfg, present_devices)
    if leader_ok and follower_ok:
        return ""

    if not candidates:
        return (
            "No CH343 USB-serial adapters detected on the host. "
            "Plug in the BusLinker boards (or check Device Manager for "
            "the CH343 driver) and reload."
        )

    role_map = {c["expected_role"]: c for c in candidates if c["expected_role"]}
    leader_real = role_map.get("leader")
    follower_real = role_map.get("follower")

    parts: list[str] = []
    if not leader_ok:
        if leader_real:
            parts.append(
                f"Leader BusLinker (serial {leader_real['serial_number']}) is at "
                f"{leader_real['port']}, but LEADER_PORT in robot-arm/.env is "
                f"{leader_cfg or '(unset)'!r}. Update LEADER_PORT={leader_real['port']} "
                f"and restart the server."
            )
        else:
            parts.append(
                f"Leader BusLinker is not present. Configured LEADER_PORT is "
                f"{leader_cfg or '(unset)'!r}."
            )
    if not follower_ok:
        if follower_real:
            parts.append(
                f"Follower BusLinker (serial {follower_real['serial_number']}) is at "
                f"{follower_real['port']}, but FOLLOWER_PORT in robot-arm/.env is "
                f"{follower_cfg or '(unset)'!r}. Update FOLLOWER_PORT={follower_real['port']} "
                f"and restart the server."
            )
        else:
            parts.append(
                f"Follower BusLinker is not present. Configured FOLLOWER_PORT is "
                f"{follower_cfg or '(unset)'!r}."
            )
    return " ".join(parts)


@app.get("/ports/status")
def port_status() -> dict[str, Any]:
    """Report whether the configured leader/follower COM ports are present
    on this host and whether a session currently holds them open.

    No auth — same trust level as /health, used by BIMS to render port
    pills before the user authenticates an action.

    Backwards-compatible additions: ``candidates`` lists every CH343 board
    detected with its USB serial, and ``diagnosis`` is a human-readable
    hint when configured ports are missing — both are safe to ignore by
    older clients.
    """
    leader_cfg = os.environ.get("LEADER_PORT", "")
    follower_cfg = os.environ.get("FOLLOWER_PORT", "")
    candidates = _enumerate_bus_candidates()
    present_devices = {c["port"] for c in candidates}
    # Fall back to "any serial port" for the legacy `present` field so
    # non-CH343 setups (FTDI, CP2102) still report correctly.
    import serial.tools.list_ports

    present_devices |= {p.device for p in serial.tools.list_ports.comports()}

    active = sessions.active()
    in_use = active is not None
    return {
        "leader": {
            "port": leader_cfg,
            "present": _port_present(leader_cfg, present_devices),
            "in_use": in_use,
        },
        "follower": {
            "port": follower_cfg,
            "present": _port_present(follower_cfg, present_devices),
            "in_use": in_use,
        },
        "active": active,
        "candidates": candidates,
        "diagnosis": _diagnose_ports(
            leader_cfg, follower_cfg, candidates, present_devices
        ),
    }


@app.get("/health/preflight")
def preflight() -> dict[str, Any]:
    """Aggregate health check — every precondition BIMS cares about, in one call.

    No auth (same posture as /health and /ports/status). Returns a flat
    structure BIMS can render as a setup-status panel without having to
    fan out to multiple endpoints.
    """
    leader_cfg = os.environ.get("LEADER_PORT", "")
    follower_cfg = os.environ.get("FOLLOWER_PORT", "")
    candidates = _enumerate_bus_candidates()
    present_devices = {c["port"] for c in candidates}
    import serial.tools.list_ports

    present_devices |= {p.device for p in serial.tools.list_ports.comports()}

    leader_ok = _port_present(leader_cfg, present_devices)
    follower_ok = _port_present(follower_cfg, present_devices)
    dry_run = os.environ.get("DRY_RUN", "true").strip().lower() != "false"
    api_key_set = bool(os.environ.get("ROBOT_ARM_API_KEY"))

    overall_ok = leader_ok and follower_ok and api_key_set
    return {
        "ok": overall_ok,
        "service": "robot-arm",
        "version": app.version,
        "checks": {
            "fastapi": {"ok": True, "detail": f"version {app.version}"},
            "api_key_configured": {
                "ok": api_key_set,
                "detail": (
                    "ROBOT_ARM_API_KEY is set"
                    if api_key_set
                    else "ROBOT_ARM_API_KEY is NOT set on the host — every "
                    "authenticated endpoint will return 503"
                ),
            },
            "leader_port": {
                "ok": leader_ok,
                "configured": leader_cfg,
                "detail": (
                    f"COM port {leader_cfg} present"
                    if leader_ok
                    else f"COM port {leader_cfg or '(unset)'} not found among "
                    f"{sorted(present_devices) or '[]'}"
                ),
            },
            "follower_port": {
                "ok": follower_ok,
                "configured": follower_cfg,
                "detail": (
                    f"COM port {follower_cfg} present"
                    if follower_ok
                    else f"COM port {follower_cfg or '(unset)'} not found among "
                    f"{sorted(present_devices) or '[]'}"
                ),
            },
            "dry_run": {
                "ok": True,  # dry-run vs live is a config choice, not a fault
                "value": dry_run,
                "detail": (
                    "DRY_RUN=true — motion commands are logged, not executed"
                    if dry_run
                    else "DRY_RUN=false — real motion will be performed"
                ),
            },
        },
        "candidates": candidates,
        "diagnosis": _diagnose_ports(
            leader_cfg, follower_cfg, candidates, present_devices
        ),
        "active": sessions.active(),
    }


@app.get("/tasks", dependencies=[Depends(require_api_key)])
def list_tasks() -> dict[str, list[dict[str, Any]]]:
    """Return the task registry parsed from ``src/config/tasks.yaml``."""
    with TASKS_CONFIG.open("r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    tasks = data.get("tasks", []) if isinstance(data, dict) else []
    if not isinstance(tasks, list):
        tasks = []
    return {"tasks": tasks}


def _execute_run(
    run_id: str,
    task_name: str,
    lot_id: str | None,
    auto_confirm: bool,
) -> None:
    """Background executor. Sets run_id context and invokes :func:`run_task`."""
    set_current_run_id(run_id)
    try:
        run_task(name=task_name, lot=lot_id, auto_confirm=auto_confirm)
        registry.complete(run_id, "success")
    except BaseException as exc:
        registry.complete(
            run_id,
            "failed",
            error_type=type(exc).__name__,
            error_message=str(exc),
        )


@app.post("/tasks/{name}/run", dependencies=[Depends(require_api_key)])
def start_run(
    name: str,
    body: RunRequest,
    background: BackgroundTasks,
) -> dict[str, Any]:
    """Start a task run and return its ``run_id``. Runs are serialized.

    Returns 409 Conflict if another run is already in progress — the
    physical arm cannot do two protocols simultaneously.
    """
    active = registry.active_run_id()
    if active is not None:
        raise HTTPException(
            status_code=409,
            detail=f"Run {active} is already in progress; only one at a time.",
        )
    run_id = registry.create(
        task_name=name,
        lot_id=body.lot_id,
        triggered_by=body.triggered_by,
    )
    background.add_task(_execute_run, run_id, name, body.lot_id, body.auto_confirm)
    return {
        "run_id": run_id,
        "status": "running",
        "task_name": name,
        "lot_id": body.lot_id,
    }


@app.get("/runs", dependencies=[Depends(require_api_key)])
def list_runs() -> dict[str, list[dict[str, Any]]]:
    """List all runs known to this server (event lists excluded — see /runs/{id}/log)."""
    return {"runs": registry.list_runs()}


@app.get("/runs/{run_id}", dependencies=[Depends(require_api_key)])
def get_run(run_id: str) -> dict[str, Any]:
    """Return run metadata (status, task, timestamps) without the event list."""
    run = registry.get(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    summary = {k: v for k, v in run.items() if k != "events"}
    summary["event_count"] = len(run["events"])
    return summary


@app.get("/runs/{run_id}/log", dependencies=[Depends(require_api_key)])
def get_run_log(run_id: str) -> dict[str, Any]:
    """Return the full event timeline for a run. Used by BIMS for reconciliation."""
    run = registry.get(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail=f"Run {run_id} not found")
    return {"run_id": run_id, "events": run["events"]}


# ---------------------------------------------------------------------------
# Interactive session endpoints (Phase B-Lite)
#
# Same single-active-session contract as protocol runs. Each start endpoint
# returns 409 if anything is already active. Each session runs in its own
# background thread inside SessionManager and emits events through the same
# RunRegistry + BIMS pipeline as /tasks/{name}/run.


class TeleopRequest(BaseModel):
    rate_hz: int = 10
    duration_s: float | None = None
    triggered_by: dict[str, str] | None = None


class RecordRequest(BaseModel):
    name: str
    rate_hz: int = 10
    duration_s: float | None = None
    triggered_by: dict[str, str] | None = None


class ReplayRequest(BaseModel):
    source: str
    loops: int = 1
    triggered_by: dict[str, str] | None = None
    enforce_preflight: bool = False
    preflight_tolerance_steps: int = 50


def _start_or_409(starter: Any, *args: Any, **kwargs: Any) -> str:
    try:
        return starter(*args, **kwargs)  # type: ignore[no-any-return]
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/sessions/active", dependencies=[Depends(require_api_key)])
def active_session() -> dict[str, Any]:
    """Current active arm session, or {active: null}."""
    state = sessions.active()
    return {"active": state}


@app.post("/sessions/stop", dependencies=[Depends(require_api_key)])
def stop_session() -> dict[str, Any]:
    """Signal the active session (if any) to stop. Returns its run_id."""
    run_id = sessions.stop()
    return {"stopped_run_id": run_id}


@app.post("/teleop/start", dependencies=[Depends(require_api_key)])
def start_teleop(body: TeleopRequest) -> dict[str, Any]:
    run_id = _start_or_409(
        sessions.start_teleop,
        rate_hz=body.rate_hz,
        duration_s=body.duration_s,
        triggered_by=body.triggered_by,
    )
    return {"run_id": run_id, "kind": "teleop"}


@app.post("/record/start", dependencies=[Depends(require_api_key)])
def start_record(body: RecordRequest) -> dict[str, Any]:
    run_id = _start_or_409(
        sessions.start_record,
        name=body.name,
        rate_hz=body.rate_hz,
        duration_s=body.duration_s,
        triggered_by=body.triggered_by,
    )
    return {"run_id": run_id, "kind": "record"}


@app.post("/replay/start", dependencies=[Depends(require_api_key)])
def start_replay(body: ReplayRequest) -> dict[str, Any]:
    if body.enforce_preflight:
        _require_bus_free()
        try:
            result = manual.replay_preflight(
                body.source, tolerance_steps=body.preflight_tolerance_steps
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if not result["ready"]:
            raise HTTPException(
                status_code=409,
                detail=f"replay preflight failed: {'; '.join(result['issues'])}",
            )
    run_id = _start_or_409(
        sessions.start_replay,
        source=body.source,
        loops=body.loops,
        triggered_by=body.triggered_by,
    )
    return {"run_id": run_id, "kind": "replay"}


@app.get("/recordings", dependencies=[Depends(require_api_key)])
def list_recordings() -> dict[str, Any]:
    """List JSONL recordings on disk under datasets/."""
    return {"recordings": sessions.list_recordings()}


# ---------------------------------------------------------------------------
# Manual control endpoints (one-shot bus operations)
#
# Torque toggle, per-joint jog, replay preflight. Same single-owner rule
# as calibration capture: 409 while a session holds the bus. The Cartesian
# jog stack (IK) is not ported from the embedded BIMS server yet — those
# routes 501 with a pointer so the BIMS jog page degrades cleanly.


class TorqueRequest(BaseModel):
    enable: bool
    role: str = Field(default="follower", description="'leader' or 'follower'.")


class JogJointRequest(BaseModel):
    delta_steps: int
    speed: int | None = None
    role: str = Field(default="follower", description="'leader' or 'follower'.")


class ReplayPreflightRequest(BaseModel):
    source: str
    tolerance_steps: int = 50


def _require_bus_free() -> None:
    if sessions.active() is not None:
        raise HTTPException(
            status_code=409,
            detail=(
                "A session is currently active; stop it first. "
                "The arm bus is single-owner."
            ),
        )


@app.post("/torque", dependencies=[Depends(require_api_key)])
def set_torque(body: TorqueRequest) -> dict[str, Any]:
    """Enable/disable torque on one arm (default follower)."""
    _require_bus_free()
    try:
        return manual.set_torque(enable=body.enable, role=body.role)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/servos", dependencies=[Depends(require_api_key)])
def list_servos() -> list[dict[str, Any]]:
    """Follower motors' present position/load/temperature (read-only)."""
    _require_bus_free()
    try:
        return manual.read_servos()
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/servos/{servo_id}/jog", dependencies=[Depends(require_api_key)])
def jog_servo(servo_id: int, body: JogJointRequest) -> dict[str, Any]:
    """Move one joint by a bounded tick delta (default arm: follower)."""
    _require_bus_free()
    try:
        return manual.jog_joint(
            servo_id=servo_id,
            delta_steps=body.delta_steps,
            speed=body.speed,
            role=body.role,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/replay/preflight", dependencies=[Depends(require_api_key)])
def preflight_replay(body: ReplayPreflightRequest) -> dict[str, Any]:
    """Compare a recording's neutrals against the live follower pose."""
    _require_bus_free()
    try:
        return manual.replay_preflight(
            body.source, tolerance_steps=body.tolerance_steps
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


_CARTESIAN_NOT_PORTED = (
    "Cartesian pose/jog requires the IK stack (ikpy + URDF + jog "
    "calibration), which has not been ported to this server yet. "
    "Per-joint jog (/servos/{id}/jog) and torque control are available."
)


@app.get("/pose", dependencies=[Depends(require_api_key)])
def get_pose() -> dict[str, Any]:
    raise HTTPException(status_code=501, detail=_CARTESIAN_NOT_PORTED)


@app.post("/jog/cartesian", dependencies=[Depends(require_api_key)])
def jog_cartesian() -> dict[str, Any]:
    raise HTTPException(status_code=501, detail=_CARTESIAN_NOT_PORTED)


@app.post("/jog/reset-backlash", dependencies=[Depends(require_api_key)])
def jog_reset_backlash() -> dict[str, Any]:
    raise HTTPException(status_code=501, detail=_CARTESIAN_NOT_PORTED)


@app.post("/jog/reload-calibration", dependencies=[Depends(require_api_key)])
def jog_reload_calibration() -> dict[str, Any]:
    raise HTTPException(status_code=501, detail=_CARTESIAN_NOT_PORTED)


# ---------------------------------------------------------------------------
# Sync-zero calibration endpoints
#
# Persistent reference pose for leader/follower. Once captured, teleop and
# record sessions use the saved zero as their neutrals instead of locking
# to whatever pose the arms are in at GO time. See src/server/calibration.py.


class CalibrationCaptureRequest(BaseModel):
    triggered_by: dict[str, str] | None = Field(
        default=None,
        description="Caller identity (e.g. BIMS user). Stored verbatim on the record.",
    )


@app.get("/calibrate/sync")
def calibration_status(live: bool = False) -> dict[str, Any]:
    """Return the saved sync-zero (if any) + optionally live joint deltas.

    No auth — same trust posture as /ports/status. Live reads are opt-in
    via ``?live=true`` because each call opens both serial buses, which
    is slow and collides with any active session.
    """
    return calib.status(include_live=live)


@app.post("/calibrate/sync", dependencies=[Depends(require_api_key)])
def calibration_capture(
    body: CalibrationCaptureRequest | None = None,
) -> dict[str, Any]:
    """Capture current positions on both arms and persist as the sync zero.

    Returns 409 if a session is currently active — capture and teleop
    cannot share the bus. The operator should stop the session first.
    """
    if sessions.active() is not None:
        raise HTTPException(
            status_code=409,
            detail=(
                "A session is currently active; stop it before capturing "
                "sync zero. The arm bus is single-owner."
            ),
        )
    triggered_by = body.triggered_by if body else None
    try:
        return calib.capture(triggered_by=triggered_by)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.delete("/calibrate/sync", dependencies=[Depends(require_api_key)])
def calibration_clear() -> dict[str, Any]:
    """Remove the saved sync zero. Teleop reverts to capture-at-start."""
    removed = calib.clear()
    return {"removed": removed}


# ---------------------------------------------------------------------------
# Joint-map calibration endpoints (v2, multi-pose)
#
# Several matched poses fitted per joint to follower = scale * leader + offset.
# Only the SLOPE is ever applied to the mirror: teleop starts in place, and
# applying the offset would jump the follower at startup — the sweep that
# tangled the servo cabling. See src/server/calibration.py.
#
# The POST body is CalibrationCaptureRequest, reused verbatim: a pose capture
# carries exactly the same optional caller identity as a sync-zero capture.
#
# All three mutating routes take _require_bus_free(). Capture needs it because
# it opens the bus; delete and clear need it because they refit the map a live
# session is already mirroring through — changing the slope mid-teleop moves
# the follower.


@app.get("/calibrate/map")
def calibration_map_status(live: bool = False) -> dict[str, Any]:
    """Return the saved joint map (if any) + optionally live tracking error.

    No auth — same trust posture as ``GET /calibrate/sync`` and
    ``/ports/status``. Note that this therefore exposes every captured pose
    and the fitted scale/offset to anyone who can reach the endpoint.

    Live reads are opt-in via ``?live=true`` because each call opens both
    serial buses, which is slow and collides with any active session.
    """
    return calib.map_status(include_live=live)


@app.post("/calibrate/map/poses", dependencies=[Depends(require_api_key)])
def calibration_map_capture_pose(
    body: CalibrationCaptureRequest | None = None,
) -> dict[str, Any]:
    """Capture one matched pose, append it, refit, and return the whole map.

    Rejected readings come back as 503 carrying the per-joint problem list
    verbatim, so the operator can see *which* joint read badly rather than
    just that the capture failed.
    """
    _require_bus_free()
    triggered_by = body.triggered_by if body else None
    try:
        return calib.capture_pose(triggered_by=triggered_by)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.delete("/calibrate/map/poses/{index}", dependencies=[Depends(require_api_key)])
def calibration_map_delete_pose(index: int) -> dict[str, Any]:
    """Drop one pose by index, reindex the rest, refit, and return the map.

    ``delete_pose`` touches only disk — it never opens the bus — so its only
    ``RuntimeError`` cases are "no map saved" and "index out of range". Both
    are addressing failures, hence 404 rather than the 503 the bus-touching
    routes use.
    """
    _require_bus_free()
    try:
        return calib.delete_pose(index)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.delete("/calibrate/map", dependencies=[Depends(require_api_key)])
def calibration_map_clear() -> dict[str, Any]:
    """Remove the saved joint map. Teleop reverts to a 1:1 mirror."""
    _require_bus_free()
    removed = calib.clear_map()
    return {"removed": removed}


# ---------------------------------------------------------------------------
# Cameras — live MJPEG for remote observation
#
# These endpoints are intentionally independent of the session lock in
# `_require_bus_free`: video reads /dev/videoN, not the BusLinker, so the
# feed stays up *during* teleop and replay. That is the entire purpose —
# the operator needs eyes on the arm precisely while it is moving.
#
# Auth note: a browser <img> tag cannot attach an `x-api-key` header, and
# putting *the API key* in the query string would leak a full arm-control
# credential into logs, history and Referer headers. So we exchange the key
# once for a token and let the stream endpoints accept several credentials.
#
# The cookie covers same-origin viewers (the debug page below). It cannot
# cover BIMS: that page is served from vercel.app while this server answers
# on a Tailscale hostname, so the cookie is third-party and browsers drop it
# regardless of SameSite. For that case we also hand back a bearer token the
# caller can put in the query string.
#
# That is a deliberate, bounded exception to the rule above, not a reversal
# of it. What travels in the URL is not the API key: it grants read-only
# access to camera pixels, never motion, and it expires in minutes rather
# than hours precisely because a URL is the one place a credential is most
# likely to be written down by something else.
# ---------------------------------------------------------------------------

_VIEW_COOKIE = "arm_view"
_VIEW_TOKEN_TTL_S = 12 * 3600

# Deliberately much shorter than the cookie — see the note above. An already
# established MJPEG connection is unaffected when this lapses, because access
# is checked when the request opens, not per frame; only a reconnect needs a
# fresh token, and the client mints one each time it attaches.
_STREAM_TOKEN_TTL_S = 15 * 60

_view_tokens: dict[str, float] = {}


def _issue_view_token(ttl_s: float = _VIEW_TOKEN_TTL_S) -> str:
    now = time.time()
    for token, expiry in list(_view_tokens.items()):
        if expiry < now:
            _view_tokens.pop(token, None)
    token = secrets.token_urlsafe(32)
    _view_tokens[token] = now + ttl_s
    return token


def require_view_access(
    x_api_key: str | None = Header(None, alias="x-api-key"),
    arm_view: str | None = Cookie(None, alias=_VIEW_COOKIE),
    token: str | None = Query(None),
) -> None:
    """Accept the API key header, the view cookie, or a `?token=` view token."""
    expected = os.environ.get("ROBOT_ARM_API_KEY")
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="ROBOT_ARM_API_KEY is not set on the server — refusing all requests",
        )
    if x_api_key is not None and secrets.compare_digest(x_api_key, expected):
        return
    now = time.time()
    for candidate in (arm_view, token):
        if candidate is not None and _view_tokens.get(candidate, 0) > now:
            return
    raise HTTPException(status_code=401, detail="Unauthorized")


@app.post("/cameras/auth", dependencies=[Depends(require_api_key)])
def camera_auth(response: Response) -> dict[str, Any]:
    """Exchange the API key for browser-usable camera credentials.

    Returns both, because neither covers every caller: the cookie is the
    stronger credential but same-origin only, while the token works from a
    cross-origin page at the cost of riding in the URL.
    """
    cookie_token = _issue_view_token()
    response.set_cookie(
        key=_VIEW_COOKIE,
        value=cookie_token,
        max_age=_VIEW_TOKEN_TTL_S,
        httponly=True,
        samesite="strict",
    )
    return {
        "status": "ok",
        "expires_in_s": _VIEW_TOKEN_TTL_S,
        "stream_token": _issue_view_token(_STREAM_TOKEN_TTL_S),
        "stream_token_expires_in_s": _STREAM_TOKEN_TTL_S,
    }


@app.get("/cameras", dependencies=[Depends(require_view_access)])
def list_cameras() -> dict[str, Any]:
    """Status of every configured camera. Does not power any of them on."""
    return {"cameras": cameras.status()}


def _reencode_jpeg(jpeg: bytes, q: int | None, w: int | None) -> bytes:
    """Smaller copy of one JPEG for the live view; the original on any error."""
    if q is None and w is None:
        return jpeg
    try:
        import cv2  # type: ignore
        import numpy as np  # type: ignore

        img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return jpeg
        if w is not None:
            w = max(160, min(1920, int(w)))
            h0, w0 = img.shape[:2]
            if w < w0:
                img = cv2.resize(img, (w, max(1, round(h0 * w / w0))), interpolation=cv2.INTER_AREA)
        quality = max(30, min(95, int(q))) if q is not None else 80
        ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        return buf.tobytes() if ok else jpeg
    except Exception:
        return jpeg


@app.get("/cameras/{name}/snapshot.jpg", dependencies=[Depends(require_view_access)])
def camera_snapshot(name: str, q: int | None = None, w: int | None = None) -> Response:
    """Single JPEG. Cheaper than a stream for polling or thumbnails.

    Optional ``q`` (JPEG quality 30..95) and ``w`` (max width, 160..1920)
    re-encode the latest frame smaller for BIMS's pull-based live view, like
    the CV capture agent's ``?q=``. Without them the stored frame is returned
    untouched, so AprilTag detection and saved stills keep full quality.
    """
    worker = cameras.get(name)
    if worker is None:
        raise HTTPException(status_code=404, detail=f"no camera named {name!r}")
    deadline = time.time() + 5.0
    while time.time() < deadline:
        frame = worker.latest
        if frame is not None:
            # Lazy frames (cameras.py, 2026-10-21): encode straight from the
            # raw frame at the asked size; no decode of a full JPEG first.
            content = frame.encode(q, w) if hasattr(frame, "encode") else _reencode_jpeg(frame.jpeg, q, w)
            return Response(content=content, media_type="image/jpeg")
        time.sleep(0.05)
    raise HTTPException(
        status_code=503, detail=worker.status().get("error") or "no frame"
    )


@app.get("/cameras/{name}/stream.mjpg", dependencies=[Depends(require_view_access)])
def camera_stream(name: str, fps: float | None = None) -> StreamingResponse:
    """multipart/x-mixed-replace MJPEG stream — drop straight into an <img>."""
    worker = cameras.get(name)
    if worker is None:
        raise HTTPException(status_code=404, detail=f"no camera named {name!r}")

    boundary = "frame"

    def generate():
        for frame in worker.frames(max_fps=fps):
            yield (
                (
                    f"--{boundary}\r\n"
                    "Content-Type: image/jpeg\r\n"
                    f"Content-Length: {len(frame.jpeg)}\r\n\r\n"
                ).encode("ascii")
                + frame.jpeg
                + b"\r\n"
            )

    return StreamingResponse(
        generate(),
        media_type=f"multipart/x-mixed-replace; boundary={boundary}",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
        },
    )


_VIEW_PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>arm-pi live view</title>
<style>
 body{background:#111;color:#eee;font:14px/1.5 system-ui,sans-serif;margin:0;padding:16px}
 h1{font-size:16px;font-weight:600;margin:0 0 12px}
 #feed{max-width:100%;border:1px solid #333;border-radius:6px;background:#000}
 .bar{display:flex;gap:16px;align-items:center;margin:10px 0;flex-wrap:wrap}
 .pill{padding:2px 8px;border-radius:10px;background:#222;border:1px solid #333}
 .ok{color:#5dd; border-color:#155} .bad{color:#f77;border-color:#511}
 input{background:#1a1a1a;color:#eee;border:1px solid #444;border-radius:4px;padding:6px}
 button{background:#2a4;color:#000;border:0;border-radius:4px;padding:6px 12px;cursor:pointer;font-weight:600}
 #gate{display:none}
</style></head><body>
<h1>SO-ARM101 &mdash; live view</h1>
<div id="gate">
  <p>Enter the robot-arm API key to start the stream.</p>
  <input id="key" type="password" size="40" placeholder="ROBOT_ARM_API_KEY">
  <button onclick="auth()">Connect</button>
  <p id="err" class="bad"></p>
</div>
<div id="live" style="display:none">
  <div class="bar">
    <span class="pill" id="cam">camera: -</span>
    <span class="pill" id="ses">session: -</span>
    <span class="pill" id="age">frame age: -</span>
  </div>
  <img id="feed" alt="live feed">
</div>
<script>
function show(authed){
  document.getElementById('gate').style.display = authed ? 'none':'block';
  document.getElementById('live').style.display = authed ? 'block':'none';
}
async function auth(){
  const key = document.getElementById('key').value.trim();
  const r = await fetch('/cameras/auth',{method:'POST',headers:{'x-api-key':key}});
  if(r.ok){ document.getElementById('key').value=''; start(); }
  else { document.getElementById('err').textContent = 'Rejected ('+r.status+')'; }
}
function start(){
  show(true);
  // Cache-bust so a reconnect doesn't reuse a dead multipart response.
  document.getElementById('feed').src = '/cameras/external/stream.mjpg?t='+Date.now();
  poll();
}
async function poll(){
  try{
    const r = await fetch('/cameras');
    if(r.status===401){ show(false); return; }
    const cams = (await r.json()).cameras || [];
    const c = cams[0] || {};
    const el = document.getElementById('cam');
    el.textContent = 'camera: ' + (c.device || 'not found') + (c.error ? ' ('+c.error+')' : '');
    el.className = 'pill ' + (c.error || !c.device ? 'bad':'ok');
    const a = document.getElementById('age');
    a.textContent = 'frame age: ' + (c.last_frame_age_s==null?'-':c.last_frame_age_s+'s');
    a.className = 'pill ' + (c.stale ? 'bad':'ok');
    const s = await fetch('/sessions/active');
    if(s.ok){ const j = await s.json();
      document.getElementById('ses').textContent = 'session: ' + (j.active ? (j.active.kind+' '+j.active.run_id) : 'idle'); }
  }catch(e){}
  setTimeout(poll, 2000);
}
// A valid cookie from a previous visit means we can skip the key prompt.
fetch('/cameras').then(r => r.ok ? start() : show(false)).catch(()=>show(false));
</script></body></html>
"""


@app.get("/view", response_class=HTMLResponse)
def view_page() -> HTMLResponse:
    """Minimal browser viewer. The page itself holds no secret — it swaps
    the API key for the HttpOnly cookie that the stream endpoints accept."""
    return HTMLResponse(content=_VIEW_PAGE)

app.include_router(solenoid_gpio.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(recordings_admin.router, dependencies=[_fastapi.Depends(require_api_key)])
recordings_admin.bind_sessions(sessions)

app.include_router(camera_depth.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(camera_apriltags.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(pi_thermal.router, dependencies=[_fastapi.Depends(require_api_key)])

pi_move.bus_free = _require_bus_free
app.include_router(pi_move.router, dependencies=[_fastapi.Depends(require_api_key)])

pi_hold.bus_free = _require_bus_free
app.include_router(pi_hold.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(camera_controls.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(pi_conveyor.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(pi_fires.router, dependencies=[_fastapi.Depends(require_api_key)])

pi_servo_config.bus_free = _require_bus_free
app.include_router(pi_servo_config.router, dependencies=[_fastapi.Depends(require_api_key)])

pi_bims_changes.service_started(app)
pi_ot2_link.require_api_key = require_api_key
app.include_router(pi_ot2_link.router)

app.include_router(pi_barcode.router, dependencies=[_fastapi.Depends(require_api_key)])

app.include_router(pi_video.router, dependencies=[_fastapi.Depends(pi_video.guard(require_view_access))])
