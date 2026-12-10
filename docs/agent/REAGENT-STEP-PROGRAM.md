# Reagent Step Program (Experimental Mode, p300)

Status: built 2026-12-10 on branch `feat/reagent-step-program` (rebased on `feat/arm-next` bd0228f6), runner 0.7.0.
Not yet run on a robot.
§1-§5 are the phase 1 design; §6 has the answers, §7 the decisions made while building, §8 where the code lives.

Goal: Experimental mode fills the reagent wells of arm-line carts, matching what
`protocols/Reagent_Filling_GEN7_ArmStage.py` does today.
It will be refined later.

Line numbers below are for `protocols/Reagent_Filling_GEN7_ArmStage.py` (1341 lines) unless a file is named.

---

## 1. What The Reagent Stage Protocol Does

### 1.1 Hardware And Labware

| Item | Value | Lines |
|---|---|---|
| Pipette | `p300_single_gen2`, LEFT mount | 617 |
| Tip rack, slot 11 | `cosmas_and_damian_biotix_96_200ul_tiprack` | 616 |
| Tube rack, slot 10 | `custom_2ml_24_tube_rack` (the standard 24-tube rack) | 615 |
| Trash | fixed trash, slot 12 (`drop_tip()` default) | 1199-1202 |
| API level | 2.19 | 47 |

The wax stage protocol uses other racks in the same slots: the drybath tube rack in slot 10 and the 20 µL tip rack in slot 11 (`rackLoadNamesFor('wax')`, `src/lib/server/opentrons/run-lifecycle-records.ts:669-683`).
So the operator must swap both racks between a wax run and a reagent run.

### 1.2 Reagents, Tubes, Wells, Order

The four reagents fill in this order (62-67):

| RTP | Reagent | Tube | Cart Column |
|---|---|---|---|
| `well_2` | Beads | D3 | 7 |
| `well_3` | Tracer | D4 | 5 |
| `well_4` | Wash | D5 | 3 |
| `well_5` | Elution | D6 | 1 |

- The 12 reagent wells are X1 X3 X5 X7, W1 … V7 (53-57).
- They sit on the wax lattice: 6 mm pitch in -x, 9 mm pitch in -y (55-56).
- Each sits (+3.301, +2.099) mm from its paired wax hole, cart frame, before rotation (59).
- `stage_targets()` lays them out from the taught first reagent well X1, turns them by the cart rotation, then adds each well's own correction (375-396).
- Rows come from the channel boxes: X = C (`row_pattern_0`), W = B, V = A. All off means all three (70, 126-130).
- Each reagent fills one column across the chosen rows: 3 wells per reagent per cart by default (1140).
- Volume per well: `well_volume`, default 19 µL, 1-100 (474-476).
- Every reagent and every row is on by default (460-473).

### 1.3 Constants (The Typical Procedure)

From `Reagent_Filling_GEN7.py`, standard rack (73-86):

| Constant | Value |
|---|---|
| Tube rim height | 89.0 mm deck |
| Tube inner bottom | 48.20 mm deck |
| Aspirate cover | 2.0 mm |
| Disposal volume | 10 µL |
| Aspirate remainder | 1.979 µL |
| Max per aspiration | 200 µL |
| Tip capacity | 210 µL |
| Dead volume | 50 µL |
| Blow out above bottom | 2.4 mm |
| Dispense rate | 0.325 (multiplier) |
| Height table | 12 rows, 50 µL → 0.01 mm … 2250 µL → 31.76 mm |

### 1.4 Tube Depth Tracking

- `liquid_height(v)`: linear interpolation in the table, clamped to its ends (89-100).
- This differs from the wax `source_height()`: no out-of-range error, a different table, plain interpolation.
- `aspirate_depth_below_rim(source, asp, clearance)` (103-109):
  - target = 48.2 + liquid_height(source − asp) − 2.0
  - floor = 48.2 + min_tip_clearance
  - below_rim = 89.0 − max(target, floor)
- The rim and bottom are the fixed 89.0 / 48.2 deck numbers, not the loaded labware.
- The result is applied as `source_well.top(-below_rim)`, which is relative to the real labware top (rack offset included) (1166).
- There is no max-depth refusal: the floor clamp is the only limit.
- Ledger: one per tube, `source_volumes[key] = 50 + carts × well_volume × wells_per_cart` (1141).
- The ledger drops by `well_volume` at every cart dispense, and never on drip-back or blow-out (1188).
- A skipped cart never drops it.
- At the default size (3 wells, 19 µL) every tube below about 340 µL aspirates at the floor (1.5 mm off the bottom).

### 1.5 Trips

- `plan_trips(n, vol)`: wells per aspiration = floor((200 − 1.979) / vol). At 19 µL that is 10 (112-123).
- So one trip per reagent per cart at the default size.
- Aspirate volume per trip = n × well_volume + 10 + 1.979 (1158). Default: 68.979 µL.
- Over 210 µL only logs a warning (1159-1160).

### 1.6 Per Cart, Per Reagent (`fill_cart` 1204-1213, `dispense_reagent` 1147-1197)

1. A fresh probed tip per reagent. The first reagent uses the tip the run parked with (1208-1209).
2. For each trip:
   1. `lift()`: Z-only home of the mount (1164).
   2. `aspirate(vol, D?.top(-below_rim))` at the p300 default aspirate rate (1166).
   3. `touch_tip()` with API defaults: v_offset −1 mm, radius 1.0, 60 mm/s (1167).
   4. Drip back 0.25 µL at `D?.top()`, rate 0.325 (1168-1169).
   5. For each well of the trip (1175-1190):
      - First well, or a new row: `arrive()` = lift, one planned move to 5 mm over the well with the tip adjust, 0.3 s delay (1087-1102).
      - Same row: a direct move to 5 mm over the next well (1180-1182).
      - Direct move down to rim − dispense_depth. Default dispense_depth −2, so 2 mm ABOVE the rim (1183, 538-546).
      - `dispense(well_volume, rate=0.325)` in place (1185).
      - Direct move back up to 5 mm over the well, 0.25 s delay (1186-1187).
      - Ledger drops by well_volume; comment `Dispensed … into well …` (1188-1190).
   6. `leave()` = lift (1191-1192).
   7. `blow_out(D?.bottom(2.4))`: a planned move down into the tube, 2.4 mm off the bottom (1194).
   8. A second blow-out in the same place when more trips follow or there is only one trip (1195-1196).
      The tip is already empty, so this is a plunger no-op.
3. `drop_tip()` = lift, drop in the trash (1199-1202, 1212).
4. Every well in one column is in a different row, so every well gets a full `arrive()`. There are no same-row hops at the default layout.
5. No mixing. No air gap.

### 1.7 Tip Pick-Up And Probe (`pick_up_and_calibrate_tip` 904-1082)

- Lift, pick up the next tip, tracker index +1, saved to the file (921-930).
- Probe: lift, planned move to (cal_x, cal_y, z_cal) (942-943).
- X sweep starts at (cal_x − 1.4, cal_y − 7.0), steps −0.1 mm at 5 mm/s up to 5 mm (946-969). The wax recipe starts at (cal_x − 0.6, cal_y − 6.5).
- Y sweep starts at (cal_x + 8.829, cal_y − 7.5), steps −0.1 mm (974-999). Same as wax.
- Retract to (cal_x, cal_y, z_cal), then z_cal + 20, then lift (1002-1004). Wax exits at (cal_x + 2, cal_y + 1).
- Reject when a switch is not reached in 5 mm, or the adjust exceeds `max_tip_adjust` (1007-1013).
- A switch not reached: pause NO TIP DETECTED over the calibrator at z_cal + 60, retry on Resume (1015-1023, 1038-1045).
- Any other rejection: drop, a fresh tip, probe once more; then the same NO TIP loop (1047-1073).
- Rejected twice: the run fails. There is no nominal fallback, because the cart is taught tip-neutral (1077-1082).
- `use_tip_calibration` off: adjust (0, 0), no probe (932-934).
- Defaults: cal_x 125.181, cal_y 173.247, z_cal 40.8 for the 200 µL tip, max adjust 4.0, min clearance 1.5 (491-514, 563-571).
- The calibrator baseline is read once at start (845-870).
- An unreadable baseline pauses, then continues with (0, 0) on Resume.

### 1.8 The Loop (1215-1334)

- Start-up: the start record (1222-1223), the first tip picked and probed with `ARM PROBING` (1298), `ARM CALIBRATED` (1299).
- Then `park_for(1)`: lift, top of the FIRST tube (D3 by default), pause `ARM PARKED 1` (1268-1276).
- Parked = a probed, empty tip at the tube top. Wax parks IN the wax tube holding its first batch.
- `scan`: lift, planned move to the taught scan point lowered by the tip length (the point is taught with no tip), pause `ARM AT_SCAN i` (1254-1266, 1305-1312).
- `fill`: `fill_cart`. Then, if more carts follow, the next cart's first tip is picked up and probed. Then lift, tube top, `ARM CLEAR i`, `ARM PARKED i+1` (1320-1327).
- `skip`: lift, tube top, `ARM CLEAR i`, `ARM PARKED i+1`. The unused tip stays on (1328-1332).
- `end`: lift, tube top, `ARM CLEAR`, drop the tip if any, home, `ARM LOOP END` (1278-1286, 1313-1319).
- The arm must stay clear from the fill instruction until `ARM CLEAR i`, because each new tip visits the calibrator (36-40).
- Tips per filled cart: 4. Tips for N filled carts: 4N (1 + 3N + (N − 1)), plus probe retries. 24 carts from A1 use the whole rack.

### 1.9 Run-Time Parameters (420-589)

| RTP | Default | Lines |
|---|---|---|
| `reagent` (off = same moves, no plunger) | true | 421-426 |
| `arm_cart_x/y/z`, `arm_cart_rotation_deg` | 0 = not taught, 90 | 431-442 |
| `cartridges` | 1 (1-24) | 445-447 |
| `arm_scan_x/y/z` | 0 = not taught | 448-456 |
| `row_pattern_0/1/2` (Channel C/B/A) | true | 460-465 |
| `well_2` … `well_5` | true | 466-473 |
| `well_volume` | 19 µL | 474-476 |
| `hole_01_dx` … `hole_12_dz` | 0, ±5 mm | 479-483 |
| `use_tip_calibration` | true | 485-490 |
| `max_tip_adjust` | 4.0 mm | 491-499 |
| `run_calibration_check` (4 corner wells, pause at each) | false | 500-505, 1109-1130, 1288-1294 |
| `min_tip_clearance` | 1.5 mm | 506-514 |
| `tiprack_refilled`, `bims_next_tip_index`, `bims_tip_exact` | false, −1, false | 515-534 |
| `dispense_depth` | −2.0 (−5 to 3) | 538-546 |
| `bims_native`, `offset_x/y/z` | false, 0 | 548-562 |
| `cal_x/y`, `z_cal` | 125.181 / 173.247 / 40.8 | 563-571 |
| `tiprack_offset_*`, `tuberack_offset_*` (CALIB-5) | 0 | 572-589, 622-630 |

### 1.10 Records And Comments

- The robot's command log only. The .py writes no BIMS record.
- Comments: hostname and robot (594-604), rack offsets (629-630), wells and corrections (673-679), per reagent tube → column and µL needed (1142-1144), per trip volume and depth (1162-1163), each dispense (1190), `ARM CART i FILLED <barcode>` (1213), tip tracker lines (720-731, 928-930), calibration results.
- Tip tracker file: `/data/tip_tracker_reagent_<hostname>.json`, shared with the normal reagent fill (685).
  The wax .py uses `/data/tip_tracker_<hostname>.json`.
  The step runner today uses `tip_tracker_<hostname>.json` (`services/ot2-step-runner/tips.py:15`), the wax one.
- `ARM …` markers are announced to the arm Pi over the cable (1225-1238).

### 1.11 Error Handling

- Untaught cart or scan (any axis < 1 mm): refuses before any motion (637-656).
- The Z-only home hook missing: refuses to start (336-372).
- Calibrator missing: pause, retry on Resume (836-843).
- Every reagent off: refuses (1138-1139).
- Rack exhausted: pause, then continue from A1 (915-919, 1051-1055).
- Probe rejected twice: fails (1077-1082).
- No fresh instruction: pause `ARM NO_INSTRUCTION i` (1240-1252).
- The tip-swap request file is cleared once at start and never acted on (876-898).
- The serial port closes in `finally` (1335-1341).

---

## 2. What The Normal Reagent Wizard Records

Source: `src/lib/server/db/models/reagent-batch-record.ts`, `src/routes/manufacturing/cart-mfg/(robots)/reagent-filling/+page.server.ts`, `finalizeReagentRun` in `src/lib/server/opentrons/run-lifecycle-records.ts:286-470`.

### 2.1 ReagentBatchRecord

- `robot` {_id, name, side}, `operator`, `deckId`, `trayId`.
- `assayType` {_id, name, skuCode}: required unless `isResearch`.
- `fillLotId` / `fillLotNumber` (optional, DOMAIN-32), `reagentLotId` / `reagentLotNumber` (from the fill lot), `fillLotSelectedAt`, `deckNumber` (set at finalize).
- `status`: Setup → Loading → Running → Completed, or Aborted / Cancelled.
- `setupTimestamp`, `runStartTime`, `runEndTime`, `robotReleasedAt`, `finalizedAt`.
- `cartridgesFilled[]` {cartridgeId, deckPosition, inspectionStatus 'Pending'}, `cartridgeCount`, `plannedCartridgeCount`.
- `protocolParameters` (the RTPs sent), `opentronsRunId`, `opentronsRunFinalStatus`.
- `pipetteTipState` {before, after, consumed, rackRefilledDuringRun}.
- `notes[]`, `wellIssues[]`, `corrections[]`. Sacred middleware applies.
- Unique partial indexes: one active run per robot, per deck, per tray.

### 2.2 Cart Gate At Load

- Not already reagent filled (`reagentFilling.recordedAt` absent).
- Exists, not a bucket label.
- `isReagentEligible(status)`: wax_filled or wax_ready (`src/lib/shared/cartridge-wax-status.ts:37-49`).
- Existing carts keep their status during the run. Only an unknown scanned id gets a stub at `reagent_filling`.

### 2.3 At Finalize (`finalizeReagentRun`)

- Run → Completed, `finalizedAt`, `runEndTime`, `robotReleasedAt`.
- Fill lot: `$addToSet runIds`; the run's place in that list is its `deckNumber`.
- Each cart, write-once: `reagentFilling.{runId, robotId, robotName, assayType, isResearch, deckPosition, fillLotId, fillLotNumber, deckNumber, reagentLotId, reagentLotNumber, operator, fillDate, recordedAt, wellIssues}`.
- Each cart: plus top-level `assayId` / `assayName` for a production run, and status → `reagent_filled` when still at a pre-reagent status (`PRE_REAGENT_STATUSES`).
- Inventory: 4 × PT-CT-107 2 mL tubes per run; top-seal sheets PT-CT-113 (12 carts a sheet by default).
- Deck usage log when a deck is bound. AuditLog row.

### 2.4 What An Arm Reagent Run Must Record For Parity

- One ReagentBatchRecord per Step Program run, made at start like the WaxFillingRun today (`startStepRun`, `src/lib/server/step-program/service.ts:411-531`).
  - robot, operator, `Loading`, assay or research, optional fill lot, planned count, `pipetteTipState.before`, a note naming the step run.
  - The step run id, with strict off (as wax does) or a declared field.
- `Running` + `runStartTime` when the runner reports running (as `runner.ts:265`).
- Check-cart fill → `$addToSet cartridgesFilled` {cartridgeId, deckPosition = Setup cart position, inspectionStatus Pending}.
- Tips events → `pipetteTipState.after`.
- Run end (completed, stopped or failed): keep only the carts the runner reported filled, then `finalizeReagentRun`.
- Run end with no filled cart: Cancelled (completed) or Aborted (stopped / failed).
- A late journal fill (runner 0.5.0) after finalize: stamp that one cart the same way (a small per-cart helper; `finalizeReagentRun` returns early once Completed).
- No deck, no tray, no well issues: the arm line has none.

---

## 3. How The Wax Step Program Works, And What Reagent Needs

### 3.1 Wax, End To End

1. **Run page Start** (`src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts:211`) calls `startStepRunFromSetup` (`service.ts:639`).
   It builds `CompileOptions` from Run settings (`stepRunOptions`: cart check, touch tip, lift mode, safe travel Z, rows per trip), always `fluid: 'wax'`.
2. **Inputs** `resolveCompileInputs` (`src/lib/server/step-program/inputs.ts`):
   - the wax calibration, the Setup channels, gate volumes and animations;
   - the robot-keyed calibrator through `calibrationRtpValues(…, 'wax-filling', STAGE_PY_SCHEMA)`;
   - the wax racks with arm-line pins and offsets;
   - the BIMS tip cursor.
   It refuses `Cart Location Taught With The p300`.
3. **Compile** `compileArmWaxLine` → `compileImpl` (`src/lib/step-program/compile/arm-wax-line.ts`).
   It is pure. Two tracks:
   - OT-2: Start-Up, then per cart wait `onStage:i`, scan, check, `decided:i`, `ifDecision` (fill: batches, `filled:i`, park with `clear:i`; skip: park with `clear:i`), then Wind-Down.
   - Arm: wait `calibrated`, grab, `onStage:1`, then per cart wait `decided:i` and either wait `filled:i` + withdraw (+ chained grab) or wait `clear:i` + fail + grab.
   - Plus zones, `liftedZ` 150, Safe Stop, and `setup.tubeModel` for the single wax tube A3.
4. **Check** `checkProgram` (`src/lib/step-program/check/`): structure, signals (unique, matched, deadlock), vars, tips, liquid (one tube ledger), collision at the scan zone only (§14.23).
5. **Store and start** `startStepRun`: a WaxFillingRun (`Loading`) and a StepProgramRun (`fluid`, `carts`, `waxRunId`, `cartOutcomes`, settings snapshot) are created, and the arm lease is claimed.
6. **Runner** (`services/ot2-step-runner`) long-polls its assignment, validates (`program.py`), sets up the robot (one pipette, the other mount for tip clear, labware with offsets) and runs both tracks (`executor.py`).
   It reports events: `step_*`, `robot_command`, `cart`, `tips`, `signal`.
7. **BIMS events** (`runner.ts`): `checkCart` → `cartScanProblem` + `attachCart` (backing → wax_filling). Outcomes are recorded. Tips → WaxFillingRun. End → `finalizeWaxRun` (filled → wax_filled, the rest back to backing).

OT-2 step types today: `home lift park move moveToWell pickUpTip dropTip aspirate dispense dispenseToWell blowOut touchTip probeTip scanBarcode checkCart`.
Arm step types: `playArm fire conveyor`.
Common step types: `signal waitFor ifDecision pausePoint note delay cartOutcome`.

**Golden** (`compile/golden.test.ts`): three real recorded wax loops (`__fixtures__/golden-*.json`, exported read-only) are compared command by command with `simulate()` of the compiled program.
**Vectors** (`__vectors__/*.json`, built by `build.ts`): {program, scenario, expected} that the runner replays in `tests/test_vectors.py`.

### 3.2 Reagent: New Compiler Module

`src/lib/step-program/compile/arm-reagent-line.ts`, a pure `compileArmReagentLine(inputs, options, ctx)`, mirrors the .py function by function.

OT-2 track:

```
Start-Up   lift · pick up · probe (reagent geometry) · signal calibrated
           · lift · tube top (first tube)                         ← park_for(1)
Cart i     wait onStage:i · lift · scan move · scan · check · signal decided:i
           ifDecision i
             fill: for each reagent r (D3, D4, D5, D6 that are on):
                     r > first: lift · pick up · probe
                     for each trip:
                       lift · aspirate (tube r, depth from the tube r model)
                       · touch tip (−1, radius 1, 60) · drip back 0.25
                       for each well: lift · arrive over (planned, adjust) · delay 0.3
                                      · down · dispense (source r) · up · delay 0.25
                         (same row: rise · hop, as wax)
                       lift  [last trip of last reagent: signal filled:i]
                       blow out at r bottom + 2.4
                     lift · drop tip
                   cart outcome filled
                   i < N: lift · pick up · probe
                   lift · tube top · signal clear:i
             skip: cart outcome skipped · lift · tube top · signal clear:i
Wind-Down  lift · tube top · ifDecision N { skip: lift · drop tip } · (home) · signal done
```

- The arm track is identical to wax. Same signals, same plays, same fail rule.
- Safe Stop: lift · tube top of the tube the tip drew from · blow out there if holding · lift · drop tip · home.
- Zones: stage (reagent wells), calibrator (with the reagent probe start), tube rack, tip rack, trash, scan.
- `meta.kind` `arm-reagent-line`, `meta.fluid` `reagent`, own compiler version.
- Reuse: the reagent recipe and helpers in `src/lib/robot-arm/reagent-dry-fill-plan.ts` (`REAGENT_RECIPE`, `reagentTrips`, `reagentAspirateBelowRim`) and `reagentStageTargets` (`src/lib/robot-arm/stage-geometry.ts:224`).
- The arm track: either extract the arm-track builder of `arm-wax-line.ts` into `compile/arm-track.ts` (a pure move, wax vectors byte-identical) or copy it. See open question 11.

### 3.3 Contract Changes (types.ts, Spec, program.py)

Every change is an optional field with today's behaviour as its default, so wax programs and their stamps stay byte-identical.

| Change | Why |
|---|---|
| `CompileOptions.fluid` and `meta.fluid` gain `'reagent'`; `meta.kind` gains `'arm-reagent-line'` | Choose the compiler and the records |
| `setup.tubeModels?: TubeModel[]`, one per source tube; `setup.sourceVolumes?: Record<well, µL>` | Four tubes, four ledgers |
| `TubeModel.lookup?: 'wax' \| 'clamped'` | The reagent height table interpolates and clamps (§1.4); wax keeps its bisect lookup |
| `DispenseStep.source?: string` | Which tube's ledger a cart dispense drops |
| `BlowOutStep.origin?: 'top' \| 'bottom'`, `offset?: Point3` | Blow out 2.4 mm off the tube bottom |
| `BlowOutStep.well` may be `'held'` in the Safe Stop | Blow back into the tube the tip drew from |
| `ProbeTipStep.geometry?: {xStart, yStart, exit}` (dx, dy from cal_x, cal_y) | The 200 µL tip's start points (§1.7) |
| `setup.tipTracker?: 'reagent'` | Use `tip_tracker_reagent_<host>.json`; never share the wax rack's index |
| `liftedZ` per pipette and tip | See open question 3 |

`setup.tubeModel` stays required: the first reagent tube's model, so old readers still validate.

### 3.4 Runner Changes (Version Bump: Yes, 0.7.0)

- `program.py`: validate the new optional fields.
- `tube_model.py`: the `clamped` lookup; a ledger per well.
- `executor.py`:
  - aspirate and park read the model of their own well;
  - dispense drops `source`'s ledger;
  - blowOut honours origin and offset;
  - the Safe Stop blows out into the last aspirated tube when the fluid is reagent (today it is gated on `fluid == 'wax'`, `executor.py:1983`; the dry-removal branch edits the same line).
- `tips.py`: the tracker file name from `setup.tipTracker`.
- `probe.py`: start and exit points from `geometry`, default wax. `StandInSwitch` too.
- `robot_state.py`: `probeAdjust` kept per pipette, so Skip Tip Calibration Error and the after-home probe compare never use the p20's adjust for the p300.
- BIMS gate: `startStepRun` refuses a reagent program unless the runner heartbeat version is 0.7.0 or newer (`step_program_runners.version`).
  An older runner would ignore the new fields: wrong probe start, the wax tip index, blow-out at the top.

### 3.5 BIMS Server Changes

- `src/lib/server/step-program/py-defaults.ts`: `REAGENT_STAGE_PY_SCHEMA` from the reagent .py's `add_parameters()`.
- `inputs.ts`: `resolveReagentCompileInputs`, which reads:
  - `getCalibration(robotId, 'reagent')`: first reagent well, own dispense depth, per-well corrections, shared scan and rotation;
  - `calibrationRtpValues(robotId, 'reagent-filling', REAGENT_STAGE_PY_SCHEMA)`: `zCalReagent`, max adjust, min clearance;
  - racks `custom_2ml_24_tube_rack` and `cosmas_and_damian_biotix_96_200ul_tiprack` with arm-line pins and arm-line offsets for those load names;
  - the 200 µL rack's tip cursor (`bimsNextTipIndex`, `profileForTiprack`).
  It refuses: First Reagent Well Not Taught (or still placed from the wax hole), Taught Without A Probed Tip, Dispense Depth Not Taught, Scan Position Not Taught.
- `check/` and `simulate/`: a ledger per tube; `liquid.where` per tube; dead volume per tube; blow-out at the bottom; the probe geometry; `waxNeededUl` becomes per-tube µL needed.
- Models: `StepProgram.fluid` and `StepProgramRun.fluid` enums gain `reagent`; `StepProgramRun.reagentRunId`.
- `service.ts`:
  - `cleanCompileOptions` accepts reagent;
  - `startStepRun` makes a ReagentBatchRecord instead of a WaxFillingRun;
  - `startStepRunFromSetup` takes the fill choice and the reagent fields;
  - reagent forces Lift Mode Home until question 3 is answered.
- `runner.ts`, check-cart for reagent: no barcode → skip; a bucket label → skip; already reagent filled → skip; not `isReagentEligible` → skip; else fill and `$addToSet cartridgesFilled`. Test mode: see question 9.
- `runner.ts`: tips → ReagentBatchRecord; `clearManualTip(robotId, 'reagent')`.
- `runs.ts` `ensureFinalized` → the reagent finalize (§2.4). `prefetch.ts`: a reagent-eligible snapshot (question 9).

### 3.6 Run Page Fields (Need Approval Before Building)

New fields:

| Label | Kind | Why |
|---|---|---|
| **Fill** | Choice: Wax, Reagent (Run card, beside Runs) | Picks which program Start builds and which records it writes |
| **Assay** | Select of active assay types (Reagent only) | The wizard's assay gate; stamped on every cart as its assay |
| **Research Run** | Checkbox (Reagent only) | The wizard's research path: no assay required |
| **Fill Lot** | Optional select of today's open fill lots (Reagent only) | Carries the reagent lot and the curve-set lineage, as in the wizard |

Existing controls that follow the choice, with no new field:

- New Tip Rack and Next Tip act on the rack of the chosen fill.
- The Stage Calibration panel shows that fill's checklist.

Not proposed, so fixed at the .py defaults: Volume Per Well (19 µL), the four reagent boxes (all on), Calibration Check (off), Touch Tip speed and radius (60 mm/s, 1.0).
The Run settings' Touch Tip values stay wax-only.

### 3.7 Calibration Data Used

- Stage page, Pipette Size p300: `arm_wax_fill_calibrations.reagent.{cartLocation (tip-neutral, with tipAdjust), dispenseDepth, holeOffsets by name, edits}`.
- Shared with wax: `scanPosition`, `stageRotationDeg`.
- Calibrator: `tip_calibrator_fixtures` robot row (deckKey null), `position` and `zCalReagent` (default 40.8), `maxTipAdjust`.
- Rack offsets: `arm_line_labware_offsets` for the reagent tube rack (slot 10) and the 200 µL rack (slot 11), per labware URI. They must be taught on the arm line for these racks.
- Labware definitions: the arm-line pin, else `labware_definitions`.

---

## 4. Safety Rules Kept

- Never lower a clearance height. Prejump stays 5 mm. The lift is a full Z home, or Safe Height only once question 3 is answered. The probe hover stays at z_cal + 60. The scan stays at the taught nozzle height less the tip length.
- No diagonal moves between wells. Every well gets lift → planned arrive (XY at the top, then straight down) → straight down. A same-row hop rises straight up first and never climbs while moving, as wax does (`arm-wax-line.ts:330-337`).
- Every station change lifts first: tube, wells, tube, trash, tip rack, calibrator, scan.
- Arm coordination is the same as wax:
  - the arm's first grab waits for `calibrated`;
  - the OT-2 never scans before `onStage:i`;
  - the withdraw waits for `filled:i`, sent only after the last lift off the stage;
  - after a skip, the fail and the next grab wait for `clear:i`;
  - the collision guard covers the scan zone (§14.23).
- After `filled:i` the OT-2 visits only the tube, trash, tip rack and calibrator. It returns to the stage only after the next `onStage` and `decided`.
- Probe rules unchanged: rejected twice = the run fails; no tip = pause; no nominal fallback.
- Untaught cart or scan, an untaught first reagent well, or one still placed from the wax hole: refused at compile.
- A reagent program never runs on a runner older than 0.7.0.

---

## 5. Commit Plan

1. **docs**: this file.
2. **contract**: `types.ts` optional fields (§3.3); `program.py` validation; spec section in `docs/prds/STEP-PROGRAM-1-EXPERIMENTAL-ARM-MODE.md`. Tests: existing wax vectors unchanged; `program.py` rejects malformed new fields.
3. **runner 0.7.0**: per-tube ledger, clamped lookup, dispense source, blow-out origin, Safe Stop held-tube blow-out, tracker name, probe geometry, per-pipette probe adjust. Tests: `test_units`, `test_executor`, `test_recover`, `test_vectors` (wax still passes).
4. **TS twins**: `tube-model.ts` clamped lookup and per-well ledger; `simulate/` and `check/` multi-tube and geometry. Tests: `check.test.ts`, `simulate.test.ts`, `tube-model.test.ts` agreeing with `reagentAspirateBelowRim`.
5. **arm track** (if approved): extract to `compile/arm-track.ts`. Test: wax vectors and golden byte-identical.
6. **compiler**: `arm-reagent-line.ts`. Unit tests: step order per cart, 4 tips per filled cart, depths equal `reagentAspirateBelowRim`, flow rates, signals, the Wind-Down drop only after a skip, refusals.
7. **vectors**: `reagent-1cart-fill`, `reagent-3cart-fill-skip-fill`, `reagent-probe-retry`. The runner replays them.
8. **golden**: compare `simulate()` with the .py's command stream (question 1). Allowed differences listed in the test: one blow-out per trip, no start home, no `+20` retract rise.
9. **inputs**: `REAGENT_STAGE_PY_SCHEMA`, `resolveReagentCompileInputs`, refusals. Tests: `inputs.test.ts`.
10. **records**: model enums, `reagentRunId`, ReagentBatchRecord at start, reagent check-cart, outcomes, tips, finalize, late fills, the runner version gate. Tests: `service.test.ts`, cart-effects tests on the fake DB.
11. **Run page** (after the field list is approved): Fill, Assay, Research Run, Fill Lot; Next Tip and the checklist per fill.
12. **docs**: INVARIANTS, SYSTEM-MAP, DATA-DICTIONARY, the runner README.

The gate for every commit is `npm run check` at the baseline error count, plus the unit and runner tests the commit touches.

---

## 6. Open Questions

1. **Golden source.** Has `Reagent_Filling_GEN7_ArmStage.py` ever run as an arm loop, so a recording exists to export? If not, is a Python fake-context harness that runs the .py's `run()` and records its calls an acceptable golden?
2. **p300 flow rates.** 92.86 µL/s (aspirate, blow-out) and 30.18 µL/s (0.325 × 92.86) come from `reagent-dry-fill-plan.ts:36`, not from a recording. Confirm from any p300 run on API 2.19.
3. **Lifted height with the p300.** `LIFTED_Z_MM` 150 was measured with the p20 and a 38 mm tip. A 200 µL tip is longer, so at a Z home its end may sit below 150, and Safe Travel Z (130-149) may be near the top of its reach. Measure the tip-end Z at a Z home on B07. Until then, reagent runs use Lift Mode Home?
4. **Racks.** Both racks must be swapped between wax and reagent runs (same slots). Are arm-line offsets taught for the reagent racks on B07? Is a start-time guard wanted (it would be a new field)?
5. **When the arm withdraws.** The .py's arm waits for `ARM CLEAR`, after the next tip is probed. The step program sends `filled:i` after the last lift off the stage (wax rule, §14.23), so the withdraw overlaps the blow-out, drop and probe. Keep the wax rule?
6. **Tips.** Keep a fresh probed tip per reagent (4 per cart, 96 for 24 carts)?
7. **Second blow-out.** Compile one blow-out per trip (the second is an empty-tip no-op)?
8. **Fixed values.** Volume Per Well 19 µL and all four reagents fixed for now?
9. **Records.**
   - Stopped or failed runs: finalize the filled carts as Completed?
   - Test mode: synthesize unknown carts at wax_filled, as wax synthesizes at backing?
   - deckPosition: the Setup cart position?
   - Cart Check: Pre-fetched for reagent too (the snapshot lists reagent-eligible carts; the runner's repeat reason text is wax wording), or Live only at first?
10. **Safe Stop.** Blow back into the tube the tip last drew from, then drop the tip?
11. **Arm track.** Extract it to a shared file (touches `arm-wax-line.ts`, which the dry-removal branch also edits), or copy it into the reagent module?
12. **Naming.** `fluid: 'reagent'` (coordinate with the dry-removal branch) or a separate `line: 'wax' | 'reagent'` option?
13. **Run card title.** It reads "Wax Fill". Change it when Reagent is chosen?
14. **Probe exit.** Use the reagent .py's exit at (cal_x, cal_y), and drop its `+20` rise as the runner already does for wax?
15. **Calibration check.** Leave `run_calibration_check` out, as the wax step program does?

### 6.1 Answers (2026-12-10)

1. Golden: no reagent arm loop has been recorded. `protocols/tests/reagent_golden.py` runs the .py's own `run()` against a fake Opentrons context and is the golden.
2. Flow rates: 92.86 µL/s is the p300 GEN2 default at API 2.19 for aspirate, dispense and blow-out (Opentrons `shared-data/pipette/definitions/2/liquid/single_channel/p300/default/2_0.json`, `valuesByApiLevel` 2.6 = 92.86, read 2026-12-10). The .py's `rate=0.325` gives 30.1795 µL/s.
3. Lifted height: reagent runs always lift to a Z home. The compiler refuses Safe Height; the Run card Start forces Home.
4. Racks: no start-time guard; the operator swaps and checks the racks. The reagent racks use the arm-line rack offsets; with none taught the offsets are zero, as the .py's defaults.
5. The arm may withdraw on `filled:i`, after the last stage lift.
6. Four fresh probed tips per filled cart.
7. One blow-out per trip.
8. The four reagents and 19 µL are fixed at the .py defaults.
9. Records: stopped and failed runs record the carts the runner reported filled, as wax does; no test mode; deckPosition is the Setup cart position; Cart Check supports Live and Pre-fetched.
10. Safe Stop blows back into the held tube, then drops the tip.
11. The arm track is shared (`compile/arm-track.ts`).
12. `fluid: 'reagent'`.
13. The Setup card title is "Wax Fill" or "Reagent Fill".
14. Probe exit is the wax exit (cal_x + 2, cal_y + 1), with no 20 mm rise.
15. No calibration check.

## 7. Decisions Made While Building

### 7.1 Physical Floor

The .py's lookup clamps at `bottom + clearance` (48.2 + 1.5 = 49.7 mm), 39.3 mm below the rim.
The tube rack definition puts the well bottom 39.28 mm below its top.
So the .py's floor is 0.02 mm under the definition's bottom; the carriage `Reagent_Filling_GEN7.py` has the same constants.
The checker uses the model's own floor for a clamped model, so this is not an error.
Every last aspirate of a tube sits on the floor (the remaining volume is under the table's first row).

### 7.2 Program Shape

- The last cart's tip drop is in that cart's skip branch; after a fill the tip is already dropped. The .py's extra lift and tube top before its final home are left out.
- Wax-only options are accepted and ignored for reagent: Rows Per Trip, Touch Tip speed and radius, and the wax delay keys. Reagent has two delays: arriveSettle 0.3 s and afterWell 0.25 s.
- The reagent stage floor is 3 mm below the well rims (REAGENT_STAGE_MAX_BELOW_RIM_MM).
- `liftedZ` stays 150: under a Z home the runner treats the lifted height as the top of travel.

### 7.3 Runner 0.7.0

- A program with `tubeModels` gets the default Safe Stop with the held tube.
- The robot state keeps a probe adjust per pipette (`probeAdjusts`), so a p300 run never takes the p20's adjust.
- The tip tracker file is `tip_tracker_reagent_<host>.json`, the one the .py uses.

### 7.4 BIMS Records

- A reagent Start creates a ReagentBatchRecord (Loading) in place of the WaxFillingRun and refuses a runner older than 0.7.0.
- Setup is checked as the reagent wizard checks it: an assay unless Research Run; a chosen Fill Lot must still be open with an active reagent lot (non-calibrated needs none).
- A fill decision puts the cart on `cartridgesFilled`; the cart record itself is untouched until the end. A later cart with the same barcode is the repeat skip.
- The end keeps only the carts reported filled and records them with the wizard's `finalizeReagentRun`. A stopped or failed run is then Aborted with the reason. Recover records nothing.
- Accept Any Barcode records no cart; Skip Tip Calibration Error reaches the runner; Channels To Fill picks the rows. All three as for wax.
- A Reagent Start needs `reagentFilling:write`; a wax Start keeps `waxFilling:write`.
- The Teach page compile form still offers wax only (`components/step-program/forms.ts`).

### 7.5 Golden Allowed Differences

The handshake comments and pauses; the probe exit and its rise; the .py's second blow-out; the .py's lift and tube top before its final home; delays compared in place as `waitForDuration`.

## 8. Where The Code Lives

- Compiler: `src/lib/step-program/compile/arm-reagent-line.ts`, shared arm track `compile/arm-track.ts`.
- Inputs: `src/lib/server/step-program/inputs.ts` `resolveReagentCompileInputs`, `py-defaults.ts` `REAGENT_STAGE_PY_SCHEMA`.
- Records: `src/lib/server/step-program/reagent-effects.ts`; branches in `service.ts`, `runner.ts`, `runs.ts`, `prefetch.ts`.
- Runner: `services/ot2-step-runner` 0.7.0 (`tube_model.py`, `tips.py`, `probe.py`, `robot_state.py`, `executor.py`).
- Tests: `compile/reagent.test.ts`, `compile/reagent-golden.test.ts`, `protocols/tests/reagent_golden.py`, the three `__vectors__/reagent-*.json`, `server/step-program/reagent-run.test.ts`, `reagent-effects.test.ts`.
