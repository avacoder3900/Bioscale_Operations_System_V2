# OT-2 Step Runner

Runs BIMS Step Programs on the OT-2's own Pi (spec: `docs/prds/STEP-PROGRAM-1-EXPERIMENTAL-ARM-MODE.md` §7).
OT-2 commands go to `localhost:31950`; arm plays go over the USB cable to the arm Pi. BIMS is only
needed to hand out the program, answer cart checks and watch the run.

Python 3.10, standard library plus `pyserial`. No pip installs.

## Files

| File | Role |
|---|---|
| `runner.py` | Main: heartbeat, assignment long-poll, one run at a time |
| `executor.py` | Preflight, setup, the two tracks, pause/resume/stop, Safe Stop, live guards |
| `program.py` | Parses and checks the program JSON (mirror of `src/lib/step-program/types.ts`) |
| `tube_model.py` | The wax `.py`'s `source_height` / `tube_depth_for` / park fallback; the reagent `.py`'s clamped lookup (0.7.0) |
| `probe.py`, `calibrator.py` | The `.py`'s calibrator discovery, baseline read and X/Y probe |
| `robot.py`, `arm.py`, `scanner.py`, `bims.py` | Robot server, arm Pi, bridge scan, BIMS clients |
| `tips.py` | The tip tracker file shared with the protocol mode (`tip_tracker_<host>.json`, reagent: `tip_tracker_reagent_<host>.json`) |
| `journal.py` | Per-run event journal and uploader |
| `robot_state.py` | What the last run left (`$DATA_DIR/ot2-step-runner-robot.json`): decides whether setup homes |
| `watchdog.py` | Arm link watchdog and clock offset |
| `floor_helper.py` | Floor helper link (0.6.0): run summary to the lab iMac's helper, local controls from it |

## Install

```sh
scp -O -r services/ot2-step-runner root@<robot>:/data/ot2-step-runner-src
ssh root@<robot> sh /data/ot2-step-runner-src/install.sh
# fill in /data/ot2-step-runner/.env, then run install.sh again
```

After a robot software update: `sh /data/ot2-step-runner/reinstall-after-update.sh`.

Logs: `journalctl -u ot2-step-runner -f`.

## Configure

`.env` keys: `BIMS_BASE_URL`, `BIMS_AGENT_API_KEY`, `ROBOT_ARM_API_KEY`, `RUNNER_DEVICE_ID`
(`ot2-<slot>-steprunner`), `ARM_PI_URL`, `BRIDGE_ENV`. Defaults: `OT2_BASE_URL=http://localhost:31950`,
`JOURNAL_DIR=/data/ot2-step-runner`, `DATA_DIR=/data`.

Optional (0.6.0, `docs/prds/FLOOR-HELPER-CONTRACT.md`): `FLOOR_HELPER_URL` (e.g. `http://169.254.42.1:8790`)
and `FLOOR_HELPER_KEY` (the local-only key in the helper's config, sent as `x-floor-key`; never a cloud key).
Both set: the run summary goes to the helper on every change and every 5 s, and Pause / Resume / Stop / Recover /
Grab Tip sent from the Run page through the helper are applied over the cables. Either unset: off, as 0.5.0.

## Reading The Journal

Each run writes `/data/ot2-step-runner/journal-<runId>.jsonl`, one event per line, never rewritten.
`journal-<runId>.state.json` holds `uploadedThrough`, the last event BIMS accepted.
Since 0.5.0 the journal uploads once the run has ended, so `uploadedThrough` stays 0 during a run.

```sh
tail -f /data/ot2-step-runner/journal-<runId>.jsonl
grep '"kind":"run_state"' /data/ot2-step-runner/journal-<runId>.jsonl
grep '"ok":false' /data/ot2-step-runner/journal-<runId>.jsonl
```

Event kinds: `run_state`, `step_start`, `step_end`, `robot_command`, `arm_call`, `signal`, `var`, `cart`, `tips`,
`link`, `note`. A local control is a `note` with `detail.control` (`source: 'local'`); the helper going down or coming
back is a `link` with `peer: 'floor'`. Arm session polls are summarised once per play. `clockOffsetMs` is the arm Pi's clock minus this
robot's.

## Robot Commands

| Step | Commands |
|---|---|
| `home` | `home {}` |
| `lift` | `home {axes:[rightZ]}` (`leftZ` for a left-mount pipette, the p300); with `toZ`: `moveToCoordinates` at the current x/y, `forceDirect:true`, nothing when already that high |
| `move` | `moveToCoordinates {pipetteId, coordinates (+adjust), forceDirect, speed?}` |
| `moveToWell` | `moveToWell {pipetteId, labwareId, wellName, wellLocation{origin, offset}, speed?, forceDirect:false}` |
| `pickUpTip` | `pickUpTip {…, wellLocation{origin:top, offset 0}}` |
| `dropTip` | `moveToAddressableAreaForDropTip {fixedTrash, offset 0, forceDirect:false, alternateDropLocation:true, ignoreTipConfiguration:true}`, `dropTipInPlace {homeAfter:false}` |
| `aspirate` | the engine's `aspirate {pipetteId, labwareId, wellName, wellLocation{origin:top, offset z=−depth}, volume, flowRate}`; the engine prepares the plunger. Dry: `moveToWell` to the same location |
| `dispense` | `dispenseInPlace`; a reagent step's `source` names the tube the ledger takes it from |
| `dispenseToWell` | `dispense` at the well location (wax only) |
| `blowOut` | `blowout` at the well top, or at `origin`/`offset` (reagent: tube bottom + 2.4); skipped when the tip is empty |
| `touchTip` | `touchTip {…, top offset z=vOffset, radius, speed}` (step values; default radius 1, speed 60) |
| `park` | `moveToWell` top −`park_depth(sourceVolume, loaded, remainder)` |
| `probeTip` | the `.py`'s `_probe_once`: lift, planned move to the calibrator, X and Y sweeps (1.0 mm steps to the trip, back off 1.0 mm, 0.1 mm steps: the `.py`'s result in fewer moves), off the switches, lift (no rise to z + 20 first) |

Lookahead (0.6.7): up to `runner.lookahead` commands go out with `waitUntilComplete=false`; with that many queued the
runner waits for the oldest only, so the robot always has the next ones while the runner reads, records and sends.
Status reads (`GET .../commands/<id>`): every 50 ms for the first 1 s, then 100 ms, when the robot goes idle after the
command (a flush); every 100 ms, then 200 ms after 0.5 s, when commands are queued behind it. Commands with no
lookahead use `waitUntilComplete=true` and are not polled.

Every aspirate and park depth comes from the tube ledger, the `.py`'s own bookkeeping: `sourceVolume` drops by
every cart dispense, wax or dry; `loaded` is the last aspirate's volume, cleared by a filled cart, a blow-out and a
drop tip. The collision guard covers the stage, the calibrator and the scan position.

## Reagent Programs (0.7.0)

A reagent program (`meta.fluid: 'reagent'`, `Reagent_Filling_GEN7_ArmStage.py`) adds, all optional for wax:

- `setup.tubeModels` and `setup.sourceVolumes`: one model and one ledger per tube (D3-D6). A model with
  `lookup: 'clamped'` uses the reagent `.py`'s depth: interpolated and clamped at both ends, never refused.
- `setup.tipTracker: 'reagent'`: the tracker file `tip_tracker_reagent_<host>.json`, the one the `.py` uses.
- `probeTip.geometry`: the p300 probe start points (x start −1.4, −7.0; y start +8.829, −7.5); the exit is the wax one.
- The robot state keeps a probe adjust per pipette (`probeAdjusts`), so a p300 run never compares with the p20's adjust.
- The default Safe Stop blows back into the tube the tip last drew from (`moveToWell` `held`), then drops the tip.

BIMS refuses a reagent start on a runner older than 0.7.0.

## Setup Home

Setup homes all axes and clears any tip (both mounts, `homeAfter:false`) unless every check passes:
the last run here completed with its tip dropped, the pipette is the same, no other maintenance run was
open, no protocol run was created since (`GET /runs?pageLength=1`), the gantry motors are engaged
(`GET /motors/engaged`), and `savePosition` reads within 0.5 mm of where the last run ended. Then both are
skipped, with a note. The first probe after a skipped home is compared with the last run's adjust: more
than 1 mm off in x or y means a full home and a second probe.

## Stall Logging

Since 0.3.10 (`stallwatch.py`). Anything stuck shows up in two places:

- `journalctl -u ot2-step-runner`, as soon as it happens: a `Runner Stall In Progress` line with
  every thread's position, then a `Runner Stall` line when it ends.
- The run journal (and BIMS), as a `note` whose `detail.stall` holds the same report.

What is reported:

- Journal lock wait or hold of 0.5 s or more: who waited, who held it and in which function.
- Robot reply recorded more than 1 s after it arrived (`Record Robot Reply <command>`).
- Robot replied 1 s or more after the command finished (`slow_reply`).
- BIMS upload or heartbeat taking 3 s or more (`slow_call`).
- The whole runner frozen for 1 s or more (`process_freeze`).

A stall of 1 s or more also captures the SD card, memory, load and power state mid-stall.
Every `robot_command` event carries `detail.client`: `sentAt`, `replyAt`, `httpMs` and `replyLagMs`.

## Tests

```sh
python -m unittest discover -s services/ot2-step-runner/tests
```

Fakes stand in for the robot server, the arm Pi, the bridge, BIMS and the calibrator. `test_vectors.py` replays
every `src/lib/step-program/__vectors__/*.json` and skips when there are none.
