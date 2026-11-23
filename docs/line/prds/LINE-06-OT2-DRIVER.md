# LINE-06 — OT-2 driver (wraps the pausing stage protocol; HTTP-command internals later)

**Status:** Draft, 2026-11-23
**Owner:** Jacob (reviewer for hardware behaviour: whoever runs the OT-2 bench, today Alejandro)
**Build now?** Code and fakes: yes. Done-ness: needs bench time (LINE-13 E0–E10, E12, E13).
**Depends on:** LINE-05 (Driver interface, fakes, simulator). **Feeds:** LINE-04 (sequencer + interlocks), LINE-03 (event catalog, job package), LINE-10 (lease-aware pages), LINE-13 (experiments).

> Conventions. "Fact" = read in code or the robot's OpenAPI spec, with a citation. "*Inference*" = my reading, not verified; every
> inference that matters for safety or timing has an HA-D proposal (section 11) and a LINE-13 experiment. Line numbers are against
> the worktree at branch creation (fresh copy of master).

---

## 1. Summary

The OT-2 driver is the line controller's only way to make an OT-2 do anything. It implements the charter's `Driver` interface
(README §3.3) with six verbs — `prepare_loop`, `scan_cart`, `fill_cart`, `park`, `end_loop`, `abort` — plus `state()` and
`events()`.

**Phase A** (this PRD's build target) changes nothing about what the robot does. It drives today's one-run-per-loop stage protocol
(`protocols/Wax_Filling_GEN7_ArmStage.py`, ARM-WAX-LOOP-B) exactly as BIMS does now: it starts the run, reads the pause markers, hands
over the next instruction and resumes. What changes is *where* those steps run. Today every one is an HTTPS call to Vercel, which calls
back into the arm Pi through a tunnel. Under the driver they run on the lab LAN, over the arm Pi's cable link
(`services/robot-arm/src/server/ot2_link.py`). The freshness gate, the run-time-parameter (RTP) build, the pause read (including the
"torn read" guard), the scanner read, run pruning, the fill profile and the Movement Log rows are ported from TypeScript to Python, or
reused through the arm Pi.

**Phase B** is built only if LINE-13 shows it pays. It replaces the protocol with HTTP commands sent into one protocol-less `/runs` run
per loop (never a maintenance run). The tip-calibrator probe stays on the OT-2, in the bridge daemon.

Phase A also fixes two problems the protocol path has today. Two existing pieces of code can kill a run the controller owns: BIMS's
`clearStaleProtocolRun` and the daemon's idle-run auto-clear. And the run-end semantics move the gantry when nobody asked: a stopped or
failed run drops its tip and homes. The driver puts guards on all three.

## 2. Goals

1. **G1 — Interface.** `Ot2Driver` implements `Driver` (LINE-05) for one OT-2. Verbs, state and events use the names in section 5. A
   `FakeOt2Driver` ships with it.
2. **G2 — Nothing crosses the internet in a fill.** Every robot exchange in a loop goes over the cable, or over the LAN as a fallback.
   That covers run create/play/resume/stop, the pause read, instruction delivery, the scanner read and the command-log read. Each one
   works with the Starlink uplink down.
3. **G3 — Same gates, same meaning.** The port reproduces the TypeScript behaviour (`armMayMove`, `isParkedFor`, `atScanFor`,
   `tornPauseRead`, `readRunPause`, `assertFormWithinSchema`, `loopRunForm`, `bundledDefsMatch`, `prunePlan`) case for case. Parity
   fixtures generated from the TS tests prove it.
4. **G4 — The controller's run cannot be killed by a bystander.** Guards against BIMS's `clearStaleProtocolRun`, the daemon's
   idle-run auto-clear and stop/restart paths, and daemon `auto_resume_run`. Any external stop that does get through is detected and
   attributed.
5. **G5 — Records.** Every robot command ends up as an `ot2.commands` event (the Movement Log rows), the full command log is uploaded
   as a blob, and a local fill profile is built from it. The robot's run store is pruned so `POST /runs` never deletes a run at start.
6. **G6 — Phase B is specified and ready to build**, but it is gated (section 7.8) on LINE-13 evidence.
7. **G7 — Fewer Z homes (option).** A "lift mode" that can replace the Z-only home before every move with a retract or a direct Z
   move. The 2026-11-23 review measured 8–14 Z homes per run at ~2.24 s each.

## 3. Non-goals

- No change to how a hole is filled (volumes, depths, rates, settle ritual, tip probe) in Phase A. The stage protocol `.py` is the
  frozen artefact. It is identified by its bundle hash in the job package.
- No carriage/deck wax fills, reagent fills or diluent fills (`run-lifecycle-records.ts` keeps those).
- No robot-server, OT-2 firmware or Opentrons App changes. No Flex.
- No new BIMS UI. The local operator page is LINE-09, and the BIMS mirror/lease pages are LINE-10.
- The driver makes no interlock decisions. It reports facts (`may_arm_move(want)` and the rest). The LINE-04 sequencer decides.
- No tip-calibrator hardware changes. Phase A keeps the calibrator serial inside the protocol, as today.

## 4. Background (what exists, with citations)

### 4.1 The protocol (Phase A wraps it)
- One run serves a whole loop. The start record is read from `/data/arm_loop.json` (`protocols/Wax_Filling_GEN7_ArmStage.py:97`,
  `ArmLoopInstructions.start` :197-217). The run refuses to start without the record (:210). That record fixes `loop` and
  optionally `arm_pi_urls` and `run_id`.
- Instructions after each pause: the run long-polls the arm Pi at `GET /ot2/loop/instruction?loop=&after=&wait_s=` over the cable
  (`ARM_PI_URLS = ('http://169.254.42.1:8000',)` :109; `_http_next` :232-247). It falls back to the file every 0.5 s (:263-289)
  and waits up to `ARM_LOOP_WAIT_S = 60` s (:100). Then it pauses `ARM NO_INSTRUCTION <i>` (:1397-1409). A record is fresh only if
  it carries the same loop id, a higher seq and an action in `('scan','fill','skip','end')` (:98, :219-226).
- Pause markers (`waitForResume` messages), all announced to the Pi first (`arm_pause` :1380-1385): `ARM PARKED <i>` (tip idling in
  the wax tube holding cart i's first batch, :1429-1446), `ARM AT_SCAN <i>` (gantry at the scan point over the stage,
  :1411-1427, :1494-1499), `ARM NO_INSTRUCTION <i>`.
- Comment markers (`arm_mark` :1372-1378): `ARM PROBING`, `ARM CALIBRATED` (the arm may start grab 1, :1474-1485), `ARM FILLED <i>`
  (final row done, tip out; the arm may begin the withdraw, :1322-1329), `ARM CLEAR <i>` (gantry at the tube top, clear of the
  stage, :1437-1440, :1456), `ARM LOOP END` (:1461). Non-marker comments: `ARM CART <i> FILLED <barcode>` (:1341),
  `ARM CART <i> SKIPPED` (:1515), plus `TIP TRACKER: consumed tip …` lines (:940-942).
- Loop body (:1487-1520): `scan` → `go_to_scan_position` → `AT_SCAN i` (repeated `scan` stays there) → `fill` | `skip` | `end`.
  `fill` fills 12 holes, then `park_for(i+1)` → `PARKED i+1`. `skip` → `park_for(i+1)`. `end` → `finish` (tip back to the tube,
  `CLEAR`, tip to trash, `protocol.home()`, `LOOP END`).
- "Lift" = a Z-only home through the engine (`_resolve_lift` :292-328). It runs before every move between stations (header
  :35-45). The review measured 8–14 per run at ~2.24 s each.
- Operator pauses that are not ARM markers: `NO TIP DETECTED` (:1025-1033), `TIP TRACKER: tiprack exhausted …` (:928, :1062), the
  calibrator not found (:850), the calibration check (:1469).
- Tip tracker file `/data/tip_tracker_<hostname>.json` (:697). Calibrator port cache `/data/calibrator_port_<hostname>.json`
  (:784). Mid-run tip-swap request `/data/ot2-bridge/tip-swap-request.json` (:888).
- Calibrator probe inside the protocol: approach 20 mm/s, probe 5 mm/s (:955-1013).
- **Geometry is in the protocol.** `STAGE_COLS`, `COL_PITCH_X = -6.0`, `ROW_PITCH_Y = -9.0` (:67-71) are hard-coded. Only the first
  hole, the rotation and per-hole offsets come in as RTPs. See Open question Q1 (charter rule 7).

### 4.2 BIMS today (to be ported)
- `startLoop` (`src/lib/server/arm-wax-fill.ts:1780-1906`): readiness → start record (`writeInstruction(…,'start',…)` :1843) →
  `WaxFillingRun` → `loopRunForm` (:1882) → `assertFormWithinSchema` (:1883) → `startRunQueue('wax', …)` (:1884).
- `loopRunForm` (:2931-2967) sets `tiprack_refilled`, the channel booleans, the gate volumes (not for rehearsal), `arm_cart_x/y/z`,
  `arm_cart_rotation_deg`, `dispense_depth`, per-hole `dx/dy/dz`, `arm_scan_x/y/z` and `cartridges`.
- `assertFormWithinSchema` (:2896-2922): int/float RTPs are checked against the robot's schema min/max before the run is created.
- `startRunQueue` (`src/lib/server/opentrons/run-lifecycle-records.ts:1257-1286`) → `startRunSequence`
  (`src/lib/opentrons/ot2-protocol.ts:1566-…`). Step 1 is the freshness gate `run.ensureFresh` → `runEnsureFresh` (:1288-1299) →
  `bundledDefsMatch`. A robot that cannot be reached is **not** treated as stale (:1594-1604, the R04 2026-11-17 lesson). A stale
  protocol is re-uploaded (`runUploadProtocol`, multipart, `UPLOAD_POST_TIMEOUT_MS = 110_000`, analysis budget 60 s) and then
  verified. Freshness background: `src/lib/server/opentrons/protocol-freshness.ts:1-24`.
- `computeRunParameters` (`run-lifecycle-records.ts:510-643`): schema coercion, calibration RTPs (`calibrationRtpValues`), rack
  offsets (`rackOffsetRtpValues`, arm line selected by `rackLineForSchema`), and the BIMS tip cursor `bims_next_tip_index` /
  `bims_tip_exact` (:628-641; `bimsNextTipIndex` :649).
- `writeInstruction` (`arm-wax-fill.ts:2123-2165`): the arm Pi broker first (`armSetInstruction`). The file is mirrored over SSH
  (`armWriteFile`), with the queue `write_file` as fallback. The start record always goes in the file.
- `readRunPause` (:2178-2248): `GET /runs/{id}` plus the command page centred on the current command (re-read from the tail when
  short). `tornPauseRead` retries up to 3× (:2209-2218). Returns `{status, message, pause, last, prev}`.
- Gates: `assertArmMayMove` (:2250-2266), `grabWant`/`afterCartWant`/`withdrawWant` (:2295-2312), `assertRunParked` (:2314-2322).
  Pure logic in `src/lib/robot-arm/arm-loop-protocol.ts` (`parseArmPause` :41, `isParkedFor` :54, `parseArmComment` :98,
  `armMayMove` :131-145, `tornPauseRead` :152-154, `atScanFor` :157-161).
- `resumeRun` (:2268-2293): `play` is a no-op on a running run. The OT-2 has no `resume` action.
- Bridge queue commands (:2050-2121): `read_scanner`, `write_file`, `scan_at_pause` via Mongo `Ot2BridgeCommand`. **These cross the
  internet. The driver does not use them.**
- After the loop (:3198-3217): fill profile (`src/lib/server/arm-wax-fill-profile.ts`, laid out by `src/lib/robot-arm/run-profile.ts`
  `profileRun`) and `pruneRobotStore`.
- Prune (`src/lib/server/opentrons/robot-prune.ts`): `KEEP_RUNS = 5` (:15). `prunePlan` (:35-45) never removes the current run, a
  non-terminal run, or a protocol that is registered or in use. Nothing is pruned while any run is not over (:79).
- Halt (`arm-wax-fill.ts:3295-3378`): `currentRobotRun`, `currentMaintenanceRun`, `haltRobotWork`.

### 4.3 The arm Pi cable link (reused, not ported)
`services/robot-arm/src/server/ot2_link.py` (docstring :1-56):
- `ANY /ot2/api/{path}`: proxy to the robot over the best path (cable, else LAN), with `x-ot2-link` and `x-ot2-ms`. Every call is
  journaled (`GET /ot2/calls`).
- `GET /ot2/run/{id}/pause` (`read_pause` :445-498, the same read as `readRunPause`) and `GET /ot2/run/{id}/wait?fp=&timeout_s=`
  (a long-poll that returns when the fingerprint changes, max 25 s).
- Broker: `POST /ot2/loop/instruction` (:628), `GET /ot2/loop/instruction` (robot-trusted on the cable, :636), `POST /ot2/loop/announce`
  (:655), `GET /ot2/loop/events` (:670). State is kept in `~/.bims-arm/arm_loop_instruction.json` (`Broker` :501-550).
- Scanner over the cable: the daemon (1.7.0, `ARM_PI_URLS` set) long-polls `GET /ot2/loop/scan-request` and posts `/ot2/loop/scan`.
  BIMS (or the driver) long-polls `GET /ot2/loop/scan?run_id=&cart=&wait_s=` (:753-825). The request is raised when the run reaches
  `ARM AT_SCAN <cart>`.
- `POST /ot2/loop/file` → `write_robot_file` (:826-849): SSH `cat > tmp && mv` of **only** `/data/arm_loop.json`, cable first.
- Live stream: ended commands are pushed to BIMS `POST /api/robot-arm/ot2-commands` every ~1 s (:858-950; route
  `src/routes/api/robot-arm/ot2-commands/+server.ts`; ids = run + command index, so rows already written are skipped). The robot
  clock is measured every 60 s (`GET /ot2/link` → `clock`).
- Loop driver (`loop_driver.py`, OPTIONAL "Arm Pi Drives The Loop"): it calls BIMS for every step. **It must not run while the
  controller owns the loop.**

### 4.4 The OT-2 bridge daemon (on the OT-2's own Pi)
`scripts/ot2-bridge.py` (`VERSION = "ot2-bridge/1.7.0"` :117):
- `read_scanner` (:2406-2435), `scan_at_pause` (:2438-2509, :2583-2621), arm-Pi scan link `arm_pi_scan_loop` (:2512-2580; only with
  `ARM_PI_URLS`). `SCAN_TIMEOUT = 5.5` s (:159).
- Restart guard: `restart_robot_server` (:935-957) refuses while `_live_run_blocking_restart` sees a non-terminal run (:1064-1076).
  With `force=True`, an **unreadable** `/runs` is allowed through.
- Idle-run auto-clear: `IDLE_RUN_CLEAR_AFTER_S = 600` (:1081). `clear_stale_protocol_run` (:1095-1144) stops and deletes a run that is
  `stop-requested`, or `idle` and older than 600 s, whenever a maintenance op needs the engine. **Paused runs are protected here**
  (:1110-1117).
- `open_maintenance_run` (:1152-1192) has a three-tier auto-heal: clear stale runs, then a robot-server restart.
- `auto_resume_run` (:1978-2008): resumes the **first** pause after play, once.
- `calibrate_tip` (:2250-…): its probe uses `CAL_APPROACH_SPEED = 7.0`, `CAL_PROBE_SPEED = 2.0` (:2188-2191), about a third of the
  protocol's 20 / 5. It works ATTACHED to an existing (maintenance) run or STANDALONE.

### 4.5 BIMS's maintenance-run opener (hazard)
`clearStaleProtocolRun` (`src/lib/opentrons/ot2-protocol.ts:466-483`) runs when `POST /maintenance_runs` conflicts with a protocol run
(:505-506). `ACTIVE_RUN_STATES = {'running','finishing'}` (:428). A **paused** run is therefore "stale": it is stopped and deleted
unless the caller passed `keepProtocolRun` (only the Deck Calibration and Stage Calibration pages do, for one path:
`deck-calibration/+page.svelte:1664`, `robot-arm/calibrate/stage/+page.svelte:493`). The loop's run is paused for most of its life.

### 4.6 Robot API facts (spec `src/lib/server/opentrons/openapi.json`, robot-server 8.7.0)
- `POST /runs` with `protocolId` optional (`RunCreate`). "When too many runs already exist, old ones will be automatically deleted."
- `POST /runs/{id}/commands?waitUntilComplete=&timeout=` accepts `setup`, `protocol` and `fixit` intents. Protocol commands wait for
  `play`. "If you are running a protocol file(s), use caution … added commands may interfere."
- `RunActionType`: `play`, `pause`, `stop`, `resume-from-recovery`, `resume-from-recovery-assuming-false-positive`.
- `PUT/GET /runs/{id}/errorRecoveryPolicy`, `ReactionIfMatch` = `failRun | waitForRecovery | …`. *Inference: interactive error
  recovery is Flex-only, so on an OT-2 a failed command fails the run. HA-D4, settled by E3.*
- `/maintenance_runs`, `/maintenance_runs/current_run` (the daemon notes that `/maintenance_runs/current` is captured as a run id,
  :185-190).

### 4.7 Run-end motion (from the installed opentrons 7.3.1 package; robots run 8.7.0)
`protocol_engine/protocol_engine.py:370-470` (`finish`): by default `drop_tips_after_run=True` and
`post_run_hardware_state=HOME_AND_STAY_ENGAGED`. The only exceptions are E-stop and pipette overpressure. `protocol_runner.py:107-115`:
`stop()` on a **started** run is `request_stop()`, which leads to `finish` with those defaults. A never-started run finishes with no tip
drop and stays in place. *Inference for 8.7: a stopped or failed loop run moves the gantry to the trash, drops the tip and homes, a few
seconds after the stop, without any command from us. HA-D4/E6.* This changes how an abort must be sequenced against the arm (section
7.6).

### 4.8 Retract vs home (opentrons 7.3.1 `protocol_engine/commands/retract_axis.py`)
`retractAxis`: "on the OT2, it will move (fast) the axis a safe distance from the previously recorded home position, and then slowly
approach the limit switch." A cheaper "all the way up" than `home`. Savings unknown (E1/E7).

## 5. Contract: verbs, state, events

### 5.1 Identity
`identity()` → `{model: "OT-2", serial: <GET /health robot_serial>, name: <health.name, e.g. "B14">, robotServerVersion:
<health.api_version>, firmware: <health.fw_version>, daemonVersion: <from /ot2/loop/scanner-hello or the heartbeat, e.g.
"ot2-bridge/1.8.0">, armPiLink: {iface, addr}, driverVersion: "ot2-driver <semver>+<sha>"}`. A mismatch with the job package's
`devices.ot2.expected` (name, robot-server major.minor) is a `fault` at `prepare_loop` (code `OT2_IDENTITY_MISMATCH`).

### 5.2 State (`DeviceState`, LINE-05 shape; device fields under `detail`)
`status`: `offline` (no path to the robot) | `idle` (no controller run, no foreign run) | `busy` (controller run running) | `paused`
(controller run paused at an ARM pause) | `fault` (anything that needs a human: an operator pause, a foreign run, a killed run, a
fault code).

`detail` (all present, null when unknown):

| Field | Meaning |
|---|---|
| `runId`, `runStatus` | The controller's run, and its robot status string |
| `loopId`, `cart` | The loop and the cart index the protocol is at |
| `phase` | See table 5.3 |
| `last`, `prev` | Last two ARM markers `{kind, cart, paused}` (the `readRunPause` shape) |
| `pauseMessage` | The current `waitForResume` message, or null |
| `operatorPause` | Non-ARM pause text (e.g. `NO TIP DETECTED …`), or null |
| `instructionSeq` | Last seq handed to the broker, and `instructionServedBy`: `arm-pi` or `file` (from `/ot2/loop/events`) |
| `holdingUl` | *Inferred* volume in the tip (first batch after a park; 0 after `end`) |
| `tipOn` | From `GET /runs/{id}/currentState` pipette tip state when available (HA-D5), else inferred |
| `tipCursor` | `{rack, nextIndex, exact}`, updated from `TIP TRACKER` comments |
| `link` | `cable` \| `lan` \| `down`, `rttMs`, `clockOffsetMs` (from `GET /ot2/link`) |
| `scannerFreshS` | Seconds since the daemon's last `scanner-hello` |
| `protocolId`, `bundleHash` | What the run was created from |
| `foreignRun` | `{id, status}` of a non-terminal run that is not ours, or null |
| `maintenanceRun` | Id of an open maintenance run, or null |
| `mustHome` | *Inferred:* true after a robot-server restart or a run that ended without the post-run home |

### 5.3 Phase table (derived; port of the arm-loop-protocol semantics)

| Robot status | Last marker | `phase` | Arm may (facts only; LINE-04 decides) |
|---|---|---|---|
| no run | — | `no_run` | anything the OT-2 is not doing |
| `idle` | — | `created` | — |
| `running` | none / `PROBING` | `starting` | nothing in the OT-2 workspace |
| `running` | `CALIBRATED` | `to_park_1` | grab cart 1 (`grabWant(1).orCalibrated`) |
| `paused` | `PARKED i` (paused) | `parked(i)` | grab i, withdraw i-1, fail animation of i-1 |
| `running` | `PARKED i` (resumed) | `moving(i)` | nothing (going to the scan point or the holes) |
| `paused` | `AT_SCAN i` | `at_scan(i)` | nothing over the stage |
| `running` | `AT_SCAN i` | `filling(i)` (or skipping/ending) | nothing |
| `running` | `FILLED i` | `leaving(i)` | withdraw i only (`withdrawWant.orFilled`) |
| `running` | `CLEAR i` | `clear_of(i)` | withdraw i, grab i+1, fail animation of i |
| `paused` | `NO_INSTRUCTION i` | `waiting(i)`, with `prev` telling parked vs at_scan (`atScanFor`) | as for `prev` |
| `paused` | non-ARM message | `operator_pause` | nothing; status `fault` |
| `running` | `LOOP END` | `ending` | — |
| `succeeded` | — | `ended` | — |
| `failed` / `stopped` / `stop-requested` | — | `failed` / `stopped` | **nothing until HA-D4's post-run motion has finished** (section 7.6) |

The driver exposes `may_arm_move(want: ArmMoveWant) -> bool`, `parked_for(cart)`, `at_scan_for(cart)`, all pure ports. They read
the latest `readRunPause`-equivalent snapshot, never a cached phase older than `fresh_ms` (default 300 ms). If the snapshot is older,
they re-read first.

### 5.4 Verbs
All verbs are `command(name, args, cmd_id=…, timeout_s=…) -> CommandHandle`. `cmd_id` is idempotent: re-issuing the same `cmd_id`
returns the existing handle and never sends a second instruction. Handles carry milestones (an "observable command"): the sequencer can
act on `FILLED` before `fill_cart` completes.

**Verb model.** This table follows LINE-05 §5.3 and its contract change C-8:
- `park` is a **wait** verb.
- Leaving a cart unfilled is `skip_cart`.
- The barcode read is the scanner device's `read(run_id, cart)`.
- `stop_run` / `home_gantry` exist as verbs.

The charter's `abort` is kept as the operator-level verb that composes them. Timeouts are LINE-05 §5.3's, which win if the two
documents differ.

| Verb | Args | Precondition (else `REFUSED` with code) | Milestones → completion | Default timeout |
|---|---|---|---|---|
| `prepare_loop` | `loop_id, carts (1..24), tiprack_refilled, protocol_ref, rtps, start_record` (LINE-05 shape; the driver can also build `rtps` itself, 7.2.5) | §7.2 checks pass | `run_created`, `playing` → **done at `playing`** (LINE-05). Later milestones `probing` and `calibrated` are published as `ot2.marker` events and in `may_arm_move(grabWant(1))`, so the grab-1 overlap is not lost | 60 s (LINE-05); operator pauses do not count, 7.2.10 |
| `park` | `cart, uninstructed: bool` | — (pure wait; no instruction) | done when `parked_for(cart)`, or with `uninstructed`, NO_INSTRUCTION after PARKED for `cart` | 150 s for cart 1 (start-up), 60 s after |
| `scan_cart` | `cart, seq?` | `parked(cart)`; or `at_scan(cart)` (a rescan: another `scan` record keeps the gantry there, protocol :1494-1499) | `instruction_set`, `resumed` → done at `at_scan_for(cart)` | 90 s (port of `SCAN_PAUSE_TIMEOUT_S`) |
| `fill_cart` | `cart, seq?, barcode` | `at_scan(cart)`, barcode non-empty | `instruction_set`, `resumed`, `filled(cart)`, `clear(cart)` → done at `parked(cart+1)`, or on the last cart at `clear(cart)` + a park with no cart left | 300 s (LINE-05) |
| `skip_cart` | `cart, seq?, reason` | `at_scan(cart)` (sends `skip`) | `clear(cart)` → done at `parked(cart+1)` | 60 s |
| `end_loop` | `cart, seq?` (the last cart touched) | `parked(i)` or `at_scan(i)` (like `sendEnd`, it waits for a park first) | `instruction_set`, `clear`, `loop_end` → done at run `succeeded`, then post-run work (7.7) | 120 s |
| `stop_run` | `reason` | our run is current | done at a terminal status; the `OT2_POST_RUN_MOTION` window is reported (7.6) | 30 s |
| `home_gantry` | — | **no current run** (after a stop the engine's own post-run home normally makes this unnecessary; HA-D4) | `POST /robot/home` with `timeout_s ≤ 60` (register HA-15) | 60 s |
| `abort` | `reason, mode: 'graceful'\|'stop'` | any | `graceful` = `end_loop` at a park or at_scan; `stop` = `stop_run`. See 7.6 | as the composed verb |

`stop(hard)` (interface method) = `stop_run` when `hard`, else `abort(mode='graceful')` when the run is parked or at_scan, and
`stop_run` otherwise. It returns ≤ 100 ms and never blocks on the network: it sends the stop over the cable first, then the LAN
directly to the robot. The result arrives as events.

**Scanner device** (LINE-05 lists it as its own driver). `Ot2ScannerDriver` (`deviceId` `scanner-<slot>`, in
`line-controller/drivers/ot2/scanner.py`) has the single verb `read(run_id, cart)`. It is precondition-checked with `at_scan_for(cart)`
from the OT-2 driver's latest snapshot, and implemented as in 7.3 (the arm Pi's `/ot2/loop/scan` long-poll). It is `ready` only while
the daemon's hello is < 90 s old (register HA-14).

**Proposed extra verb** (section 12): `request_tip_swap(mode)`. It writes `/data/ot2-bridge/tip-swap-request.json` the way BIMS's tip
swap does today, so a NO TIP / rejected-tip recovery does not need the cloud.

### 5.5 Events (proposed `type`s for the LINE-03 catalog; `deviceId` = robot slot, lower-case per LINE-05, e.g. `ot2-b14`)
`ot2.identity`, `ot2.link` (path change, rtt, clock offset), `ot2.protocol.checked` `{protocolId, fresh, detail}`,
`ot2.protocol.resynced` `{from, to, reason, uploadMs}`, `ot2.rtp` `{values, hash}`, `ot2.run.created` `{runId, protocolId}`,
`ot2.run.status` `{runId, from, to}`, `ot2.marker` `{kind, cart, paused, robotTime, seenVia: 'announce'|'log'}`,
`ot2.instruction` `{seq, action, cart, barcode, via: 'arm-pi'|'file', fileVia}`, `ot2.instruction.served` (from `/ot2/loop/events`),
`ot2.scan` `{cart, barcode, raw, attempts, scanMs, error}`, `ot2.cart.filled` `{cart, barcode}` (from the `ARM CART i FILLED bc`
comment; a barcode mismatch with the instruction raises fault `OT2_BARCODE_MISMATCH`), `ot2.cart.skipped`, `ot2.tip.consumed`
`{well, index, next}`, `ot2.operator_pause` `{message}`, `ot2.commands` `{runId, startSeq, commands[≤500], clockOffsetMs}` (the
Movement Log rows: the same body today's `POST /api/robot-arm/ot2-commands` takes, so LINE-03's applier calls
`insertOt2Docs(ot2Docs(…))`), `ot2.command_log.uploaded` `{blob, count, sha256}`, `ot2.fill_profile` `{blob, summary}`,
`ot2.prune` `{runsDeleted, protocolsDeleted, errors}`, `ot2.guard` `{what, blocked, by}`, `ot2.run.killed_externally`
`{runId, lastStatus, maintenanceRunId?, evidence}`, `ot2.fault` `{code, message}`, and `command.start` / `command.end` /
`command.fault` (the LINE-05 generic ones, with `cmd_id`).

Robot timestamps (`createdAt`/`startedAt`/`completedAt` of commands) stay on the robot clock. Events carry `clockOffsetMs` from the
arm Pi's measurement, so the cloud can place them (E5).

## 6. Fault codes (stable strings)
`OT2_OFFLINE`, `OT2_IDENTITY_MISMATCH`, `OT2_FOREIGN_RUN` (a non-terminal run that is not ours: never cleared by the driver),
`OT2_MAINTENANCE_RUN_OPEN`, `OT2_LOOP_DRIVER_ACTIVE` (the arm Pi's `loop_driver` is running), `OT2_SCANNER_STALE` (no hello within
90 s), `OT2_PROTOCOL_STALE` (stale and no bundle to upload), `OT2_PROTOCOL_UPLOAD_FAILED`, `OT2_RTP_OUT_OF_RANGE`,
`OT2_SCHEMA_MISSING_RTP`, `OT2_START_RECORD_FAILED`, `OT2_RUN_CREATE_FAILED`, `OT2_PLAY_REFUSED`, `OT2_UNEXPECTED_PHASE`,
`OT2_NO_INSTRUCTION` (the protocol paused NO_INSTRUCTION after the driver had set one: delivery failed), `OT2_OPERATOR_PAUSE`,
`OT2_RUN_FAILED`, `OT2_RUN_KILLED_EXTERNALLY`, `OT2_BARCODE_MISMATCH`, `OT2_TIMEOUT`, `OT2_POST_RUN_MOTION` (informational: a
stop/fail happened, so the gantry will move, see 7.6).

## 7. Design — Phase A

### 7.1 Placement and transport
- Code: `line-controller/drivers/ot2/`. It runs inside the line controller process (arm Pi or a LAN box, README §1).
- **Transport `ArmPiLink`** (default). HTTP to the arm Pi service (`ARM_PI_BASE`, default `http://127.0.0.1:8000` when the LC runs on
  the arm Pi, its LAN address otherwise). It sends `x-api-key: ROBOT_ARM_API_KEY` (from the LC's secret store, never logged) and uses:
  - `/ot2/api/{path}?timeout_s=` for every robot call (run create/play/stop/read, protocols, analyses, `/system/time`, `/health`)
  - `/ot2/run/{id}/wait` for pause changes
  - `/ot2/loop/instruction` and `/ot2/loop/file` for instructions
  - `/ot2/loop/scan` for the barcode
  - `/ot2/loop/events` for announcements
  - `/ot2/link` for path, RTT and clock
  - `/ot2/loop-driver/status` to refuse when the arm Pi's own driver is on
- **Transport `Direct`** (fallback, and for `stop`). HTTP straight to the robot at the address `GET /ot2/link` reports (cable
  `169.254.x.x:31950`, else LAN), with header `opentrons-version: *` (ot2_link `HEADERS`). It is used when the arm Pi service is down
  and for the stop path. *Inference: from a LAN box the cable address is unreachable, so `Direct` means the robot's LAN address there.*
- Every call is timed. Each attempt is one row in a local `ot2_calls` table (method, path, status, ms, link, by=`lc`). These are not
  uploaded per call. A daily summary goes up as an event.

### 7.2 `prepare_loop`
1. **Preflight (read-only)**: `GET /ot2/link` (a path is up), `GET /ot2/loop-driver/status` (not running → else
   `OT2_LOOP_DRIVER_ACTIVE`), `GET /health` (identity, 5.1), `GET /runs` (the current run, if any, must be terminal → else
   `OT2_FOREIGN_RUN`; never stop it), `GET /maintenance_runs/current_run` (must be 404 → else `OT2_MAINTENANCE_RUN_OPEN`), scanner
   hello age ≤ 90 s (`/ot2/loop/state` scanner view → else `OT2_SCANNER_STALE`).
2. **Prune first if needed.** If `GET /runs` lists ≥ 15 runs, run the prune (7.7) now so the next `POST /runs` deletes nothing (G5).
3. **Freshness gate (port of `runEnsureFresh` / `bundledDefsMatch`).** Inputs from the job package: `ot2.protocol = {protocolId,
   fileName, bundleHash, expectedWells, parametersSchema, labwareFingerprint, file?: {b64 | blobRef}, labware?: [{fileName, json}]}`.
   - The robot answers and the bundle matches → `ot2.protocol.checked {fresh:true}`.
   - The robot answers stale, or its analysis failed/missing, and the package carries the bundle → upload (multipart `POST /protocols`
     with the `.py` first, then each labware JSON; port of `buildProtocolForm`). Wait for analysis (2 s poll, 60 s budget), then
     verify again. Emit `ot2.protocol.resynced`; the cloud's applier repoints the robot's entry, the way `recordResyncUpload` does.
   - The robot does not answer → `OT2_OFFLINE`. **Never treat an unreachable robot as stale** (ot2-protocol.ts:1594-1604).
   - Stale, with no bundle in the package → `OT2_PROTOCOL_STALE`.
4. **Schema checks.** The analysis's `runTimeParameters` must declare `arm_cart_x` (the `STAGE_MARKER`, arm-wax-fill.ts:182) and
   `arm_scan_x` + `cartridges` (loop) → else `OT2_SCHEMA_MISSING_RTP`. Rehearsal = it declares the `REHEARSAL_RTP` (:183). Record it
   in `ot2.rtp`.
5. **RTP build (port of `loopRunForm` + the coercion half of `computeRunParameters`).** Order: schema defaults → job package
   `ot2.rtpBase` → per-loop values. `rtpBase` is computed by the cloud at job claim; see the contract change in section 12. It holds:
   calibration RTPs, rack offsets, `arm_cart_*`, `arm_cart_rotation_deg`, `dispense_depth`, per-hole `dx/dy/dz`, `arm_scan_*`, channel
   booleans, and gate volumes (omitted for rehearsal). The per-loop values are `cartridges`, `tiprack_refilled`, and
   `bims_next_tip_index` / `bims_tip_exact` from the local tip cursor (when declared). Values are coerced to the schema types
   (`bool`/`int`/`float`/`str`). Only declared names are sent. Every int/float is range-checked against the schema min/max (port of
   `assertFormWithinSchema`, same message text) → `OT2_RTP_OUT_OF_RANGE`. Emit `ot2.rtp {values, hash}`.
6. **Start record.** `POST /ot2/loop/file` with `{seq:0, loop: loopId, cart:1, action:'start', barcode:null, arm_pi_urls:[<cable
   URL>], run_id:null}`. This is required: there is no queue fallback, because the queue is the cloud. Failure →
   `OT2_START_RECORD_FAILED`. Then `POST /ot2/loop/instruction` with the same record (non-fatal on failure; the protocol reads the start
   from the file).
7. **Ownership marker** (7.5): write `/data/line-controller/owner.json`.
8. **Create** `POST /runs {data:{protocolId, runTimeParameterValues, labwareOffsets: package.ot2.labwareOffsets ?? []}}` → `runId`
   (`ot2.run.created`). Failure → `OT2_RUN_CREATE_FAILED`, then step 9 is not attempted and the marker is cleared.
9. **Play** within 10 s of the create (H2): `POST /runs/{id}/actions {data:{actionType:'play'}}` → `playing`. If play fails, `DELETE
   /runs/{id}` (the run never started, so no post-run motion, §4.7) and `OT2_PLAY_REFUSED`.
10. **The verb completes at `playing`** (LINE-05). From here the watcher (7.4) publishes `probing`, `calibrated` and `parked(1)` as
    `ot2.marker` events, and the sequencer waits with `park(1)` or acts on `may_arm_move(grabWant(1))`. An operator pause (NO TIP,
    rack exhausted, calibrator missing) emits `ot2.operator_pause` and puts the state in `fault`. The handle's timeout is suspended
    while the operator pause stands (configurable `operatorPauseCountsAgainstTimeout=false`). A human resumes from the local page
    (LINE-09) through `resume_operator_pause()`, a thin wrapper over `play` that only applies when `phase == operator_pause`.

### 7.3 `scan_cart`, `fill_cart`, `skip_cart`, `end_loop` — the instruction handshake (port of `writeInstruction` + `resumeRun`)
For each: `seq = last + 1`, record `{seq, loop, cart, action, barcode}`.
1. `POST /ot2/loop/instruction` with `run_id`. The protocol long-polls it over the cable and acts within ~2 ms of the resume.
2. Mirror to the file with `POST /ot2/loop/file`. Do not wait if step 1 succeeded; await it if step 1 failed.
3. **Then** resume (`play` if the run is `paused`; skip if `running`, port of `resumeRun`). The order matters: the record must be in
   place before the resume, or the protocol's first poll misses it and burns up to 60 s.
4. Watch for the milestones in 5.4. `ot2.instruction.served` (from `/ot2/loop/events`) confirms the protocol took it. If the run
   pauses `NO_INSTRUCTION <cart>` after step 3, the record was not delivered: re-set it once (same seq), resume, and on a second miss
   fault with `OT2_NO_INSTRUCTION`.

The scanner device's `read(run_id, cart)` reads the barcode once `at_scan_for(cart)` holds, with
`GET /ot2/loop/scan?run_id=&cart=&wait_s=20`. That path is: the arm Pi raises the scan request at the announcement → the daemon's
`arm_pi_scan_loop` → `scan_with_retry` → result posted back. A wait that returns no result is retried once; then `read` completes with
`barcode:null, error:'no scanner answer'`. The sequencer decides: re-scan (`scan_cart` again writes another `scan` record, and the
protocol stays at the scan point, :1494-1499), `skip_cart`, or `end_loop`.

`fill_cart` checks the `ARM CART <cart> FILLED <barcode>` comment against the instruction's barcode (`OT2_BARCODE_MISMATCH`).

### 7.4 Watching the run (port of `readRunPause`; the source for `state()`)
- A watcher thread per active run loops on `GET /ot2/run/{runId}/wait?fp=<last fp>&timeout_s=20`. That is ot2_link's own read: the
  status, the centred page with a tail re-read, the waits and markers, and the fingerprint. The torn-read guard is applied **here too**:
  if `status=='running'` and a `waitForResume` is `running`, re-read up to 3× at 150 ms (port of `tornPauseRead`). The arm Pi's
  `read_pause` does not apply this guard (*inference from :445-498*), so the driver must.
- `GET /ot2/loop/events?limit=50` is read after every `wait` return and whenever an instruction is set. Announcements reach the Pi
  slightly before the command log shows them; they are used **only as a hint to re-read**, never as the gate. The gate is the command
  log, as today.
- Fallback, when the arm Pi is unreachable: the same read implemented locally over `Direct` (a port of `readRunPause`, 50-command
  page, tail re-read), polled every 250 ms.
- **External-kill detection.** A transition to `stop-requested`/`stopped` the driver did not request, or the run disappearing, raises
  `ot2.run.killed_externally`. The evidence comes from the same read cycle: `GET /maintenance_runs/current_run` (a maintenance run
  appeared?), the daemon's `GET /ot2/calls` journal, the run's `actions` list (`GET /runs/{id}` → `data.actions[]`, whose `actionType`
  and `createdAt` reveal who stopped it and when).

### 7.5 Guards against bystanders (the known hazards)

| # | Hazard | Where | Guard (Phase A) | Owner |
|---|---|---|---|---|
| H1 | BIMS opening a maintenance run **stops and deletes a paused protocol run** (Jog, Stage/Deck Calibration, sweep, Calibrate Tip from BIMS) | `ot2-protocol.ts:466-483`, `ACTIVE_RUN_STATES` :428, :505-506 | (a) Cloud lease: while a line lease covers robot R, BIMS refuses every maintenance-run open and every run action on R with `409 LINE_LEASED` (`src/routes/api/opentrons-lab/robots/[id]/maintenance/+server.ts`, `src/lib/server/opentrons/maintenance.ts`, `src/lib/server/opentrons/proxy.ts` run actions). Specified in LINE-10; **required before any LC run on R**. (b) Robot-side owner marker (below), honoured by the daemon. (c) Detection (7.4). | LINE-10 + this PRD |
| H2 | Daemon idle-run auto-clear (idle > 600 s) and the `stop-requested` clear when a maintenance op needs the engine | `ot2-bridge.py:1081`, `:1095-1144`, tiers :1152-1192 | The driver plays ≤ 10 s after create (7.2.9), so it never owns an idle run older than 600 s. The daemon also refuses to clear a run named in a fresh owner marker (edit below). | this PRD |
| H3 | Daemon robot-server restart (auto-heal tier 2; manual "force") kills the run; `force` allows it when `/runs` is unreadable | `:935-957`, `:1064-1076` | The daemon refuses **any** restart (force included) while the owner marker is fresh, unless the payload carries `overrideLineLease:true`. That override is only sent by the LC's own local page after an operator confirms "the loop will be lost". The driver itself never requests a restart. | this PRD |
| H4 | Daemon `auto_resume_run` resumes the first pause after play | `:1978-2008` | Only BIMS enqueues it. The cloud lease (H1a) blocks that for leased robots. The daemon also ignores `auto_resume_run` for the owner-marker run. | this PRD |
| H5 | The arm Pi `loop_driver` or BIMS `writeInstruction` overwrites the broker slot | `ot2_link.py:501-550`, `arm-wax-fill.ts:2123` | `is_fresh` rejects a foreign `loop` (protocol :219-226), so a foreign record never acts, but it can displace ours. Preflight refuses when the loop driver runs. The cloud lease blocks BIMS loop actions. The driver re-sets its record if `/ot2/loop/state` shows another loop's record. | this PRD + LINE-10 |
| H6 | Opentrons App / a person on the robot's own UI | — | Detection only (7.4) and an SOP line (LINE-12). | LINE-12 |
| H7 | Stopping or failing a started run makes the gantry drop the tip and home (uncommanded motion) | §4.7 | See 7.6. | this PRD |

**Owner marker.** A JSON file on the robot, `/data/line-controller/owner.json`:
`{lineId, runId, loopId, lcVersion, writtenAtRobot: <robot ISO time>, leaseS: 120}`. It is written at create (7.2.7, runId filled
after create) and renewed every 30 s while the run is non-terminal. It is cleared (deleted) after `end_loop`/`abort` completes. The
daemon treats it as fresh when `now(robot) − writtenAtRobot < leaseS` **and** `runId` equals the current run. It is a plain file so the
daemon reads it with no network. If the controller dies, it goes stale within 120 s and today's behaviour returns, which is the
fallback rule (README rule 4). The write goes through ot2_link's SSH writer, whose allow-list must grow by this one path (existing-file
edit, section 8).

### 7.6 `abort` and post-run motion
- `mode='graceful'`, allowed only at `parked(i)` or `at_scan(i)`: send `end` (7.3). This is the normal finish: tip back to the tube,
  tip to trash, home. The gantry motion is the protocol's own, already sequenced against the arm.
- `mode='stop'`, any phase: `POST /runs/{id}/actions stop`. Cable first; if that fails within 1 s, `Direct` LAN; if both fail, emit
  `ot2.fault OT2_OFFLINE` and keep retrying every 2 s for 30 s. Emit `ot2.fault OT2_POST_RUN_MOTION` **before** sending, so the
  sequencer knows the gantry will move (HA-D4). Until the run reaches a terminal status **and** a further `postRunSettleS` (default
  20 s; set by E3/E6) has passed with no new `GET /runs/{id}/currentState` position change, `may_arm_move` returns false for every
  want. The arm side of an abort is LINE-04's job. The driver's contract is that it reports this window truthfully.
- Never stop a run that is not ours.
- After any non-`end` termination: set `mustHome=true` (*inferred*), mark the tip state unknown, and refuse `prepare_loop` until the
  local page confirms "tip removed / rack checked" (LINE-09). The tip cursor also cannot be trusted past the last `TIP TRACKER` comment.

### 7.7 After the loop (port of `afterLoopEnded`)
1. Read the whole command log, paged (`/runs/{id}/commands?cursor=&pageLength=100`, max 20 000 like `MAX_COMMANDS`). Write it to
   `data/blobs/<jobId>/ot2-run-<runId>.jsonl.gz`, compute its sha256 and queue `PUT /api/line/v1/blobs/{jobId}/ot2-run-<runId>.jsonl.gz`
   (`ot2.command_log.uploaded`).
2. Fill profile: a Python port of `profileRun` (`src/lib/robot-arm/run-profile.ts`), landmarks from the job package (stage, scan point,
   calibrator XY). The result is written next to the blob and summarised in `ot2.fill_profile`. **The cloud stays authoritative.** The
   applier recomputes with the TS `profileRun` from the uploaded log and caches it on `ArmWaxFillRun.fillProfile`, as today. The local
   copy is for the local page while offline. A golden test keeps the two equal (section 9).
3. Prune: port of `prunePlan` + `pruneRobotStore` (`KEEP_RUNS = 5`). The registered-protocol set comes from the job package
   (`ot2.registeredProtocolIds`) plus the run's own protocol. Skipped while any run is non-terminal. Budget 60 s. Emits `ot2.prune`.
4. Delete the owner marker.

### 7.8 Movement Log rows
A reader thread (a port of ot2_link `_Stream._loop` :909-950: cursor, `pageLength=100`, back-off 0.2/1/3 s) emits `ot2.commands`
batches of ended commands while the run is current. It uses the same body as today's `/api/robot-arm/ot2-commands`, so the cloud
applier reuses `ot2Docs`/`insertOt2Docs`. Row ids are run + command index, so the duplicate rows that today's arm Pi stream may still
push straight to BIMS during the shadow phase are harmless. Section 8 adds an env switch to turn that stream off once the LC is the
default.

### 7.9 Lift mode option (G7; protocol variant, not a protocol edit)
A new protocol file `line-controller/protocols/Wax_Filling_GEN7_ArmStage_LC.py` (contract change: a new place for LC-variant
protocols). It is a copy of the stage protocol with two added RTPs:
- `lift_mode` (str choice): `home` (today, default), `retract` (the `retractAxis` engine command on the mount's Z, same hook as
  `_resolve_lift`), or `direct`.
- `safe_travel_z` (float, deck mm): from the job package's taught clearance, never hard-coded. Required when `lift_mode=='direct'`.
  Else refuse before motion.

`direct` = `move_to(Point(cur.x, cur.y, safe_travel_z), force_direct=True)` and nothing else. The next planned move then travels at
the current height. *Inference: the OT-2 planner arcs at max(origin z, min travel z), so it stays at `safe_travel_z`. HA-D10, E7.* The
variant is deployed only to the bench robot until E7 passes, and only behind `drivers.ot2.protocolVariant = 'lc'`. Expected saving if
`direct` works: 8–14 × (2.24 s − t_direct) per run. E1 measures `t_direct` and `t_retract`.

## 7B. Design — Phase B (gated; build only if LINE-13 E1, E2, E3, E4, E7 justify it)

**Gate.** Phase B is built only if E1 shows the HTTP command path is faster or safer per cart, **and** E2/E3 show a protocol-less run
behaves as assumed (HA-D7, HA-D4), **and** E4 shows the remote probe matches the in-protocol probe, **and** E7's one-cart A/B passes.
Otherwise Phase A stands and this section stays a design.

- **One protocol-less run per loop.** `POST /runs {data:{labwareOffsets:[…]}}` (no `protocolId`). Then `POST
  /runs/{id}/labware_definitions` for each custom definition in the job package; `loadPipette`, `loadLabware` (tip rack slot 11, tube
  rack slot 10), `home` as `protocol`-intent commands; `play` once. Every later step is `POST /runs/{id}/commands?waitUntilComplete=true&timeout=<ms>`
  with intent `protocol`. **Never a maintenance run.** A maintenance run is cleared by the daemon's auto-heal (tier 1) and by BIMS
  Jog, it conflicts with protocol runs (HA-D2/D3), and it has no run-level record.
- **Verbs map to command lists**, ported from the protocol (`fill_cart` :1303-1342, `aspirate_batch` :1226, `settle_after_aspirate`
  :1216, `dispense_batch` :1250, `park` :1241, `go_to_scan_position` :1411) and from `src/lib/robot-arm/dry-fill-plan.ts` (already a
  pure, unit-tested port: `planBatches`, `liquidHeight`, `tubeDepthFor`, `planDryFill`). The Python `fill_plan.py` is a port of
  `dry-fill-plan.ts`, with golden parity against TS-generated fixtures. Hole positions come from the job package's hole map
  (fixing charter rule 7 for this path), not from `COL_PITCH_X`.
- **Calibrator probe stays on the OT-2.** The driver asks the daemon to probe **inside the controller's run**. The daemon's
  `calibrate_tip` ATTACHED mode gains `runKind:'protocol'`, so its `send_maintenance_command` path becomes `/runs/{id}/commands`.
  The request travels over the cable the way the scanner does: a new long-poll pair on the arm Pi, `GET /ot2/loop/probe-request`
  (daemon) and `POST /ot2/loop/probe` (result), mirroring `scan-request`. The probe speeds are a payload field. E4 decides 2.0/7.0
  (daemon) vs 5/20 (protocol).
- **Failure semantics.** A failed command fails the run (HA-D4): the tip is dropped and the gantry homes. The driver emits
  `OT2_RUN_FAILED` and `OT2_POST_RUN_MOTION`. Recovery = a new run with a new tip, after the sequencer has made the arm safe. This is
  a recovery Phase A lacks: Phase A's loop is over when its run fails.
- **Lift** = `retractAxis` or a direct `moveToCoordinates(forceDirect, z=safe_travel_z)`, per E7.
- **Records.** The run's command log has the same shape, so 7.7/7.8 apply unchanged. Markers become driver events
  (`ot2.marker` with `seenVia:'driver'`), because there is no protocol to comment.
- **Coexistence.** The run is `running` with an empty queue between verbs (HA-D7). If E2 shows it reads `idle`, the owner marker
  (H2) is mandatory, not belt-and-braces.

## 8. Existing files touched (precise; all behind flags, all listed in `docs/line/REASSEMBLY.md`)

Phase A:
1. `services/robot-arm/src/server/ot2_link.py`
   - `write_robot_file` (:826-849) / `POST /ot2/loop/file` (:851): accept a `path` field limited to an allow-list `{ARM_LOOP_FILE,
     "/data/line-controller/owner.json"}` (default `ARM_LOOP_FILE`, so today's callers are unchanged). Add `DELETE
     /ot2/loop/file?path=` for the owner marker only.
   - Stream (:858-950): new env `OT2_STREAM_TO_BIMS` (default `1`, unchanged). `0` stops the BIMS push. Used at cut-over (default stage).
2. `scripts/ot2-bridge.py` → version `ot2-bridge/1.8.0`:
   - New `_line_owner()` reads `/data/line-controller/owner.json` (absent or invalid → None).
   - `clear_stale_protocol_run` (:1095-1144) refuses to clear the owner run.
   - `restart_robot_server` (:935-957) refuses while the owner marker is fresh, including `force`, unless `overrideLineLease`.
   - `execute_auto_resume_run` (:1978) skips the owner run.
   - `execute_http` (:1550) refuses `POST /runs/{owner}/actions` and `DELETE /runs/{owner}` while fresh.
   - With no marker file, behaviour is byte-for-byte as 1.7.0.
3. LINE-10 owns the cloud-lease checks in `src/routes/api/opentrons-lab/robots/[id]/maintenance/+server.ts`,
   `src/lib/server/opentrons/maintenance.ts` and the run-action proxy. Listed here because Phase A **must not** run on a robot until
   they land.

Phase B only:
4. `services/robot-arm/src/server/ot2_link.py`: `/ot2/loop/probe-request`, `/ot2/loop/probe` (a mirror of scan :753-825).
5. `scripts/ot2-bridge.py`: `calibrate_tip` `runKind:'protocol'`; an arm-Pi probe link thread (a mirror of `arm_pi_scan_loop`).

Nothing in `src/lib/server/arm-wax-fill.ts`, `run-lifecycle-records.ts`, `ot2-protocol.ts` or `protocols/` changes.

## 9. New files

```
line-controller/drivers/ot2/__init__.py
line-controller/drivers/ot2/driver.py          # Ot2Driver(Driver): verbs, handles, state, events
line-controller/drivers/ot2/transport.py       # ArmPiLink, Direct; timing rows
line-controller/drivers/ot2/markers.py         # parse_arm_pause, parse_arm_comment, arm_may_move, at_scan_for, parked_for, torn_pause_read
line-controller/drivers/ot2/pause_read.py      # read_run_pause (local port) + ArmPi wait wrapper with torn-read guard
line-controller/drivers/ot2/watcher.py         # per-run watcher thread, external-kill detection
line-controller/drivers/ot2/instructions.py    # handshake (set, mirror, resume, re-set once)
line-controller/drivers/ot2/run_start.py       # preflight, freshness (bundled_defs_match), upload, schema checks, create/play
line-controller/drivers/ot2/rtp.py             # loop_run_form, coerce_to_schema, assert_within_schema
line-controller/drivers/ot2/scanner.py         # /ot2/loop/scan long-poll + retry
line-controller/drivers/ot2/owner_marker.py    # write/renew/clear
line-controller/drivers/ot2/command_stream.py  # ot2.commands batches
line-controller/drivers/ot2/post_run.py        # command-log blob, profile, prune
line-controller/drivers/ot2/profile.py         # port of run-profile.ts profileRun
line-controller/drivers/ot2/prune.py           # prune_plan, prune_robot_store
line-controller/drivers/ot2/faults.py          # codes (section 6)
line-controller/drivers/ot2/http_fill/         # Phase B only: fill_plan.py (port of dry-fill-plan.ts), commands.py, probe.py
line-controller/drivers/fake/ot2.py            # FakeOt2Driver (LINE-05 pattern) + FakeOt2Robot (an HTTP-level double of the robot + arm Pi routes)
line-controller/protocols/Wax_Filling_GEN7_ArmStage_LC.py   # lift-mode variant (7.9); bench only until E7
line-controller/tests/drivers/ot2/…            # section 10
line-controller/tests/fixtures/ot2/…           # parity fixtures + recorded runs
scripts/line/gen-ot2-parity-fixtures.ts        # proposed location (section 12): dumps TS outputs to JSON for pytest
```

## 10. Feature-flag behaviour
- BIMS `LINE_CONTROLLER_ENABLED=false` (default): nothing in this PRD runs. With the daemon at 1.8.0 and no owner marker, it behaves
  as 1.7.0. The ot2_link changes default to today's behaviour.
- `ArmWaxFillRun.driver = 'line-controller'` on a loop: the cloud does not run `startLoop`'s robot half for that loop. It issues a job
  (LINE-03) and the LC's `Ot2Driver` does the robot work. Any other `driver` value: today's path.
- LC config: `drivers.ot2.enabled` (default false), `drivers.ot2.mode = 'protocol' | 'http'` (`http` refused unless the build includes
  Phase B **and** `drivers.ot2.allowHttpMode=true`), `drivers.ot2.protocolVariant = 'stock' | 'lc'` (default `stock`),
  `drivers.ot2.liftMode` (only with `lc`), `drivers.ot2.postRunSettleS` (20), `drivers.ot2.ownerMarker=true` (cannot be turned off
  while `LINE_CONTROLLER_ENABLED`).
- Fallback: an operator can always stop the LC and run the loop the old way. The owner marker goes stale in ≤ 120 s, and the BIMS
  lease is released by LINE-03/10 rules.

## 11. Test plan (pytest unless noted; all run with no hardware)
- `line-controller/tests/drivers/ot2/test_markers.py`: parity of `parse_arm_pause`, `parse_arm_comment`, `arm_may_move`, `parked_for`,
  `at_scan_for`, `torn_pause_read` against `tests/fixtures/ot2/marker_cases.json`. That file is produced by
  `scripts/line/gen-ot2-parity-fixtures.ts` from the cases in `src/lib/robot-arm/arm-loop-protocol.test.ts`, plus extra
  edge cases (FILLED then CLEAR, NO_INSTRUCTION after AT_SCAN, LOOP END).
- `test_pause_read.py`: centred page shorter than total → tail re-read; torn read retried 3× then accepted; a non-ARM pause →
  `operator_pause`; terminal status short-circuits; arm Pi `wait` fingerprint loop with the guard applied.
- `test_rtp.py`: `loop_run_form` parity with the TS `loopRunForm` fixture (rehearsal omits gate volumes; per-hole names via
  `holeOffsetParamNames`); coercion; out-of-range message text equal to `assertFormWithinSchema`; undeclared names dropped.
- `test_freshness.py`: match → fresh; mismatch → upload → verify; analysis failed → upload; **robot unreachable → OT2_OFFLINE, never an
  upload**; stale with no bundle → `OT2_PROTOCOL_STALE`.
- `test_instructions.py`: set-before-resume order; broker down → the file is awaited; NO_INSTRUCTION after set → one re-set, then
  fault; idempotent `cmd_id`; a foreign record in the broker → re-set.
- `test_verbs_fake_robot.py`: full loops against `FakeOt2Robot`: 1, 3 and 24 carts; scan miss → rescan → skip; operator pause NO TIP
  mid-start; external stop (a maintenance run appears) → `ot2.run.killed_externally`; stop mid-fill → `OT2_POST_RUN_MOTION` and
  `may_arm_move` false through the settle window; robot offline mid-loop → `offline` status, no instruction lost.
- `test_guards_owner_marker.py`: write/renew/clear timing; marker stale after 120 s with a frozen LC clock.
- `test_prune.py`: `prune_plan` parity with the `robot-prune.ts` fixture; nothing pruned when a run is non-terminal; budget.
- `test_profile.py`: Python `profile_run` equals TS `profileRun` on three recorded command logs (fixtures exported from completed
  loops' `ArmWaxFillRun` + robot logs by a read-only script; no secrets).
- `test_command_stream.py`: cursor paging, back-off, batch ≤ 500, body shape equal to the `ot2-commands` route's.
- `scripts/test_ot2_bridge_line_owner.py` (new, next to `scripts/test_ot2_bridge_server.py`): the daemon refuses clear, restart
  (incl. force), auto-resume and an `http` stop for the owner run while fresh; a stale or absent marker → 1.7.0 behaviour.
- `services/robot-arm/tests_local/test_ot2_link_line.py`: the file-path allow-list (an off-list path → 400), `DELETE`,
  `OT2_STREAM_TO_BIMS=0`.
- Fake: `FakeOt2Driver` replays recorded timing (LINE-05 format) from the Nov 3–19 loops' Movement Log: per-marker durations
  (start→CALIBRATED, PARKED→AT_SCAN, AT_SCAN→FILLED→CLEAR→PARKED, end→LOOP END) with their spread, plus injected faults (NO TIP,
  scan miss, external stop). The LINE-05 simulator runs the LINE-04 sequencer against it.
- Phase B (when built): `test_fill_plan_parity.py` (vs `dry-fill-plan.ts` fixtures), `test_http_fill_fake.py`.
- Vitest: none new for Phase A. LINE-10 owns the lease tests.

## 12. Proposed contract changes (README §3)
1. **Verbs: adopt LINE-05 C-8** (`park` = wait, `skip_cart`, `stop_run`, `home_gantry`, scanner `read(run_id, cart)`). Keep
   the charter's `abort` as an operator-level composition (section 5.4). The README §3.3 verb list should be updated to say so.
2. **Add verb `request_tip_swap(mode)`** and helper `resume_operator_pause()` (the operator presses Resume on the local page after
   fixing a NO TIP).
3. **Observable-command milestones**: `CommandHandle` (LINE-05) must carry named milestones (`filled`, `clear`, `at_scan`, …) the
   sequencer can wait on before completion. `fill_cart` is useless to the sequencer without `filled`.
4. **Job package `devices.ot2` block**: `expected {name, robotServer}`, `protocol {protocolId, fileName, bundleHash, expectedWells,
   parametersSchema, labwareFingerprint, file?, labware?}`, `rtpBase` (computed by the cloud with the existing
   `computeRunParameters`/`calibrationRtpValues`/`rackOffsetRtpValues` minus the per-loop keys), `labwareOffsets`,
   `registeredProtocolIds`, `landmarks` (for the profile), `tipCursor {rack, nextIndex, exact}`, `safeTravelZ?`, and, for Phase B,
   `holeMap` and the labware definitions.
5. **Event types** in section 5.5 for the LINE-03 catalog. `ot2.commands` keeps today's `/api/robot-arm/ot2-commands` body.
6. **New code places**: `line-controller/protocols/` (LC protocol variants) and `scripts/line/` (TS fixture generators for Python
   parity tests). Charter rule 2 lists neither.
7. **Robot-side owner marker** `/data/line-controller/owner.json` is a shared contract between the LC, the daemon (≥ 1.8.0) and ot2_link.

## 13. Hardware assumptions (proposed, HA-D prefix; to merge into `docs/line/HARDWARE-ASSUMPTIONS.md`)

Where a row duplicates a register id in `docs/line/HARDWARE-ASSUMPTIONS.md` (HA-01…HA-27), the register id wins at merge. The overlap
table is in LINE-13 §4b.

| Id | Assumption | Code that depends on it | Settled by |
|---|---|---|---|
| HA-D1 | The robot keeps ≤ 20 runs and `POST /runs` deletes the oldest when full; deleting terminal runs and unregistered protocols while a run is current is harmless (≈ register HA-04) | 7.2.2, 7.7.3 | spec + E10 |
| HA-D2 | A **paused** protocol run makes `POST /maintenance_runs` fail with a "protocol run is active / not idle" conflict (so BIMS's opener reaches `clearStaleProtocolRun`) | H1, 7.5 | E2 |
| HA-D3 | Creating or playing a protocol run while a maintenance run is open is refused (or clears the maintenance run); which one | 7.2.1, Phase B | E2 |
| HA-D4 | On OT-2 / robot-server 8.7.0 a failed command fails the run (no interactive recovery), and stop or fail of a started run drops the tip and homes within seconds | 7.6, Phase B failure | E3, E6 |
| HA-D5 | A robot-server restart or crash loses the run, causes no motion of its own, leaves the tip on, and requires a home before the next motion; `GET /runs/{id}/currentState` reports tip state while a run is current | 7.6, `mustHome`, `tipOn` | E6 |
| HA-D6 | The cable link (RTT ~2 ms) keeps working with Wi-Fi/Starlink down; pulling it leaves a paused run paused and a running run running; the protocol falls back to the file within 10 s (`ARM_LOOP_HTTP_BACKOFF_S`) | 7.1, 7.3 | E6 |
| HA-D7 | A protocol-less run, once played, stays `running` with an empty queue for hours, accepts `protocol` commands with `waitUntilComplete`, and is never auto-cleared | Phase B | E1, E2, E9 |
| HA-D8 | Per-command HTTP round trip over the cable: ≤ 80 ms median, ≤ 250 ms p99, for `moveToCoordinates`/`aspirate`-class commands in a protocol-less run, excluding motion time | Phase B gate | E1 |
| HA-D9 | The daemon's serial scanner read works while an HTTP (protocol-less) run holds the gantry at the scan point (no maintenance run needed) | Phase B scan | E8 |
| HA-D10 | `retractAxis` (OT-2 Z) is faster than `home` Z (~2.24 s); a direct Z move to a taught `safe_travel_z` followed by planned moves stays at or above that height | 7.9 | E1, E7 |
| HA-D11 | The robot clock offset vs the controller is measurable to ±10 ms over the cable (`/system/time`), and command timestamps are on that clock | 5.5, 7.8 | E5 |
| HA-D12 | The daemon's probe at 2.0 mm/s (approach 7.0) gives the same adjust as the protocol's 5 mm/s (approach 20), within ±0.05 mm, and an HTTP-driven probe repeats as well as the in-protocol one | Phase B probe | E4 |
| HA-D13 | SSH file write over the cable (`write_robot_file`) completes in < 1 s and `/data` survives reboot | 7.2.6, owner marker | E0 |
| HA-D14 | The target OT-2 runs the bridge daemon ≥ 1.7.0 with `ARM_PI_URLS` set (scanner over the cable) | 7.3 scan | E0 (inventory) |

## 14. Rollout and fallback
1. **Fakes only**: the LINE-05 simulator runs the sequencer against `FakeOt2Driver`; all section 11 tests are green.
2. **Bench, non-production robot (B14 or R04), air only, no cart, arm parked with torque off** (LINE-13 E0–E3, E5, E6, E8): the driver
   runs the p300 rehearsal protocol through full loops with synthetic "carts" (the scanner reads a printed test barcode taped at the
   scan point). The daemon is at 1.8.0 on that robot only. The cloud lease checks (LINE-10) are live.
3. **Shadow on the line**: BIMS drives as today. The LC driver runs **read-only** (watcher, command stream, no commands) on the same
   run and compares its phase/`may_arm_move` against BIMS's audit rows (`arm_wax_fill.*`). Target: 0 disagreements over ≥ 20 loops.
4. **One loop**, then **one shift**, then **default** (README §5), each with Jacob's go. A rehearsal loop (p300, air) comes first at
   each stage.
5. **Fallback**: stop the LC, wait for the owner marker to go stale (≤ 120 s) or delete it from the local page, release the lease, and
   run the loop from BIMS as today. Nothing in Phase A changes the protocol, the daemon's default behaviour or BIMS's loop code, so the
   fallback is the current system.

## 15. Acceptance criteria
- All section 11 tests pass in CI with no hardware. Parity fixtures cover every case in `arm-loop-protocol.test.ts`.
- On the bench robot: 20 consecutive rehearsal loops of 3 carts, each starting from `prepare_loop` and ending at `end_loop`. Zero
  internet calls during each loop: the LC host's egress is blocked by firewall for the test, apart from the uploader, which is paused.
  Zero `OT2_NO_INSTRUCTION`, and every `ot2.commands` row present (count equal to the run's `totalLength`).
- The handshake overhead (instruction set → resume → the protocol's first command after the pause) is ≤ 0.5 s median on the cable. The
  review's figure for the cloud path is 9–10 s per cart for all handshakes.
- Each guard demonstrated on the bench:
  - BIMS Jog on a leased robot → 409, and the run survives.
  - A daemon sweep request → refused, and the run survives.
  - A daemon restart (incl. force) → refused while the marker is fresh.
  - An external stop from the Opentrons App → `ot2.run.killed_externally` within 1 s.
- `abort(stop)` during a fill: the post-run motion is observed and reported, and `may_arm_move` stays false until it has settled (E3/E6
  numbers recorded).
- The profile golden test passes. The cloud recompute from the uploaded blob equals the local summary.
- Prune: after 30 loops the robot lists ≤ 6 runs, and no loop start ever deleted a run.

## 16. Open questions
- **Q1 (charter rule 7).** The stage protocol hard-codes cartridge pitch (`:67-71`). Phase A wraps it as a frozen, hashed artefact, so
  the geometry is "data in the bundle". Is that acceptable until the welded-acrylic cartridge, or must the LC variant take a hole map
  RTP now? Proposal: accept for Phase A; Phase B takes the hole map from the job package.
- **Q2.** Should the LC be allowed to re-upload a stale protocol (7.2.3), or must a stale bundle be fixed in BIMS before the job is
  claimed? Proposal: allowed (offline-first), with `ot2.protocol.resynced` making the cloud repoint the entry. Jacob to decide.
- **Q3.** `postRunSettleS` default (20 s) is a guess until E3/E6 measure the stop → drop-tip → home sequence.
- **Q4.** Where does the LC live: on the arm Pi (`ArmPiLink` is localhost) or on a LAN box (the cable is reachable only through the arm
  Pi)? This affects `Direct` stop reachability. If LAN box: is a LAN path to the robot required for every robot? (LINE-00.)
- **Q5.** Should the arm Pi's `read_pause` gain the torn-read guard, so the driver does not have to re-read? That is a small edit to
  `ot2_link.py`; proposed for a Phase-0 fix on master, since BIMS's cable path would benefit too.
- **Q6.** The arm Pi has no clock battery and came up 19 min behind until NTP synced (progress.txt 2026-11-10). If the LC runs there,
  `lineTime` is wrong until NTP during an uplink outage. Is a GPS/RTC hat or the OT-2's clock the fallback reference (E5)?
