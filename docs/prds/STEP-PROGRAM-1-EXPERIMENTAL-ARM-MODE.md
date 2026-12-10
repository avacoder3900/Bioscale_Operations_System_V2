# STEP-PROGRAM-1 — Experimental Robot Arm Mode (Step Programs)

Status: building (2026-12-04, branch `feat/step-program-mode`). Owner: Alejandro.
Contract files: `src/lib/step-program/types.ts`, `src/lib/step-program/{compile,check,simulate}/index.ts`,
`src/lib/server/step-program/service.ts`. Change them only together with this spec.

## 1. What This Is And Why

A second, **experimental** way to run the robot-arm wax line. The OT-2 is no longer driven by a large
Python protocol plus a BIMS handshake. BIMS compiles a **Step Program**: every OT-2 move and every arm
play as a list of steps on two tracks, OT-2 and Arm, that meet only at named signals. A **runner on
the OT-2's own Pi** executes it: OT-2 commands go to `localhost:31950`, arm commands go over the USB
cable to the arm Pi. BIMS is only needed to download the program and to watch the run.

Data from the 63 loops recorded 2026-10-28 → 2026-11-19 (90 carts asked for, 14 filled):

| Problem | Evidence | Fix in this mode |
|---|---|---|
| The OT-2 idles in pauses waiting for BIMS | ~20 s of the 59 s per filled cart (PARKED 11 s, AT_SCAN 6 s, gaps 3 s) | The runner knows the next step, so it never waits on BIMS |
| Coordination waits | 220 s per cart against 59 s of OT-2 work; 77 s before the grab plays | Two tracks with signals; each waits only where it must |
| BIMS and the robot disagree on state | ≥12 loops failed: not parked, resumed from outside, ended before cycle, run not idle, force resets | One runner owns the whole run |
| Analysis freshness gate | 6 loops never started | BIMS checks the program; no robot analysis |
| Slow fallback queue | 14 of 14 queue calls failed, 15–63 s each | Cable only; a lost cable pauses the run |
| Full lifts | 8 per cart, 11 s median, 21 s worst | Optional Safe Travel Height, proven by the check (§6.6) |
| Fixed delays | 3–14 s per cart | Every delay is an editable step |
| BIMS link spikes | 0.4 s median, up to 30–50 s | BIMS never paces a run |

## 2. Hard Rules

1. **The original Protocol mode is untouched.** These must not change in behaviour:
   - `protocols/*.py`, `scripts/ot2-bridge.py` and its install files, `services/robot-arm/**` (arm Pi code)
   - `src/lib/server/arm-wax-fill.ts`, `arm-loop-drive.ts`, `ot2-arm-link.ts`, `robot-arm-animation.ts`,
     `robot-arm-motion.ts`, `src/lib/server/opentrons/**`, `src/lib/robot-arm/**` (they may be *imported*)
   Allowed edits to shared files are **additive only**, each listed in §4 under its owner.
2. Builders never contact a robot, a Pi, or production services. The only production access allowed is
   **read-only** database reads to build the golden fixture (§6.7), using `MONGODB_URI` from `.env`.
3. No OT-2 software updates, ever (Alejandro, 2026-12-04).
4. Repo rules apply (CLAUDE.md): `requirePermission` on every load/action, `connectDB`, `.lean()`, JSON
   round-trip, AuditLog on every mutation, nanoid `_id`, `_id: false` on subdoc arrays, no new index
   created on boot (list new indexes in the final report for `scripts/ensure-indexes.ts`).
5. UI text: Capitalize Every Word in titles/buttons/labels/chips/headers; no explanatory sentences or hint
   lines; no emojis; status/error messages stay short. Yellow only for warnings.
6. Gate: `npm run check` (no new errors vs. the branch baseline) and the unit tests that cover the change.
   Never run `npm run build`.

## 3. Architecture

```
BIMS (Vercel + Mongo)                      OT-2 Pi                                   arm Pi
 Teach ▸ Step Programs: compile, check,     ot2-step-runner (systemd, /data)          robot-arm.service :8000
   edit, archive                             ├ assignment long-poll (BIMS)             (unchanged)
 Run ▸ Setup: Run Mode                       ├ executor: OT-2 track ─ localhost:31950
 Run ▸ Step Program panel: start,            │           arm track  ─ cable ──────────▶ 169.254.42.1:8000
   pause/resume/stop, live view              ├ control long-poll (BIMS)
 /api/agent/step-runner/* (AGENT_API_KEY)   ├ journal → event uploader (BIMS)
                                             ├ arm-link watchdog (1 s)
                                             └ heartbeat (10 s, robot /health versions)
                                            ot2-bridge (unchanged) owns the gantry scanner;
                                            the runner reads it via 127.0.0.1:31960/bridge/scan
```

## 4. Ownership (who edits what)

| Builder | Owns (creates/edits) | May add to (additive only) |
|---|---|---|
| **A Check+Sim** | `src/lib/step-program/check/**`, `simulate/**`, `tube-model.ts`, `__vectors__/**` | — |
| **B Compiler** | `src/lib/step-program/compile/**`, `__fixtures__/**`, `scripts/step-program/**` | — |
| **C Server** | `src/lib/server/step-program/**` (fills `service.ts`), `src/lib/server/db/models/step-program*.ts`, `robot-software-version.ts` model, `src/routes/api/agent/step-runner/**` | `models/index.ts` (export lines); `arm-wax-fill-settings.ts` (one field `runModeByRobot`); `robot-link-sample.ts` + `services/robot-link/heartbeat-sample.ts` (record robot software version) |
| **D UI** | `src/routes/manufacturing/cart-mfg/robot-arm/teach/+layout.svelte`, `teach/step-programs/**`, `src/lib/components/step-program/**`, `src/routes/api/robot-arm/step-runs/**` | `run/+page.svelte`, `run/+page.server.ts` (new section + actions + a start guard) |
| **E Runner** | `services/ot2-step-runner/**` | — |

The contract files are mine (the orchestrator). A builder that needs a contract change stops and reports it.

## 5. Inputs (what the compiler reads; C resolves them)

Exactly the values the protocol mode sends today (resolved the same way, through the same helpers):

| Input | Source | Today's code |
|---|---|---|
| cart x/y/z, rotation, 12 hole offsets, dispense depth, scan x/y/z | `ArmWaxFillCalibration` (`_id` = robotId) | `arm-wax-fill.ts` `loopRunForm` :2931-2965 |
| channels, gate volumes, chainGrab, animations | `ArmWaxFillSettings` (`_id: 'default'`) | same |
| calibrator x/y, zCal, maxTipAdjust, minTipClearance | `TipCalibratorFixture` via `loadCalibratorFixture` | `opentrons/calibration-rtps.ts` :100-185 |
| useTipCalibration = true, global offsets 0 | hard-coded today | `calibration-rtps.ts` :77-95 |
| tip/tube rack load names, definitions, offsets | `rackLoadNamesFor`, `LabwareDefinition`, `rackOffsetRtpValues` (`arm_line_labware_offsets`) | `run-lifecycle-records.ts` :662-673; `deck-calibration/rack-offsets.ts` :265-297 |
| first tip index, exact flag | `nextStudioTipWell` | `opentrons/tip-cursor.ts` :39-68 |
| aspirate remainder, dead volume, tube table, flow rates, delays | the `.py`'s defaults and constants | `protocols/Wax_Filling_GEN7_ArmStage.py` |

Dry fluid = the rehearsal: same moves, `draw:false` everywhere, the p20 stays (no p300 swap).

## 6. Compiler (B)

`compileArmWaxLine(inputs, options, ctx)` is pure. It reproduces `Wax_Filling_GEN7_ArmStage.py` move for
move; read the `.py` and mirror it, function by function. Hole targets come from `stageTargets()` in
`src/lib/robot-arm/stage-geometry.ts` (the TS twin of the `.py`'s `stage_targets`).

### 6.1 OT-2 track (N carts)

- **Start-Up**:
  - `home`, then `lift` and `pickUpTip next`.
  - `probeTip` (§6.4), which sets `adjust`. Then `signal calibrated`.
  - `park_for(1)`:
    - `lift` → `moveToWell tube top` → `aspirate` the first batch (`tubeModel`)
    - `delay afterAspirate` (wax only)
    - settle ritual: `moveToWell top(-2.3)`, `delay settle`, `touchTip vOffset -2.3`, `dispenseToWell 0.25 @ 0.5×` (wax only)
    - `park`
- **Cart i**:
  - Arrive and scan: `waitFor onStage:i` → `lift` → `move scan` (planned; z = scan z − tip length, as `go_to_scan_position`).
  - Decide: `scanBarcode i` → `checkCart i` → `signal decided:i`.
  - Then `ifDecision i`:
    - **fill**: `fill_cart`.
      - **First batch** (already in the tip): run the settle ritual, then dispense it.
      - **Later batches**: `aspirate` → `delay afterAspirate` → settle ritual → dispense.
      - **Dispensing a hole**:
        - On a batch's first hole or a row change, arrive: `lift` → `move` planned to (hole + adjust, z + 5) → `delay arriveSettle`.
        - Otherwise: `move direct` to (hole + adjust, z + 5).
        - Then `move direct` down to z − dispenseDepth, and `dispense` the gate volume @ 0.325×.
      - **End of each batch**: `lift`.
      - **After the last batch's lift**: `signal filled:i`.
      - **After each batch**: `blowOut tube top` (wax only).
      - **Then**: `cartOutcome filled`, followed by `park_for(i+1, clear_of=i)`:
        - `lift` → `moveToWell tube top` → `signal clear:i`
        - If i < N: aspirate the first batch, delay, settle.
        - `park`.
    - **skip**: `cartOutcome skipped` → `lift` → `moveToWell tube top` → `signal clear:i` → `park` (the tip still holds the batch).
- **Wind-Down** (after cart N): the `.py`'s `finish`:
  - `lift` → `moveToWell tube top` → `blowOut` (if holding wax)
  - `lift` → `dropTip`
  - `home` (when `finalHome`)
  - `signal done`.

### 6.2 Arm track

- `waitFor calibrated` → `playArm grab` → `signal onStage:1`.
- For each cart i: `waitFor decided:i` → `ifDecision i`:
  - **fill**: `waitFor filled:i` → `playArm withdraw`. When chainGrab and i < N, this is the withdraw+grab in one recording, the way `chainGrab` plays today.
  - **skip**: `waitFor clear:i` → `playArm fail`, then `playArm grab` if i < N.
  - Then `signal onStage:i+1` when i < N.
- **Composing each recording:** `buildPath` + `composeAnimationJsonl` from `src/lib/robot-arm/animation.ts`. The lead-in starts from the previous play's `endPose`; the first grab starts at its own first pose. `hold_at_end: true`.

### 6.3 Tube model (A implements `tube-model.ts`; E mirrors it in Python)

Port, verbatim, the `.py`'s:

- `source_height`: the 2 mL lookup table with linear interpolation, using `bisect_left` semantics.
- `tube_depth_for`: `aspirate_cover` 2 mm, max depth 50.25 mm below the rim, clamp to bottom + min_tip_clearance, and `None` → error.
- `park`'s fallback.

`rimZ`/`bottomZ` come from the tube rack definition well A3 plus the rack offset, exactly as
`source_well.top()/bottom()` resolve on the robot.

### 6.4 Probe (E implements; A's simulator expands it for the vectors)

`probeTip` is `pick_up_and_calibrate_tip(pick_up=False, …)` from the `.py`, with every branch kept:

- **Baseline read:** once per run, at the first probe. Send `C`, parse `x:y`. If it fails, pause with "Calibrator Baseline Unreadable"; Resume continues at 0,0.
- **`_probe_once`:**
  - X sweep from (cal_x−0.6, cal_y−6.5) at 0.1 mm per step, speed 5, up to 5 mm, until `X` is read back.
  - Y sweep from (cal_x+8.829, cal_y−7.5), the same way.
  - Exit moves.
  - `lift`.
- **Rejected because a limit was not reached:** the operator inserts a tip, so pause with "No Tip Detected" at the hover point (cal + (2, 1, 60)). Resume re-probes.
- **Rejected for any other reason:** drop, pick the next tip, probe once more. A second rejection fails the run with the `.py`'s message.
- **Calibrator port discovery:** use the `.py`'s `/dev/ttyACM*` probe with the port cache file. The scanner is a different device.

### 6.5 Delay keys

| Key | Default |
|---|---|
| `arriveSettle` | 0.3 s |
| `afterAspirate` | 2 s |
| `settle` | 3 s |

`options.delays[key]` overrides the default. Each delay is its own `delay` step with `id` containing the key.

### 6.6 Safe Travel Height (`liftMode: 'safeHeight'`)

- Each `lift` gets `toZ = safeTravelZ`, except the first lift (position unknown) and the Safe Stop's lifts, which stay a full Z home (§14.23).
- Until 2026-12-09, any lift that might overlap an arm play stayed a full Z home; §14.23 dropped that.
- `safeTravelZ` must be ≥ the top of every zone box + 10 mm. The checker refuses anything lower.
- **Default:** `'home'`, today's behaviour.

### 6.7 Golden Comparison (the proof the conversion matches)

**Building the fixture:** `scripts/step-program/export-golden.ts` exports, **read-only**, one real recorded loop into
`src/lib/step-program/__fixtures__/golden-<runId>.json`:

- the OT-2 command rows from `robot_arm_moves` (`device:'ot2'`, that run's `runId`, with `params`, in `seq` order);
- that run's run-time parameter values (the `WaxFillingRun` with that `opentronsRunId`, `startIntent.createArgs.runTimeParameterValues`);
- the decisions and probe adjusts it took, read from its comments ("Tip calibration OK: adjust x=…").

Prefer a succeeded wax loop with ≥ 2 carts; else the newest succeeded one. 2ed9b6e5 (2026-11-19) is a 1-cart example.

**The test:** a unit test compiles a program from those inputs, then `simulate`s it with the recorded decisions and probe outcome.

**Every motion, liquid and tip command must match the recording:**

- `commandType`
- coordinates, ±0.01 mm
- volumes, flow rates and speeds, ±1e-6

**Allowed differences, listed in the test with reasons:**

- the handshake commands (`waitForResume`, `comment`);
- `loadLabware` / `loadPipette` ids;
- the probe's micro-moves, which are compared as a count and an end position.

If the recording disagrees with the `.py` (a newer `.py` than the run), say so in the test and the report.

**What the compiler must take from the recording:** flow rates in µL/s, from its `aspirate`/`dispense`/`blowout`
params. Never guess.

## 7. Runner (E) — `services/ot2-step-runner/`

**Constraints:**

- Python 3.10, standard library plus `pyserial` (already on the OT-2 image). No `requests`, no pip installs.
- One process, `runner.py`, with modules as needed. It is installed to `/data/ot2-step-runner/`.

### 7.1 Lifecycle

1. **Heartbeat:** `POST /api/agent/step-runner/heartbeat` every 10 s. Body: `{deviceId, version, robot: GET /health subset {api_version, system_version, robot_serial, name}, armLink: {up, rttMs, clockOffsetMs}, state, runId}`.
   - Runner 0.5.0: during a run it also carries `run: {runId, state, reason, controlSeq, seq, current: {ot2, arm}}` and goes early (at most every 2 s) only for a run state that answers a control or pauses, resumes, stops or ends the run; step changes wait for the 10 s heartbeat. BIMS takes the live status (never a terminal one), the answered controls and the current steps from it, and answers with the newest `control`. While the ended run's journal uploads, `state` is `uploading`.
2. **Assignment:** long-poll `GET /api/agent/step-runner/assignment?deviceId=&waitMs=20000` → a `RunnerAssignment` or 204.
3. **Verify the program:**
   - `sha256(programJson bytes) == stamp`; otherwise refuse with the event `run_state failed "Program Stamp Mismatch"`.
   - Parse the JSON and check `schema`.
4. **Preflight**, each failure refusing with a short Title Case reason:
   - The robot has no current protocol run that isn't terminal: `GET /runs`, `current`.
   - No maintenance run belongs to someone else: `GET /maintenance_runs/current_run`. If there is one, refuse "Robot Busy".
   - The arm Pi answers over the cable.
   - The arm's torque is on, and its servos are within 50 steps of the first `playArm.startPose`.
   - `replay_fire` is on when any play has fires.
   - The bridge's `/bridge/scan` answers, when any step scans with `ot2-scanner`.
   - The calibrator is found, when any `probeTip.enabled`.
5. **Setup:**
   - Upload every `playArm` recording to the Pi: `POST /recordings/restore {name, jsonl, meta, replace:true}`. Keep the returned `path`.
   - Create a maintenance run, add the labware definitions and the labware offsets, then `loadPipette` and `loadLabware` (tip rack slot 11, tube rack slot 10).
   - Read the tip tracker (§7.5).
6. **Execute** the two tracks (§7.2).
7. **End:**
   - Delete the maintenance run.
   - Send `run_state completed|stopped|failed`.
   - Flush the journal.

### 7.2 Execution

**Tracks:** one thread per track. A track runs its steps in order and blocks on `waitFor` until the other track's
`signal`. `ifDecision` reads `cart.<i>.decision`; the checker guarantees it is set.

**OT-2 commands:** `POST /maintenance_runs/{id}/commands {data:{commandType, params, intent:'setup'}}` on
`localhost:31950`, header `opentrons-version: *`.

- **Mapping:**
  - `lift` → `home {axes:['rightZ']}`. With `toZ`: `moveToCoordinates` to the current x/y at `toZ`, `forceDirect:true`.
  - `move` → `moveToCoordinates {pipetteId, coordinates (+adjust when applyAdjust), forceDirect: direct, speed?}`.
  - `moveToWell` → `moveToWell`.
  - `pickUpTip` → `pickUpTip`.
  - `dropTip` → `moveToAddressableAreaForDropTip {addressableAreaName:'fixedTrash', …}` + `dropTipInPlace`.
  - `aspirate` → `moveToWell` (tube, top, −below_rim), then `aspirateInPlace`. If the plunger is not ready to aspirate, send `prepareToAspirate` at the tube top **before** descending; never inside the wax.
  - `dispense` → `dispenseInPlace`. `dispenseToWell` → `dispense`. `blowOut` → `blowout` at the well top. `touchTip` → `touchTip`. `home` → `home {}`.
  - `park` → `moveToWell` at the computed depth.
- **The simulator's expansion is the reference** for exact params. If a param shape is uncertain, mirror what the
  recorded protocol runs sent (the golden fixture shows the robot's own params).
- **Lookahead:** queue up to `runner.lookahead` consecutive motion/liquid commands with `waitUntilComplete=false`,
  then wait on the oldest (runner 0.6.7: a sliding window; before, it waited on the last of each batch).
  - The queue is flushed (wait for idle) before `probeTip`, `scanBarcode`, `checkCart`, `signal`, `waitFor`, `ifDecision`, `pausePoint`, `delay`, `cartOutcome`, any Pause/Stop, and any step that reads a variable a queued command changes.
  - Default lookahead is 1 (no queue) until it is proven on B14.
- **Every robot command** becomes a `robot_command` event: params, status, `durationMs` from `startedAt`/`completedAt`, `robotCommandId`.

**Arm steps** (the cable, header `x-api-key: ROBOT_ARM_API_KEY`):

- **`playArm`:**
  - Pre-check: `GET /servos` (torque on, temperature under 70 °C) and `GET /gpio/status` (when `hasFires`).
  - Start: `POST /replay/start {source: path, loops:1, triggered_by:{_id:'step-runner', username:'Step Runner'}, enforce_preflight:true, preflight_tolerance_steps:50}`.
  - Wait: poll `GET /sessions/active` every 100 ms until it reads null. Allow 2 s for it to appear, as `loop_driver.py` does.
  - Arrival check: `GET /servos`, servos 1–5 within `arrivalTolerance` of `endPose`. A miss means `run_state failed "Arm Did Not Arrive"`. Never retry a play.
- **`fire`:** `POST /gpio/pulse`.
- **`conveyor`:** `POST /conveyor/pulse`, then poll `/conveyor/status` until idle.
- **`scanBarcode`:**
  - `arm-chute`: `POST /barcode/scan {timeout_ms}`.
  - `ot2-scanner`: `POST http://127.0.0.1:31960/bridge/scan`, using a bridge token (§7.7).
  - Either way, an empty read sets the barcode to ''.

### 7.3 Pause, Resume, Stop, Safe Stop

**Control:** a thread long-polls `GET /api/agent/step-runner/control?deviceId=&runId=&after=<seq>&waitMs=20000`.
Controls are also piggybacked on the heartbeat answer (runner 0.5.0; event upload answers before it).

**Local controls (runner 0.6.0, `docs/prds/FLOOR-HELPER-CONTRACT.md`):** with `FLOOR_HELPER_URL` and
`FLOOR_HELPER_KEY` set, the runner also posts its run summary to the lab iMac's floor helper (every change, every
5 s, once at the end; 1 s timeout, own thread, never waits) and long-polls its `GET /runner/control`. Local controls
have their own seq (`localControlSeq`), tracked apart from BIMS's `controlSeq`; each is applied once through the same
path. Each is journalled as a `note` whose `detail.control` is `{source:'local', seq, action, by, at, state}`; when
the journal uploads, BIMS keeps it in the run's `localControls` (never in `control`) and writes the
`step_program.control` audit row a cloud control writes, by the operator who pressed it, once per control.
`localControlSeq` never acks a BIMS control. The helper going down or coming back is a `link` event, peer `floor`.

**Pause:**
- Each track finishes its current step (the OT-2 drains its queue; a playing arm finishes its play), then holds.
- `run_state paused`.
- No time limit. While paused the operator may swap the tip by hand; Resume continues as is.

**Resume:** continues from the next steps. `run_state running`.

**Stop:**
- The tracks stop after their current step.
- Then Safe Stop from the live state: `lift` → tube top → `blowOut` if holding and wax → `lift` → `dropTip` if a tip is on → `home`.
- `run_state stopped`.

**Failures** (any robot command failed, arrival miss, probe rejected twice, a `waitFor` timeout):
- Safe Stop, then `run_state failed` with the reason.
- If the Safe Stop itself fails, leave the robot where it is and report both errors.

### 7.4 Links

**Arm watchdog:** `GET /sessions/active` every 1 s.
- If no answer for `armLinkLostMs` (default 3000), Pause automatically. Events: `link {peer:'arm', up:false}`, `run_state paused`.
- When the link comes back, it stays paused until Resume.

**Clock offset to the arm Pi:** from the watchdog (midpoint of request time against the Pi's `Date` header, or
`/ot2/link` clock when present). Report it in the heartbeat and in `link` events.

**BIMS:**
- Never blocks motion.
- Events are written first to the journal `/data/ot2-step-runner/journal-<runId>.jsonl`, then uploaded in batches of up to 200 by `POST /api/agent/step-runner/events {deviceId, runId, events}`, with retry and backoff.
- The journal survives a reboot, and pending uploads resume on start.
- Runner 0.5.0: a run's journal is uploaded once the run has ended (completed, stopped, failed), before the runner reports idle; nothing uploads while a run is on. BIMS down at the end: retried with backoff; after 10 min the runner goes idle and keeps retrying, the run listed in `pendingRunIds`. Journals from earlier runs upload only while no run is on.
- A journal that lands after BIMS ended the run (Recover, silent-runner Stop, lost run) still records its cart effects once each: re-checks against live data, tips, outcomes, and every reported fill (the cart is put back on the wax run and advanced to wax_filled, claimed per cart by `cartOutcomes.lateRecordedAt`), after the run's end effects. The status, error and end BIMS set stay.
- Runner 0.5.0 preflight, before any motion: free space on the journal's disk must be at least 50 MB + carts × 350 events × 1 KB × 20, or the run is refused `Not Enough Storage For Run Logs`. The arm Pi's `GET /system/storage` must report 200 MB free (`Not Enough Storage On Arm Pi`); a Pi without the route is noted `Arm Pi Storage Check Skipped`.
- `checkCart` is the only step that needs BIMS. It waits up to `timeoutMs`, then applies `offline`: `pause` pauses (Resume retries), `skip` decides skip.

### 7.5 Tips

**The tracker file is shared with the `.py`:** `/data/tip_tracker_<hostname>.json`, `{next_tip_index, hostname}`, read and written with the same semantics. So the protocol mode never reuses a tip the step mode used.

**Starting tip:**
- If `tiprackRefilled`: 0, and reset the tracker.
- Else if `tipIndexExact`: `firstTipIndex`.
- Else: `max(tracker, firstTipIndex)`.

**When the rack is exhausted:** pause "Tiprack Empty". Resume continues from A1.

**Reporting:** a `tips` event after every pick-up.

### 7.6 Live Guards (before every step)

- Tip state matches the step.
- Volume held ≤ `maxPerAspiration`.
- Dispense ≤ held.
- No arm play while the OT-2 is in the scan zone below `liftedZ`. This is the collision rule, enforced live as well as statically (only the scan since §14.23).
- The robot's maintenance run is still ours. If not, fail "Robot Taken Over".

### 7.7 Bridge Scanner Token

- Read `BRIDGE_TOKEN_SECRET`, `BRIDGE_DEVICE_ID` and `BRIDGE_ROBOT_ID` from `/data/ot2-bridge/.env`.
- Mint the HS256 token exactly as `ot2-bridge.py`'s comment block at the token section describes: `aud "ot2-bridge"`, `kinds:["scan"]`, `exp` 300 s.
- Reuse the shared test vector from `scripts/test_ot2_bridge_server.py` in the runner's tests.

### 7.8 Install Files

- **`install.sh`:**
  - Copies to `/data/ot2-step-runner/`.
  - Writes `.env` from `.env.example` when it is missing. Keys: `BIMS_BASE_URL`, `BIMS_AGENT_API_KEY`, `ROBOT_ARM_API_KEY`, `RUNNER_DEVICE_ID=ot2-<slot>-steprunner`, `ARM_PI_URL`, `BRIDGE_ENV`.
  - Installs `ot2-step-runner.service`, using `mount -o remount,rw /` … `ro`, the same as the bridge.
- **`reinstall-after-update.sh`:** puts the unit back after a robot update.
- **`README.md`:** what it is, the install steps, and how to read the journal.
- **Never** stop, edit or depend on changes to the bridge.

### 7.9 Tests

Plain `unittest`, under `services/ot2-step-runner/tests/`. Fakes:

- a fake robot server, injected HTTP;
- a fake arm Pi;
- a fake calibrator that answers `X`/`Y` after k steps;
- a fake bridge scan;
- a fake BIMS.

**Must pass:**

- every `src/lib/step-program/__vectors__/*.json`, where the OT-2 command sequence and the arm call sequence must equal the vector;
- pause/resume;
- stop → Safe Stop sequence;
- arm link lost → auto pause;
- BIMS offline → run continues and the journal uploads later;
- `checkCart` offline policy;
- stamp mismatch refused;
- tracker semantics.

## 8. Runner ↔ BIMS Wire (C implements; E calls)

All under `/api/agent/step-runner/`, header `x-agent-api-key: AGENT_API_KEY` (`requireAgentApiKey`):

| Route | Body / query | Answer |
|---|---|---|
| `GET assignment` | `deviceId, waitMs≤20000` | 200 `RunnerAssignment` / 204 |
| `POST events` | `{deviceId, runId, events: RunnerEvent[] ≤200}` | `{accepted, control}` |
| `GET control` | `deviceId, runId, after, waitMs≤20000` | 200 `{seq, action}` / 204 |
| `POST heartbeat` | §7.1 | `{ok, serverTime}` |
| `POST check-cart` | `{deviceId, runId, cart, barcode}` | `{decision, reason}` |

**Device and run:**
- `deviceId` is `ot2-<slot>-steprunner`. BIMS maps the slot to the robot the way `robotIdForDevice` does.
- A run is assigned only to the device of its robot.

## 9. BIMS Server (C)

### 9.1 Models

- **`StepProgram` (`step_programs`):**
  - `{_id, name, robot{_id,name,slot}, fluid, carts, options, programJson (String), stamp, check (Mixed), version, archived, createdBy{_id,username}, updatedBy, timestamps}`.
  - Index `{ 'robot._id': 1, archived: 1, updatedAt: -1 }`.
- **`StepProgramRun` (`step_program_runs`):**
  - `{_id, programId, programName, programJson, stamp, robot, deviceId, status, fluid, carts, control: [{seq, action, by, at, ackedAt}], cartOutcomes[], current{ot2,arm}, lastEventSeq, eventCount, lastEventAt, links{arm,bims}, error, waxRunId, startedBy, startedAt, endedAt, timestamps}`.
  - Index `{ 'robot._id': 1, status: 1 }`.
- **`RobotSoftwareVersion` (`robot_software_versions`):** `{_id: robotId, first{api,system,at}, current{api,system,at}, changes:[{from,to,at}]}`.

### 9.2 Effects of runner events

Each event is stored once (dedupe `runId+seq`) and becomes a Movement Log row in `robot_arm_moves`:

- `_id: sp-<runId>-<seq>`, `from: 'Step Runner'`, `runId`.
- `device`: `robot_command` → `'ot2'` (`kind` = commandType, with `params`, `durationMs`); `arm_call` → `'arm'`; anything else → `'link'` (`kind: 'step_runner_<kind>'`).

What each event changes:

- **`run_state`** updates the run's status.
- **`step_start`** updates `current`.
- **`cart` with decision `fill`:** same record changes as protocol mode's `attachCart`. Reuse the exported helpers; reimplement a private one in `src/lib/server/step-program/` without editing the original. Skipped when fluid is `dry` or `scanPresenceOnly` is on.
- **`cartOutcome filled`:** recorded on the run.
- **At `completed`:** the same `wax_filled` transition as `advanceCartsToWaxFilled`, for the filled carts only (wax fluid only).
- **`tips`:** updates the run's `WaxFillingRun.pipetteTipState.after.nextTipIndex`, so the protocol mode's tip cursor stays right.

### 9.3 Starting a run

**`startStepRun` refuses when:**
- the program's check is not ok, or its stamp doesn't match its `programJson`;
- the robot's Run Mode isn't Step Program;
- another step run is active;
- an `ArmWaxFillRun` is `running` on the robot.

**When it starts, it:**
1. Creates a `WaxFillingRun` like the loop does: `armWaxFill:{stepProgramRunId, experimental:true, rehearsal: fluid==='dry'}`.
2. Claims the arm motion lease for the run, through the existing exported claim API (owner `step-program:<runId>`, long `until`), and releases it at the end. If the API cannot do this without edits, report it rather than editing.
3. Queues the run.

### 9.4 Run Mode

- **Storage:** `ArmWaxFillSettings.runModeByRobot: Map<string,'protocol'|'step-program'>`. Missing means `'protocol'`.
- **Readiness:**
  - runner heartbeat seen in the last 60 s for the robot's device;
  - no `ArmWaxFillRun` running;
  - at least one non-archived program for the robot with check ok.
  - Reasons are reported in Title Case.
- **Switching back to Protocol** is refused while a step run is active.

### 9.5 Robot software version

- **Recorded from:** the bridge heartbeat (`metadata.health`) and the runner heartbeat, into `RobotSoftwareVersion`.
- **The bridge path:** an additive call in `sampleHeartbeatLink`. It must never throw into the heartbeat route.
- **`versionWarning`:** "Robot Software Changed: <from> → <to>" when current ≠ first.

## 10. UI (D)

### Run tab (`run/+page.svelte` + `+page.server.ts`; additive)

**Setup gets a Run Mode section with its own form and its own Save button:**
- A select: **Protocol** / **Step Program**, with an **Experimental** chip on Step Program.
- Shows the readiness reasons, the runner's last-seen time and software version, and the version warning in yellow.
- Action `saveRunMode` calls `saveRunMode`.

**When the selected robot is in Step Program mode, the Run tab shows the Step Program panel instead of the loop controls.** The loop markup stays in the file and is hidden by a condition, not deleted.

**The panel:**
- Program select (checked, non-archived, this robot), the **Tiprack Refilled** checkbox and **Start Run**.
- While a run is active:
  - status, the current step on each track, the cart table (Cart, Barcode, Decision, Outcome), link states, last event time;
  - **Pause**, **Resume** and **Stop** buttons.
- It polls `GET /api/robot-arm/step-runs/[id]` (session auth, `manufacturing:read`) every 1 s.

**The protocol mode's `startLoop` action** gets one guard at its top: refuse "Step Program Run Active" when `stepRunActiveOn(robotId)`. Nothing else in that action changes.

### Teach tab

**Sub-tabs:** add `teach/+layout.svelte` with **Library**, the current page (unchanged, still at `/teach`, active only on exact `/teach`, `/teach/moveset/*`, `/teach/sequence/*`), and **Step Programs** (`/teach/step-programs`). Copy the pill pattern of `calibrate/+layout.svelte`.

**`/teach/step-programs`:**
- The list: Name, Robot, Fluid, Carts, Check (Ok / N Errors), Updated.
- A **New Step Program** form, calling `compileStepProgram`:
  - Name, Robot, Carts, Fluid (Wax / Dry), Lift Mode (Home / Safe Height), Safe Travel Z, Final Home, Chain Grab, Scan Source (OT-2 Scanner / Arm Chute), Lookahead.

**`/teach/step-programs/[id]`:**
- The two tracks side by side, steps grouped by `group`, signals labelled on both sides.
- Each step: its label, plus number inputs for its editable values. **Save Values** calls `editStepValues`.
- Per-step buttons: **Move Up**, **Move Down**, **Delete Step**, **Insert Pause**, **Insert Note**, **Insert Delay**.
- The check panel: errors and warnings, each linking to its step.
- **Recompile** and **Archive**.

Text rules from §2.5. Components go under `src/lib/components/step-program/`.

## 11. Safety Check (A) — `checkProgram`

Each rule has an id, and a failure is an error unless marked (warn). The checker computes everything from the program itself (it trusts no `zone` field).

**Structure**
- `schema`: the schema string matches.
- `structure.ids`: step ids are unique.
- `structure.track-types`: step types are on their allowed track (`OT2_ONLY` / `ARM_ONLY`).
- `structure.labware`: labware roles and wells exist in the definitions.

**Signals**
- `signals.unique`: each signal name is emitted exactly once on every path.
- `signals.matched`: every `waitFor` has a signal on the other track.
- `signals.deadlock`: the happens-before graph (program order + signal → waitFor, over both branches of every `ifDecision`) is acyclic.

**Variables**
- `vars.defined`: every read (`applyAdjust` → adjust, `ifDecision` → decision, …) happens after its write on every path.
- `vars.names`: only the variable names in `types.ts` are used.

**Motion**
- `bounds`: every point is inside `bounds`. Probe sweeps are expanded to their extremes.
- `lift-rule`: in `home` lift mode, every planned move to a different zone than the current one is preceded by a full `lift`. Within the stage, only `direct` moves in the same row are allowed low, at ≥ hole z + 5 − 0.001.
- `safe-height`: every `lift.toZ` ≥ max zone top + 10, and no arm play may be concurrent with it (see collision).
- `speed`: speeds lie in (0, 400] mm/s.
- `depth`: over the stage no point below the lowest taught hole rim − 2.5 mm (the `.py`'s deepest dispense, from `meta.inputs.cart`); over the scan zone none below `meta.inputs.scanTipEnd.z`; tube-rack `moveToWell`, `touchTip` and `dispenseToWell` stay above the well floor + minTipClearance, within the max depth below the rim, and within 1 mm of the tube axis below the rim; tip-rack `moveToWell` never below a well's top.

**Tips and liquid**
- `tip.state`: aspirate, dispense, probe and touch steps need a tip; `pickUpTip` needs none; `dropTip` needs one.
- `tip.count`: the worst case (every probe retried once) is ≤ the tips left, counted from `firstTipIndex`. Over that is a warning when `tiprackRefilled` is false.
- `liquid.capacity`: `holding` stays ≤ `maxPerAspiration` and ≤ `tipCapacity`.
- `liquid.dispense`: never dispense more than is held, after the remainder accounting.
- `liquid.where`: aspirate only at the tube; dispense only at stage holes, or at the tube for blow-out and drip-back.
- `liquid.depth`: every aspirate and park depth, at worst-case `sourceVolume` (all fills, all skips), is above bottom + minTipClearance and within the max depth. If not, error "Wax Tube Too Low".
- `liquid.source`: `sourceVolume` never drops below `deadVolume`.

**Collision**
- `collision.arm-vs-stage`: no `playArm`/`fire`/`conveyor` step may be concurrent with an OT-2 step whose motion starts or ends in the `scan` zone below `liftedZ` (the `stage` and `calibrator` until §14.23). "Concurrent" means neither step happens-before the other. A lift that starts in the stage counts as in the stage until it completes.

**Stop and runner**
- `safe-stop`: the `safeStop` steps are valid from every reachable state (tip on/off, holding, any zone).
- `runner`: `lookahead` is in 1..8, `armLinkLostMs` ≥ 500, and `armPiUrl` is http.

**Summary:** worst-case tips, wax needed, and planned seconds per track, using the simple speed model the simulator uses.

## 12. Simulator and Vectors (A)

**`simulate(program, scenario)`:**
- Expands every step into the exact robot commands and arm calls the runner sends (§7.2), including the probe's micro-moves for the scenario's `xSteps`/`ySteps`.
- Runs both tracks under the happens-before order to produce a timeline.

**Vectors** — write at least these to `src/lib/step-program/__vectors__/`:

| Vector | Program |
|---|---|
| `wax-1cart-fill.json` | 1 cart, wax |
| `wax-3cart-fill-skip-fill.json` | 3 carts, wax, chainGrab |
| `wax-2cart-arm-chute.json` | 2 carts, wax, arm-chute scanner |
| `probe-retry.json` | probe rejected once, then OK |
| `safe-height.json` | safe-height lift mode |

Each vector is `{program, scenario, expected: SimResult}`. They are the cross-language contract with E.

**Shared fixture:** a small hand-written fixture builder (`src/lib/step-program/__vectors__/build.ts`, run by a unit test with `UPDATE_VECTORS=1`) creates them. Until B's compiler lands, that builder uses a minimal hand-written program; I (the orchestrator) regenerate them from the real compiler at integration.

## 13. Out of Scope (needs Alejandro's go, done later on hardware)

- installing the runner on B14 or B07;
- reviving B07's bridge;
- any arm Pi change: fixed addresses, clock sync daemons;
- lookahead > 1;
- Safe Height on hardware;
- wax runs.

## 14. Decisions At Integration (2026-12-04)

Each was decided on the safer side. Ones that need Alejandro are marked (ASK).

1. **Tube ledger.** Depths use the `.py`'s ledger, documented on `TubeModel` in `types.ts`. The physical variables drive the live guards only.
2. **Aspirate.** Sent as the engine's own `aspirate` command with a well location, the same as the protocol, so the engine prepares the plunger. `park` = `moveToWell` at that location. Dry runs send `moveToWell` instead of `aspirate`.
3. **Drop tip.** `moveToAddressableAreaForDropTip {pipetteId, addressableAreaName:'fixedTrash', offset:{x:0,y:0,z:0}, forceDirect:false, alternateDropLocation:true, ignoreTipConfiguration:true}`, then `dropTipInPlace {pipetteId}`. This is what the recordings show.
4. **Touch tip.** Radius 1 and speed 60, the API defaults the recordings show.
5. **Wind-Down blow-out.** Skipped when the tip holds nothing.
6. **Lift between the scan position and the tube.** The `.py` goes from the scan position to the tube settle point without a lift. The step mode adds a full `lift` there, because the lift rule wins. It costs one Z home per filled cart. The golden test lists it as an allowed difference.
7. **No fail animation.** The compiler refuses: "Fail Animation Required". This matches the protocol mode, which refuses to start a loop without one.
8. **Grab without chainGrab.** After a withdraw, the separate grab of the next cart waits for `clear:i`, the protocol mode's gate.
9. **Dry.** The `.py` with wax off: no settle ritual, no after-aspirate delay and no blow-outs, the same as the rehearsal.
10. **Scan zone.** Protected by the collision rule, like the stage and calibrator. Since §14.23 it is the only protected zone.
11. **Slot origins.** y = 271.5 for slots 10–12, the real `ot2_standard` value.
12. **Control acknowledgement.** The runner acks each control through `run_state.detail.controlSeq`.
13. **Per-animation frame rate.** `ArmAnimationInput.rateHz`; the server fills it from each move set.
14. **During an active step run,** the Run tab always shows the Step Program panel, whatever the mode read says. The protocol bar's **Recover** button was disabled while a step run is active; see 19.
15. **liftedZ = 150 mm.** Only explicit z values in the program are compared with it, and none lie between 130 and 160. Measuring the real tip-end height after a Z home on B07 is a later hardware check, done without motion. (ASK, later)
16. **Protocol mode guards are read-only and fail safe.** The Run tab's `startLoop` and `cancelBlockingRun` ask `stepRunGuard`: one read, no reaping, no end effects. A read error refuses the action (503 "Step Program Check Failed"). `cancelBlockingRun` refused with "Step Program Run Active" when a step run is active on the robot or owns that wax run; see 20. Known gap: the Robots board's wax Cancel has no such guard.
17. **A tip swapped by hand during a Pause is not probed again.** Resume continues at the stored tip adjust, as §7.3 says. A swapped tip needs Stop. (ASK, later)
18. **Runner events take effect at least once.** BIMS keeps `appliedThroughSeq` per run and applies every event above it, so a batch whose effects failed part way is applied on the retry. A run whose journal the runner is still uploading (`pendingRunIds` in the heartbeat) is never failed as lost.
19. **Recover during a step run (Alejandro, 2026-12-04).** The Run tab's Recover is enabled during a step run, and its confirm says it ends the step run.
    - First `recoverStepRun` fails the run in BIMS with "Recover" and queues the control `abort` (not `stop`).
    - The runner stops with no motion after the current step: no Safe Stop. A Safe Stop already under way halts before its next move. A play in progress gets no arrival verdict.
    - The end effects close the wax run and leave its carts as they are (`leaveCarts`). Recover never sorts carts.
    - Then the robot force-reset, then `resetLoop` (stops a playing arm), then the restart when needed. The force-reset comes first so a runner that has not heard the end yet finds its maintenance run gone and can never start a Safe Stop when the halted play misses its arrival. The Protocol order is unchanged.
    - The runner also refuses to start an arm play, fire or conveyor once its maintenance run is gone, so a force-reset stops the arm track even when BIMS cannot reach the runner.
    - A check-cart that BIMS refuses because the run ended (409) holds the run. It never takes the offline skip.
    - `abort` is BIMS's own. `controlStepRun` refuses it from an operator.
20. **Cancel during a step run (Alejandro, 2026-12-04).** The Run tab's Cancel This Run is shown during a step run and posts `cancelBlockingRun` with the run's wax run.
    - That action stops the step run the normal way (`cancelStepRun` → `controlStepRun stop`: the runner's Safe Stop, or ended in BIMS when the runner is silent). It no longer refuses.
    - The carts are sorted by the run's own end effects (`ensureFinalized` → `finalizeWaxRun`): filled carts to `wax_filled`, the rest back to backed.
    - These run only once the run is terminal. The runner's `run_state stopped` is its last event, and BIMS applies events in seq order, so every `filled` before it is counted.
    - Known gap: a run ended in BIMS because its runner was silent is sorted with what BIMS knew then.
    - A Stop already sent is not an error. An active step run that owns a different wax run is still refused.
    - With no step run, `cancelBlockingRun` and Recover take exactly the Protocol path they took before.
21. **Deploy To Robot** is unchanged during a step run.
22. **Cart Check: Live or Pre-fetched (LOCAL-FIRST-1 Workstream A, 2026-12-04).** A per-program option, set on the New Step Program form. **Live** is the default and is today's behaviour, byte for byte.
    - **Live:** every `checkCart` makes the blocking `POST check-cart`. The program text, its stamp, the assignment and the runner's events are exactly as before. A Live program has no `cartCheck` key in its options and no `prefetch` on any step.
    - **Pre-fetched:** each `checkCart` carries `prefetch: {maxAgeS}` (default 1800 s, 60 to 14400). Only this option changes the program.
    - **The snapshot.** It is taken when the runner picks up the run (`GET assignment`), not at compile, so it is as fresh as the run.
        - It travels as `RunnerAssignment.cartSnapshot` and is never part of the program, so the stamp still covers only the program.
        - It holds every cartridge at `backing` by barcode, capped at 5000 and marked incomplete past that, plus the run's `recordsCarts` and `testMode`.
        - A backed cart whose open bucket pass is past the backing stage is left out, because `attachCart` refuses it. The Pi then asks live and gets the skip.
        - It is taken fresh on every hand-out, because the runner ages it from receipt.
        - The run keeps a summary of the first hand-out (`cartSnapshot`: time, count, complete, max age), and one AuditLog row records it. A queued run handed out again only adds to `handouts` and `lastTakenAt`. Each cart row's `basis.snapshotTakenAt` says which snapshot the Pi used.
        - A snapshot that cannot be taken is left out, and the runner then asks live.
    - **The Pi's rules** (`src/lib/step-program/cart-check.ts`, mirrored in `cart_check.py`, both held to `__vectors__/cart-check/prefetch.json`):
        - An empty read is a skip with "No Barcode Read".
        - Dry or barcode-present-only fills any barcode.
        - A barcode this run already filled is a skip, with the exact text Live gives for a cart at `wax_filling`.
        - A barcode in the snapshot is a fill.
    - **When the runner asks BIMS live instead,** with the step's own `timeoutMs` and `offline` rule:
        - the snapshot is missing;
        - it is older than `maxAgeS`, measured by the runner's monotonic clock from receipt, never by comparing clocks;
        - it does not know the barcode.
    - **Why an unknown barcode asks live, not the offline rule.** It can be a cart backed after the snapshot, a cart at another status, a bucket label or a test-mode cart that has to be synthesised. Only BIMS can tell those apart and record a fill. So Pre-fetched is never worse than Live: when BIMS is unreachable, it falls to the same offline rule Live uses.
    - **The basis is journalled.** Each Pre-fetched decision's `cart` event carries `basis`: either `{mode:'prefetched', rule, snapshotTakenAt, snapshotAgeS}` or `{mode:'live', why, …}`.
    - **BIMS re-checks every Pi decision when its event arrives.** It works out what `runnerCheckCart` would answer from live data at that moment, without changing anything.
        - If BIMS agrees with a fill, the cart is put on the wax run as before (`attachCart`).
        - If it disagrees, or the attach is refused, the decision is flagged on four places: the cart row's `recheck.agrees:false`, the run's `checkDisagreements`, an AuditLog `step_program.cart_check_disagrees` row and a `bims_anomalies` row (`kind:'other'`, `targetType:'StepProgramRunCart'`).
        - A fill that disagrees is not recorded. No cart is changed because of a disagreement.
        - A Pi fill whose event arrives after the run ended in BIMS disagrees with reason "Run Ended In BIMS", since Live would have got a 409 and held. Its cart holds wax but stays at `backing`, so the flag is how the operator finds it. A Pi skip then is not flagged.
        - The re-check also gives the bucket refusal `attachCart` would give, so a repeat skip after a refused fill agrees.
        - The Run tab shows a warning line and a Cart Check column (On Pi / Live / ⚠ BIMS Says Fill|Skip).
    - **Trade-off:** a cart changed in BIMS after the snapshot is only seen when the run's events upload. That is caught as a disagreement, not prevented.
    - **Trade-off, offline:** while BIMS is unreachable, a Pre-fetched run keeps deciding carts in the snapshot, by design (LOCAL-FIRST-1: a run never stops because the internet is down). It cannot hear a Stop or an end made in BIMS until the link returns. Every fill made after such an end is flagged when it uploads.
    - **The runner changed** (0.3.0). An older runner ignores `prefetch` and asks live, so a Pre-fetched program is safe on a runner that has not been updated. Updating B07 or B14 needs Alejandro's go (§13).
23. **Only the barcode scanner is a collision zone (2026-12-09, user decision).** The arm cannot reach the OT-2 at the stage or the calibrator; the likely meeting point is the barcode scanner. So the stage and calibrator are dropped from the collision rule: from the checker (`GUARDED_ZONES = ['scan']` in `simulate/geometry.ts`), from the runner's live guard (`deck.py`, runner 0.6.4), and the `safe-height` check that refused Safe Height travel while an arm play may run is removed. With Lift Mode Safe Height, every lift now goes to `safeTravelZ` except the first lift (position unknown) and the Safe Stop. That includes the closing lift before `filled:i`, the park lifts and the Wind-Down lifts. Why: each of those was a Z home, about 2 s each, and a Z home on B07 that took 34.5 s on 2026-12-09 failed run IX1FnoJYXD3BLLNFG3E77 with "Robot Not Answering". A program compiled after this change must run on runner 0.6.4 or later. An older runner's live guard stops it with "Collision Guard: Arm Moving".
24. **Reagent Programs (2026-12-10, runner 0.7.0).** A program may fill reagents: `meta.fluid 'reagent'`, `meta.kind 'arm-reagent-line'`, compiled from `protocols/Reagent_Filling_GEN7_ArmStage.py` (design: `docs/agent/REAGENT-STEP-PROGRAM.md`). Every new contract field is optional, so a wax program's text and stamp are unchanged.
    - **Tubes.** `setup.tubeModels` lists one model per tube (D3 Beads, D4 Tracer, D5 Wash, D6 Elution) and `setup.sourceVolumes` gives each tube's starting contents. `setup.tubeModel` is the first tube and `setup.sourceVolume` the sum.
    - **Clamped lookup.** A model with `lookup: 'clamped'` reads its table the reagent `.py`'s way: interpolated and clamped to the ends. The aspirate depth is `rim - max(bottom + h(source - volume) - cover, bottom + minTipClearance)` and is never refused. `rimZ` / `bottomZ` are the `.py`'s fixed 89.0 / 48.2. The tip goes that far below the loaded tube rack's top.
    - **Ledger per tube.** The tube ledger keeps one source per well. A cart dispense carries `source` (the tube it came from) and drops that tube. Holding is shared: one tip, one liquid.
    - **Blow-out.** `blowOut.origin` / `offset` place it; reagent blows out at the tube's bottom + 2.4 mm, once per trip (the `.py`'s second blow-out on a one-trip reagent moves nothing and is left out).
    - **Probe geometry.** `probeTip.geometry` gives the sweep start points and the exit. The p300 tip's X start is (−1.4, −7.0). The exit stays (+2, +1) like wax, with no extra 20 mm rise.
    - **Safe Stop.** The well `'held'` (Safe Stop only) is the tube the tip last drew from. Reagent's Safe Stop blows back into it, then drops the tip.
    - **Tip tracker.** `setup.tipTracker 'reagent'` keeps the reagent `.py`'s `/data/tip_tracker_reagent_<host>.json` in step, not the wax file.
    - **Lift Mode.** Reagent compiles with Lift Mode Home only, until the p300 tip-end height after a Z home is measured on B07. `liftedZ` stays 150: after a Z home the runner counts the tip as lifted, so the value only matters for explicit coordinates.
    - **Runner.** Only runner 0.7.0 or later accepts a reagent program. BIMS refuses a reagent start on an older runner.
