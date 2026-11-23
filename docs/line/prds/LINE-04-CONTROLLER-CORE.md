# LINE-04 — Line controller core: sequencer, interlocks, SQLite event log, uploader

**Status:** Draft, 2026-11-23
**Owner:** Jacob (program). Coding agents build this; nothing here runs against hardware before the LINE-05 simulator suite passes.
**Depends on:** LINE-03 (Line API v1 contract, event catalog, applier), LINE-05 (driver interface, fakes, simulator).
**Feeds:** LINE-06 (OT-2 driver), LINE-07 (arm driver), LINE-09 (operator page), LINE-10 (lease-aware BIMS pages), LINE-12 (validation), LINE-13 (experiments).

> Conventions. "Inference" marks a statement the code or logs suggest but nobody has confirmed on hardware; each has an HA id
> in `docs/line/HARDWARE-ASSUMPTIONS.md`. Names from the charter (`docs/line/README.md` §3) are used exactly: event envelope,
> Line API v1, `Driver`, job package, `LINE_CONTROLLER_ENABLED`, `ArmWaxFillRun.driver = 'line-controller'`.

---

## 1. Summary

A Python 3.11 service, `line-controller` (LC), that runs on the lab LAN (first on the arm Pi, later on a small UPS-backed Linux
box) and drives the robot-arm wax cell **locally**. It replaces the per-step HTTPS round trips to Vercel
(`src/lib/server/arm-wax-fill.ts`, ~3.5k lines, driven by the browser or by `services/robot-arm/src/server/loop_driver.py`)
with:

1. a **sequencer** written as an explicit, table-driven state machine in which carts are tokens, derived one-to-one from
   today's loop (`startLoop` … `loopFinish`, the fail route, stop/halt/reset, NO_INSTRUCTION rewrite, arrival checks,
   chained grab, the FILLED-withdraw amendment);
2. an **interlocks** module: the collision rule and its amendments written once as declarative, unit-tested rules
   (a port of `src/lib/robot-arm/arm-loop-protocol.ts` plus the gates in `arm-wax-fill.ts`);
3. **cart validation** against the job package allow-list (a port of `cartScanProblem`);
4. a **SQLite event log** (WAL) that is the durable record of everything the line did, plus the state needed to resume;
5. an **uploader** that ships events to BIMS over Line API v1 with batching, backoff, `ackSeq` and conflict handling;
6. **crash recovery**, **clocks** (monotonic + wall + offsets), a **local HTTP API** (for the LINE-09 operator page and for
   commands polled from BIMS), and a **cut-over plan** (shadow → one loop → default).

Only jobs come down and events go up; no step of a fill crosses the internet.

## 2. Goals

- G1. Run a complete arm wax loop (1–24 carts) with the uplink down, from the moment the job package is leased to the moment
  the last event is acknowledged — with identical interlock behaviour to today's Vercel path.
- G2. One implementation of every gate the arm and the OT-2 must respect, each a named rule with tests and a requirement id
  for LINE-12.
- G3. Every state change is an event in SQLite **before** the side effect it authorises is sent to a device (write-ahead), so
  a restart at any point either resumes or aborts safely, never re-moves blindly.
- G4. The structure admits more stations and buffers (cart-drop unit, bead station, second OT-2) as new token routes and
  drivers, without rewriting the wax-cell machine.
- G5. Prove the sequencer against the LINE-05 log-replay simulator (real timing, real fault rates) before any bench session.
- G6. Shadow mode that runs beside today's path on real loops and logs every disagreement, so cut-over is evidence-based.

## 3. Non-goals

- Not faster cycles as a goal (charter §1: ~6–8 s/cart of ~140–229 s). Speed is a side effect we measure, not optimise for.
- Not a new OT-2 protocol. LINE-06 wraps today's pausing stage protocol (`protocols/Wax_Filling_GEN7_ArmStage.py`) as is.
- Not the operator page UI (LINE-09), the BIMS-side applier (LINE-03), device identity/auth (LINE-02), or deploys (LINE-11).
  This PRD defines the APIs they consume.
- Not encoding cartridge geometry. Hole maps, poses, stage location, RTP values come from the job package (charter rule 7).
- Not removing today's `browser` / `arm-pi` drivers. They stay the default and the fallback.
- Not SiLA 2 compliance.

## 4. Background (what exists, with citations)

### 4.1 The loop today (ARM-WAX-LOOP-B)

`src/lib/server/arm-wax-fill.ts` is the whole loop. One OT-2 run per loop, one tip per loop, tip parked in the wax tube between
carts (header comment, lines 30–61; `docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md`). Each exported step is called by the
Run tab or by the arm Pi's driver through `POST /api/robot-arm/wax-fill/drive` (`src/lib/server/arm-loop-drive.ts:1-60`).

| Step function | Line | What it does | Gate it checks |
|---|---|---|---|
| `startLoop` | 1780 | validates 1–24 runs and `startAt ∈ START_STEPS` (210), checks `cartScanProblem` for a typed barcode, `readiness()`, creates `ArmWaxFillRun`, writes the **start record** (seq 0) via `writeInstruction`, creates one `WaxFillingRun`, `assertFormWithinSchema` (2896), `startRunQueue` (POST /runs + play) | readiness, robot conflict |
| `cycleAwaitParked` | 2479 | waits for PARKED *i* (grab: `grabWant(i)`; else `{parked:i}`, `uninstructed: !scanSeq`) | `awaitPause` |
| `cycleGrab` | 2495 | refuses after stop; `assertArmMayMove(grabWant(i))`; `assertReadyToReplay`; plays the grab animation | collision rule, replay rule |
| `cycleGrabDone` | 2510 | `assertArrived` (1947) against the animation's last pose; step → scan | arrival |
| `cycleScanStart` | 2523 | once per cycle (`scanSeq`): `assertArmMayMove({parked:i}, uninstructed)`; `writeInstruction('scan')`; resume; scan via arm Pi (cable) or queue `scan_at_pause` | arm not moving (parked) |
| `cycleScanRead` | 2571 | waits AT_SCAN *i*, reads the scanner (5 s window, one retry — `SCAN_READ_WINDOW_S` 2055); empty read or `cartScanProblem` → fail route; else step → decide | `atScanFor` |
| `cartScanProblem` | 2675 | barcode unknown / bucket label / status ≠ `backing`; test mode synthesises | — |
| `cycleDecide` | 2693 | presence-only: touch nothing; else `attachCart` (2835: consume from bucket, status `wax_filling`); bucket refusal → fail route; `writeInstruction('fill')`; resume; step → fill | — |
| `cycleFillWait` | 2732 | waits FILLED *i* \| CLEAR *i* \| PARKED *i+1*; step → withdraw | `awaitPause` |
| `enterFailRoute` | 2749 | step → fail with `failedStep ∈ FAIL_ROUTE_STEPS` (200: scan, decide) | — |
| `cycleFailPrepare` | 2761 | `writeInstruction('skip')` once (`skipSeq`), resume, wait PARKED *i+1* \| CLEAR *i* | — |
| `cycleFail` | 2778 | requires `skipSeq`; `assertArmMayMove(afterCartWant(i))`; plays fail animation | collision rule |
| `cycleFailDone` | 2800 | arrival; cycle → skipped; last cart or stop → status completed/stopped + `sendEnd`; else push cycle *i+1* at grab | arrival |
| `cycleWithdraw` | 2975 | last cart (or stop): wait PARKED *i+1*, `sendEnd` (end goes **before** the last withdraw); else `assertArmMayMove(withdrawWant(i))`; replay rule; plays withdraw, or withdraw+grab as one chain when `settings.chainGrab` and not after a miss | collision rule incl. FILLED amendment |
| `cycleSkipAhead` | 3027 | start-at-withdraw: skip protocol cart 1, wait PARKED 2 \| CLEAR 1 | — |
| `cycleWithdrawDone` | 3046 | arrival (chain checks the grab's end pose); counts completed; last or (stop and not chained) → end; chained → next cycle starts at **scan** | arrival |
| `loopFinish` | 3093 | after `end`: wait terminal; NO_INSTRUCTION → re-send `end`; `recordRunFinishedQueue`; cancel on non-success; sync Movement Log; `afterLoopEnded` (3202: save fill profile, prune robot store) | — |
| `stopLoop` | 3152 | at withdraw: let fill + withdraw finish; at grab/scan/decide/fail: stop arm play (not at scan/decide), cycle → stopped, `sendEnd` | — |
| `resetLoop` | 3263 | force: stop arm play, mark stopped with `stopSnapshot` (3231) | — |
| `haltLoop` (STOP RUN) | 3379 | stop arm play; cancel the wax run (stops robot run); snapshot; loop stopped | — |
| `haltHomeGantry` | 3430 | wait up to `HALT_SETTLE_MS` 30 s (3420) for the run to be terminal; close maintenance run; `POST /robot/home`; only then may the arm return home | OT-2 home before arm |
| `failLoop` | 3523 | loop failed with reason; `recordRunAtFail` (3546) | — |
| `runEndedMidLoop` | 2409 | robot run terminal mid-cycle → record end, cancel wax run, fail loop | — |

Shared helpers: `writeInstruction` (2123; seq 0 for start else seq+1; stored as `pendingInstruction`; via arm Pi broker +
file mirror over SSH, queue fallback), `readRunPause` (2178; GET run then commands tail; torn-read re-read ×3 at 150 ms,
2211), `assertArmMayMove` (2250), `resumeRun` (2268; no-op when already running), `grabWant/afterCartWant/withdrawWant`
(2295/2300/2309), `awaitPause` (2344; NO_INSTRUCTION rewrite at 2382; 750 ms poll / 85 s budget, 2324–2326),
`sendEnd` (2446), `OT2_RUN_TERMINAL` = succeeded|failed|stopped (3290).

### 4.2 The handshake vocabulary

`src/lib/robot-arm/arm-loop-protocol.ts` (161 lines, pure, with `arm-loop-protocol.test.ts`):
- Instruction `{seq, loop, cart, action ∈ start|scan|fill|skip|end, barcode}` at `/data/arm_loop.json` (line 14–29).
- Pauses (waitForResume): `ARM PARKED i`, `ARM AT_SCAN i`, `ARM NO_INSTRUCTION i` (31–45).
- Announcements (comments): `ARM PROBING`, `ARM CALIBRATED`, `ARM CLEAR i`, `ARM FILLED i` (62–92). A marker is the **last**
  ARM pause/announcement in the run log; a later one retires it.
- `armMayMove(status, last, want, ctx)` (121–133), `tornPauseRead` (142–144), `atScanFor` (147–151).

The protocol side (`protocols/Wax_Filling_GEN7_ArmStage.py`): the instruction client long-polls the Pi then the file
(170–260); `ARM CLEAR i` is emitted only once the move to the tube top has completed (`park_for`, ~1420–1446; `finish`,
~1448–1462); `ARM CALIBRATED` only after a successful probe; a missing tip pauses at `NO TIP DETECTED (attempt n: …)` (1028–1033).

### 4.3 What runs on the arm Pi today

- `services/robot-arm/src/server/loop_driver.py` (404 lines): a thread that calls BIMS step-by-step (same sequence as the Run
  tab), sees play ends locally via `GET /sessions/active` every 0.1 s (`PLAY_POLL_S`, line 58; limit = duration + lead-in +
  20 s grace), retries waits up to 3× on 0/502/503/504 (55, 217), request ids `x-drive-req`, generation counter for take-over.
- `services/robot-arm/src/server/ot2_link.py` (985 lines): `Link` (cable eth1 ↔ OT-2 169.254/16, LAN fallback, probe every 15 s
  up / 3 s down, `measure_clock` every 60 s = robot − midpoint, best of 3, line 358); `read_pause` (445, same read as
  `readRunPause`, plus fingerprint); `/ot2/run/{id}/wait` long-poll (597; 150 ms poll, ≤ 25 s); `Broker` (501; instruction
  for the protocol's long-poll, persisted to `~/.bims-arm/arm_loop_instruction.json`); `/ot2/loop/announce`; `Scans` (677;
  scan requests for the OT-2 bridge daemon ≥ 1.7.0, raised on AT_SCAN); `write_robot_file` (828; SSH over the cable);
  `Streamer` (873; pushes ended OT-2 commands to BIMS ~1 s behind).
- JSONL outboxes: `bims_changes.py` (`~/.bims-arm/changes-pending.jsonl`, append-first then flush, lines 54, 154–236) and
  `barcode.py` (`chute-scans-pending.jsonl`, 251–360).
- `scripts/ot2-bridge.py` (on the OT-2's Pi): `RetryQueue` (337–452; `retry.jsonl`, replays after the next heartbeat,
  **drops** after 5 attempts or past 300 queued, lines 255–256).

### 4.4 Measured facts that shape the design (2026-11-23 review; numbers copied from the scratch analysis)

- 63 loops Nov 3–19: 11 completed, 25 failed, 27 stopped. Causes: 20 operator stops with no recorded fault, 7 NO TIP
  DETECTED, 6 cart-status, 6 protocol deploy errors, 4 OT-2 errors, 3 cloud/network, 2–3 instruction mechanism.
- One 12-hole cart loop 229 s (TARx…, 2026-11-19: pre-run 20 s, start-up 70 s, cart 116 s, end 23 s).
- Start-up (run created → PARKED 1) in completed loops: median 65.6 s (64.7–72.5, n=7).
- Handshakes ~9–10 s/cart on the cable link; PARKED pause median 3.1–3.3 s when the arm is not the bottleneck, AT_SCAN
  median 3.4–3.5 s; of which resume-sent → pause-end 0.22 s (PARKED) / 0.28 s (AT_SCAN) and arm-end → resume-sent ~3.0 s:
  the cost is in the BIMS round trips, not the robot.
- Drive-step network 0.45–0.5 s median, p90 ~0.9 s; one wait answer lost (ReadTimeout at 130 s, 2026-11-19); two lost answers
  stalled loops 86–130 s.
- Robot HTTP floor 50–60 ms/command; `read_pause` = 2–3 robot calls (~150–320 ms robot-side).
- `POST /runs` ~10 s robot-side analysis. Home All ~20.4 s median (p90 22.5) ×2 per run; Z homes 2.24 s median, 8–14 per run.
- Movement Log rows for one OT-2 command can be duplicated (de-dupe on `commandId`).

## 5. Design

### 5.1 Process layout

```
/opt/line-controller/            # installed by LINE-11 from a versioned build (never a git checkout)
  venv/                          # Python 3.11 venv; deps pinned in requirements.lock
  app/                           # the line-controller/ package tree from this repo, at a tagged version
/etc/line-controller/
  line-controller.toml           # config (0640 root:lc); secrets in a separate file
  secrets.env                    # LC_DEVICE_TOKEN (LINE-02), ROBOT_ARM_API_KEY for localhost arm service; 0600
/var/lib/line-controller/
  lc.sqlite3 (+ -wal, -shm)      # the event log and state (§5.6)
  blobs/<jobId>/<name>           # OT-2 command logs, fill profiles awaiting upload
  run/clean-shutdown             # marker written on clean stop, removed on start
/var/log/line-controller/        # not used: logs go to journald (structured JSON)
```

**systemd unit** `line-controller/deploy/line-controller.service`:

```ini
[Unit]
Description=BIMS line controller (%i)
After=network-online.target robot-arm.service time-sync.target
Wants=network-online.target
# The arm service is a peer, not a hard dependency: LC must start (and report OFFLINE devices) when it is down.

[Service]
Type=notify                     # sd_notify READY=1 after DB open + recovery reconcile finished
User=lc
Group=lc
EnvironmentFile=/etc/line-controller/secrets.env
ExecStart=/opt/line-controller/venv/bin/python -m lc --config /etc/line-controller/line-controller.toml
Restart=always
RestartSec=2
WatchdogSec=10                  # main loop pings sd_notify WATCHDOG=1 every 2 s; a wedged sequencer is restarted
TimeoutStopSec=15               # SIGTERM → stop accepting commands, finish the current DB txn, write clean-shutdown
KillMode=mixed
Nice=-5
LimitNOFILE=4096
StateDirectory=line-controller
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/line-controller
[Install]
WantedBy=multi-user.target
```

A restart by systemd is a crash for recovery purposes unless `run/clean-shutdown` exists (§5.9). The watchdog must never be
pinged from a thread other than the sequencer's main loop (a hung sequencer with a live HTTP thread must die).

**Threads** (one process, no multiprocessing):

| Thread | Owns | Talks to |
|---|---|---|
| `sequencer` (main) | the state machine, interlock evaluation, SQLite writes for state + events | internal queue `inbox` |
| one per driver (`drv-ot2`, `drv-arm`, `drv-scanner`, …) | the driver's I/O, pushes `DeviceEvent`s into `inbox` | device |
| `uploader` | reads events after `acked_seq`, POST /events, blobs | BIMS |
| `cloud-poll` | GET /commands every 1–2 s, lease renew every 30 s | BIMS → `inbox` |
| `api` (uvicorn, 1 worker) | local HTTP API; reads a state snapshot; writes commands into `inbox` | LINE-09 page |
| `housekeeping` | retention, WAL checkpoint, disk alarm, clock checks (every 60 s) | SQLite (own connection) |

All mutations of sequencer state happen on the `sequencer` thread; every other thread only enqueues messages. SQLite is
opened once per thread (`check_same_thread=True`), WAL mode allows concurrent readers.

**Config** (`line-controller.toml`, schema in `lc/config.py`, validated at start; unknown keys are an error):

```toml
line_id = "line-arm-wax-1"
mode = "off"              # off | shadow | drive   (§5.12)
cloud_base_url = "https://…"      # BIMS; Line API v1 root = {cloud_base_url}/api/line/v1
[api]
bind = "0.0.0.0"
port = 8700
[storage]
path = "/var/lib/line-controller/lc.sqlite3"
retention_days_acked = 30
disk_warn_pct = 15
disk_refuse_job_pct = 5
disk_critical_pct = 2
[uploader]
batch_max_events = 200
batch_max_bytes = 262144
linger_ms = 250
backoff_initial_s = 1
backoff_max_s = 60
[cloud_poll]
commands_interval_s = 1.5
lease_renew_interval_s = 30
[drivers.ot2]                     # LINE-06 owns the keys under each driver table
impl = "arm_pi_link"              # or "fake"
arm_service_url = "http://127.0.0.1:8000"
robot_id = "…"
[drivers.arm]
impl = "arm_pi"
arm_service_url = "http://127.0.0.1:8000"
[drivers.scanner]
impl = "ot2_gantry_via_arm_pi"    # the gantry scanner read by the OT-2 bridge daemon over the cable
[clock]
max_wall_jump_ms = 1000
ot2_offset_max_age_s = 120
[logging]
level = "INFO"
json = true
```

Interlock parameters (staleness, timeouts, chain margin) are **not** in the TOML: they come from the job package
(`interlockParams`, §5.3.4) so they are versioned with the job and visible in BIMS.

**Logging.** `structlog`-style JSON lines to stdout → journald (`SyslogIdentifier=line-controller`). Fields: `ts`, `mono_ms`,
`level`, `logger`, `event`, `loop_id`, `cycle`, `state`, `cmd_id`, `seq`. Logs are diagnostics; **the SQLite event log is the
record** — anything a quality reviewer needs is an event, never only a log line. journald is capped by the OS
(`SystemMaxUse=200M`, set by LINE-11).

### 5.2 Line model: stations, buffers, tokens

The sequencer is built from three concepts so the wax cell is one instance of a general pattern (G4):

- **Token** — one cart (`CartToken{token_id, cycle_index, barcode|None, route, position, state, history}`). Created when a
  cycle starts (before the cart is identified: the grab picks up an anonymous cart; it becomes identified at the scan).
- **Station** — a place a token is worked on, with its own state machine (`StationMachine`) and the drivers it commands. The
  wax cell has one station, `wax_stage` (arm stage + OT-2), whose machine is §5.3.
- **Buffer** — a place tokens wait (`Buffer{capacity, tokens}`). The wax cell has two implicit ones: `infeed` (wherever the
  arm grabs: today an operator-loaded position; later the cart-drop unit) and `outfeed` (wherever the withdraw drops).
  They are modelled with `capacity=None` and no driver so the machine is the same when real buffers arrive.

`LineModel` (in `lc/sequencer/line_model.py`) is declared from the job package (`line.stations[]`, `line.buffers[]`, `routes[]`).
For this PRD only the route `infeed → wax_stage → outfeed` with one token on the stage at a time is implemented and tested;
the class boundaries exist so LINE-08 (bead station) adds a `StationMachine` subclass and a route, not a rewrite. A loop
(today's `ArmWaxFillRun`) is the **run of one station over N tokens** plus the once-per-loop OT-2 run around them.

### 5.3 The wax-stage state machine

#### 5.3.1 Loop states (`LoopState`)

| State | Meaning | Entered from | Today's code |
|---|---|---|---|
| `IDLE` | no job | boot, `FINISHED` after upload | — |
| `JOB_READY` | job package leased, verified (`packageHash`), allow-list loaded; loop parameters fixed | `IDLE` on `job.leased` | `startLoop` 1780–1810 (validation) |
| `PREPARING` | start record written, OT-2 run being created and played (`ot2.prepare_loop`) | `JOB_READY` on operator Start | `startLoop` 1838–1905 |
| `RUNNING` | the cycle machine (§5.3.2) owns the tokens | `PREPARING` when the run is playing | — |
| `ENDING` | `end` sent; waiting for the run to be terminal; the last withdraw may still be playing | `RUNNING` (last cart, stop) | `sendEnd` 2446, `loopFinish` 3093 |
| `HOLD` | a step failed in a way an operator must resolve; **no device motion is commanded** | arrival miss, NO TIP pause, NO_INSTRUCTION without pending instruction, outcome-unknown command | arrival-miss path in `loop_driver.py` (`arrival_miss` → drive ends, loop not failed) |
| `HALTING` | STOP RUN: arm stopped, OT-2 run stopped, waiting for terminal + gantry home | any | `haltLoop` 3379, `haltHomeGantry` 3430 |
| `FINISHED(completed\|stopped\|failed)` | terminal; events still uploading | `ENDING`, `HALTING`, failure | `cycleWithdrawDone`/`cycleFailDone`, `failLoop` |

#### 5.3.2 Cycle states (`CycleState`) — one per token

Grouped by today's `cycle.step` value (the BIMS mirror shows the coarse step; LC keeps the fine state):

| Fine state | `cycle.step` | Entry action (device command, after interlock grant) | Exit event → next |
|---|---|---|---|
| `GRAB_GATE` | grab | none (wait) | gate `IL-GRAB(i)` true → `GRAB_PLAYING`; run terminal → loop `FAILED` |
| `GRAB_PLAYING` | grab | `arm.play(grab)` (cmd `…:grab:a<n>`) | play ended → `GRAB_ARRIVAL` |
| `GRAB_ARRIVAL` | grab | `arm.verify_arrival(grab.end)` | ok → `SCAN_GATE`; miss → loop `HOLD(arrival, replay_from=GRAB_PLAYING)` |
| `SCAN_GATE` | scan | none | `isParkedFor(i)` (or uninstructed NO_INSTRUCTION after PARKED i) → `SCAN_SENT` |
| `SCAN_SENT` | scan | `ot2.scan_cart(i)` = instruction `scan` (seq+1) + resume | AT_SCAN i (`atScanFor`) → `SCAN_READING`; timeout 90 s (`SCAN_PAUSE_TIMEOUT_S`) → fail route |
| `SCAN_READING` | scan | `scanner.read(window=5 s, retry_once)` | barcode → `VALIDATING`; empty/no-read → `FAIL_SKIP` (failedStep scan) |
| `VALIDATING` | scan | `allow_list.check(barcode)` (§5.5), local only | ok → `DECIDE`; problem → `FAIL_SKIP` (failedStep scan, reason) |
| `DECIDE` | decide | reserve cart in `allow_list` (local), event `cart.accepted`; `ot2.fill_cart(i, barcode)` = instruction `fill` + resume | instruction consumed / run running → `FILLING` |
| `FILLING` | fill | none (wait) | FILLED i \| CLEAR i \| PARKED i+1 → `WITHDRAW_GATE`; run terminal → loop `FAILED` (runEndedMidLoop) |
| `WITHDRAW_GATE` | withdraw | last token or stop: first `END_SEND` sub-step (wait PARKED i+1, `ot2.end_loop`) | gate `IL-WITHDRAW(i)` true → `WITHDRAW_PLAYING` |
| `WITHDRAW_PLAYING` | withdraw | `arm.play(withdraw)` or `arm.play(chain[withdraw, grab])` (§5.3.5) | play ended → `WITHDRAW_ARRIVAL` |
| `WITHDRAW_ARRIVAL` | withdraw | `arm.verify_arrival(withdraw.end \| grab.end)` | ok → `DONE`; miss → `HOLD(arrival, replay_from=WITHDRAW_PLAYING, chain=False)` |
| `FAIL_SKIP` | fail | `ot2.skip_cart(i)` = instruction `skip` + resume (once, `skipSeq`) | PARKED i+1 \| CLEAR i → `FAIL_PLAYING` (after gate `IL-FAIL(i)`) |
| `FAIL_PLAYING` | fail | `arm.play(fail)` | ended → `FAIL_ARRIVAL` |
| `FAIL_ARRIVAL` | fail | `arm.verify_arrival(fail.end)` | ok → `SKIPPED`; miss → `HOLD` |
| `SKIP_AHEAD` | withdraw | start-at-withdraw only: wait PARKED 1, `ot2.skip_cart(1)` | PARKED 2 \| CLEAR 1 → `WITHDRAW_GATE` |
| `DONE` / `SKIPPED` / `STOPPED` / `FAILED` | done/skipped/stopped/failed | terminal for the token; event `cart.cycle_ended` | next token or loop end |

`DECIDE` failures from the local reservation (cart already reserved/filled in this job) take the fail route with
`failedStep = decide`, mirroring `cycleDecide`'s bucket refusal (2717–2722). The cloud-side `attachCart`/`consumeCarts`
effects happen when the LINE-03 applier applies `cart.accepted` / `cart.filled`; a cloud refusal arrives later as a
**conflict** (§5.8) and never retro-actively moves hardware.

Start variants (`START_STEPS`, line 210): `grab` (default) → first token at `GRAB_GATE`; `scan` → `SCAN_GATE`; `decide` (typed
barcode, validated in `JOB_READY` like `startLoop` 1797–1802) → `DECIDE` after `SCAN_GATE` passes (PARKED 1); `withdraw` →
`SKIP_AHEAD`, and that token does not count as completed (`cycleWithdrawDone` 3062).

#### 5.3.3 Transition table (normative)

The table lives in `lc/sequencer/transitions.py` as data:
`Transition(src: CycleState|LoopState, on: EventKind, guard: RuleId|None, action: ActionSpec|None, dst, emits: [event types])`.
`test_sequencer_transitions.py` asserts (a) every state has an exit for `run.terminal`, `halt.requested`, `stop.requested`,
`device.offline`, and `tick` (timeout); (b) every row is exercised by at least one test; (c) no two rows match the same
`(src, on)` with overlapping guards.

Cross-cutting transitions (apply in every non-terminal state unless the row says otherwise):

| On | In | Result | Today |
|---|---|---|---|
| `halt.requested` (STOP RUN, local or remote) | any | loop → `HALTING`: `arm.stop(hard)`, `ot2.stop_run()`; token → `STOPPED`; when run terminal, `ot2.home_gantry()`; only then `arm.return_home` is **offered** to the operator (not automatic) | `haltLoop` 3379, `haltHomeGantry` 3430 |
| `stop.requested` (graceful) | `FILLING`, `WITHDRAW_*` | set `stop_requested`; the fill and withdraw finish; `END_SEND` happens at `WITHDRAW_GATE`; chained withdraw → the grabbed cart is scanned, filled and withdrawn first | `stopLoop` 3163–3170, `cycleWithdrawDone` 3071 |
| `stop.requested` | `GRAB_*`, `FAIL_PLAYING/ARRIVAL` | `arm.stop(hard=False)` if playing; token → `STOPPED`; loop → `ENDING` via `END_SEND` | `stopLoop` 3171–3186 |
| `stop.requested` | `SCAN_*`, `VALIDATING`, `DECIDE` (before fill instruction) | arm is still; token → `STOPPED`; `END_SEND` (the protocol needs a park first: the gantry is over the stage at AT_SCAN, so send `skip` first, wait PARKED i+1, then `end`) — **change from today**: today `sendEnd` waits PARKED i+1 which never comes from AT_SCAN without an instruction; LC sends `skip` first. Marked inference; covered by sim test `S-STOP-AT-SCAN` | `stopLoop` 3171–3186 + `sendEnd` 2449 |
| `reset.requested` (force) | any | as halt but without homing; marks loop stopped with a stop snapshot event | `resetLoop` 3263 |
| `run.terminal(status)` | any before `ENDING` | token → `FAILED`; loop → `FINISHED(failed)`; events carry robot error detail (GET run errors) | `runEndedMidLoop` 2409 |
| `run.terminal(status)` | `ENDING` | loop → `FINISHED(completed\|stopped)` with `opentronsRunFinalStatus` | `loopFinish` 3101–3110 |
| `ot2.pause(NO_INSTRUCTION j)` | any wait state | if a pending instruction exists for cart j and action ≠ start: re-issue it (**new seq**, same action/cart/barcode), resume, event `ot2.instruction_rewritten`; else loop → `HOLD(no_instruction)` | `awaitPause` 2382–2397, `loopFinish` 3111–3115 |
| `ot2.pause(NO TIP DETECTED …)` | `PREPARING`, `GRAB_GATE` (cart 1) | loop → `HOLD(no_tip)`; the arm never moves; operator puts a tip on and resumes the run from the operator page (LINE-09), or halts | header 55–61; 7 of 63 loops |
| `device.offline(ot2)` | any | no new command; gates evaluate false (stale); after `interlockParams.offline_hold_s` (default 30 s) → `HOLD(device_offline)` | — |
| `command.outcome_unknown` | any | `HOLD(outcome_unknown)` until a state read reconciles it (LINE-05 §error taxonomy); never resend a motion command on its own | the two lost answers (86–130 s stalls) |
| `tick` past step deadline | wait states | event `lc.step.timeout`; `SCAN_SENT` → fail route; others → `HOLD(timeout)` | `awaitPause` budget (2398–2401) only re-asked |

`HOLD` exits only by an operator command: `resume` (re-enter the recorded `replay_from` state after its guards pass — e.g.
`assertReadyToReplay` (1993): the arm must be at the animation's **start** pose), `halt`, or `abandon` (= halt + mark failed).

#### 5.3.4 Interlocks: declarative rules

`lc/interlocks/` is pure (no I/O, no clock reads; the caller passes a `World` snapshot with `now_mono_ns`). Every device
command the sequencer issues goes through `engine.authorize(command, world) -> Decision(allowed, rule_results[])`; the
decision is recorded as an event (`lc.interlock.granted` / `lc.interlock.denied`) **in the same transaction** that records the
command intent. Drivers never decide safety; they may refuse (defense in depth) but the controller does not rely on it.

```python
@dataclass(frozen=True)
class World:
    now_mono_ns: int
    ot2: Ot2View          # run_id, status, last: Marker|None, prev: Marker|None, pause: Pause|None,
                          # torn: bool, read_mono_ns: int, link: "cable"|"lan"|None
    arm: ArmView          # session_active: bool, playing_cmd_id: str|None, read_mono_ns: int, at_pose: str|None
    loop: LoopView        # cycle_index, requested, pending_instruction, uninstructed: bool, ending, stop_requested
    params: InterlockParams

@dataclass(frozen=True)
class Rule:
    id: str                      # "IL-01" …, referenced from LINE-12 requirements
    title: str
    applies_to: frozenset[str]   # command keys, e.g. {"arm.play:grab", "arm.play:withdraw", "arm.play:fail"}
    check: Callable[[World, CommandRequest], RuleResult]   # pure
    source: str                  # citation, e.g. "arm-wax-fill.ts:40-53; Alejandro 2026-10-29"
```

`InterlockParams` (from the job package `interlockParams`, defaults shown):
`state_max_age_ms=1500`, `torn_reread_attempts=3`, `torn_reread_ms=150`, `offline_hold_s=30`,
`chain_at_filled_min_margin_s=3.0`, `filled_to_clear_p99_s` (from LINE-05 fixtures; today ≈ the CLEAR-after-FILLED interval,
"a few seconds", HA-11), `scan_pause_timeout_s=90`, `scan_window_s=5`, `fill_timeout_s=300`, `park_timeout_s=60`.

Rules (each is a function in `lc/interlocks/rules.py`; the marker helpers in `lc/interlocks/markers.py` are a line-by-line
port of `arm-loop-protocol.ts` with the same names in snake_case: `parse_arm_pause`, `parse_arm_comment`, `is_parked_for`,
`arm_may_move`, `torn_pause_read`, `at_scan_for`):

| Id | Rule | Applies to | Check | Source |
|---|---|---|---|---|
| IL-01 | **Arm moves only while the OT-2 is clear.** | `arm.play:*`, `arm.return_home` (in a loop) | `arm_may_move(status, last, want(cmd), uninstructed, prev)` with `want` = `grab_want(i)` / `withdraw_want(i)` / `after_cart_want(i)` | `arm-wax-fill.ts:40-53, 2250, 2295-2312`; `arm-loop-protocol.ts:121` |
| IL-02 | **Never at AT_SCAN.** | `arm.play:*` | deny if `last.kind == AT_SCAN` (paused or not), or the last instruction issued is `scan`/`fill` and no later CLEAR/FILLED/PARKED marker exists | header 44–45 |
| IL-03 | **Never at the calibrator.** | `arm.play:*` | deny on `last.kind == PROBING`; deny while paused on a non-ARM message (e.g. NO TIP DETECTED); cart-1 grab only after `CALIBRATED` or `PARKED 1` | header 55–61; `arm-loop-protocol.ts:126` |
| IL-04 | **FILLED permits the withdraw of that cart only.** | `arm.play:withdraw`, `arm.play:chain` | `last == FILLED i` allows `withdraw(i)`; never `grab(i+1)` or `fail(i)` alone | 2309; amendment 2026-11-05 |
| IL-04b | **Chained withdraw+grab at FILLED needs time margin.** | `arm.play:chain` | when the grant is by FILLED (not CLEAR/PARKED): `withdraw.duration_s + withdraw.lead_in_s ≥ filled_to_clear_p99_s + chain_at_filled_min_margin_s`; else wait for CLEAR | makes explicit what 2996–3000 assumes ("by which time the gantry has long been at the tube") — HA-11 |
| IL-05 | **The OT-2 leaves the tube only after the arm has settled and arrived.** | `ot2.scan_cart`, `ot2.fill_cart`, `ot2.skip_cart` (from a park) | no arm session active and the last play's `verify_arrival` is ok (or no play this cycle) | header 46–47; `cycleScanStart` 2530 |
| IL-06 | **Arrival before advance.** | any `ot2.*` motion and next `arm.play` | after a play, `verify_arrival` must have succeeded; a miss blocks all OT-2 motion; replay only if `verify_at_start` ok | 1947–1991, 1993–2027 |
| IL-07 | **Scan read only at the scan position.** | `scanner.read` | `at_scan_for(status, last, prev, i)` | 2571–2660; `arm-loop-protocol.ts:147` |
| IL-08 | **Resume only from the expected pause.** | `ot2.resume` (inside every ot2 verb) | run paused at the expected marker for this cart, or (uninstructed park) running/polling; never "play" on a terminal run | `resumeRun` 2268–2291 |
| IL-09 | **Instruction seq strictly increases; one loop id.** | instruction writes | a new instruction has `seq == loop.instruction_seq + 1` (0 only for start); re-delivering the *pending, never-consumed* instruction after a crash reuses its seq; the NO_INSTRUCTION rewrite is a new instruction (seq + 1, as `awaitPause` 2386 does); `loop` = this loop id | 2123–2125 |
| IL-10 | **Fresh, untorn state only.** | all motion | `now - ot2.read_mono_ns ≤ state_max_age_ms` and `now - arm.read_mono_ns ≤ state_max_age_ms`; `not torn` (re-read up to 3× at 150 ms before deciding) | 2211–2219 |
| IL-11 | **Halt order: OT-2 home before arm home.** | `arm.return_home` after halt | OT-2 run terminal and `home_gantry` succeeded after the halt's mono time | 3375–3377, 3430 |
| IL-12 | **One loop per OT-2 run; one active job.** | `ot2.prepare_loop` | no current non-terminal run on the robot (else the deploy error "Current run is not idle", 6 of 63 loops) | `why2`: p3ZYH… |
| IL-13 | **Stop is always allowed.** | `*.stop`, `ot2.stop_run`, `arm.stop` | always true (listed so the engine never blocks a stop and the test proves it) | charter §3.3 |

Rule tests (`tests/interlocks/`): (1) every case in `src/lib/robot-arm/arm-loop-protocol.test.ts` re-expressed as a pytest
parametrisation (`test_markers_port.py`) — the TypeScript and Python helpers must agree on a shared JSON case file
`line-controller/tests/interlocks/cases/arm_loop_protocol_cases.json`, which a small vitest in `src/lib/server/line/`
(LINE-03's area) can also read to keep the two in lock-step; (2) one table test per rule with allow/deny examples taken from
the 2026-11-05, 11-06 and 11-09 incidents named in the code comments; (3) property tests (`hypothesis`) over random marker
sequences: no `arm.play:*` is granted when the last marker is AT_SCAN or PROBING, or the run is paused on a non-ARM message,
or state is stale/torn.

#### 5.3.5 Chained grab

When `jobPackage.settings.chainGrab` is true and the withdraw is not the last and not a replay after a miss, `WITHDRAW_PLAYING`
plays `chain[withdraw, grab]` as one arm session (`playChain`, `robot-arm-animation.ts:1674`); `WITHDRAW_ARRIVAL` checks the
**grab's** end pose; the next token starts at `SCAN_GATE` with `grab_cmd_id = withdraw_cmd_id` (`cycleWithdrawDone` 3074–3077).
IL-04b decides whether a FILLED-time grant may start a chain.

### 5.4 Device commands the sequencer uses

Defined fully in LINE-05; listed here so the state table is closed:

| Driver | Verbs used by this PRD |
|---|---|
| OT-2 (`ot2-<slot>`) | `prepare_loop(loop_id, carts, rtps, protocol_ref)`, `park(cart)` (wait), `scan_cart(cart)`, `fill_cart(cart, barcode)`, `skip_cart(cart)`, `end_loop(cart)`, `stop_run()`, `home_gantry()`, `export_command_log(run_id)` |
| Arm (`arm-1`) | `play(ref)`, `play_chain(refs)`, `verify_arrival(pose)`, `verify_at_start(ref)`, `stop(hard)`, `return_home()` |
| Scanner (`scanner-ot2-<slot>`) | `read(window_s, retry_once)` |

### 5.5 Cart validation (port of `cartScanProblem`)

`lc/allow_list.py`:

```python
def cart_scan_problem(barcode: str, job: JobPackage, local: AllowListStore) -> str | None
```

Semantics, in order (strings kept close to today's so operators recognise them; codes are stable for tests and events):

1. `presenceOnly` (job settings `scanPresenceOnly` or protocol `rehearsal`, `scanPresenceOnly()` 329): any non-empty barcode
   passes; nothing is reserved; event `cart.presence_only`. Empty read is still `scan.no_read`.
2. barcode is a **bucket label** in the job's allow-list (`kind = bucket_label`) → `E_BUCKET_LABEL`
   "`<b>` is the label on bucket `<bucket>`, not a cartridge."
3. barcode not in the allow-list: `testMode` → passes (a synthetic backed cart is created cloud-side by the applier, as
   `attachCart` 2843–2855 does) ; else `E_UNKNOWN` "Cartridge `<b>` is not in this job's allow-list (it was not a backed cart
   when the job was leased)." — note the meaning narrows from "not in the system" to "not in this job": a cart backed after the
   lease is unknown to LC. Open question Q3.
4. allow-list `status ≠ backing` → `E_STATUS` "Cartridge `<b>` is at "`<status>`" — only backed carts (status backing) can be wax filled."
5. local state `reserved|filled` in this job (the TpYAj… case: the same cart scanned twice) → `E_ALREADY_IN_JOB`.
6. otherwise `None`; `DECIDE` sets local state `reserved` (then `filled` at `FILLING` exit, `returned` if the loop fails before
   FILLED — the cloud applies the equivalent of `stopRunQueue` cancel semantics; the robot log decides, LINE-03).

The allow-list is loaded from the job package (`allowList[]: {barcode, kind, status, bucketId, bucketCycleId}`); LC never
edits `status`, only `local_state`.

### 5.6 SQLite: schema, durability, retention

`lc/db/schema.sql` (migration 1; `lc/db/migrations/NNNN_*.sql` thereafter; `meta.schema_version`):

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;          -- WAL + FULL: a committed txn survives power loss if the medium honours fsync (HA-07)
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 2000;
PRAGMA wal_autocheckpoint = 1000;   -- pages; housekeeping also checkpoints(TRUNCATE) when idle

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);  -- schema_version, line_id, db_created_at, seq_floor (from cloud on fresh DB), last_boot_id, clean_shutdown_at

CREATE TABLE job_snapshot (
  job_id          TEXT PRIMARY KEY,
  package_hash    TEXT NOT NULL,
  package_json    TEXT NOT NULL,           -- the frozen job package as received (verified against package_hash)
  lease_id        TEXT,
  lease_expires_at TEXT,                   -- cloud time, ISO
  state           TEXT NOT NULL CHECK (state IN ('leased','active','finished','released','abandoned')),
  received_mono_ms INTEGER NOT NULL,
  received_at     TEXT NOT NULL,
  finished_at     TEXT
);

CREATE TABLE allow_list (
  job_id       TEXT NOT NULL REFERENCES job_snapshot(job_id),
  barcode      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('cart','bucket_label')),
  status       TEXT,                       -- cloud status at lease time (e.g. 'backing')
  bucket_id    TEXT,
  local_state  TEXT NOT NULL DEFAULT 'available'
               CHECK (local_state IN ('available','reserved','filled','returned','rejected')),
  loop_id      TEXT,
  cycle_index  INTEGER,
  updated_seq  INTEGER,                    -- the event seq that last changed local_state
  PRIMARY KEY (job_id, barcode)
);

CREATE TABLE loop_state (
  loop_id            TEXT PRIMARY KEY,     -- nanoid; becomes ArmWaxFillRun._id via the applier
  job_id             TEXT NOT NULL REFERENCES job_snapshot(job_id),
  loop_state         TEXT NOT NULL,        -- LoopState
  hold_reason        TEXT,
  hold_replay_from   TEXT,
  start_step         TEXT NOT NULL,
  requested_runs     INTEGER NOT NULL,
  completed_runs     INTEGER NOT NULL DEFAULT 0,
  skipped_runs       INTEGER NOT NULL DEFAULT 0,
  instruction_seq    INTEGER NOT NULL DEFAULT 0,
  pending_instruction TEXT,                -- JSON ArmLoopInstruction
  ot2_run_id         TEXT,
  stop_requested     INTEGER NOT NULL DEFAULT 0,
  ending             INTEGER NOT NULL DEFAULT 0,
  run_finished       INTEGER NOT NULL DEFAULT 0,
  run_final_status   TEXT,
  version            INTEGER NOT NULL DEFAULT 0,   -- optimistic check: every update bumps it
  updated_seq        INTEGER NOT NULL
);

CREATE TABLE cycles (
  loop_id       TEXT NOT NULL REFERENCES loop_state(loop_id),
  idx           INTEGER NOT NULL,
  token_id      TEXT NOT NULL,
  state         TEXT NOT NULL,             -- CycleState
  barcode       TEXT,
  failed_step   TEXT,
  error_code    TEXT,
  error         TEXT,
  scan_seq      INTEGER, fill_seq INTEGER, skip_seq INTEGER,
  chained_grab  INTEGER NOT NULL DEFAULT 0,
  arrival_miss  INTEGER NOT NULL DEFAULT 0,
  grab_cmd_id   TEXT, withdraw_cmd_id TEXT, fail_cmd_id TEXT,
  times_json    TEXT NOT NULL DEFAULT '{}', -- {stateName: monoMs} first entry per state
  updated_seq   INTEGER NOT NULL,
  PRIMARY KEY (loop_id, idx)
);

CREATE TABLE driver_commands (             -- write-ahead intents: one row per device command id
  cmd_id        TEXT PRIMARY KEY,          -- deterministic: <loop>:<cycle>:<verb>:a<attempt>
  device_id     TEXT NOT NULL,
  verb          TEXT NOT NULL,
  args_json     TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('intended','sent','running','succeeded','failed','cancelled','timed_out','unknown')),
  intent_seq    INTEGER NOT NULL,          -- event seq of lc.command.intended
  decision_json TEXT NOT NULL,             -- interlock Decision
  sent_mono_ms  INTEGER, ended_mono_ms INTEGER,
  result_json   TEXT, error_code TEXT
);

CREATE TABLE events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,   -- never reused, even after retention deletes
  event_id       TEXT NOT NULL UNIQUE,
  line_id        TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  job_id         TEXT,
  type           TEXT NOT NULL,
  line_time      TEXT NOT NULL,
  mono_ms        INTEGER NOT NULL,
  boot_id        TEXT NOT NULL,
  clock_offset_ms INTEGER,
  sw_version     TEXT NOT NULL,
  operator_json  TEXT,
  payload_json   TEXT NOT NULL,
  size_bytes     INTEGER NOT NULL
);
CREATE INDEX events_job ON events(job_id, seq);
CREATE INDEX events_type ON events(type, seq);

CREATE TABLE outbox_cursor (
  stream            TEXT PRIMARY KEY,       -- 'events'
  acked_seq         INTEGER NOT NULL DEFAULT 0,
  inflight_from     INTEGER, inflight_to INTEGER,
  last_attempt_at   TEXT, last_ok_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT
);

CREATE TABLE conflicts (
  seq          INTEGER NOT NULL,            -- the event the cloud flagged
  event_id     TEXT NOT NULL,
  code         TEXT NOT NULL,
  detail_json  TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  acknowledged_by TEXT,                     -- operator who saw it on the LINE-09 page
  PRIMARY KEY (event_id, code)
);

CREATE TABLE ot2_commands (                 -- local copy of the OT-2 run's command log (replaces Streamer → BIMS)
  run_id       TEXT NOT NULL,
  robot_seq    INTEGER NOT NULL,            -- index in the run's command list
  command_id   TEXT NOT NULL,
  command_type TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   TEXT, started_at TEXT, completed_at TEXT,   -- robot clock, as reported
  clock_offset_ms REAL,                      -- robot − controller at fetch time
  params_json  TEXT, error_json TEXT,
  fetched_mono_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, robot_seq)
);

CREATE TABLE blobs (
  blob_id      TEXT PRIMARY KEY,
  job_id       TEXT NOT NULL,
  name         TEXT NOT NULL,               -- e.g. ot2-commands-<runId>.jsonl.gz, fill-profile-<loopId>.json
  content_type TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  path         TEXT NOT NULL,               -- under /var/lib/line-controller/blobs
  state        TEXT NOT NULL CHECK (state IN ('pending','uploaded','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL, uploaded_at TEXT,
  UNIQUE (job_id, name)
);
```

**The write rule.** Every sequencer step is one transaction: `INSERT events …; UPDATE loop_state/cycles …; INSERT/UPDATE
driver_commands …; COMMIT` — and only **after COMMIT** is the device command sent. A command whose intent is committed but
whose send never happened is resolved on restart (§5.9). Payload size cap 64 KiB per event (larger → blob).

**Seq.** `seq` comes from `AUTOINCREMENT`. A fresh database (new SD card, wiped disk) must not reuse seqs the cloud already
holds: on first open LC sets `sqlite_sequence` to `meta.seq_floor`, which it learns from `GET /api/line/v1/status` (its
`ackSeq` for this `lineId`) before it accepts any job. Without the cloud LC cannot get a job anyway, so this costs nothing.
(Proposed contract change C-2: `status` and `POST /jobs` return `ackSeq` for the calling `lineId`.)

**Retention** (`lc/db/retention.py`, daily and at start): delete `events` with `seq ≤ acked_seq` **and** `line_time` older
than `retention_days_acked` (30); never delete unacked events; `ot2_commands` of runs whose command-log blob is `uploaded`
and older than 14 days; `blobs` files once `uploaded` + 14 days; `job_snapshot` rows (and their `allow_list`) 30 days after
`finished`. Then `PRAGMA incremental_vacuum` (DB created with `auto_vacuum = INCREMENTAL`).

**Disk alarm** (`lc/db/disk.py`, every 60 s): free space on the DB filesystem below `disk_warn_pct` (15 %) → event
`lc.disk.low` + operator page banner; below `disk_refuse_job_pct` (5 %) → refuse `start` of a new loop (a running loop
finishes); below `disk_critical_pct` (2 %) → stop writing `ot2_commands` detail and blobs (events continue), event
`lc.disk.critical`. Size estimate for budgeting: a 24-cart loop ≈ 600 events × ~1 KiB + ~3 MB command log ≈ 4 MB; an 8-hour
network partition at 3 loops/hour ≈ 100 MB worst case (sim test S-09 measures it).

### 5.7 Event production

`lc/events.py` builds the charter §3.1 envelope. `eventId` = nanoid(21). `deviceId` = the driver's `device_id` for
device-originated events, `"lc"` for controller decisions. `jobId` = current job (null for boot/disk/clock events).
`swVersion` = `lc <version>+<git sha>` from `lc/version.py` (stamped by LINE-11's build). `operator` = the operator who issued
the command that caused the event (LINE-09 login), else null. Event types come from the LINE-03 catalog; LC-internal types
(this PRD) use the `lc.` prefix and are listed for the catalog:

`lc.boot`, `lc.shutdown`, `lc.recovery.reconciled`, `lc.recovery.aborted`, `lc.command.intended`, `lc.command.sent`,
`lc.command.ended`, `lc.interlock.granted`, `lc.interlock.denied`, `lc.step.timeout`, `lc.hold.entered`, `lc.hold.resolved`,
`lc.clock.jump`, `lc.clock.offset`, `lc.disk.low`, `lc.disk.critical`, `lc.uploader.ack_ahead`, `lc.shadow.compare`,
`lc.remote_command.received|accepted|rejected`.

Domain events the applier consumes (names proposed to LINE-03; shapes in the LINE-03 catalog): `loop.started`,
`loop.cycle_started`, `cart.scanned`, `cart.rejected`, `cart.accepted`, `cart.filled`, `cart.withdrawn`, `cart.skipped`,
`loop.stop_requested`, `loop.halted`, `loop.ended`, `ot2.run_created`, `ot2.marker`, `ot2.instruction_sent`,
`ot2.instruction_rewritten`, `ot2.run_terminal`, `arm.play_started`, `arm.play_ended`, `arm.arrival`.

### 5.8 Uploader

`lc/uploader.py`, own thread, own SQLite connection.

1. **Select**: `SELECT * FROM events WHERE seq > :acked ORDER BY seq LIMIT :n` until `batch_max_events` (200) or
   `batch_max_bytes` (256 KiB). Wait `linger_ms` (250) after the first new event so a burst goes in one call; send at once if
   the batch is full.
2. **Send**: `POST /api/line/v1/events {lineId, events[]}` with the device token (LINE-02), `Idempotency-Key` = `<lineId>:<firstSeq>-<lastSeq>`,
   timeout 15 s. Measure RTT and the response `Date` header to update `clock_offset_ms` (midpoint method, §5.10).
3. **Response** `{ackSeq, conflicts[]}`:
   - `ackSeq` = the highest seq such that every event with seq ≤ ackSeq for this line is durably recorded by the cloud
     (applied, or recorded as a conflict). LC sets `acked_seq = max(acked_seq, ackSeq)` in one txn with the conflicts insert.
   - `ackSeq < firstSeq − 1` (cloud is missing earlier events, e.g. it lost them): rewind — the next batch starts at
     `ackSeq + 1` (LC still has them: retention never deletes unacked). If those were already deleted (impossible by
     construction) → `lc.uploader.gap` alarm.
   - `ackSeq > max(seq)` → `lc.uploader.ack_ahead` alarm, uploader pauses (a wiped DB or a second controller using the same
     `lineId`); operator page shows it; manual intervention.
   - `ackSeq` within the batch but < lastSeq (partial apply): next batch starts at ackSeq + 1; events resent are deduped by
     `eventId` in the cloud.
   - `conflicts[]`: stored; each `{eventId, code, detail}` shown on LINE-09 and mirrored in LINE-10. Conflicts never roll back
     local state and never move hardware; a conflict on `cart.accepted` (e.g. the cart was edited in BIMS) means the cart's
     cloud record is reconciled by a human; LC keeps going (Q4: should some conflict codes put the next loop start on hold?).
4. **Failure**: network error, 5xx, 429, timeout → exponential backoff with full jitter (1, 2, 4 … ≤ 60 s), reset on success.
   4xx other than 409/429 → `lc.uploader.rejected` alarm with the response body, uploader pauses that batch; a 400 for one
   malformed event must not block the line forever: the cloud is expected to accept the batch and return that event as a
   conflict (LINE-03 requirement, proposed C-3).
5. **Blobs**: after events, `PUT /api/line/v1/blobs/{jobId}/{name}` with `Content-SHA256`; state → uploaded on 2xx; same backoff.
   The event that references a blob (`ot2.command_log_ready {name, sha256, size}`) is emitted when the blob file is complete,
   so the cloud knows to expect it.
6. **Lease**: `cloud-poll` renews `POST /lease/renew {jobId, leaseId, ackSeq, unsyncedCount}` every 30 s. A failed renew never
   stops a running loop (the cloud keeps the lease while unsynced events exist — charter §3.2); after the loop ends, LC does not
   start a new loop on an expired lease.

### 5.9 Crash recovery

**What is durable** (committed before any device side effect): loop and cycle state, the pending instruction and seq, every
command intent with its interlock decision, every observed device event that changed state, allow-list local states.
**What is not**: the in-memory World (re-read from devices), uploader inflight (re-derived from `acked_seq`), driver caches.

On start (`lc/sequencer/recovery.py`), before `READY=1`:

1. Open DB, `PRAGMA quick_check`; failure → refuse to drive (`mode` forced to `off`), event to journald and to the cloud via a
   minimal path (`POST /events` of a single `lc.db.corrupt` from a fresh in-memory seq is **not** allowed — instead the
   heartbeat/status call carries `dbHealthy=false`; LINE-11). Operator page shows "controller storage damaged".
2. New `boot_id` (uuid4); `lc.boot {prevBootId, clean: exists(run/clean-shutdown), downtimeMs (wall estimate)}`.
3. Identify devices (`identity()`), read `state()` of each. Compare driver identities with the job package (serial/firmware);
   mismatch → `HOLD(identity_mismatch)`.
4. For each `driver_commands` row in `intended|sent|running|unknown` and the loop's current state, reconcile:

| Durable state at crash | Reconcile by reading | Then |
|---|---|---|
| `PREPARING`, intent `prepare_loop` not `succeeded` | robot current run (GET /runs `links.current`) | none → re-issue (start record seq 0 is idempotent per loop id); a run exists with our protocol and RTP `loop_id` → adopt its id; another run → `HOLD` |
| any `*_GATE`, `FILLING`, `SCAN_SENT` (instruction consumed) | OT-2 run read | continue waiting (reads are idempotent) |
| `SCAN_SENT` / `DECIDE` / `FAIL_SKIP`, intent `sent` but unknown if delivered | arm service `/ot2/loop/state` (broker's stored instruction seq) and run read | broker has our seq and run left the park → treat as delivered; broker has our seq and run still paused at the park → resume only (IL-08); broker lacks it → re-issue with **the same seq** (never consumed — the protocol only acts on seq > seen) |
| `SCAN_READING` | scanner result for (run, cart) on the arm service (`Scans.result`) | a result exists → use it; else re-read (harmless at AT_SCAN) |
| `GRAB_PLAYING` / `WITHDRAW_PLAYING` / `FAIL_PLAYING` | arm `/sessions/active` | active → wait for end, then arrival check; not active → `verify_arrival(end pose)`: ok → advance; miss → `HOLD(arrival, replay_from)` (operator) |
| `*_ARRIVAL` | arm positions | re-run `verify_arrival` |
| `ENDING` | run read | continue `loopFinish` logic (NO_INSTRUCTION → re-issue end) |
| `HALTING` | run read | re-issue `stop_run` (IL-13), then `home_gantry` |
| `HOLD` | — | stay in HOLD |

5. **Downtime limit.** If the controller was down longer than `interlockParams.max_resume_downtime_s` (default 300 s; the tip
   sits parked in warm wax — 2270 s and 189 s parks were observed without a recorded problem, but nobody has checked wax
   quality, HA-17) the loop does not resume normal cycling: it goes to `HOLD(long_downtime)` and the operator chooses
   resume or end. "Safe abort" = at the next park send `end` (trash tip, home), never move the arm without a fresh grant.
6. Emit `lc.recovery.reconciled {decisions[]}` or `lc.recovery.aborted {reason}`; `sd_notify READY=1`.

The arm's play runs inside the arm Pi's robot-arm service, not in LC, so an LC crash mid-play does not stop the arm (inference,
HA-16). If LC and the arm service share the Pi and the Pi loses power, the play stops wherever it is — that is an arrival miss
on restart and always a `HOLD`.

### 5.10 Clocks

`lc/clock.py`, the only module allowed to read time (a pytest lint test greps `lc/` and `drivers/` for `time.time`,
`time.monotonic`, `datetime.now` outside `clock.py` and the simulator's virtual clock):

```python
class Clock(Protocol):
    def mono_ns(self) -> int        # CLOCK_MONOTONIC (does not jump; resets at boot)
    def wall_ns(self) -> int        # CLOCK_REALTIME
    def boot_id(self) -> str
    def sleep(self, s: float) -> None
    def call_later(self, s: float, fn: Callable[[], None]) -> TimerHandle
```

- **Ordering**: `seq` is the order of record. `monoMs` orders within a boot; across boots only `seq`. The envelope carries
  `bootId` so a consumer never compares monoMs across boots (proposed contract change C-1).
- **Wall time**: chrony (configured by LINE-11) with the arm Pi's Wi-Fi uplink; `lineTime` = wall. Every 60 s housekeeping
  compares Δwall vs Δmono; |difference| > `max_wall_jump_ms` (1000) → `lc.clock.jump {deltaMs}` (an NTP step after a cold boot
  without RTC is expected, HA-18).
- **clockOffsetMs** (envelope) = controller wall − reference, where reference = chrony's estimate when synchronised
  (`chronyc tracking` "System time" offset, parsed) else the uploader's last midpoint measurement against the cloud `Date`
  header (1 s resolution; flagged `offsetSource`), else null.
- **RTC**: a Pi 4 has none; a Pi 5 has one only with a battery fitted. On a box with an RTC, `hwclock` is set by chrony.
  Without RTC and without network after a power loss, wall time is `fake-hwclock`'s last saved time (minutes to hours
  behind): events still order by seq; `lc.boot` records `wallTrusted=false` until chrony reports sync, and each event payload
  for that boot window gets `wallTrusted:false` so BIMS can correct times afterwards from the first trusted (monoMs, wall) pair.
- **Device clocks**: the OT-2 offset (robot − controller) comes from the arm service's `Link.measure_clock` (`GET /ot2/link` →
  `clock.offset_ms`, measured every 60 s, best-of-3 RTT, `ot2_link.py:358`). The OT-2 driver converts robot timestamps to
  controller time (`t_ctrl = t_robot − offset`) and includes `deviceClockOffsetMs` and its age in `ot2.*` event payloads. An
  offset older than `ot2_offset_max_age_s` (120) is reported as stale (HA-03).

### 5.11 Local HTTP API (for LINE-09 and for remote commands)

FastAPI app in `lc/api/`, one uvicorn worker, bound per config (default `0.0.0.0:8700` on the lab LAN only; the host firewall
from LINE-11 blocks it from anything but the lab subnet). Auth: operator session cookie from a PIN/badge login checked against
the job package roster hashes (`roster[] {operatorId, username, pinHash (argon2id)}`); a read-only kiosk token for the panel
display; the BIMS command path does not use this API (it is in-process, below).

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /v1/health` | none | `{ok, mode, bootId, swVersion, dbHealthy}` — for systemd/LINE-11 checks |
| `GET /v1/state` | kiosk | full snapshot: loop + cycles + token positions, device states (availability, staleness), current interlock decisions with reasons, hold reason, uploader `{ackedSeq, lastSeq, backlog, lastOkAt, lastError}`, disk, clock |
| `GET /v1/events?after=<seq>&limit=` | kiosk | events for the page's log (≤ 500) |
| `GET /v1/stream` | kiosk | Server-Sent Events: `state` diffs and new events, ≤ 10 Hz |
| `POST /v1/session` | none | `{operatorId, pin}` → session (8 h); failed attempts rate-limited 5/min |
| `DELETE /v1/session` | operator | logout |
| `POST /v1/commands` | operator | `{cmdId, name, args}` → `202 {cmdId}`; names below; idempotent by `cmdId` |
| `GET /v1/commands/{cmdId}` | kiosk | accepted / rejected (reason) / done |
| `POST /v1/halt` | **kiosk or operator** | STOP RUN fast path: enqueued at the head of `inbox`, drivers' `stop(hard=True)` called from the API thread too (never blocks on network); returns ≤ 100 ms |
| `GET /v1/conflicts` / `POST /v1/conflicts/{eventId}/ack` | kiosk / operator | cloud conflicts and their acknowledgement |
| `GET /v1/jobs/current` | kiosk | the job package summary (hash, lots, settings, allow-list counts) |

Command names (one internal command bus — `lc/commands.py` — shared by the local API and the cloud poll):
`start_loop {requestedRuns, startStep, barcode?, tiprackRefilled}`, `stop` (graceful, = stopLoop), `halt` (= STOP RUN),
`reset`, `resume` (from HOLD), `abandon` (from HOLD), `home_gantry`, `arm_return_home` (only after IL-11), `ot2_resume_paused`
(operator resumed a NO TIP pause after fixing the tip), `ack_alarm {code}`, `release_job`.

**Remote commands from BIMS**: `cloud-poll` calls `GET /api/line/v1/commands?lineId=&after=<cursor>` every 1.5 s; each
`{commandId, name, args, issuedBy, issuedAt}` is deduped by `commandId` (table `meta` holds the cursor), emitted as
`lc.remote_command.received`, then submitted to the same bus. Allowed remotely: `stop`, `halt`, `start_loop` (only with a
leased job and only if the job package's `settings.remoteStartAllowed`), `release_job`, `ack_alarm`. Never remotely: `resume`,
`abandon`, `arm_return_home`, `home_gantry`, `ot2_resume_paused` (motion that needs a person at the cell). The result is
emitted as `lc.remote_command.accepted|rejected {commandId, reason}`.

### 5.12 Modes and cut-over

`mode = off` — process runs, serves `/v1/health`, does nothing else.

`mode = shadow` — **observer**. Drivers are constructed with `read_only=True` (commands raise `NotPermitted`; conformance-tested
in LINE-05). LC watches a loop that today's path drives (`driver = 'arm-pi'` or `'browser'`):
- Inputs, all local on the arm Pi: `/ot2/loop/state` + `/ot2/loop/events` (instructions set/served, announcements, scan
  requests/results — the broker's ring, `ot2_link.py:501-550`), `/ot2/run/{id}/wait` (pause/markers), `/ot2/loop-driver/status`
  (Pi driver steps and play ends), `/sessions/active` (arm play).
- LC runs the same sequencer with a `ShadowActuator` instead of real commands: at every point the observed path performs an
  action (instruction written, resume sent, play started, scan read, cart accepted/rejected), the actuator compares with what
  LC would have done at that moment (`lc/shadow/compare.py`) and emits `lc.shadow.compare {observed, predicted, agree,
  kind: action|gate|validation|timing, deltaMs}`. Gate disagreements are **safety-relevant** (e.g. the Vercel path played the
  arm while LC's IL-01 would have denied), action/validation disagreements are logic-relevant, timing ones informational.
- Shadow needs a job package for allow-list checks: LINE-03 provides `POST /jobs {mode:'shadow'}` returning a package without
  taking a lease (proposed C-4). Without it, shadow skips validation comparisons.
- Exit criteria to leave shadow: ≥ 20 observed loops, ≥ 40 carts, including ≥ 2 fail-route carts and ≥ 2 operator stops; zero
  unexplained gate disagreements; every action disagreement explained and either fixed or recorded as an intended change
  (e.g. the stop-at-AT_SCAN change in §5.3.3).

`mode = drive` — LC commands devices, but only for a loop whose job was leased with `driver = 'line-controller'`
(`ArmWaxFillRun.driver = 'line-controller'` once the applier creates the loop record). BIMS side (`LINE_CONTROLLER_ENABLED`):
the Run tab offers "Line controller drives" when the flag is on and LC's status heartbeat is fresh; the step actions of
`arm-wax-fill.ts` refuse a loop with that driver (guard in `runningLoop`, §8). Cut-over order (also in REASSEMBLY.md):
shadow → one supervised loop of 1 cart (rehearsal protocol, p300, air) → one supervised loop of 3 carts production →
one shift with the operator page → default. Each step needs the previous step's acceptance evidence filed in progress.txt.

**Fallback at any time**: set `mode = off` (or stop the unit). The loop LC was driving is ended by the operator from the
LC page *before* the switch (halt); BIMS's `browser`/`arm-pi` drivers are untouched and start the next loop as today. LC never
hands a running loop to the Vercel path mid-loop (the two record models differ; Q6).

### 5.13 What is reused, wrapped or replaced

| Existing | Disposition | How |
|---|---|---|
| `loop_driver.py` (BIMS-step driver thread) | **Replaced** in `drive` mode by the sequencer; **kept** unchanged for `driver = 'arm-pi'` | ported ideas: play-end seen locally via `/sessions/active` at 0.1 s with duration + lead-in + 20 s grace (LINE-07 arm driver), request ids → command ids, generation/take-over → `driver_commands` + recovery |
| `ot2_link.py` `Link` (cable relay, LAN fallback, discovery) | **Wrapped** | the OT-2 driver (LINE-06) calls `ANY /ot2/api/{path}` on `127.0.0.1:8000`; LC never opens its own route to the robot |
| `ot2_link.py` `measure_clock` | **Wrapped** | OT-2 offset read from `GET /ot2/link` (`clock.offset_ms`, `at`) |
| `ot2_link.py` `read_pause` + `/ot2/run/{id}/wait` | **Wrapped** | the OT-2 driver's state source and change-event source (fingerprint `fp`, 150 ms poll, ≤ 25 s hold) |
| `ot2_link.py` `Broker` (`/ot2/loop/instruction`, `/ot2/loop/announce`, events) | **Wrapped** | instructions set by the OT-2 driver; announcements used as low-latency hints, confirmed by a run read before any grant (HA-10) |
| `ot2_link.py` `Scans` + OT-2 bridge daemon 1.7.0 | **Wrapped** | the scanner driver calls `GET /ot2/loop/scan?run_id&cart&wait_s` |
| `ot2_link.py` `write_robot_file` (`/ot2/loop/file`) | **Wrapped** | the start record and the file mirror, as `writeInstruction` does (2137–2154) |
| `ot2_link.py` `Streamer` (OT-2 commands → BIMS Movement Log) | **Left running** (shadow and drive); **superseded** for LC loops by `ot2_commands` + command-log blob | duplicates are harmless (Movement Log de-dupes on `commandId`); disabling it is a later, separate decision |
| `bims_changes.py` JSONL outbox | **Unchanged; pattern reused** | append-first-then-send became "commit-then-send" in SQLite; the Pi change log keeps its own path |
| `barcode.py` chute scanner + JSONL | **Unchanged** | a future chute/infeed scanner driver may wrap `/barcode/scan` (LINE-08 or later) |
| `scripts/ot2-bridge.py` `RetryQueue` | **Unchanged on the OT-2; not reused** | it drops reports after 5 replays / 300 queued (255–256) — unacceptable for quality records; LC's uploader never drops |
| `arm-loop-protocol.ts` | **Ported** | `lc/interlocks/markers.py`, kept in lock-step via the shared JSON case file |
| `arm-wax-fill.ts` step functions | **Ported as states**; **kept** for `browser`/`arm-pi` | the only edit is the driver guard (§8) |

## 6. Data model

- Local: §5.6 (SQLite), §5.3.4 (`World`, `Rule`, `InterlockParams`), §5.5 (allow-list).
- Job package fields LC requires (proposed to LINE-03 as the `armWaxCell` section; C-5): `jobId`, `packageHash`, `lineId`,
  `robot {id, name, serial}`, `arm {deviceId, serial}`, `protocol {id, version, sha256, rtps{...}}` (RTP values exactly as
  `loopRunForm` builds them, 2931), `animations {grab, withdraw, fail: {kind, id, name, durationS, leadInS, startPose[],
  endPose[]}}`, `arrivalTolSteps` (today 150, `robot-arm-animation.ts:1613`), `settings {requestedRunsMax:24, chainGrab,
  testMode, scanPresenceOnly, rehearsal, remoteStartAllowed, waxSourceLot}`, `allowList[]`, `roster[]`, `interlockParams`,
  `line {stations[], buffers[], routes[]}`, `tipCursor`.
- BIMS: no new collections in this PRD. `ArmWaxFillRun.driver` accepts `'line-controller'` (it is a free `String`,
  `arm-wax-fill-run.ts:124`; only the doc comment changes). Loop records for LC loops are written by the LINE-03 applier from
  events. No new indexes.

## 7. New files (full tree)

```
line-controller/
  pyproject.toml                       # name "bims-line-controller", requires-python ">=3.11,<3.12"
  requirements.lock                    # pinned: fastapi, uvicorn, httpx, pydantic>=2, sdnotify; dev: pytest, hypothesis, pytest-timeout
  lc/
    __init__.py
    __main__.py                        # python -m lc --config …
    version.py                         # VERSION + GIT_SHA (stamped at build by LINE-11)
    config.py                          # TOML → pydantic Config; strict
    logging_setup.py                   # JSON logs to stdout
    clock.py                           # Clock protocol, SystemClock, boot_id, chrony offset
    ids.py                             # nanoid
    commands.py                        # internal command bus: names, arg schemas, permission (local/remote)
    events.py                          # envelope builder, lc.* type constants
    job.py                             # JobPackage model + packageHash verify
    allow_list.py                      # cart_scan_problem + AllowListStore
    cloud/
      __init__.py
      client.py                        # Line API v1 client (jobs, lease, events, commands, status, blobs)
      poll.py                          # cloud-poll thread: commands + lease renew
    uploader.py
    db/
      __init__.py
      schema.sql
      migrations/0001_init.sql
      store.py                         # connection factory, txn helper, migrations
      retention.py
      disk.py
    interlocks/
      __init__.py
      markers.py                       # port of arm-loop-protocol.ts
      rules.py                         # IL-01 … IL-13
      engine.py                        # authorize(command, world) -> Decision
      params.py                        # InterlockParams
    sequencer/
      __init__.py
      states.py                        # LoopState, CycleState, HoldReason
      transitions.py                   # the normative table (data)
      machine.py                       # WaxStageMachine (StationMachine subclass)
      station.py                       # StationMachine base, Buffer, Route
      tokens.py                        # CartToken
      line_model.py                    # LineModel from the job package
      world.py                         # World snapshot assembly from driver states
      actuator.py                      # DeviceActuator (drive) / ShadowActuator (shadow)
      recovery.py
      main_loop.py                     # inbox, ticks, watchdog ping
    shadow/
      __init__.py
      observer.py                      # reads arm-service endpoints, feeds observed actions
      compare.py
    api/
      __init__.py
      app.py
      auth.py                          # PIN sessions (argon2id), kiosk token
      routes_state.py
      routes_commands.py
      routes_events.py
  deploy/
    line-controller.service
    line-controller.toml.example
  tests/
    conftest.py                        # fake clock, temp DB, fake drivers from line-controller/drivers/fake (LINE-05)
    test_no_direct_time.py
    test_config.py
    test_clock.py
    test_events_envelope.py
    test_job_package.py
    test_allow_list.py
    db/test_schema.py
    db/test_write_ahead.py
    db/test_power_cut.py               # subprocess killed with SIGKILL mid-transaction, 1,000 iterations
    db/test_retention.py
    db/test_disk_alarm.py
    db/test_seq_floor.py
    interlocks/cases/arm_loop_protocol_cases.json
    interlocks/test_markers_port.py
    interlocks/test_rules.py
    interlocks/test_rules_properties.py
    sequencer/test_transitions_table.py
    sequencer/test_happy_path.py
    sequencer/test_start_steps.py
    sequencer/test_fail_route.py
    sequencer/test_chain_grab.py
    sequencer/test_filled_withdraw.py
    sequencer/test_no_instruction.py
    sequencer/test_stop_halt_reset.py
    sequencer/test_hold.py
    sequencer/test_recovery_matrix.py  # crash before/after every commit point × every state
    test_uploader.py
    test_cloud_poll.py
    test_api.py
    test_shadow_compare.py
```
(`line-controller/drivers/` and `line-controller/sim/` are LINE-05.)

## 8. Existing files touched (precise)

| File | Change | Behind |
|---|---|---|
| `src/lib/server/arm-wax-fill.ts` `runningLoop()` (line 1909) | after loading the loop: `if (loop.driver === 'line-controller') throw new ArmWaxFillError('This loop is driven by the line controller — use its operator page.', 409);` (≈3 lines) so no browser/Pi step can act on an LC loop | the value only exists when `LINE_CONTROLLER_ENABLED` created it; inert otherwise |
| `src/lib/server/arm-wax-fill.ts` `loopView()` (1038–1052) | `driver` union widened to `'browser' \| 'arm-pi' \| 'line-controller'` (map unknown → `'browser'` as today) | inert unless the value exists |
| `src/lib/server/db/models/arm-wax-fill-run.ts` line 123 | doc comment lists `'line-controller'` | — |

No edits to `services/robot-arm/**`, `scripts/ot2-bridge.py` or the protocol. All three edits listed in `docs/line/REASSEMBLY.md`.

## 9. Feature flag behaviour

| `LINE_CONTROLLER_ENABLED` (BIMS) | LC `mode` | Result |
|---|---|---|
| false (default) | any | BIMS never creates `driver='line-controller'` loops; the guard is dead code; LC can still run `shadow` locally and log (uploads rejected by the cloud, events kept locally) |
| true | off | BIMS shows LC offline (no heartbeat); Run tab works as today |
| true | shadow | LC observes; BIMS LINE-10 page shows shadow comparisons; today's driver drives |
| true | drive | Run tab offers "Line controller drives"; only loops started that way are LC's |

## 10. Test plan (pytest)

All tests run on a laptop with no hardware, Python 3.11, `pytest -q line-controller/tests` < 2 min (the simulator suite is in
LINE-05). Files are listed in §7. Highlights:

- `test_markers_port.py`: every case of `arm-loop-protocol.test.ts` via the shared JSON file; identical results.
- `test_rules.py` / `test_rules_properties.py`: per-rule allow/deny tables; hypothesis 10,000 examples per property.
- `test_transitions_table.py`: completeness + no overlap + every row covered (coverage report on the table rows).
- `test_recovery_matrix.py`: for each state × {before commit, after commit before send, after send before answer, after answer}
  restart with the same DB and fake devices in the corresponding real state; assert the reconcile table outcome and that the
  safety oracle (LINE-05) records no violation.
- `test_power_cut.py`: writer subprocess SIGKILLed at random points; on reopen `quick_check` ok, `seq` contiguous for committed
  rows, no committed row lost (fsync semantics on the real SD card are E12, HA-07).
- `test_uploader.py`: fake cloud returns partial `ackSeq`, `ackSeq` behind, `ackSeq` ahead, conflicts, 5xx, 429, timeouts, slow
  bodies; assert at-least-once delivery, no drop, backoff bounds, batching limits.
- `test_api.py`: auth, idempotent `cmdId`, halt ≤ 100 ms with a hanging driver, remote-forbidden commands rejected.
- `test_shadow_compare.py`: replays a recorded loop's arm-service event stream (LINE-05 fixture) into the observer; agreement 100 %
  on completed fixtures; seeded disagreements detected.

## 11. Hardware assumptions

HA-01, HA-02, HA-03, HA-04, HA-05, HA-06, HA-07, HA-08, HA-09, HA-10, HA-11, HA-12, HA-13, HA-15, HA-16, HA-17, HA-18, HA-19, HA-20,
HA-21, HA-24, HA-25, HA-26 (see `docs/line/HARDWARE-ASSUMPTIONS.md`).

## 12. Rollout & fallback

1. Merge `line-controller/` code to the branch with tests green (no hardware).
2. LINE-05 simulator acceptance suite green (blocking).
3. Install on the arm Pi as `mode = shadow` (LINE-11 build). Observe ≥ 20 loops (§5.12 exit criteria). File results.
4. Bench: E0/E7 with `mode = drive`, rehearsal protocol, 1 cart, operator at the e-stop; then 3 carts.
5. One shift with the LINE-09 page; then make "Line controller drives" the Run tab default (separate decision, Jacob).
Fallback at each step: `systemctl stop line-controller` (or `mode = off`); the Vercel path is unchanged and is the default
until step 5.

## 13. Acceptance criteria

- AC-1 All tests in §10 pass; `test_no_direct_time.py` passes.
- AC-2 LINE-05 simulator acceptance suite passes (all S-* tests), including 10,000 stochastic loops with fault injection and
  zero safety-oracle violations.
- AC-3 Every interlock IL-01 … IL-13 has a rule function, a source citation, ≥ 3 allow and ≥ 3 deny test cases, and a LINE-12
  requirement id.
- AC-4 Every transition-table row is exercised; every non-terminal state handles halt, stop, run-terminal, offline, timeout.
- AC-5 Crash recovery matrix: 100 % of cells end in "resumed" or "held/aborted safely" with no oracle violation and no
  duplicated motion command.
- AC-6 With the cloud unreachable for a simulated 8 h, a 24-cart loop completes, no event is lost, and the backlog drains
  after the network returns (rate ≥ 200 events/s against the fake cloud).
- AC-7 Shadow exit criteria (§5.12) met on real loops before any `drive` session.
- AC-8 The three existing-file edits compile (`npm run check` error count unchanged vs master baseline) and are in REASSEMBLY.md.

## 14. Open questions

- Q1. Where LC runs long-term: the arm Pi (cable to the OT-2 is there; shares CPU with the camera/servo service — HA-19) or a
  separate box (then all OT-2 traffic relays through the arm Pi's `/ot2/api`). This PRD works for both; the box needs a UPS.
- Q2. Stop at AT_SCAN: today `sendEnd` waits for PARKED i+1 that may never come; LC sends `skip` first (§5.3.3). Confirm
  with Alejandro that `skip` then `end` is the intended protocol path.
- Q3. Allow-list freshness: a cart backed after the lease is rejected (`E_UNKNOWN`). Acceptable, or does LC need
  `GET /jobs/{id}/allow-list?since=` refreshes while online (with the offline case still rejecting)?
- Q4. Which cloud conflict codes should block the *next* loop start (e.g. "cart already wax_filled elsewhere")?
- Q5. Chained grab at FILLED: keep (with IL-04b's margin) or require CLEAR for any chain? Needs E7 timing.
- Q6. Mid-loop hand-back from LC to the Vercel path: never (this PRD) — confirm.
- Q7. Who may resume a NO TIP pause: the operator page only, or also the Opentrons app (today it is resumed outside the loop,
  which is what produces NO_INSTRUCTION)?
- Q8. Retention period for local events once acked (30 days proposed) vs the quality-record retention in BIMS (§4.2.5) — local
  is a buffer, BIMS is the record; confirm with quality.

## 15. Proposed contract changes

- **C-1 (event envelope)**: add `bootId` (string). `monoMs` is only comparable between events with the same `bootId`; across
  boots, order by `seq`. Add optional `wallTrusted` (bool, default true).
- **C-2 (Line API v1)**: `GET /status` and `POST /jobs` responses include `ackSeq` for the calling `lineId`, so a controller with a
  fresh database starts its seq above it (`seq_floor`).
- **C-3 (Line API v1, `POST /events`)**: one malformed or rejected event never fails the batch: the cloud records it as a
  conflict (`code: 'invalid_event'`) and acks past it. `ackSeq` is defined as "every seq ≤ ackSeq is durably recorded (applied
  or conflicted)".
- **C-4 (Line API v1, `POST /jobs`)**: `mode: 'shadow'` returns a job package without taking a lease and without creating cloud
  records, for shadow comparison.
- **C-5 (job package)**: an `armWaxCell` section with the fields in §6 (animations with durations and start/end poses,
  `arrivalTolSteps`, `interlockParams`, `line {stations, buffers, routes}`), and `roster[].pinHash` as argon2id.
- **C-6 (driver interface)**: `command()` takes `cmd_id` that the controller derives deterministically and persists before
  sending; drivers must dedupe on it (detailed in LINE-05).
