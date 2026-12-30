# Leftover Code Audit: Robot Arm, OT-2 And Step Program

Audited on 2026-12-10 against `origin/master` at `5ffdf059`.

Scope is the robot-arm line only.
That covers `src/routes/manufacturing/cart-mfg/robot-arm/**`, `src/routes/api/robot-arm/**`, `src/routes/api/agent/{robot-arm,step-runner,ot2}/**`, `src/lib/server/{robot-arm,arm,ot2}-*.ts`, `src/lib/server/step-program/`, `src/lib/step-program/`, `src/lib/robot-arm/`, `src/lib/components/{robot-arm,step-program}/`, `services/robot-arm`, `services/ot2-step-runner`, `services/floor-helper` and `protocols/`.

Nothing here was removed.
Every row is a candidate with its evidence.

## Excluded: Handled By Protocol-Mode Removal

Another branch removes the arm's Protocol mode.
These pieces belong to it and are not counted below.

| Piece | Where |
| --- | --- |
| The wax-fill loop | `src/lib/server/arm-wax-fill.ts` (loop parts), `arm-loop-drive.ts`, `arm-wax-fill-profile.ts` (incl. the unused `saveFillProfileLater` :94) |
| Loop wire and logs | `src/lib/robot-arm/arm-loop-protocol.ts`, `drive-log.ts` (incl. the unused `DRIVE_KINDS`) |
| Loop routes | `src/routes/api/robot-arm/wax-fill/{drive,driver,profile}` |
| Stage protocols | `protocols/Wax_Filling_GEN7_ArmStage.py`, `Reagent_Filling_GEN7_ArmStage.py` |
| Pi loop driver and handshake | `services/robot-arm/src/server/loop_driver.py`, `/ot2/loop*`, `/ot2/loop-driver/*`, `/ot2/run/{id}/wait\|pause`, the `Streamer` and `GET /ot2/stream` in `ot2_link.py:860-966`, `tests_local/test_loop_driver.py` |
| Run Mode switch | `RunModeSection.svelte`, `parseRunMode` (`forms.ts:131`), `modeFrom` / `getRunMode` / `runModeReadiness` (`service.ts:413-430`), `runModeByRobot` |
| Protocol-only settings | `cartPosition`, `useArmLink`, `armPiDrives`, `failAnimation` in `arm-wax-fill-settings.ts` |
| Loop handoff docs | `docs/HANDOFF-ARM-LOOP-*.md`, `docs/LAB-DEPLOY-ARM-LOOP-B.md` |

`scanPresenceOnly` is not Protocol-only.
The step runner reads it from the run (`step-program/runner.ts:60, 679`), so it stays.

## Verified Live: Do Not Remove

These looked like leftovers but are still in use.

| Piece | Evidence |
| --- | --- |
| Cloudflare tunnel route | The Pi registers its URL (`services/robot-arm/scripts/arm-tunnel/arm_tunnel.py:82` → `src/routes/api/robot-arm/tunnel/+server.ts`). BIMS tries it first (`robot-arm-client.ts:86-95`). |
| Tailscale Funnel | `ROBOT_ARM_BASE_URL` is the second route (`robot-arm-client.ts:92`). `scripts/funnel-watchdog/` keeps it up. |
| H.264 over HTTP | It is the fallback when `video.ws` does not answer (`RobotArmCameraPanel.svelte:10-13`). |
| Pi `DRY_RUN` env | It is the Pi's motion arming switch, not a rehearsal mode (live `app.py:344`, `replay_settle.py:681`). |
| Skip Tip Calibration Error | Added on purpose 2026-12-09 (`arm-wax-fill-settings.ts:93`). |
| `GET /api/robot-arm/moves` | Agents query it with the agent key (`moves/+server.ts:4-16`). |
| `GET /api/agent/robot-arm/vision-check` | Agent route, documented in ARM-04 and ARM-05. |
| Step runner routes | `services/ot2-step-runner/bims.py:8` builds them from `PREFIX = '/api/agent/step-runner'`. |
| Movement Log sub-routes | `maintenance/moves/+page.svelte:67, 85, 101` fetch `inplay`, `trace`, `frames` with a relative URL. |
| Pi `install_*.py` scripts | Each runs once, but together they are the recipe for building a Pi. |
| Pi dev tools | `simulate_replay_settle.py`, `measure_tag_jitter.py`, `dump_realsense_intrinsics.py`, `make_apriltag_sheet.py`. |
| Every robot-arm component | Each `.svelte` under `components/robot-arm` and `components/step-program` has a live importer. |

## Step Program

### A1. Step Program Editor Leftovers

The Teach ▸ Step Programs list and editor were removed on 2026-12-07 (`461f0e66`).
Runs now compile from Setup at Start (`startStepRunFromSetup`).
The server and view code behind the editor stayed.

| Path | Lines | What It Was For |
| --- | --- | --- |
| `src/lib/server/step-program/service.ts` | 89-102 | `StepEdit`, `StepStructureEdit` types |
| same | 296-303 | `saveNewVersion` (only used by the functions below) |
| same | 305-318 | `listStepPrograms`, `getStepProgram` |
| same | 358-408 | `recompileStepProgram`, `editStepValues`, `editStepStructure`, `setStepProgramArchived` |
| same | 881-886 | `listStepRuns` |
| `src/lib/server/step-program/edits.ts` | 1-217 | Value and structure edits (only `service.ts:43` imports it) |
| `src/lib/server/step-program/edits.test.ts` | 1-99 | Its tests |
| `src/lib/components/step-program/forms.ts` | 12-128 | `parseCompileForm`, `parseStepEdits`, `parseStructureEdit` |
| `src/lib/components/step-program/step-view.ts` | 10-215 | `editableFields`, `trackSteps`, `groupSteps`, `signalMap`, `stepDetail`, `checkLabel`, `issuesByStep`, `stepAnchor` |
| `src/lib/components/step-program/step-program-ui.test.ts` | 22-164 | Tests of the parsers and view helpers above |

Evidence:
- A grep of `src/` finds no caller outside the defining file and tests for any of these names.
- `findStep` hits in `services/device-assembly-wi*.ts` are a different function of the same name.
- `step-view.ts` lines 217 onward (`STEP_RUN_STATUS_LABEL`, `isTerminalStepRun`, `StepProgramPanelData`, `runButtons`) are live and stay.
- `compileStepProgram` and `cleanCompileOptions` are live and stay.

Risk: Low. About 860 lines.

### A2. Dry Fluid Path In The Compiler And Runner

The user decided on 2026-12-07 that there are no dry or rehearsal runs.
BIMS now refuses dry at both ends: `cleanCompileOptions` (`service.ts:213`) and run start (`service.ts:534`).
The dry branch still exists everywhere below them.

| Path | Lines | What Remains |
| --- | --- | --- |
| `src/lib/step-program/compile/arm-wax-line.ts` | 137, 141 and every `wax` / `draw:false` branch (25 hits) | Compiles a dry program |
| `src/lib/step-program/check/index.ts` | 350 | Checker treats dry as no wax |
| `src/lib/step-program/types.ts` | 400, 478-479 | `fluid: 'wax' \| 'dry'` |
| `src/lib/server/db/models/step-program.ts`, `step-program-run.ts` | 19, 104 | Enum allows `'dry'` |
| `src/lib/server/step-program/runs.ts`, `service.ts` | 60; 70, 111, 167 | Dry passed through to views |
| `src/lib/step-program/__vectors__/build.ts`, `compile/test-support/golden.ts` | 178; 107 | Dry golden vector shared with the runner tests |
| `services/ot2-step-runner/executor.py` | 1958 and the `step['draw']` branches | Runner skips draws on a dry program |
| Tests | `compile.test.ts:138-153, 319, 369`; runner `test_executor.py:183`, `test_units.py:36` | Dry cases |

Evidence: no code path can create a dry program since `feb3750b` (2026-12-07).

Risk: Med. The program format is a contract with the runner and the golden vectors.
Change the compiler, vectors and runner together and bump the runner version.
Keep the model enum until no stored run has `fluid: 'dry'`.
About 250 lines.

### A3. Test Mode (Synthetic Carts)

The Test Mode checkbox left the Run tab Setup on 2026-11-04 (`0c55e3af`).
`saveSetup` still reads it (`run/+page.server.ts:195`), so every Setup save writes `testMode: false` (`arm-wax-fill.ts:407`).
The flag still flows end to end.

| Path | Lines |
| --- | --- |
| `src/lib/server/db/models/arm-wax-fill-settings.ts` | 45 |
| `src/lib/server/db/models/step-program-run.ts` | 109 |
| `src/lib/server/step-program/service.ts` | 605, 645 |
| `src/lib/server/step-program/cart-effects.ts` | 24-29, 85-103, 148-150 |
| `src/lib/server/step-program/prefetch.ts` | 57, 78 |
| `src/lib/server/step-program/runner.ts` | 60, 118, 313, 356, 679, 749-755 |
| `src/lib/step-program/cart-check.ts` | 46, 85 |
| `services/ot2-step-runner/cart_check.py` | 26 |
| `src/lib/robot-arm/change-from-audit.ts` | Change Log label, if any |

Evidence: no `name="testMode"` input exists under `src/routes/manufacturing/cart-mfg/robot-arm`.
The wax wizard's own test mode (`WaxWizard.svelte`) is a separate feature and is out of scope.

Risk: Med.
`cart_check.py:26` rejects a snapshot whose `testMode` is not a bool.
Keep sending `testMode: false` on the wire, or change BIMS and the runner in one release.
Unsure: read `arm_wax_fill_settings` `_id: 'default'` and confirm `testMode` is false and no active run has it true.
About 70 lines.

### A4. Small Dead Helpers

| Path | Lines | Evidence |
| --- | --- | --- |
| `src/lib/server/robot-arm-home.ts` `getHomeSteps` | 83-86 | No caller anywhere |
| `src/lib/server/robot-arm-verified.ts` `listVerifiedRuns` | 664-670 | No caller anywhere |
| `src/lib/robot-arm/gpio-events.ts` `GPIO_WARNING_KINDS` | 1 line | Never read, not even in its own file |
| `src/lib/robot-arm/run-history.ts` `RUN_HISTORY_KINDS` | 1 line | Never read |
| `src/lib/robot-arm/animation.ts` `sliderRange`, `axisTicks` | 1004-1030, 1069-1091 | Test-only. Drag sliders were dropped on 2026-12-04 |

Risk: Low. About 75 lines with their tests.

## BIMS To Arm Pi

### B1. Unused Pi Client Methods

| Path | Lines | Method |
| --- | --- | --- |
| `src/lib/server/robot-arm-client.ts` | 978 | `getPortStatus` → `/ports/status` |
| same | 1000-1001 | `preflightReplay` → `/replay/preflight` |
| same | 1104 | `listTasks` → `/tasks` |
| same | 1112-1113 | `sequenceGpio` → `/gpio/sequence` |
| same | 1133-1143 | `startTask` → `/tasks/{name}/run` |
| same | 504-514, 569-575, 663-677 | Types `PreflightResult`, `PortStatus`, `ArmTask`, `ArmTaskStarted` |

Evidence: each method name greps to nothing outside the client and its tests.
The types are used only by these methods.

Risk: Low. About 65 lines.

### B2. Cartesian Jog Against Routes The Pi Answers With 501

The live Pi app answers `/pose`, `/jog/cartesian`, `/jog/reset-backlash` and `/jog/reload-calibration` with 501 "not ported" (`services/robot-arm/tests_local/fixtures/live_pi_2026-12-09/app.py:691-708`).
BIMS still offers them.

| Path | Lines | What It Does |
| --- | --- | --- |
| `src/routes/manufacturing/cart-mfg/robot-arm/maintenance/jog/+page.server.ts` | `safePose` 18-24, `jog` action 62-91, `reloadCalibration` 136-146, `resetBacklash` 147-157 | Cartesian actions |
| `.../maintenance/jog/+page.svelte` | Cartesian card ~90-185, buttons 255-275 | Cartesian UI |
| `src/lib/server/robot-arm-client.ts` | 1002, 1023-1036; types 515-568 | `getPose`, `jogCartesian`, `resetBacklash`, `reloadJogCalibration`, `JogCalibration`, `ArmPose`, `JogCartesianResult` |
| `src/lib/server/robot-arm-vision.ts` | 560-569, 575-583 | `/pose` fallback after `/servos`, and `readCartesianPose` (always null) |
| `src/lib/robot-arm/move-log.ts` | 150 | Describer for `/jog/cartesian` |

The page's Joint Jog (`?/jogJoint`) and Torque actions work and stay.

Risk: Med. It is a visible page.
Ask the user before trimming the Jog tile to Joint Jog and Torque.
About 250 lines.

### B3. Jog Fallback For An Old Pi Without `/move`

`liveMove` falls back to chunked jogs when `/servos/{id}/move` answers 404 (`robot-arm-animation.ts:23, 293-298, 325-341`).
`PoseEditor.svelte:264` shows "No absolute move route; using jogs."

Evidence: the Pi has the move router (live `app.py:1107`, installed by `install_move_router.py`).

Risk: Low. About 20 lines.

### B4. Old API Routes From The May 2026 Prototype

| Route | Lines | Last Change | Evidence |
| --- | --- | --- | --- |
| `src/routes/api/robot-arm/trigger-replay/+server.ts` | 104 | 2026-05-21 | No caller. Only `services/robot-arm/NEXT_STEPS.md` and ARM-01 PRD mention it |
| `src/routes/api/robot-arm/runs-for-lot/+server.ts` | 82 | 2026-05-21 | No caller. Same two docs |
| `src/routes/api/robot-arm/runs/+server.ts` | 24 | 2026-05-12 | Header says "used to verify webhook ingestion before the UI lands" |

Risk: Low to Med. `runs` takes the agent key, so an outside script could call it.
Unsure for `runs` only: check Vercel request logs for `/api/robot-arm/runs` before removing it.
About 210 lines.

### B5. Older-Pi Compatibility Branches

Many calls turn a Pi 404 into a fallback or a hint, for Pis that lacked a route.
The one Pi in use has every route.

| Path | Lines |
| --- | --- |
| `src/lib/server/robot-arm-animation.ts` | 173, 269, 750-764, 1420, 1446, 1463, 1480, 1518, 1538, 1581 |
| `src/lib/server/robot-arm-arrival.ts` | 110, 203 (poll when there is no trace route) |
| `src/lib/server/robot-arm-cleanup.ts` | 419, 579 |
| `src/lib/server/robot-arm-client.ts` | 1013-1021 (`listServosRetry`, a Pi without `bus_lock.py`), 1084 |
| `src/lib/robot-arm/arrival.ts`, `detect-client.ts`, `h264-stream.ts:323` | Null paths for "an older Pi" |
| `src/routes/manufacturing/cart-mfg/robot-arm/+layout.server.ts` | Thermal 404 comment |

Risk: Med.
The 404 hints ("Install conveyor.py on the Pi first") help when a new Line's Pi is half built.
Remove the silent alternate paths only after the Pi build recipe is final for Line 2.
Keep the hints.
About 120 lines.

### B6. Unused Arm Registry

| Path | Lines |
| --- | --- |
| `src/lib/server/db/models/robot-arm.ts` | 25 |
| `src/lib/server/db/models/robot-arm-servo.ts` | 36 |
| `src/lib/server/db/models/index.ts` | 147-148 |
| `scripts/seed-robot-arm.ts` | 105 |

Evidence: nothing in `src/` reads `RobotArm` or `RobotArmServo`.
The models date from 2026-05-06 (`6c437be3`).
The schema's unique `role` allows only one follower arm, so it cannot serve as the Line registry.

Risk: Low to Med.
The `robot_arms` and `robot_arm_servos` collections hold seeded rows.
Dropping the collections is a separate decision.
About 170 lines.

### B7. Old Page URLs Kept As Redirects

Fourteen 9-line pages redirect old URLs from before the 2026-11-04 UI redesign.
They are `animate`, `animate/moveset/[id]`, `animate/sequence/[id]`, `cleanup`, `cleanup/[id]`, `cleanup/overlay`, `control`, `conveyor`, `jog`, `runs`, `runs/[id]`, `stage-calibration`, `vision` and `wax-fill`, all under `src/routes/manufacturing/cart-mfg/robot-arm/`.

Evidence: no link in `src/`, `services/` or `scripts/` points at any of them.

Risk: Low. Bookmarks still use them.
Decision for the user: keep them until a set date, or remove them now.
About 126 lines.

### B8. Wax Source Lot Setting

The Setup field was removed on 2026-11-04 (`2b2fef3e`, "wax lot gone").
`saveSetup` now writes `waxSourceLot: null` on every save (`arm-wax-fill.ts:403-414`).
Only the Protocol-mode loop reads it (`arm-wax-fill.ts:2188`).

Remove it with the Protocol mode, plus its Change Log label (`change-from-audit.ts:104`).

Risk: Low. About 10 lines.
Flag for the user: Step Program wax runs carry no wax source lot at all today.

### B9. Dry Fill All Holes On Stage Calibration

| Path | Lines |
| --- | --- |
| `src/lib/robot-arm/dry-fill-plan.ts` | 206 |
| `src/lib/robot-arm/reagent-dry-fill-plan.ts` | 139 |
| Their tests | 123 |
| `src/lib/server/arm-wax-fill.ts` | 1828-1900 (`dryFill` view, plan builders) |
| Stage Calibration page | Dry Fill controls in `calibrate/stage/+page.svelte` |

It is a calibration aid that plays the protocol fill on the tip already on.
Its plan is a port of `protocols/Wax_Filling_GEN7_ArmStage.py`, which the Protocol-mode removal deletes.

Unsure.
It may conflict with "real runs only" (2026-12-07), or it may count as a calibration tool.
The user must decide whether it stays.
If it stays, its reference becomes the Step Program compiler, not the stage `.py`.
About 600 lines.

### B10. Robot Arm Deck Scripts

`scripts/generate-robotarm-deck.ts` (203), `upload-robotarm-deck.ts` (219) and `verify-robotarm-deck.ts` (437) were last changed on 2026-08-18.

Unsure.
They predate the arm stage.
Check whether any robot still loads the labware they upload.
About 860 lines.

## Arm Pi (`services/robot-arm`)

The live Pi runs a vendored SO-ARM101 server.
Its 2026-12-09 snapshot is `tests_local/fixtures/live_pi_2026-12-09/app.py`.
The repo's router modules are copied to the Pi, and `scripts/install_*.py` patch the live `app.py` to include them.

### C1. Repo Copy Of `app.py`

`services/robot-arm/src/server/app.py` (1115 lines) is not what the Pi runs.

Evidence:
- No install script, systemd unit or test deploys or imports it. Every installer patches the Pi's own `app.py` (e.g. `install_gpio_router.py:38`).
- Its header still describes SO-100, port 8765 and macOS serial ports. The live server runs on port 8000.
- Its last change (`d4e6b551`, 2026-12-09) only mirrored what `install_outbox.py` adds.

Risk: Low.
Point readers at the live fixture instead.
About 1115 lines.

### C2. The `src/arm` Package And URDF

| Path | Lines | Evidence |
| --- | --- | --- |
| `src/arm/{driver,leader_follower,kinematics,backlash,telemetry,verified_move,recordings,__init__}.py` | 1289 | Imported only by the repo `app.py`, `teleop_cli.py` and `teleop_keyboard.py`. The live app uses `src.hardware.dual_arm` and `src.server.sessions` |
| `urdf/so100.urdf` | 299 | Read only by `kinematics.py:40` |
| `requirements.txt` | 6 | Mac-era list. The Pi uses its own uv project |

`recordings_admin.py:39-44` tries `from arm.recordings import RECORDINGS_DIR` with a fallback to the same path.
Keep only the fallback.

Risk: Low. About 1,594 lines.
Unsure: confirm on the Pi that no `arm/` package exists in its project root.

### C3. Mac-Era Scripts

| Script | Lines | Last Change | Evidence |
| --- | --- | --- | --- |
| `scripts/calibrate_jog.py` | 267 | 2026-05-26 | Drives the 501 `/jog/*` routes on port 8765 |
| `scripts/teleop_cli.py` | 248 | 2026-05-20 | Built on `arm.driver` with macOS ports |
| `scripts/teleop_keyboard.py` | 273 | 2026-05-20 | Same |

Risk: Low. About 788 lines.

### C4. Stale Pi Docs

| Doc | Lines | Status |
| --- | --- | --- |
| `NEXT_STEPS.md` | 186 | Fully stale: Mac teleop, the `feature/arm-protocols` branch, port 8765 |
| `CAMERA_STREAMING_HANDOFF.md` | ~120 of 159 | History of the 2026-10-20 MJPEG plan. The H.264 section at :152 is current. Trim, do not delete |

Risk: Low for `NEXT_STEPS.md`. Med for the trim.

### C5. Pi Routes With No Caller

| Route | Where | Lines |
| --- | --- | --- |
| `GET /cameras/{name}/apriltags` | `apriltags.py:532` | ~14 |
| `POST /ot2/link/discover` | `ot2_link.py:563` | 4 |
| `GET /ot2/step-run` | `ot2_link.py:984` (the runner only POSTs, `arm.py:98`) | 5 |
| `POST /gpio/sequence` | `gpio.py:371-395` (BIMS `sequenceGpio` is unused, see B1) | ~25 |

Risk: Low.
Pi files ship by copying them to the Pi, so each removal needs a Pi update too.
About 50 lines.

### C6. Video Hold And The Heat Test

`POST`/`DELETE /cameras/video/hold` (`video.py:610, 637`) and the `_hold` plumbing (`video.py:205-225`) only serve `scripts/arm-video-heat-test.mjs` (430 lines).
The 24-hour soak finished on 2026-12-06.

Risk: Med.
Decision for the user: remove both, or keep them for the next soak.
About 490 lines.

### C7. Diagnostic Routes Nobody In The Repo Calls

| Route | Where | Lines |
| --- | --- | --- |
| `/depth/status`, `/depth/measure`, `/depth/preview.jpg`, `/cameras/{n}/depth`, `/depth/sample` | `depth.py:464-640` | ~150 |
| `/barcode/status`, `/barcode/recent`, `/barcode/command-mode` | `barcode.py:441-480` | ~40 |

Unsure.
Sam may use the depth routes with curl.
`command-mode` is a one-time scanner setup.
Ask Sam before removing them.

### C8. Vendored-Only Routes

`/tasks`, `/tasks/{name}/run`, `/runs*`, `/ports/status`, `/replay/preflight`, `/cameras/{name}/stream.mjpg` and `/view` exist only in the Pi's vendored `app.py` (fixture lines 282, 401-480, 670, 989, 1089).
`cameras.py:579-603` `frames()` serves only `stream.mjpg`.

Evidence: "mjpg" appears nowhere in BIMS. The live view is H.264 since 2026-12-03.

Risk: Med.
Removing them means a new patch script for the vendored app.
`/view` may still be opened by hand in a browser.
About 25 lines in the repo, about 250 on the Pi.

### C9. `replay_settle.load_frames`

`src/hardware/replay_settle.py:413` has no repo caller. Its docstring says it is kept "for callers of the first draft".

Unsure: grep `load_frames` in the Pi's `src/server/sessions.py`.
About 15 lines.

## OT-2 Step Runner (`services/ot2-step-runner`)

Every module is imported, and every `ArmClient` method has a caller.

| Path | Lines | Evidence | Risk |
| --- | --- | --- | --- |
| `deck.py` `zone_of` | 50-60 | No caller, not even in tests | Low |
| `journal.py` `drained` | 455-456 | No caller | Low |

`zone_at_xy` and `next_seq` are test-only on purpose: they mirror the TypeScript code.
The dry branches are counted under A2.

`services/floor-helper` is fully live.

## Totals

| Risk | Candidates | Estimated Lines |
| --- | --- | --- |
| Low | A1, A4, B1, B3, B4, B6, B7, B8, C1, C2, C3, C4 (`NEXT_STEPS.md`), C5, runner helpers (14) | About 5,300 |
| Med | A2, A3, B2, B5, C4 (trim), C6, C8 (7) | About 1,300 in the repo, plus about 250 on the Pi |
| Unsure | B9, B10, C7, C9 (4) | About 1,650 |
| All | 25 | About 8,250 |

Over 4,000 of the Low lines are the Pi's dead repo copy (C1 to C3).

## Suggested Order Of Small PRs

Each PR runs `npm run check` and the unit tests for the files it touches.

1. **Pi Repo Copy (C1, C2, C3, `NEXT_STEPS.md`).** Services folder only; nothing on the Pi changes. About 3,900 lines.
2. **Step Program Editor Leftovers (A1, A4).** Server and view helpers plus their tests. About 935 lines.
3. **Dead Client Methods And Routes (B1, B3, B4).** Check Vercel logs for `/api/robot-arm/runs` first. About 295 lines.
4. **Arm Registry Models (B6).** Code only; decide on the collections separately. About 170 lines.
5. **Small Pi Routes And Runner Helpers (C5, runner helpers).** Copy the changed files to the Pi in the same session. About 65 lines.
6. **Test Mode (A3).** BIMS first, keeping `testMode: false` on the wire; the runner after. About 70 lines.
7. **Dry Fluid (A2).** Compiler, golden vectors and runner in one release with a runner version bump. About 250 lines.
8. **Cartesian Jog (B2).** After the user agrees to trim the Jog tile. About 250 lines.
9. **Older-Pi Branches (B5).** After the Pi build recipe for Line 2 is final. About 120 lines.
10. **Decisions First:** redirects (B7), video hold (C6), Dry Fill (B9), depth and barcode diagnostics (C7), deck scripts (B10), vendored routes (C8).
