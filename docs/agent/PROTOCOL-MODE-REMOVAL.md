# Protocol Mode Removal Map

Branch `feat/experimental-only`, from `origin/master` @ `5ffdf059`. Written 2026-12-10.

Decision: Experimental (Step Program) becomes the only run mode of the robot-arm line. Protocol mode (the BIMS loop around `Wax_Filling_GEN7_ArmStage.py`) goes.

Phase 1 is this map only. No code is changed by it.

Baseline before any change: `npm run check` = **14 errors**, 449 warnings, 4234 files (run 2026-12-10 in this worktree).

Legend:
- **REMOVE**: deleted in phase 2.
- **KEEP**: stays as is. The Experimental caller that needs it is given as file:line.
- **SPLIT**: part stays, part goes. Both halves are named.
- **DEFER**: Protocol-only or nearly so, but left in place in phase 2 (see Open Questions).

All line numbers are at `5ffdf059`.

---

## 1. What Protocol Mode Consists Of

### 1.1 BIMS Server

| File | Lines | Verdict | Detail |
|---|---|---|---|
| `src/lib/server/arm-wax-fill.ts` (3886) | 1-60 header doc | SPLIT | Rewrite to describe what is left: settings, stage calibration, Next Tip, loop history view. |
| | 61-156 imports | SPLIT | Drop the loop-only imports: `AsyncLocalStorage`, `BucketCycle`, `CartridgeRecord`, `Ot2BridgeCommand`, `OpentronsScannerSweepRun`, `WaxFillingRun` (if unused after), `consumeCarts`, `findBucketLabels`, `BucketError`, `recordArmLoopStep`, `syncOt2Robot`, `recordPiLoopEvents`, `logPlayArrivalLater`, `saveFillProfile`, `pruneRobotStore`, `afterResponse`, the `ot2-arm-link` loop helpers, all of `arm-loop-protocol`, `missingDeclaredParams`, `isActionFail`/`recordRunFinishedQueue`/`startRunQueue`/`stopRunQueue`, the animation loop helpers (`playMoveSet`, `playSequence`, `playbackActive`, `stopPlayback` stay only if `recoverArm` keeps them, see 3517-3615). |
| | 157-208 `User`, `ArmWaxFillError`, `SCAN_SET_TITLE`, `CART_LOCATION_RTPS`, `CHANNELS`, stage markers, `ARM_REAGENT_PROTOCOL_TYPE`, `*_STAGE_FILE` | KEEP | `SCAN_SET_TITLE`: `src/routes/api/scanner/sweep/+server.ts:34,124` (scan-set lift). `CART_LOCATION_RTPS`: `src/lib/server/opentrons/arm-line-pins.ts`. Rest used by the stage helpers kept below. |
| | 184 `ARRIVAL_MISS` | REMOVE | No caller outside the loop. |
| | 209-234 `FAIL_ROUTE_STEPS`, `START_STEPS` | REMOVE | Loop only. |
| | 236-287 `AnimationRef`, `audit`, `scannerDeviceIdForRobot`, `num`, `resolveAnimation` | KEEP | `AnimationRef`: `src/lib/server/step-program/inputs.ts:19`. `resolveAnimation`: `saveAnimations` (kept). |
| | 288-357 `SettingsView`, `settingsView`, `getSettings`, `scanPresenceOnly` | KEEP | `getSettings`: `step-program/service.ts:37,550` (waxSourceLot, scanPresenceOnly, testMode, skipTipCalError, cartPosition at 571-607), `step-program/inputs.ts:76` (robotId, channels, gateVolumes, grab/withdraw/fail animations at 77-167), `run/+page.server.ts` startStepRun/recoverStepRun, `robot-arm/teach/+page.server.ts:42`, `scripts/step-program/dry-compile.ts:75`. `scanPresenceOnly()` helper: REMOVE (no caller outside the loop). |
| | 359-438 `saveSetup` | SPLIT | Keep. Drop the `gateTooBig(protocolFor(...))` check at 383-384 (Experimental refuses an oversize gate itself, `inputs.ts:91-95`); stop writing `chainGrab`, `useArmLink`, `armPiDrives` from the form (they are fixed on). |
| | 445-463 `switchRobot` | SPLIT | Keep (Run and Stage robot menus). Drop the `activeLoop()` refusal at 450-451. |
| | 465-487 `saveAnimations` | KEEP | The animations are compiled into the Step Program: `inputs.ts:132-133`. |
| | 489-1026 calibration (`getCalibration`, `asStageLine`, `saveScanPosition`, `saveCartLocation`, `saveDispenseDepth`, `applyStageEdits`, `saveStageCalibrator`, `saveStageGeometry`, `upsertScanSet`) | KEEP | `getCalibration`: `inputs.ts:80`. The rest: Stage Calibration page actions (`calibrate/stage/+page.server.ts:33-48`). |
| | 1027-1056 `ProtocolView`, `ProtocolOption` | KEEP (DEFER) | Stage page's protocol line and the Pipette Size upload (Open Question 1). |
| | 1057-1185 `LoopCycleView`, `LoopView`, `iso`, `loopView` | KEEP | History page: `robot-arm/history/+page.server.ts:15`. |
| | 1187-1198 `getLoop`, `activeLoop` | REMOVE | `getLoop` callers are the loop and the drive route. `activeLoop` callers become none once 445-451, 1605-1630, 1852-1879, 2084-2101 drop their loop checks. |
| | 1200-1630 `lineProtocolEntry`, `protocolFor`, `gateTooBig`, `listStageProtocolOptions`, `addStageProtocolToLibrary`, `deployStageProtocol`, `stageProtocolReady`, `reagentStageLibraryRow`, `deployReagentStageProtocol`, `ensureStageProtocol` | KEEP (DEFER) | Stage page: `calibrate/stage/+page.server.ts:99-107` (`pipetteSize` → `ensureStageProtocol` → `listStageProtocolOptions` / `addStageProtocolToLibrary` / `deployStageProtocol`), checklist and Dry Fill read `protocolFor` / `lineProtocolEntry`. `gateTooBig`: REMOVE with the saveSetup check. `ensureStageProtocol`: drop its `activeLoop()` refusal (1620). |
| | 1631-1723 `readiness` | REMOVE | Protocol loop blockers only. The Experimental start checks its own (`inputs.ts:76-131`, `service.ts:528-547`). |
| | 1724-1738 `conflictLine`, `BlockingRunView` | REMOVE | Only for the protocol branch's Cancel This Run line. |
| | 1739-1880 `TeachAid`, `stageTipProfile`, `stageChecklist`, `StageLineView`, `stageLineView`, `loadStageCalibration` | SPLIT | Keep for the Stage page. `loadStageCalibration`: drop `activeLoop()` and `loopRunning` (1858, 1877). |
| | 1881-2013 Dry Fill (`DryFillView`, `reagentDryFillPlanFor`, `dryFillPlanFor`, `recordDryFill`, `teachAid`) | KEEP (DEFER) | Stage page Dry Fill (`calibrate/stage/+page.server.ts:199`). `teachAid` also feeds Run page Next Tip (`data.teach.nextTipWell`, `run/+page.svelte:99`). |
| | 2015-2077 `loadArmWaxFill` | SPLIT | Keep: settings, robots, moveSets, sequences, calibration, teach, health, link, robotName, scannerDeviceId. Drop: protocol, protocolOptions, activeLoop, recentLoops, readiness, blockingRun, the `findRobotConflict` read and the `ArmWaxFillRun.find` read (two fewer Mongo reads per Run page load). |
| | 2084-2101 `setNextTip` | SPLIT | Keep: the Experimental Run card's Next Tip select posts `setNextTip` (`run/+page.svelte:102-117, 1416-1420`). Drop the `activeLoop()` check and the `protocolFor` read (the profile is always `'wax'`, `stageTipProfile` 1767). |
| | 2103-3516 the loop: `startLoop`, `runningLoop`, `expectStep`, `patchCycle`, `play`, `assertArrived`, `assertReadyToReplay`, `GANTRY_HOME_FRESH_S`, `armLineGantryHomedAgoS`, bridge commands (`enqueueBridgeCommand`, `pollBridgeCommand`, `bridgeCommand`), `writeInstruction`, `readRunPause`, `assertArmMayMove`, `resumeRun`, the `*Want` helpers, `assertRunParked`, `awaitPause`, `withWaitBudget`, `runEndedMidLoop`, `sendEnd`, `loopRobot`, every `cycle*`, `cartScanProblem` (loop copy), `enterFailRoute`, `attachCart` (loop copy), `revertUnstartedWaxRun`, `assertFormWithinSchema`, `loopRunForm`, `loopFinish`, `stopLoop` | REMOVE | Experimental has its own cart effects (`step-program/cart-effects.ts:24,80`). |
| | 3517-3589 `afterLoopEnded`, `CYCLE_TIMES`, `PiDriverAtStop`, `stopSnapshot`, `readRunAtStop` | REMOVE | Loop only. |
| | 3590-3615 `resetLoop` | SPLIT | Becomes `recoverArm(user)`: keep only the arm stop (`playbackActive` → `stopPlayback`, returns `{ stoppedArm, torqueOn }`). Drop the loop end. Callers: Experimental Recover (`run/+page.svelte:1023`) and the Stage page Recover (`calibrate/stage/+page.svelte:1091`). |
| | 3617-3810 halt (`OT2_RUN_TERMINAL`, `HALT_REASON`, `currentRobotRun`, `currentMaintenanceRun`, `haltRobotWork`, `HaltResult`, `haltLoop`, `HALT_SETTLE_MS`, `haltHomeGantry`) | REMOVE | STOP RUN of the loop. Experimental stops through `stopStepRun`. |
| | 3811-3849 `cancelBlockingRun` | REMOVE | See Open Question 6. |
| | 3850-3886 `failLoop`, `recordRunAtFail` | REMOVE | Loop only. |
| `src/lib/server/arm-loop-drive.ts` (199) | all | REMOVE | Pi drives the loop. `isArmPiKey` (46-54) moves to a new `src/lib/server/arm-pi-key.ts` because `src/routes/api/robot-arm/ot2-commands/+server.ts:17` (Movement Log feed) uses it. |
| `src/lib/server/arm-drive-log.ts` (91) | all | REMOVE | Drive request rows and the Pi loop journal. |
| `src/lib/server/arm-wax-fill-profile.ts` (96) | all | REMOVE | Fill Profile of a loop's OT-2 run (Open Question 3). |
| `src/lib/server/ot2-arm-link.ts` (392) | 1-228 link status, `armLinkFor`, `judgeLink`, `robotSlot`, `markLinkDown`, `logHop`, `attachRobotLogs`, `ot2ViaArm` | KEEP | `ot2ViaArm`: every server robot call tries the cable first, `opentrons/proxy.ts:42` (Stage jog, Teach, Calibrate, Dry Fill, uploads). `armLinkFor`: ArmLinkChip on Run and Stage pages, `api/robot-arm/ot2-link/+server.ts`. `armLinkStatus`, `robotSlot`: `ot2-move-log.ts:21`, `ot2-commands/+server.ts:19`. |
| | 229-231 `ot2Get`, `ot2Post`, `ot2Delete` | REMOVE | Only `arm-wax-fill.ts` (halt, run reads). |
| | 233-392 `PiMarker`, `PiRunRead`, `ot2WaitChange`, `ArmPiInstruction`, `armSetInstruction`, `armPiUrls`, `armScanAvailable`, `ArmScanWait`, `armScanWait`, `armWriteFile` | REMOVE | Only `arm-wax-fill.ts`. |
| `src/lib/server/ot2-move-log.ts` (289) | 255-289 `recordArmLoopStep` | SPLIT (remove this part) | Writer for loop rows. The rest (`syncOt2Robot`, `ot2Docs`, `insertOt2Docs`) is the Movement Log: KEEP (`maintenance/moves/+page.server.ts`, `ot2-commands/+server.ts:18`). Historic `loop_step` rows keep displaying (`$lib/robot-arm/move-types.ts:24`, `loopStepLine`). |
| `src/lib/server/robot-arm-arrival.ts` | 157-175 `'loop_check'` source, `isRunningLoopPlay` | SPLIT (remove this part) | One Mongo read per play arrival that can no longer match. The Arrival rows themselves: KEEP. |
| `src/lib/server/robot-arm-animation.ts` | ~1636-1726 `animationEnd`, `animationStart`, `playChain` (`checkArrival`, `ARRIVAL_TOL_STEPS` stay if any caller is left) | SPLIT (remove if no caller) | Only `arm-wax-fill.ts` calls them. The Step Program compiler has its own chained plays (`$lib/step-program/compile/arm.ts`); `step-program/edits.ts` only names `checkArrival` as an option string. Verify with grep before deleting. |
| `src/lib/robot-arm/playback.svelte.ts` | 20-21, 56, 70-79 `{ loop: true }` / `loopPlay` | SPLIT (remove this part) | Only the loop's `playStep` set it. |
| `src/lib/robot-arm/arm-loop-protocol.ts` (161) + `.test.ts` (115) | all | REMOVE | Pause/marker parser for the stage .py. Only `arm-wax-fill.ts:98`. |
| `src/lib/robot-arm/drive-log.ts` (263) + `.test.ts` (99) | all | REMOVE | Only `arm-drive-log.ts:9`. |
| `src/lib/robot-arm/run-profile.ts` | all | KEEP | `$lib/robot-arm/ot2-move-log.ts`, `$lib/server/ot2-move-log.ts`. |
| `src/lib/robot-arm/dry-fill-plan.ts`, `reagent-dry-fill-plan.ts`, `stage-geometry.ts`, `gate-volumes.ts` | all | KEEP | Stage page Dry Fill; `stage-geometry` also `$lib/step-program/compile/plan.ts`; `gate-volumes` also `inputs.ts:27`. |
| `src/lib/server/opentrons/run-lifecycle-records.ts` | 716-720, 1123-1125 `armWaxFill.loopId` / `oneRunPerLoop` | KEEP | Robots page cancel/finish of old arm-line wax runs. `oneRunPerLoop: true` is also written by every Experimental wax run (`step-program/service.ts:575`). |
| `src/lib/server/opentrons/arm-line-pins.ts`, `protocol-freshness.ts` arm-stage pin code | all | KEEP (DEFER) | Used when the Stage page uploads the stage .py. |

### 1.2 BIMS Routes

| Route | Verdict | Detail |
|---|---|---|
| `src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts` (652) | SPLIT | Keep: `load` (slimmed), `saveSetup` (minus the `chainGrab`/`useArmLink`/`armPiDrives` writes), `switchRobot`, `saveAnimations`, `setNextTip`, `startStepRun`, `recoverStepRun`, `pauseStepRun`, `resumeStepRun`, `stopStepRun`, `retryTipStepRun`, and `resetLoop` renamed `recoverArm`. Remove: `playback`, `settle`, `addToLibrary`, `deployProtocol`, `startLoop`, `resumeArmDriver`, `loopState`, `awaitParked`, every `cycle*`, `loopFinish`, `stopLoop`, `haltLoop`, `haltHomeGantry`, `cancelBlockingRun`, `failLoop`, `saveRunMode`; the `notImplemented` 501 fallbacks ("the page then shows Protocol mode"); `config.maxDuration` 120 can drop to the default once no action waits 85 s (check `startStepRun` timing first). |
| `src/routes/manufacturing/cart-mfg/robot-arm/calibrate/stage/+page.server.ts` | SPLIT | `resetLoop` action → `recoverArm`. Everything else KEEP. |
| `src/routes/manufacturing/cart-mfg/robot-arm/history/+page.server.ts` | KEEP | Shows `arm_wax_fill_runs` history through `loopView`. |
| `src/routes/api/robot-arm/wax-fill/drive/+server.ts` (58) | REMOVE | The Pi loop driver's step endpoint. |
| `src/routes/api/robot-arm/wax-fill/driver/+server.ts` (15) | REMOVE | Pi driver status for the loop page. |
| `src/routes/api/robot-arm/wax-fill/profile/+server.ts` (29) | REMOVE | Fill Profile (Open Question 3). |
| `src/routes/api/robot-arm/ot2-commands/+server.ts` | KEEP | Movement Log feed from the Pi's command Streamer. Import of `isArmPiKey` moves to `$lib/server/arm-pi-key`. |
| `src/routes/api/robot-arm/ot2-link/+server.ts` | KEEP | ArmLinkChip live read (`ArmLinkChip.svelte:38`). Its non-live read also fetches the Pi's `/ot2/loop/events`; drop that read when the Pi route goes (it already tolerates an error). |
| `src/routes/api/robot-arm/arm-link/+server.ts`, `quiet/+server.ts`, `step-runs/[id]`, `api/agent/step-runner/*` | KEEP | Experimental. |
| `src/routes/api/scanner/sweep/+server.ts` | SPLIT | Keep `SCAN_SET_TITLE` lift (124). Remove `armLineGantryHomedAgoS` (34, 125-132); the one-run loop never stamped it, so it was already always null. |

### 1.3 Step Program Side (Run Mode Goes)

| File | Lines | Verdict | Detail |
|---|---|---|---|
| `src/lib/server/step-program/service.ts` | 62 `RunMode`, 142 `RunModeReadiness`, 413-423 `modeFrom`/`getRunMode`, 425-458 `runModeReadiness`, 465-499 `saveRunMode`, 502-506 `getStepModeSettings` | SPLIT | Remove `RunMode`, `modeFrom`, `getRunMode`, `saveRunMode`, `runModeReadiness` (no app caller today, tests only). `getStepModeSettings` → `getStepRunOptions` returning `{ options }`. |
| | 538, 760 `'Run Mode Is Not Step Program'` | REMOVE | Every robot runs Experimental. The runner-fresh check stays (`runnerState(deviceId).fresh`). |
| | 435, 477, 540 `ArmWaxFillRun` running checks (`'Robot Busy'`, `'Protocol Loop Running'`) | REMOVE | No loop can run (Open Question 7). |
| | 902-909 `stepRunGuard` | REMOVE | Only callers are the removed `startLoop` / `cancelBlockingRun` actions. |
| | 945 `cancelStepRun` | KEEP (orphan) | Only caller was `cancelBlockingRun`. Open Question 6. |
| `src/lib/components/step-program/RunModeSection.svelte` (91) | 15-48 `setMode`, 57-67 toggle + Experimental chip | SPLIT | Keep the Cart Check / Snapshot Max Age fields (70-89). See section 2. |
| `src/lib/components/step-program/forms.ts` | 131-133 `parseRunMode` | REMOVE | |
| `src/lib/components/step-program/step-view.ts` | 236-237 `mode`, `readiness` | REMOVE | `StepProgramPanelData` keeps `available`, `error`, `options`, `activeRun`. |
| `src/lib/server/db/models/arm-wax-fill-settings.ts` | 104-109 `runModeByRobot` | KEEP schema, unread | Section 3. |

### 1.4 Not Protocol Mode (Do Not Touch)

- Normal OT-2 wizards and their protocols: `src/lib/server/manufacturing/*-wizard.ts`, `protocols/Wax_Filling_GEN7_Cartridge.py`, `protocols/Reagent_Filling_GEN7.py`, `protocols/Sample_Diluent_Fill_v2.py`, the Opentrons lab pages.
- The cable link itself: Pi `ot2_link.py` link/proxy/stream/step-run parts, `ot2-arm-link.ts` 1-228, `proxy.ts` `viaArmLink`, `step-program/arm-link.ts`, `api/robot-arm/arm-link`.
- Arm move sets, sequences, Animate, Teach, the chute scanner, Movement Log, Force Reset route (`/api/opentrons-lab/robots/:id/force-reset`), the arm motion lease (`robot-arm-motion.ts`), conveyor (`conveyorPulseMs` on the same settings document).
- `ArmWaxFillCalibration` and the Stage Calibration page (Experimental compiles from it, `inputs.ts:80-167`).
- `protocols/Wax_Filling_GEN7_ArmStage.py`: the Step Program compiler is a port of it and names it as the reference (`$lib/step-program/compile/index.ts:3`, `constants.ts:2`, `py-defaults.ts:2-10`, `services/ot2-step-runner/probe.py:2`, `calibrator.py:2`, `tube_model.py:2`, `tips.py:1`, `src/lib/server/opentrons/declared-params.test.ts:20`). KEEP (DEFER, Open Question 1).

---

## 2. UI Changes

Run page (`src/routes/manufacturing/cart-mfg/robot-arm/run/+page.svelte`, 1897 lines) simply runs Experimental. No new fields, no new text.

**Run card**
- The `{#if stepMode}` branch (1397-1429) becomes the only Run card: Runs, New Tip Rack, Next Tip, Start A Run Of N Loops, then `StepRunPanel`.
- Remove the `{:else}` protocol branch (1430-1605): Resume, Stop After This Cart, STOP RUN, the halt status line, the blocking list with Cancel This Run, the loop card (step tiles, playback line, `EmbeddedRunController`, log, Cycles table).
- Recover button (1387): `recoverShown && !stepRunActive && !(loop …)` → `recoverShown && !stepRunActive`.
- Recover confirm (979-1056): the no-step-run text loses "ENDS the running loop"; it reads "This STOPS the arm if it is moving, ABORTS any active wax/reagent run on this robot and clears its run state. Carts are left as-is." It posts `recoverArm` where it posted `resetLoop`. The step-run path is unchanged.
- Robot menu: disabled while `stepRunActive` (today: while a loop runs; Experimental had no lock). Open Question 9.

**Below the Run card**
- Remove the Fill Profile section (1608-1660).

**Setup & Calibration**
- `<details open={!loop || shownBlocking.length > 0}>` (1663) → `<details open>` (what Experimental gets today). The "N To Fix" badge (1666) goes with `readiness`.
- Setup: remove Deck Position (1679-1685, shown only for a carriage protocol), the "protocol fills all three rows" warning (1693-1695), the "Protocol On ‹robot›" line (1709-1717).
- Run Mode: the "Python Protocol / Step Program" toggle and the "Experimental" chip go. The Cart Check and Snapshot Max Age fields stay where they are, always shown. The "Run Mode" legend goes with the toggle (no mode left to name); the fields sit in Setup like Accept Any Barcode and Skip Tip Calibration Error.
- Remove Protocol On The Robot (1720-1770): Choose A Stage Protocol, Deploy To Robot, Add Stage .py To Library.
- Animations: unchanged except `disabled={loop?.status === 'running'}` → `disabled={stepRunActive}`.
- Stage Calibration card: unchanged except the protocol name in its heading (1832).
- Remove Recent Runs (1849-1889, protocol loops). Open History stays.

**Script**
- Remove: doc comment 3-23 (rewrite in one line), `STEP_LABEL`/`STEPS`, `loop`, Recent hidden, `driving`, `log`/`note` (keep `say`), `currentCycle`, `stage`, deploy/library state, `playback`/`playStep`, `onRunStatus`, `finishRun`, `stopAsked`, `fail`, `arrivalMiss`, `refreshLoop`, `watch`, `resumeArmDriver`, `drive`, `start`, `stop`, halt (`stopRun`, `homeAfterHalt`, `haltStatus`, `haltBusy`, `ReturnHome`), `cancelBlockingRun`, profile, step tiles, `shownBlocking`, `runMode`, `stepMode`.
- `RUN_TEXT` (1212-1312): remove `profile`, `protocol`, `history`, the loop-only `run` entries (status, badge, step-tile, detail, cycles, notice) and `runmode.toggle` / `runmode.chip`.

Stage Calibration page: `?/resetLoop` → `?/recoverArm` (1091); `locked` (519) is always false once `loopRunning` goes, so it is dropped. Nothing else changes in phase 2.

---

## 3. Shared Things That Need Care

**Settings read by both modes (`arm_wax_fill_settings`, `_id 'default'`). All KEEP.**

| Field | Experimental reader |
|---|---|
| `robotId` | `inputs.ts:77`, run page load, `ot2-arm-link.ts:103` |
| `channels`, `gateVolumes` | `inputs.ts:78, 93, 166-167` |
| `grabAnimation`, `withdrawAnimation`, `failAnimation` (+ `animationsChangedAt/By`) | `inputs.ts:132-133`, `robot-arm-archive.ts:106` |
| `waxSourceLot` | `service.ts:571` (not on the Setup form; kept as stored) |
| `scanPresenceOnly` ("Accept Any Barcode, Record Nothing") | `service.ts:580, 604` |
| `skipTipCalError` | `service.ts:606` |
| `testMode` | `service.ts:605` (not on the form; `saveSetup` writes `false` today) |
| `cartPosition` | `service.ts:607`, `cart-effects.ts:82` (form field removed; stays 1) |
| `useArmLink` | `ot2-arm-link.ts:103` (`armLinkFor`, cable link for every robot call) |
| `stepRunOptions` | `service.ts:734-749` |
| `conveyorPulseMs`, `conveyorPulseChangedBy` | `robot-arm-conveyor.ts:81,151`, `robot-arm-tests.ts:288` |

**Fields that become unused (leave in the schema, no migration):**
- `arm_wax_fill_settings.runModeByRobot` (only `step-program/service.ts`; goes with Run Mode).
- `arm_wax_fill_settings.armPiDrives` (only `arm-loop-drive.ts`).
- `arm_wax_fill_settings.chainGrab` (Experimental uses `stepRunOptions` chain grab, fixed on, `service.ts:259,772`).
- `arm_wax_fill_runs` (whole model `ArmWaxFillRun`): no new writes. KEEP the model for History and for `robot-arm-arrival` until that read goes.
- `arm_wax_fill_runs.fillProfile` / `fillProfileError` (no reader once the Profile route goes).
- `wax_filling_runs.armWaxFill.loopId` / `cycleIndex` (old runs only; `run-lifecycle-records.ts` still reads them).
- `ot2_bridge_commands` kinds `read_scanner`, `write_file`, `scan_at_pause` (enum stays; nothing enqueues them).
- `robot_arm_moves` rows of kind `loop_step` and the drive rows: history only.
- Audit actions `arm_wax_fill.*` loop actions: history only. `change-from-audit.ts` labels for `arm_wax_fill.setup`, `deploy_protocol`, `library_replace` stay (Stage page still deploys).

**API routes the arm Pi calls**
- `POST /api/robot-arm/wax-fill/drive`: only the Pi's `loop_driver.py`, which acts only after BIMS starts it. Removing the route is safe; a stale driver would get 404 and stop.
- `POST /api/robot-arm/ot2-commands`: the Pi's command Streamer. KEEP.
- `GET /api/robot-arm/ot2-link`: agent key or user. KEEP.

**Other sessions and machines**
- Lab iMac floor helper and `floor-path.ts`: talk to the step runner only. Not affected.
- OT-2 B07 step runner (`services/ot2-step-runner/arm.py:78,98`): calls the Pi's `GET /ot2/link` and `POST /ot2/step-run`. Both KEEP.
- OT-2 bridge daemon (`scripts/ot2-bridge.py`, deployed on every OT-2): has the loop's scanner jobs and the `ARM_PI_URLS` scan long-poll. Not touched (Open Question 4).
- Another session working in the main checkout on run-page text sizes or Recover: conflicts likely in `run/+page.svelte`. Rebase before phase 2's UI commit.

---

## 4. Pi-Side Files Under `services/robot-arm` (Repo Only)

Nothing is uninstalled from the Pi. The repo copy simply stops carrying Protocol-only code; a future reinstall of `ot2_link.py` from the repo drops the loop routes.

| File | Lines | Verdict | Detail |
|---|---|---|---|
| `src/server/loop_driver.py` | 1-404 | REMOVE | The Pi drives the loop. |
| `tests_local/test_loop_driver.py` | 1-231 | REMOVE | |
| `src/server/ot2_link.py` (1020) | 1-60 docstring | SPLIT | Drop the loop / scan / file / loop-driver route lines. |
| | 82-104 config | SPLIT | Drop `INSTRUCTION_FILE`, `SSH_KEY`, `ARM_LOOP_FILE`, `SCANNER_FRESH_S`, `MAX_WAIT_S` if unused after. |
| | 186-443 `_Journal`, `Link` | SPLIT | KEEP; drop `"scanner": SCANS.scanner_view()` from the snapshot (232). |
| | 444-557 `_marker_str`, `read_pause`, `Broker` | REMOVE | |
| | 558-593 `/link`, `/link/discover`, `/calls`, `/api/{path}` | KEEP | The cable link (Experimental + every BIMS robot call). |
| | 594-621 `/run/{id}/pause`, `/run/{id}/wait` | REMOVE | |
| | 622-866 `/loop/instruction`, `/loop/announce`, `/loop/state`, `/loop/events`, `Scans`, `/loop/scanner-hello`, `/loop/scan-request`, `/loop/scan`, `LoopFile`, `write_robot_file`, `/loop/file` | REMOVE | |
| | 866-968 `step_run` import, `_bims_base`, `Streamer`, `/stream` | KEEP | Movement Log feed; skips while a Step Program run is active. |
| | 969-990 `/step-run` | KEEP | Step runner, `services/ot2-step-runner/stepactive.py:20`. |
| | 992-1020 `loop_driver` import, `/loop-driver/*` | REMOVE | |
| `src/server/step_run.py`, `src/server/outbox.py` | all | KEEP | Experimental. |
| `scripts/install_ot2_link_router.py` | 4 docstring | SPLIT | Drop "/ot2/run/{id}/pause\|wait, /ot2/loop/*" from the description. |
| `tests_local/fixtures/live_pi_2026-12-09/app.py` | all | KEEP | Snapshot of the live Pi. |

---

## 5. Test Files

| Test | Verdict |
|---|---|
| `src/lib/server/arm-loop-drive.test.ts` (64) | REMOVE; the "takes only the Pi's key" case (49-53) moves to `src/lib/server/arm-pi-key.test.ts`. |
| `src/lib/robot-arm/arm-loop-protocol.test.ts` (115) | REMOVE |
| `src/lib/robot-arm/drive-log.test.ts` (99) | REMOVE |
| `src/routes/manufacturing/cart-mfg/robot-arm/run/step-run-recover-cancel.test.ts` (144) | SPLIT: remove `describe('cancelBlockingRun')` (92-128) and the `resetLoop` case (138-143); keep `recoverStepRun` (131-137); add one `recoverArm` case (stops a play, never touches a step run). Trim the mocks (17-20, 59-71). |
| `src/lib/server/step-program/service.test.ts` | SPLIT: remove `describe('Run Mode')` (333-364) except the software-warning case if `runModeReadiness` has another home (it has none: remove), `describe('stepRunGuard')` (523-533), `stepMode()` setup calls that only seed `runModeByRobot`, the `ArmWaxFillRun` "Robot Busy" seeds (338, 344, 384). Keep everything else. Add the `outcomeAt` test (section 6). |
| `src/lib/components/step-program/step-program-ui.test.ts` | SPLIT: remove the `parseRunMode` lines (5, 109-110). |
| `src/lib/server/step-program/inputs.test.ts` | KEEP (mocks `getSettings`/`getCalibration`, both kept). |
| `src/lib/server/ot2-arm-link.test.ts` | KEEP (tests `ot2ViaArm`, `armLinkStatus`). |
| `src/lib/robot-arm/run-profile.test.ts`, `ot2-move-log.test.ts`, `move-readings.test.ts`, `run-history.test.ts`, `dry-fill-plan.test.ts`, `reagent-dry-fill-plan.test.ts` | KEEP |
| `services/robot-arm/tests_local/test_loop_driver.py` (231) | REMOVE |
| `protocols/tests/test_arm_stage_loop.py`, `test_skip_tip_cal.py`, `test_arm_stage_geometry.py`, `test_arm_reagent_stage.py`, `test_wax_channel_rotation.py`, `test_rtp_limits.py` | KEEP (DEFER with the stage .py files). |
| `scripts/test_ot2_bridge_server.py` loop job cases | KEEP (DEFER with the bridge daemon). |

---

## 6. Separate Fix: Cart Outcome Time

`src/lib/server/step-program/runner.ts` `applyCart` (277-289) sets `cartOutcomes.<i>.outcomeAt = now`, the time BIMS received the event upload. Since runner 0.5.0 the journal is uploaded only at run end, so every cart gets the run's end time.

Fix: pass the event's own time. In `applyCart`, `const at = new Date(e.at); set[...outcomeAt] = Number.isFinite(at.getTime()) ? at : now;` (the event loop at 485 already parses `e.at` the same way).

Test in `src/lib/server/step-program/service.test.ts` under `describe('runner 0.5.0: heartbeat-carried run state, journal at the end')`: a journal with two `cart` outcome events at distinct `at` times, uploaded later; each `cartOutcomes[i].outcomeAt` equals its event's `at`; an event with a bad `at` falls back to the upload time.

---

## 7. Estimate

| Area | Lines removed (approx.) |
|---|---|
| Whole files (BIMS): `arm-loop-drive.ts` + test, `arm-drive-log.ts`, `arm-wax-fill-profile.ts`, `arm-loop-protocol.ts` + test, `drive-log.ts` + test, 3 `wax-fill/*` routes | 1,190 |
| `arm-wax-fill.ts` (3886 → ~1,880) | 2,000 |
| Run page `+page.svelte` (1897 → ~730) | 1,170 |
| Run page `+page.server.ts` (652 → ~250) | 400 |
| `ot2-arm-link.ts`, `ot2-move-log.ts`, `robot-arm-arrival.ts`, `robot-arm-animation.ts`, `playback.svelte.ts`, sweep route | 300 |
| Step Program Run Mode (service, forms, step-view, RunModeSection) + tests | 230 |
| Pi: `loop_driver.py` + test, `ot2_link.py` loop parts | 1,075 |
| **Total** | **~6,350 removed**, ~150 added or changed |

Deferred (not in phase 2 unless approved): both stage .py files (2,945) + their protocol tests (~770), the Stage page's protocol-on-robot features (~450), the bridge daemon's loop jobs (~400).

---

## 8. Commit Plan

Each commit: `npm run check` at 14 errors and `npx vitest run --config tests/vitest.unit.config.ts` green. Python commits: `python -I services/robot-arm/tests_local/<file>` for the touched files.

0. `fix(step-program): cart outcome time is the event's own time` — `runner.ts` applyCart + the service test. Independent of everything else.
1. `feat(robot-arm-ui): Run page runs Experimental only` — `run/+page.svelte` per section 2; `RunModeSection.svelte` keeps only Cart Check / Snapshot Max Age. Server untouched (dead actions still compile).
2. `refactor(robot-arm): Run page actions for Experimental only` — `run/+page.server.ts` per 1.2 (adds `recoverArm`, keeps the old `resetLoop` export in `arm-wax-fill.ts` for the Stage page until commit 5); `step-run-recover-cancel.test.ts` split.
3. `refactor(step-program): no Run Mode` — `service.ts` (RunMode, getRunMode/saveRunMode/runModeReadiness/modeFrom, the two mode checks, the ArmWaxFillRun checks, `stepRunGuard`), `forms.ts`, `step-view.ts`, tests.
4. `refactor(robot-arm): remove the arm Pi loop driver and Fill Profile` — delete `wax-fill/{drive,driver,profile}`, `arm-loop-drive.ts` (+ test), `arm-drive-log.ts`, `$lib/robot-arm/drive-log.ts` (+ test), `arm-wax-fill-profile.ts`; add `arm-pi-key.ts` (+ test); repoint `ot2-commands`.
5. `refactor(robot-arm): remove the Protocol loop engine` — `arm-wax-fill.ts` per 1.1 (`resetLoop` → `recoverArm`, slim `loadArmWaxFill`, `setNextTip`, `switchRobot`, `ensureStageProtocol`, `loadStageCalibration`); Stage page `recoverArm`; sweep route; delete `arm-loop-protocol.ts` (+ test).
6. `refactor(robot-arm): drop loop-only helpers` — `ot2-arm-link.ts` 229-392, `ot2-move-log.ts` `recordArmLoopStep`, `robot-arm-arrival.ts` `loop_check`, `robot-arm-animation.ts` loop helpers with no caller left, `playback.svelte.ts` `loopPlay`, `ot2-link` route's `/ot2/loop/events` read.
7. `refactor(robot-arm-pi): remove the loop driver and loop routes (repo only)` — `loop_driver.py`, `test_loop_driver.py`, `ot2_link.py` split, installer docstring.
8. `docs(robot-arm): model comments after Protocol mode` — comments on `ArmWaxFillSettings` (`runModeByRobot`, `armPiDrives`, `chainGrab` unused), `ArmWaxFillRun` (history only), `WaxFillingRun.armWaxFill`. No schema change.

---

## 9. Open Questions

1. **Stage page and the stage .py.** The Stage Calibration page still uploads `Wax_Filling_GEN7_ArmStage.py` / `Reagent_Filling_GEN7_ArmStage.py` on Pipette Size, shows "Stage protocol on the robot" in its checklist, and its Dry Fill refuses without the .py on the robot (it reads the .py's RTP defaults). Experimental needs none of that. Should a later pass switch Dry Fill to `py-defaults.ts` (`STAGE_PY_SCHEMA`), drop the upload and the checklist line, and keep the .py only as the compiler's reference? Phase 2 leaves it.
2. **Reagent stage (p300).** Experimental is wax only (`fluid: 'wax'`). Is the p300 reagent half of the Stage page (and `Reagent_Filling_GEN7_ArmStage.py`) still wanted?
3. **Fill Profile and Recent Runs.** They show only protocol loops. The plan removes them from the Run page and removes `/api/robot-arm/wax-fill/profile`; old loops stay on the History page, cached profiles stay in Mongo unread. OK, or keep the Profile route for history?
4. **OT-2 bridge daemon.** `scripts/ot2-bridge.py` keeps `read_scanner`, `scan_at_pause`, `write_file` and the cable scan long-poll. It is on every OT-2, so removing them means redeploying the daemon. Leave until the next daemon update?
5. **Pi command Streamer.** It streams protocol runs on the cabled OT-2 into the Movement Log. With Experimental only, B07 runs no protocol runs, so it idles. Keep (harmless, still useful if B07 ever runs a normal protocol), or remove?
6. **Stray wax run on the arm robot.** Protocol mode had Cancel This Run on the Run card. Experimental refuses Start with "Robot Busy: …" and the operator cancels on the Robots page. `cancelStepRun` (service.ts:945) loses its only caller. Keep it as is, delete it, or give the Experimental Run card the existing Cancel This Run line?
7. **A loop document stuck `running`.** Removing the `ArmWaxFillRun` checks means such a document no longer blocks Experimental, and History would show it running for ever. Worth a read-only check of `arm_wax_fill_runs` for `status: 'running'` before merge?
8. **`runModeByRobot`.** Leave the stored map (unread), or `$unset` it? The plan leaves it (no data changes).
9. **Locks during a Step Program run.** The loop locked the robot menu, Animations and the Stage page while it ran. The plan locks the robot menu and Animations while `stepRunActive`; the Stage page gets no lock. Is that right, or should nothing be locked (today's Experimental behaviour)?
10. **`maxDuration` 120 on the Run page.** Needed only for the loop's 85 s waits. Does `startStepRun` (compile + check + start) need more than the default? Keep 120 unless measured.

## 10. Where The Removal Differs From This Map

Done on branch `feat/experimental-only`, commits 0 to 8 (2026-12-10).

- **Kept `gateTooBig` and `protocolFor`.** Setup still refuses a gate one aspiration cannot hold, so Experimental's Setup works as before.
- **Kept `START_STEPS` / `StartStep`.** `loopView` uses them, and the History page reads old loops through it.
- **Kept the stage protocol helpers** (`listStageProtocolOptions`, `addStageProtocolToLibrary`, `deployStageProtocol`). The Stage page's Pipette Size picker puts the stage .py on the robot through them.
- **Kept three Pi scanner routes.** `scripts/ot2-bridge.py` stays untouched and still calls `/ot2/loop/scanner-hello`, `/ot2/loop/scan-request` and `POST /ot2/loop/scan`. They stay so the daemon does not log a warning every 2 s: scan-request answers 204 after its wait, and a posted scan is not kept.
- **Stage page lock.** `loopRunning` is always `false`, so the page behaves as it did with no loop running.
- **Kept `run-profile.ts`.** Its types are still used by the Movement Log; only its reader went.
- **Kept the stage .py loop code.** `Wax_Filling_GEN7_ArmStage.py` and `Reagent_Filling_GEN7_ArmStage.py` still long-poll `/ot2/loop/instruction` when run as a loop. Nothing starts them that way now (question 1: leave the .py as is).
