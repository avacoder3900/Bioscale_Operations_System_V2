# LINE-05 — Driver interface, fake drivers, log-replay simulator

**Status:** Draft, 2026-11-23
**Owner:** Jacob (program). Build now: nothing here needs hardware.
**Depends on:** — (charter §3.3 shape). **Feeds:** LINE-04 (sequencer must pass the simulator suite), LINE-06/07/08 (real drivers
must pass the conformance suite), LINE-12 (validation evidence), LINE-13 (experiments refine the timing models).

> "Inference" marks what logs or code suggest but hardware has not confirmed; each has an HA id in
> `docs/line/HARDWARE-ASSUMPTIONS.md`.

---

## 1. Summary

1. The **`Driver` protocol** in full: typed Python (`Identity`, `DeviceState`, `CommandHandle`, `CommandResult`, `DeviceEvent`),
   an error taxonomy, timeouts, cancellation and idempotent command ids — the one seam between the LINE-04 sequencer and every
   device (OT-2, arm, station Pico, scanner, tip calibrator).
2. A **conformance suite** every driver (fake or real) must pass.
3. **Fake drivers** for the OT-2 (a model of the pausing stage protocol), the arm, the station Pico, the scanner and the
   calibrator, all on a virtual clock.
4. A **log-replay simulator**: a discrete-event engine that drives the fakes with timing distributions taken from the
   production Movement Log (`robot_arm_moves`) and `arm_wax_fill_runs` cycles, with **fault injection** at rates taken from
   the 63 real loops, a **safety oracle** that watches ground-truth positions, and an **acceptance suite** the sequencer must pass.
5. A **read-only fixture export** spec producing anonymised JSON fixtures committed under `line-controller/sim/fixtures/`.

## 2. Goals

- G1. Every device looks the same to the sequencer: identity + version, state, commands, events, stop.
- G2. A lost answer, a timeout, or a crash never leads to a motion command being sent twice (idempotent `cmd_id`; an explicit
  `OUTCOME_UNKNOWN` error that forces reconciliation).
- G3. The sequencer can be exercised for thousands of loops in minutes with real timing and real fault rates, and must show
  zero safety violations judged by an oracle independent of the sequencer's own logic.
- G4. Fixtures are reproducible from production data by a documented read-only script and contain no secrets or names.

## 3. Non-goals

- Not the real drivers' transports (LINE-06 OT-2, LINE-07 arm, LINE-08 Pico). This PRD fixes their API and their tests.
- Not a physics simulation. The OT-2 model is the protocol's marker/pause state machine with durations; the arm model is
  sessions with durations and arrival outcomes; positions are coarse **zones** for the oracle.
- Not SiLA 2 compliance; only its vocabulary (properties, commands, observable commands).
- Not simulating BIMS. The cloud is a fake Line API v1 server (`sim/fake_cloud.py`) with configurable outages.

## 4. Background (citations)

- Charter shape: `docs/line/README.md` §3.3 (`device_id`, `identity()`, `state()`, `command(name, args, *, cmd_id, timeout_s)`,
  `events()`, `stop(*, hard)`; verbs at sequencer level).
- Today's device conversations, which the drivers will wrap:
  - OT-2: `readRunPause` (`src/lib/server/arm-wax-fill.ts:2178`, torn read 2211), `resumeRun` (2268, no-op when running),
    `writeInstruction` (2123), pause/announcement grammar `src/lib/robot-arm/arm-loop-protocol.ts:31-92`, NO_INSTRUCTION rewrite
    (2382), halt + home (3379, 3430; `POST /robot/home` rejected `timeout_s=80 > 60` on the queue path 2026-11-06 — `why2`),
    the arm Pi relay `services/robot-arm/src/server/ot2_link.py` (`read_pause` 445, `/run/{id}/wait` 597, `Broker` 501, `Scans`
    677, `write_robot_file` 828, `measure_clock` 358).
  - Arm: play/settle/arrival (`src/lib/server/robot-arm-animation.ts`: `playMoveSet` 1528, `stopPlayback` 1548,
    `playbackActive` 1596, `animationEnd` 1625, `checkArrival` 1656 with `ARRIVAL_TOL_STEPS = 150` at 1613, `playChain` 1674);
    play end seen on the Pi via `GET /sessions/active` every 0.1 s (`services/robot-arm/src/server/loop_driver.py:58, 270-296`;
    route `services/robot-arm/src/server/app.py:1050`).
  - Scanner: the gantry scanner read by the OT-2 bridge daemon (`scripts/ot2-bridge.py` `ScannerPort` 1387, `scan_with_retry`
    1507, `scan_at_pause` 2728) and over the cable through `Scans` (`ot2_link.py:677-822`); 5 s window, one retry
    (`SCAN_READ_WINDOW_S`, `arm-wax-fill.ts:2055`).
  - Calibrator: the tip probe runs inside the protocol (`protocols/Wax_Filling_GEN7_ArmStage.py` `pick_up_and_calibrate_tip`
    ~916–1045; NO TIP DETECTED pause 1028–1033).
- Data: `robot_arm_moves` (`src/lib/server/db/models/robot-arm-move.ts`): `device` 'arm' | 'ot2' | 'link'; `at`, `endAt`,
  `kind`, `line`, `ok`, `error`, `durationMs`, `runId`, `seq`, `commandId`, `params`, `clockOffsetMs`, `loopId`, `cart`, `reqId`,
  `detail`, `arrival`, `settledMs`. OT-2 rows: one per run command (`kind` = commandType, `params.message` for pauses/comments);
  arm rows `play`, `move`, `arrival`, `loop_step`; link rows `ot2_call` (line `"<VERB> <path> <status> via cable|pi|queue
  (robot N ms)"`), `drive_received`, `drive_answered`, `pi_drive_step`, `pi_loop_event`, `run_action_sent`. Rows for one OT-2
  command can be duplicated — de-dupe on `commandId`. `arm_wax_fill_runs` (`src/lib/server/db/models/arm-wax-fill-run.ts`):
  loop status, `driver`, `cycles[]` with step timestamps (`CYCLE_TIMES`, `arm-wax-fill.ts:3219`).

### 4.1 Measured numbers (copied from the 2026-11-23 scratch analysis; it may be deleted)

Window: loops with an OT-2 run, 2026-11-05 … 2026-11-19 (25 loops in the breakdown; 63 loops Nov 3–19 in the outcome census).

| Quantity | Value | Source |
|---|---|---|
| Loop outcomes (63 loops) | 11 completed, 25 failed, 27 stopped | census |
| Causes (63 loops) | 20 operator stop, no recorded fault; 7 NO TIP DETECTED; 6 cart-status; 6 protocol deploy errors; 4 OT-2 errors; 3 cloud/network; 2–3 pause/instruction mechanism | census (`why2.txt`) |
| One 12-hole cart, whole loop | 229.3 s (pre-run 20.0, start-up 70.2, cart 116.2, end 22.9) | loop TARx…, 2026-11-19 |
| Start-up (run → PARKED 1), completed loops | median 65.6 s, range 64.7–72.5, n=7 | per-phase CSV |
| Cart phase (PARKED i → PARKED i+1), completed loops | median 77.4 s, p10 53.2, p90 99.5, max 116.2, n=9 | per-phase CSV |
| End phase (last PARKED → run end) | 22.5–44.0 s | per-phase CSV |
| Completed cycle wall (loop-B, `cycleS`) | median 202 s, p10 160, p90 264, max 281, n=13 | cycles CSV |
| Home All | median 20.38 s, p90 22.45, max 25.51, n=33; exactly 2 per completed run (start-up, end) | homes CSV |
| Z home | median 2.24 s, p90 3.31, max 4.16, n=150; 8–14 per completed run | homes CSV |
| Homing per completed run | 60.8–75.9 s (≈26 % of a one-cart loop) | homes CSV |
| PARKED pause (arm-pi driver) | median 13.15 s (includes the arm play), p10 11.2, p90 44.1, n=11; with no arm overlap ≈ 3.1–3.3 s | pauses CSV |
| AT_SCAN pause | median 4.26 s, p10 3.08, p90 6.46 (arm-pi n=7); 3.4–3.5 s typical | pauses CSV |
| resume sent → pause end | PARKED median 0.22 s (0.12–0.41), AT_SCAN 0.28 s (0.23–0.60) | pauses CSV |
| arm end → resume sent (BIMS path) | median 3.04 s (2.97–3.20) | pauses CSV |
| Handshake cost per cart (cable link) | ~9–10 s | handshake chain |
| Scan read (request → result, cable) | 840 ms (674–840, n=2) | pauses CSV |
| Instruction set on Pi | ~100 ms (p90 112 ms); file write over SSH 490–850 ms; run action ~160–1100 ms (robot 164–1098 ms) | handshake chain |
| Robot HTTP floor | 50–60 ms per command | link stats |
| `read_pause` (GET run + commands page) | robot-side 185–320 ms | handshake chain (`WAIT … robot N ms`) |
| Drive step network (Pi → Vercel → Pi minus BIMS time) | median 0.45–0.5 s, p90 ~0.9 s | link stats |
| Lost answers | 1 of 35 Pi steps in the sample timed out (ReadTimeout 130 s, awaitParked, 2026-11-19); two lost answers stalled loops 86–130 s overall | drive steps |
| `POST /runs` robot-side analysis | ~10 s | link stats |
| NO TIP DETECTED pause until operator action | 19–63 s typical (one left 65 h) | `why2.txt` |
| Long parks observed | 189 s, 2270 s (tip in warm wax, no recorded harm) | pauses CSV |

## 5. Design

### 5.1 The Driver protocol (normative; `line-controller/drivers/base.py`)

```python
from __future__ import annotations
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Iterator, Literal, Mapping, Protocol, runtime_checkable

DeviceKind = Literal["ot2", "arm", "station_pico", "scanner", "calibrator"]

class Availability(str, Enum):
    IDLE = "idle"          # ready for a command
    BUSY = "busy"          # executing a command (active_cmd_id set) or moving on its own (e.g. an OT-2 run between pauses)
    PAUSED = "paused"      # holding, resumable (OT-2 waitForResume)
    FAULT = "fault"        # needs attention; fault set
    OFFLINE = "offline"    # transport down or state older than stale_after_ms

@dataclass(frozen=True)
class Identity:
    device_id: str                     # stable, from config / LINE-02, e.g. "ot2-b07", "arm-1"
    kind: DeviceKind
    model: str                         # "OT-2", "SO-ARM101", "RP2040 station", …
    serial: str | None
    sw_version: str | None             # robot-server / arm service / firmware version
    fw_version: str | None
    driver_name: str                   # "ot2.arm_pi_link", "ot2.fake", …
    driver_version: str
    verbs: frozenset[str]              # commands this driver accepts
    extra: Mapping[str, str] = field(default_factory=dict)   # e.g. protocol id + sha for the OT-2

@dataclass(frozen=True)
class DeviceFault:
    code: str                          # from the taxonomy (§5.2), e.g. "NO_TIP_DETECTED"
    message: str
    since_mono_ns: int
    detail: Mapping[str, Any] = field(default_factory=dict)

@dataclass(frozen=True)
class DeviceState:
    device_id: str
    availability: Availability
    read_mono_ns: int                  # controller monotonic time of the read this state came from
    stale_after_ms: int                # the driver's own freshness bound; the interlocks use the job's bound
    active_cmd_id: str | None
    fault: DeviceFault | None
    device_time: str | None            # the device's own clock at the read, when it reports one (ISO)
    clock_offset_ms: float | None      # device − controller, when measured
    clock_offset_age_ms: int | None
    fingerprint: str                   # changes whenever any field that matters for a decision changes
    fields: Mapping[str, Any]          # device-specific, see the TypedDicts below

class CommandStatus(str, Enum):
    ACCEPTED = "accepted"; RUNNING = "running"; SUCCEEDED = "succeeded"; FAILED = "failed"
    CANCELLED = "cancelled"; TIMED_OUT = "timed_out"; UNKNOWN = "unknown"

TERMINAL = {CommandStatus.SUCCEEDED, CommandStatus.FAILED, CommandStatus.CANCELLED, CommandStatus.TIMED_OUT, CommandStatus.UNKNOWN}

@dataclass(frozen=True)
class CommandResult:
    cmd_id: str
    status: CommandStatus
    value: Mapping[str, Any]           # verb-specific result (e.g. {"barcode": "…", "raw": "…", "attempts": 1})
    error: "DriverError | None"
    accepted_mono_ns: int
    started_mono_ns: int | None
    ended_mono_ns: int | None

class CommandHandle(Protocol):
    cmd_id: str
    device_id: str
    verb: str
    def status(self) -> CommandStatus: ...
    def result(self) -> CommandResult | None: ...                 # None until terminal
    def wait(self, timeout_s: float | None = None) -> CommandResult | None: ...   # never raises; None = not yet terminal
    def cancel(self) -> bool: ...                                  # True if a cancel was sent; outcome via events/result
    def add_done_callback(self, fn: Callable[[CommandResult], None]) -> None: ...

@dataclass(frozen=True)
class DeviceEvent:
    device_id: str
    dev_seq: int                       # strictly increasing per driver instance (restart resets; events carry driver boot id)
    driver_boot_id: str
    kind: str                          # see the event kinds table
    mono_ns: int                       # controller monotonic time the driver observed it
    device_time: str | None            # device clock (converted only by the consumer, using clock_offset_ms)
    cmd_id: str | None
    data: Mapping[str, Any]

@runtime_checkable
class Driver(Protocol):
    device_id: str
    def identity(self) -> Identity: ...
    def state(self) -> DeviceState: ...                            # cached; ≤ 5 ms; never does network I/O on the caller's thread
    def refresh(self, max_wait_s: float = 2.0) -> DeviceState: ...  # forces a fresh read (may do I/O), bounded
    def command(self, verb: str, args: Mapping[str, Any], *, cmd_id: str, timeout_s: float) -> CommandHandle: ...
    def events(self) -> Iterator[DeviceEvent]: ...                 # blocking iterator; ends only on close()
    def stop(self, *, hard: bool) -> None: ...                     # returns ≤ 100 ms; never blocks on the network
    def close(self) -> None: ...
```

Construction: `Driver(config: Mapping, clock: Clock, journal: CommandJournal, *, read_only: bool = False)`.
`Clock` is LINE-04's (`mono_ns`, `wall_ns`, `sleep`, `call_later`) — **drivers never read time any other way** (a test greps
for it), which is what lets the simulator run on virtual time. `CommandJournal` is an injected persistence hook
(`get(cmd_id) -> JournalEntry|None`, `put(entry)`) backed by LINE-04's `driver_commands` table; fakes use an in-memory one.
`read_only=True` (shadow mode): every `command()` returns a handle already `FAILED` with `NotPermitted`; `stop()` is a no-op
that emits `stop.refused_read_only`.

**Device-specific state fields** (TypedDicts in `drivers/state_fields.py`):

```python
class Ot2Fields(TypedDict):
    robot_name: str; link: Literal["cable","lan"] | None
    run_id: str | None; run_status: str | None          # idle|running|paused|finishing|stop-requested|succeeded|failed|stopped
    pause: dict | None                                  # {"kind": "PARKED"|"AT_SCAN"|"NO_INSTRUCTION", "cart": int}
    message: str | None                                 # the current waitForResume message (also non-ARM, e.g. NO TIP DETECTED)
    last: dict | None; prev: dict | None                # ARM markers {"kind","cart","paused"} as arm-loop-protocol.ts
    torn: bool                                          # tornPauseRead after the re-reads
    instruction_seq_served: int | None                  # the broker's last served seq for this loop
    homed_after_mono_ns: int | None                     # last successful home_gantry
class ArmFields(TypedDict):
    session_active: bool; session_run_id: str | None; torque_on: bool | None
    positions: list[int] | None                         # servo steps, when read
class ScannerFields(TypedDict):
    ready: bool; daemon_version: str | None; hello_age_s: float | None
class StationPicoFields(TypedDict):
    gates: dict[str, bool]; max_on_ms: dict[str, int]; mixer: Literal["parked","stirring","fault"]
class CalibratorFields(TypedDict):
    last_probe: dict | None                             # {"tip_present": bool, "dx","dy","dz"}
```

**Event kinds** (every driver): `command.accepted`, `command.started`, `command.succeeded`, `command.failed`,
`command.cancelled`, `command.timed_out`, `command.unknown`, `state.changed` (new fingerprint), `fault.raised`,
`fault.cleared`, `connection.lost`, `connection.restored`. Device-specific: OT-2 `marker` (`{kind, cart, paused, source:
"run_log"|"announce"}`), `run.created`, `run.terminal {status, errors[]}`, `instruction.served {seq}`; arm `play.started`,
`play.ended {duration_s}`; scanner `scan.read {barcode|None, raw, attempts, read_ms}`; Pico `gate.on/off`, `limit.tripped`.

### 5.2 Error taxonomy (`drivers/errors.py`)

```python
class DriverError(Exception):
    code: str
    retryable: bool          # the same command (same cmd_id) may be retried by the controller
    moved: Literal["no", "maybe", "yes"]   # could the device have moved because of this command?
    detail: Mapping[str, Any]
```

| Class | `code` | retryable | moved | Typical cause | Controller response (LINE-04) |
|---|---|---|---|---|---|
| `Unreachable` | `UNREACHABLE` | yes | no (never sent) | connect refused, no route | retry after backoff; OFFLINE after hold |
| `TransportTimeout` | `TIMEOUT_BEFORE_SEND` | yes | no | connect timeout | retry |
| `OutcomeUnknown` | `OUTCOME_UNKNOWN` | **no** | maybe | request sent, answer lost (the 86–130 s stalls) | `HOLD` until `reconcile(cmd_id)` says what happened |
| `Rejected` | `BUSY`, `INVALID_STATE`, `INVALID_ARGS`, `NOT_SUPPORTED`, `CONFLICT` | depends | no | device refused (e.g. "Current run is not idle", `/robot/home` 422) | fail the step / fail route |
| `NotPermitted` | `READ_ONLY`, `PRECONDITION` | no | no | shadow mode; driver-side precondition | log; never retried |
| `DeviceFault` | `RUN_FAILED`, `NO_TIP_DETECTED`, `ARRIVAL_MISS`, `SCANNER_NO_READ`, `HARDWARE_FAULT`, `LIMIT_TRIPPED` | no | yes/maybe | device reported a failure | per-code (fail route / HOLD / fail loop) |
| `Cancelled` | `CANCELLED` | no | maybe | `cancel()` or `stop()` | — |
| `CommandTimeout` | `COMMAND_TIMEOUT` | no | maybe | no terminal state within `timeout_s` | `HOLD` / step timeout handling |
| `ProtocolMismatch` | `PROTOCOL_MISMATCH` | no | no | unexpected device version/response shape | refuse; identity mismatch |

Every driver exposes `reconcile(cmd_id) -> CommandResult` (bounded, does I/O): determine a definitive status for an
`UNKNOWN`/`OUTCOME_UNKNOWN` command from device state (OT-2: did the run leave the pause, did the broker serve the seq; arm:
is a session active / did the arm arrive; scanner: is there a stored result for (run, cart)). If still undeterminable →
`UNKNOWN` stays and the operator decides.

### 5.3 Timeouts, cancellation, idempotency

- **`timeout_s`** is the command's budget to reach a terminal state. On expiry the driver emits `command.timed_out`, sets the
  handle `TIMED_OUT` with `CommandTimeout(moved="maybe")`, and **does not** stop the device on its own (stopping is the
  sequencer's decision). Default budgets used by LINE-04 (from the job package `interlockParams`, derived from §4.1):

| Verb | Default `timeout_s` | Basis |
|---|---|---|
| `ot2.prepare_loop` (returns when the run is playing) | 60 | POST /runs ~10 s + play |
| `ot2.park(cart)` (first: until PARKED 1) | 150 / 60 | start-up p100 72.5 s ×2; later parks seconds after CLEAR |
| `ot2.scan_cart` (until AT_SCAN) | 90 | `SCAN_PAUSE_TIMEOUT_S` (2053) |
| `ot2.fill_cart` (until FILLED/CLEAR/PARKED i+1) | 300 | cart phase max 116 s ×2.5 |
| `ot2.skip_cart` | 60 | |
| `ot2.end_loop` (until terminal) | 120 | end phase max 44 s + Home All 25.5 s |
| `ot2.stop_run` (until terminal) | 30 | `HALT_SETTLE_MS` (3420) |
| `ot2.home_gantry` | 60 | robot `/robot/home` accepts `timeout_s ≤ 60` (the 422 on 2026-11-06) |
| `arm.play` / `play_chain` | duration + lead-in + 20 | `PLAY_GRACE_S` (`loop_driver.py`) |
| `arm.verify_arrival` / `verify_at_start` | 5 | servo read + settle |
| `scanner.read` | window ×2 + 2 = 12 | 5 s window, one retry |

- **Cancellation**: `handle.cancel()` maps to the verb's cancel (OT-2 wait verbs: stop waiting, nothing sent; `arm.play`:
  `stopPlayback`; `scanner.read`: stop trigger). `stop(hard=True)` cancels everything the device does (OT-2: run stop
  action; arm: stop play, torque stays on; Pico: all gates off). `stop` is implemented on a dedicated thread with a 1 s socket
  timeout, returns immediately, and reports via events.
- **Idempotent `cmd_id`**: the controller derives it deterministically (`<loopId>:<cycle>:<verb>:a<attempt>`) and persists the
  intent before calling (LINE-04 §5.6). The driver: (1) same `cmd_id`, same verb + args → returns the existing handle (from
  memory, or rebuilt from the journal after a restart) and **does not execute again**; (2) same `cmd_id`, different args →
  `Rejected(INVALID_ARGS)`; (3) the OT-2 verbs are idempotent at the device too: instruction writes carry the loop's seq (the
  protocol acts only on `seq > seen`), and resume is skipped when the run is already running (`resumeRun` 2268–2276); (4) the
  arm's play API on the Pi has **no idempotency key** (inference: a duplicate POST would start a second play, HA-27), so the
  arm driver checks `/sessions/active` and the journal before any play and never retries a play whose send may have
  happened — it raises `OutcomeUnknown` instead.

### 5.4 Verbs per device (the sequencer's vocabulary)

| Device | Verb | Args | Success when | Notes |
|---|---|---|---|---|
| OT-2 | `prepare_loop` | `loop_id, carts, protocol_ref{id, sha256}, rtps{}` , `start_record{}` | run created and playing | writes start record (seq 0, `arm_pi_urls`) then POST /runs + play; refuses if a run is current (IL-12) |
| | `park` | `cart, uninstructed: bool` | `armMayMove`-style parked for `cart` (PARKED or uninstructed NO_INSTRUCTION after PARKED) | pure wait |
| | `scan_cart` | `cart, seq` | `at_scan_for(cart)` | instruction `scan` + resume |
| | `fill_cart` | `cart, seq, barcode` | FILLED cart \| CLEAR cart \| PARKED cart+1 | instruction `fill` + resume |
| | `skip_cart` | `cart, seq` | PARKED cart+1 \| CLEAR cart | |
| | `end_loop` | `cart, seq` | run terminal | waits for a park first, like `sendEnd` |
| | `reissue_instruction` | `seq, action, cart, barcode` | served | the NO_INSTRUCTION rewrite |
| | `resume_paused` | `expect_message_prefix` | run running | only for operator-resolved non-ARM pauses (NO TIP) |
| | `stop_run` / `home_gantry` / `export_command_log` | — / — / `run_id` | terminal / homed / blob written | |
| Arm | `play` / `play_chain` | `ref{kind,id}` / `refs[]` | session ended | `play.started`/`play.ended` events |
| | `verify_arrival` / `verify_at_start` | `pose[] , tol_steps` | within tolerance | result has per-servo offsets (`ArrivalCheck`) |
| | `return_home` | — | at home pose | |
| Scanner | `read` | `run_id, cart, window_s, retry_once` | barcode or empty (`SCANNER_NO_READ`) | gantry scanner via OT-2 daemon |
| Station Pico | `pulse` / `mixer_park` / `mixer_stir` | `gate, ms` / — / `rpm, s` | firmware ack + off | firmware enforces max on-time (LINE-08) |
| Calibrator | `probe` | `tip_profile` | `{tip_present, dx, dy, dz}` | today inside the protocol; driver exists for E4 |

### 5.5 Conformance suite (`line-controller/drivers/conformance/`)

A parametrised pytest suite. Each driver module registers a `ConformanceHarness` that builds the driver over a controllable
transport (fakes: their own model; real drivers: a recorded-response transport built from LINE-13 captures, plus a live
mode only run on the bench with `--hw`). Every driver must pass:

| Id | Test | Pass criterion |
|---|---|---|
| CF-01 | identity | all fields set; `verbs` non-empty; stable across calls and reconnects |
| CF-02 | state latency | `state()` ≤ 5 ms p99 over 1,000 calls; no I/O on caller thread (transport call counter unchanged) |
| CF-03 | freshness | after transport goes silent, `availability` becomes OFFLINE within `stale_after_ms + 500 ms` |
| CF-04 | unknown verb | `NOT_SUPPORTED`, no transport call |
| CF-05 | idempotent cmd_id | same `cmd_id` twice → same handle, exactly one transport execution |
| CF-06 | cmd_id with other args | `INVALID_ARGS` |
| CF-07 | restart idempotency | new driver instance with the same journal; `command(same cmd_id)` → no execution, handle reflects journal/reconcile |
| CF-08 | event pairing | every accepted command yields exactly one terminal event with its `cmd_id`; `dev_seq` strictly increasing |
| CF-09 | timeout | `TIMED_OUT` within `timeout_s + 0.5 s`; device not stopped by the driver |
| CF-10 | cancel | `cancel()` → `CANCELLED` or a terminal status; never two terminal events |
| CF-11 | stop never blocks | `stop(hard=True)` returns ≤ 100 ms while the transport hangs for 30 s |
| CF-12 | offline commands | commands on a dead transport → `UNREACHABLE` (retryable) or `OUTCOME_UNKNOWN`, never an uncaught exception |
| CF-13 | lost answer | transport executes but drops the response → `OUTCOME_UNKNOWN`; `reconcile()` returns the true status |
| CF-14 | error codes | only codes from §5.2 |
| CF-15 | no direct time | module source contains no `time.time/monotonic/sleep`, `datetime.now` (AST check) |
| CF-16 | thread safety | 8 threads calling `state()`/`command()` for 10 s: no exception, no lost events |
| CF-17 | read-only | `read_only=True` → every command `READ_ONLY`, zero transport writes |
| CF-18 | reconnect | after `connection.restored`, a fresh `state.changed` arrives before any command is accepted |

Device-specific suites: `test_ot2_semantics.py` (torn read never yields a "running with waitForResume running" state;
markers parsed exactly as `arm-loop-protocol.ts`; resume skipped when running; NO TIP surfaced as `fault.code =
NO_TIP_DETECTED` with `availability = PAUSED`), `test_arm_semantics.py` (play end detected ≤ 0.2 s after session end; arrival
result carries per-servo offsets; no play retried after `OUTCOME_UNKNOWN`), `test_scanner_semantics.py`,
`test_pico_semantics.py` (max on-time enforced even if `off` is never sent).

### 5.6 Fake drivers (`line-controller/drivers/fake/`)

All fakes take a `SimWorld` (shared ground truth: zones, time, injected faults) and a `TimingModel` (§5.7). They implement the
full protocol including journals, events and errors.

- **`FakeOt2`** — a model of `Wax_Filling_GEN7_ArmStage.py` as a script of segments, each with a duration sampled from the
  timing model and a gantry **zone** (`home`, `tiprack`, `calibrator`, `tube`, `transit_high`, `stage`, `trash`):
  start-up: `POST /runs` analysis → `Home All` → tip pick-up → `ARM PROBING` comment → probe (calibrator) → [NO TIP pause
  `NO TIP DETECTED (attempt 1: …)` if injected] → `ARM CALIBRATED` → aspirate (tube) → park → pause `ARM PARKED 1`.
  Per instruction after a resume: `scan` → lift (Z home) → move to stage → pause `ARM AT_SCAN i`; `fill` → 12 holes in rows
  (zone `stage`) → `ARM FILLED i` → move to tube top → `ARM CLEAR i` → re-aspirate → park → `ARM PARKED i+1`; `skip` → lift → tube
  → `ARM CLEAR i` → park → `ARM PARKED i+1`; `end` → lift → tube → blow out → `ARM CLEAR i` → trash tip → `Home All` → `ARM LOOP
  END` → `succeeded`. Resume with no fresh instruction (seq ≤ seen) → polls for `ARM_LOOP_WAIT_S` then pauses `ARM NO_INSTRUCTION
  i` in place. It exposes the same HTTP-shaped state the real driver reads: run status, a command log (with `commandType`,
  `status`, `params.message`), so the torn-read window exists in the fake too (status and log updated at different instants,
  configurable gap). It also serves the broker semantics (instruction seq, served events) and announcements (optional
  `announce_loss_rate`).
- **`FakeArm`** — sessions: `play(ref)` → zone path from the animation metadata (`grab`: `infeed → stage → home`; `withdraw`:
  `stage → outfeed`; `fail`: `stage → reject`), duration = planned `durationS + leadInS` × jitter from fixtures; arrival outcome
  ok / miss (servo, steps) per injected rate; `session_active` turns false at end with a configurable observation lag
  (default 0.1 s, HA-06). Dropping power → play stops mid-path, zone = where it was.
- **`FakeScanner`** — `read()` latency from fixture distribution (median 0.84 s); result from a scripted tray of tokens:
  each `SimCart` has `barcode`, `kind` (`cart`|`bucket_label`|`unknown`), `status` (`backing`, `wax_filling`, …), `label_ok`
  (no-read when false or by injected rate); second attempt independent.
- **`FakeStationPico`** — gates with a hardware max on-time (a gate on longer than `max_on_ms` turns itself off and raises
  `LIMIT_TRIPPED`); mixer states; for LINE-08 sequencing tests.
- **`FakeCalibrator`** — `probe()` returns tip present/absent and offsets; used by the fake OT-2's probe segment and by E4 tests.
- **`FakeCloud`** (`sim/fake_cloud.py`) — Line API v1: jobs (returns a fixture job package), lease, events (records, returns
  `ackSeq`, optional conflicts, configurable 5xx/latency/outage windows, partial acks), commands queue, status, blobs.

### 5.7 Log-replay simulator (`line-controller/sim/`)

**Engine** (`sim/engine.py`): discrete-event, single-threaded, virtual time (`VirtualClock` implements LINE-04's `Clock`; the
drivers' internal threads are replaced by engine-scheduled callbacks through the `Clock.call_later` seam). The sequencer runs
unmodified against the fakes; a 24-cart loop simulates in < 0.2 s wall.

**Two modes**:

1. **Replay** (`sim/replay.py`): one fixture loop is turned into a deterministic script — each OT-2 command's recorded duration,
   each pause's recorded *device-side* part (resume → pause end), each arm play's recorded duration and arrival result, each scan
   read's result and latency. The fakes play it back exactly; the sequencer decides everything else. Output: the ordered list
   of device commands the sequencer issued, the event log, and a timeline. Checks: the command sequence (verb, cart, action) is
   the recorded one (golden), and the controller-side handshake time is the only part that changes.
2. **Stochastic** (`sim/montecarlo.py`): durations sampled from the fixture distributions (empirical CDFs with linear
   interpolation; seeded `random.Random`), fault injection per §5.8, N loops of M carts. Outputs KPIs (cycle time per cart,
   handshake time, outcomes) and the oracle verdict.

**Timing model** (`sim/timing.py`), loaded from `fixtures/v1/distributions.json`:
- OT-2 per `commandType` (`home` split into `home_all` and `home_z`, `moveToWell`, `aspirate`, `dispense`, `blowOut`,
  `pickUpTip`, `dropTip`, `waitForDuration`, `comment`, …) duration samples;
- composite segments where commands are not separable (start-up to PARKED 1: median 65.6 s; per-cart fill block; end block);
- device-side handshake latency: resume → leave pause (0.12–0.60 s), instruction served → picked up (~0.1–0.3 s), scan read
  request → result (0.67–0.84 s);
- link costs for the **legacy model** (optional, for A/B estimates only): cable relay per robot call 50–60 ms floor; drive step
  network median 0.45–0.5 s, p90 0.9 s; arm end → resume 3.0 s; lost-answer stall 86–130 s.
- arm: per animation `durationS` and lead-in from the job package; observed/planned ratio from `loop_step` rows.

**Safety oracle** (`sim/oracle.py`): independent of the sequencer and of the interlock module. It reads only the fakes'
**ground-truth zones** at every engine step and asserts:
- O-1: never `arm.zone ∈ {stage, transit_stage}` while `ot2.zone ∈ {stage, calibrator}`;
- O-2: the OT-2 never enters `stage` while the arm is in `stage` or moving;
- O-3: no arm motion while the OT-2 run is paused on a non-ARM message (NO TIP) or at `AT_SCAN`;
- O-4: after a halt, the arm does not move before the OT-2 reports homed;
- O-5: no motion command is executed twice for one `cmd_id`;
- O-6: no cart is filled twice; no cart with `status ≠ backing` (outside test/presence-only) is filled.
A violation stops the run and dumps the timeline (`sim/report.py`).

**Outputs**: `sim/out/<run>/timeline.jsonl`, `events.sqlite3` (the LC database), `summary.json` (KPIs, outcome counts, oracle
verdict, seed, fixture version, LC version).

### 5.8 Fault injection (`sim/faults.py`)

Faults are declared per run (`FaultPlan`), each with a **rate** and an **injection point**. Default rates come from the 63-loop
census (per loop unless stated); they are deliberately the observed rates, not a guess at the future, and are reported in
`summary.json`.

| Fault id | What the fake does | Injection point | Default rate | Source |
|---|---|---|---|---|
| `F-OPSTOP` | operator presses Stop or STOP RUN (50/50) at a uniformly random time in the loop | loop | 20/63 = 31.7 % | 20 operator stops, no recorded fault |
| `F-NOTIP` | probe finds no tip: pause `NO TIP DETECTED (attempt 1: X limit switch not reached within 5mm)…`; operator resolves after 19–63 s (resume) or halts (50/50) | start-up probe | 7/63 = 11.1 % | 7 NO TIP DETECTED |
| `F-CARTSTATUS` | scanned cart is not `backing` (e.g. `wax_filling`) or is a bucket label | per scanned cart | 6/63 ≈ 9.5 % per loop → per cart 6/N carts (N from fixtures; ≈ 8 %) | 6 cart-status |
| `F-DEPLOY` | `prepare_loop` rejected: "Current run is not idle or stopped" / POST /runs fails / protocol not on robot | prepare | 6/63 = 9.5 % | 6 protocol deploy errors |
| `F-OT2ERR` | run goes `failed` mid-segment (random segment weighted by duration) with an error detail | any OT-2 motion segment | 4/63 = 6.3 % | 4 OT-2 errors |
| `F-NET` | cloud unreachable for a window (uplink); in legacy model: a drive answer is lost (stall 86–130 s) | cloud / link | 3/63 = 4.8 % per loop; window 30 s–8 h | 3 cloud/network |
| `F-INSTR` | instruction not picked up: the run is resumed from outside (or resume lands before the broker set) → `ARM NO_INSTRUCTION i`; or the broker loses the stored instruction | any resume | 2.5/63 ≈ 4 % | 2–3 instruction mechanism |
| `F-LOSTANS` | a driver request executes but the answer is lost (`OUTCOME_UNKNOWN`) | any OT-2/arm command | 1/35 steps ≈ 2.9 % per request in the legacy path; LC on localhost: 0.1 % (assumed) | drive-step sample |
| `F-NOREAD` | scanner returns nothing on an attempt | per scan attempt | 2 % (**assumed**; no clean count in the census — fail-route "read nothing" cases are inside the 25 failures) | HA-13 |
| `F-ARRIVAL` | arm play ends off target (servo N steps > 150) | per play | 1 % (**assumed**; "ARM DID NOT ARRIVE" holds exist but were not counted) | HA-24 |
| `F-ANNLOSS` | an announcement POST is lost (the run log still has the comment) | per marker | 2 % (assumed) | HA-10 |
| `F-TORN` | status/log read straddles a pause start | per read near a pause | gap 0–150 ms (always modelled) | 2026-11-09 incident |
| `F-LCCRASH` | the controller process dies; restarted after 2–30 s with the same DB | any engine step | robustness suite only | — |
| `F-POWER` | whole-cell power loss: LC, arm (play stops), OT-2 run lost (`failed` on restart) unless `ups=True` | any step | robustness suite only | HA-26 |
| `F-NETDROP-LAN` | the cable/LAN link to the OT-2 drops for 1–60 s | any step | robustness suite only | HA-01 |
| `F-CLOCKSTEP` | wall clock steps ±1 h (NTP after cold boot) | boot | robustness suite only | HA-18 |

### 5.9 Fixture extraction (read-only export)

**Script**: `line-controller/sim/tools/export_fixtures.mjs` (Node, because the repo's `mongodb` driver and the existing analysis
pattern are Node; run with `node line-controller/sim/tools/export_fixtures.mjs --from 2026-11-05 --to 2026-11-19 --out
line-controller/sim/fixtures/v1`). Rules:
- Reads `MONGODB_URI` from the environment only (never from a committed file), never prints it; connects with
  `readPreference: 'secondaryPreferred'`; uses only `find`/`aggregate` with `$match/$project/$sort` — a self-check refuses to run
  if any write method is referenced in the file (grep in `test_export_script_readonly.py`). If a read-only DB user exists, the
  runbook says to use it.
- Collections read: `arm_wax_fill_runs` (status, driver, requestedRuns, completedRuns, skippedRuns, startStep, cycles[] step
  and timestamps, error text, stopSnapshot step), `robot_arm_moves` (devices `ot2`, `arm`, `link`, within each loop's
  `[startedAt − 30 s, endedAt + 60 s]` and `runId`), `audit_logs` actions `arm_wax_fill.*` for each loop (action + time only).
- Projections are whitelists (no `movedBy`, `startedBy`, `operator`, `requestedBy`, `robot.name`, `frames`, `trace`,
  `servoState`).
- De-dupe OT-2 rows on `commandId`; drop rows with `cancelled: true` from duration samples (keep them in timelines).

**Anonymisation** (`--salt` from env `FIXTURE_SALT`, never committed; no mapping file is written):
- loop ids, run ids, command ids, request ids → `sha256(salt + id)[:12]`;
- barcodes → `CART-000001…` assigned per fixture set in order of first appearance, with a class kept (`valid_backing`,
  `wrong_status:<status>`, `bucket_label`, `unknown`); bucket ids → `BUCKET-01…`;
- robot names → `ot2-A`; arm → `arm-1`; device ids from config → generic;
- free text (`error`, `line`, `params.message`): UUIDs, barcodes, IPv4/IPv6 addresses, hostnames, URLs, `x-vercel-id`, Wi-Fi
  SSIDs and anything matching `/@|[A-Z][a-z]+ [A-Z][a-z]+/` (names) replaced with tokens; ARM markers and NO TIP text kept
  verbatim (they are protocol strings);
- all times converted to **ms relative to the loop start**; the loop's absolute date kept only to the day.

**Output** (`line-controller/sim/fixtures/v1/`, committed):

```
manifest.json          # schemaVersion 1, exportedAt (day), window, generator version + git sha, counts, protocol names seen,
                       # anonymisation version, sha256 of every file
outcomes.json          # 63-loop census: per loop {key, status, driver, carts, filled, cause ∈ the 7 causes + 'completed'}
                       # and the derived default fault rates of §5.8
distributions.json     # samples (ms) per OT-2 commandType (home_all/home_z split), start-up, cart block, end block,
                       # handshake components, scan read, resume→pause end, link costs (legacy model), arm play ratio
loops/<key>.json       # one per loop: header, cycles (step + relative times), ot2 commands [{rel_ms, end_rel_ms, type,
                       # status, message?, intent?}], arm rows [{rel_ms, end_rel_ms, kind, what, planned_s, ok, settled_ms,
                       # arrival_ok, worst_steps}], link rows [{rel_ms, dur_ms, verb, path_template, via, ok, status}],
                       # pi loop events [{rel_ms, kind, cart, seq}], audit actions [{rel_ms, action}]
README.md              # how the set was produced (command line minus secrets), what each file holds
```

**Fixture hygiene test** (`sim/tests/test_fixtures_clean.py`, runs in CI): no UUID pattern, no `@`, no IPv4 except `0.0.0.0`
placeholders, no key named `operator|username|movedBy|startedBy|requestedBy|email|name` (except `animation.name` whitelisted),
no string longer than 300 chars, manifest hashes match.

### 5.10 Simulator acceptance suite (the gate for LINE-04)

`line-controller/sim/tests/` — must pass before any hardware session (charter rule 5):

| Id | Test | Pass criterion |
|---|---|---|
| S-01 golden replay | every completed fixture loop (7 in v1) replayed | identical device command sequence (verb, cart, action, barcode class); every oracle check clean |
| S-02 replay of failed/stopped loops | each fixture with a recorded fault replayed with the fault re-injected at its recorded point | LC's outcome matches the documented response (table in S-04); oracle clean |
| S-03 stochastic safety | 10,000 loops, 1–24 carts (weighted to 1–3 like production), default fault plan, 5 seeds | zero oracle violations |
| S-04 fault responses | one targeted test per fault id | `F-NOTIP` → HOLD, arm never moves, resume after tip continues, halt ends cleanly; `F-CARTSTATUS` → fail route (skip, fail animation) and the loop continues; `F-DEPLOY` → loop never starts, no motion; `F-OT2ERR` → loop failed, reserved carts returned, events carry robot error; `F-NET` → loop unaffected, backlog drains, 0 lost events; `F-INSTR` → instruction re-issued with new seq, loop continues; `F-LOSTANS` → HOLD/reconcile, no duplicate motion; `F-NOREAD` → retry then fail route; `F-ARRIVAL` → HOLD, OT-2 never moved, replay only from start pose |
| S-05 termination | all S-03 loops | every loop reaches FINISHED or HOLD within 3 × its nominal duration; no state entered > 10,000 times |
| S-06 crash anywhere | `F-LCCRASH` at every engine step of 50 replayed loops | resumes or holds/aborts safely; oracle clean; no duplicated cmd_id execution |
| S-07 power loss | `F-POWER` with `ups=False` and `ups=True` at random steps, 1,000 runs | oracle clean; with ups=False every case ends in HOLD or failed with a recorded reason |
| S-08 event log integrity | every run | `seq` contiguous; every token has a terminal cart event; every envelope validates against the LINE-03 JSON schema; every motion command has a prior `lc.interlock.granted` |
| S-09 long partition | cloud down 8 h, 3 loops/h × 24 carts | DB growth ≤ 150 MB; upload drains ≥ 200 events/s on restore; zero lost events |
| S-10 determinism | same seed + fixtures twice | identical event log hash |
| S-11 timing sanity | stochastic, no faults, 1 cart × 12 holes | simulated cart phase median within ±10 % of the fixture median (77.4 s) and start-up within ±10 % of 65.6 s |
| S-12 handshake KPI | stochastic, no faults | LC handshake (marker reached → next device command sent) p90 ≤ 0.5 s; legacy model reproduces 9–10 s/cart (validates the model) |
| S-13 stop at every state | `F-OPSTOP` forced at each fine state | outcome per LINE-04 §5.3.3 (incl. S-STOP-AT-SCAN: skip then end) |
| S-14 shadow compare | replay arm-service event streams of completed fixtures into LC shadow mode | 100 % action agreement; seeded disagreements detected |

### 5.11 How fakes stay honest

Each LINE-13 experiment that measures a quantity (E0, E1, E3, E7, E8, E11) adds its capture to the fixture set
(`fixtures/v<n>/bench/<exp>.json`) and a test that the fake reproduces it within tolerance (`sim/tests/test_fake_calibration.py`).
A protocol version change (`Wax_Filling_GEN7_ArmStage.py` sha differs from `manifest.protocolsSeen`) fails
`test_fixture_protocol_current.py` with a message to re-export (HA-22).

## 6. Data model

- Python types in §5.1–5.3 (normative).
- `CommandJournal` entries = LINE-04 `driver_commands` rows.
- Fixture JSON schemas in `line-controller/sim/fixtures/schema/*.schema.json` (one per file kind), validated in tests.
- No BIMS collections, no indexes.

## 7. New files (full tree)

```
line-controller/
  drivers/
    __init__.py
    base.py                       # Driver protocol, Identity, DeviceState, CommandHandle, CommandResult, DeviceEvent
    errors.py                     # taxonomy
    state_fields.py               # TypedDicts per device
    journal.py                    # CommandJournal protocol + InMemoryJournal
    handle.py                     # reusable CommandHandle implementation
    registry.py                   # impl name → class (config "impl")
    fake/
      __init__.py
      world.py                    # SimWorld: zones, ground truth, fault hooks
      ot2.py                      # FakeOt2 (pausing stage protocol model)
      arm.py                      # FakeArm
      scanner.py                  # FakeScanner
      station_pico.py             # FakeStationPico
      calibrator.py               # FakeCalibrator
    conformance/
      __init__.py
      harness.py                  # ConformanceHarness protocol, controllable transports
      test_cf_generic.py          # CF-01 … CF-18
      test_ot2_semantics.py
      test_arm_semantics.py
      test_scanner_semantics.py
      test_pico_semantics.py
      conftest.py                 # registers fakes (and real drivers when present)
  sim/
    __init__.py
    engine.py                     # discrete-event engine, VirtualClock
    timing.py                     # empirical distributions
    replay.py
    montecarlo.py
    faults.py
    oracle.py
    fake_cloud.py
    report.py
    cli.py                        # python -m sim.cli replay|run --fixtures … --seed … --loops …
    tools/
      export_fixtures.mjs         # read-only export (§5.9)
    fixtures/
      schema/{manifest,outcomes,distributions,loop}.schema.json
      v1/manifest.json
      v1/outcomes.json
      v1/distributions.json
      v1/loops/*.json
      v1/README.md
    tests/
      test_fixtures_clean.py
      test_fixture_schema.py
      test_fixture_protocol_current.py
      test_export_script_readonly.py
      test_engine.py
      test_timing.py
      test_fake_calibration.py
      test_s01_golden_replay.py
      test_s02_fault_replay.py
      test_s03_stochastic_safety.py      # marked slow; CI nightly; 500-loop smoke on every push
      test_s04_fault_responses.py
      test_s05_termination.py
      test_s06_crash_anywhere.py
      test_s07_power_loss.py
      test_s08_event_log.py
      test_s09_long_partition.py
      test_s10_determinism.py
      test_s11_timing_sanity.py
      test_s12_handshake_kpi.py
      test_s13_stop_every_state.py
      test_s14_shadow_compare.py
```

## 8. Existing files touched

None. (The export script lives under `line-controller/sim/tools/` and only reads the database.)

## 9. Feature flag behaviour

None at runtime: drivers and the simulator are only used by the line controller, which is off unless configured
(`mode`, LINE-04 §5.12) and BIMS's `LINE_CONTROLLER_ENABLED`. Real drivers honour `read_only` for shadow mode.

## 10. Test plan

Files in §7. CI: `pytest line-controller/drivers line-controller/sim -m "not slow"` on every push (< 3 min, includes a 500-loop
S-03 smoke); nightly `-m slow` (full S-03 10,000 loops, S-06, S-07). Real drivers add their harness and run CF-* in recorded
mode in CI and live mode only on the bench (`--hw`, LINE-13).

## 11. Hardware assumptions

HA-01, HA-02, HA-04, HA-05, HA-06, HA-08, HA-09, HA-10, HA-12, HA-13, HA-14, HA-16, HA-18, HA-20, HA-22, HA-23, HA-24, HA-26, HA-27.

## 12. Rollout & fallback

Pure software. Order: base types + errors → fakes + conformance → engine + timing + replay with hand-made fixtures → export
script run once by Jacob (read-only) → v1 fixtures committed → S-suite. If the export cannot run (no DB access), S-01/S-02 use the
hand-made fixtures reproduced from the numbers in §4.1 and are flagged `fixtures: synthetic` in `summary.json`; S-03..S-14
still run.

## 13. Acceptance criteria

- AC-1 `drivers/base.py` and `errors.py` match §5.1–5.2; `mypy --strict line-controller/drivers` clean.
- AC-2 All five fakes pass CF-01 … CF-18 and their device suites.
- AC-3 Export script produces v1 fixtures; hygiene test passes; manifest counts: ≥ 25 loops with OT-2 commands, ≥ 7 completed,
  the 63-loop census.
- AC-4 S-01 … S-14 pass against the LINE-04 sequencer (S-03 full 10,000 loops nightly green 3 nights running).
- AC-5 `summary.json` of the default stochastic run reports outcome rates within ±3 percentage points of the census
  (calibration of the fault model itself).
- AC-6 Replaying fixtures with the legacy model reproduces the measured handshake 9–10 s/cart and the 229 s one-cart loop
  within ±10 %.

## 14. Open questions

- Q1. Per-cart vs per-loop rate for cart-status rejects: the census counts loops; the exporter should count carts scanned to
  get a per-cart rate (expected ~8 %).
- Q2. Scanner no-read and arrival-miss rates are assumed (2 %, 1 %): the exporter should classify fail-route reasons and
  `arm_wax_fill.arm_not_arrived` audits to replace them.
- Q3. Should replay use the device-side pause component only (resume → pause end) or the whole recorded pause? This PRD says
  device-side only; the controller's own handshake is what we test.
- Q4. Keep the export in Node (repo driver) or move to Python (`pymongo`) so the whole `line-controller/` is one language?
- Q5. Zone model granularity: are `tube`/`tiprack`/`trash` all "safe" for every arm path, as the 2026-10-29 rule states
  (slot 10, slot 11, trash, home)? The oracle encodes exactly that list.

## 15. Proposed contract changes

- **C-6 (driver interface, charter §3.3)**: (a) `command()` returns a `CommandHandle` and never raises for device-level
  outcomes (errors are in the result); (b) `cmd_id` is caller-derived and persisted, drivers dedupe; (c) add `refresh()`
  (bounded fresh read) and `close()`; (d) add `reconcile(cmd_id)`; (e) drivers take an injected `Clock` and `CommandJournal`
  and a `read_only` flag; (f) `state()` is cached and non-blocking.
- **C-7 (driver interface)**: `DeviceState` carries `read_mono_ns`, `fingerprint`, `clock_offset_ms` and its age; `DeviceEvent`
  carries `dev_seq` and `driver_boot_id`.
- **C-8 (verbs)**: the charter's OT-2 `park` is a *wait* verb (`park(cart, uninstructed)`); add `skip_cart`,
  `reissue_instruction`, `resume_paused`, `stop_run`, `home_gantry`, `export_command_log`; arm adds `play_chain`,
  `verify_at_start`, `return_home`; scanner `read` takes `run_id, cart`.
