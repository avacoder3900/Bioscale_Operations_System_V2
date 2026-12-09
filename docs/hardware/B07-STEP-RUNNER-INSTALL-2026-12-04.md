# B07 Step Runner Install — 2026-12-04

Installed at 21:47 UTC on 2026-12-04, on B07 only (`hidden-leaf`, `OT2CEP20200217B07`).
The runner is installed, enabled, running and idle.
No run was started. Nothing moved.

## What Was Installed

| Item | Where |
|---|---|
| Runner Files | `/data/ot2-step-runner/` (all `*.py`, `install.sh`, `reinstall-after-update.sh`, `ot2-step-runner.service`, `.env.example`, `README.md`) |
| Source | `services/ot2-step-runner` on branch `feat/step-program-mode`, md5 checked against the robot copy |
| Config | `/data/ot2-step-runner/.env`, mode 600, root |
| Unit | `/etc/systemd/system/ot2-step-runner.service`, enabled (`multi-user.target.wants`) |
| Version | `ot2-step-runner/0.1.0` |

Installed by `sh /data/ot2-step-runner/install.sh`.
The root filesystem is read-only again (`ro`).
Nothing was overwritten, so no `.bak-20261204-stepprog` backups exist.

## Env Keys (Names Only)

| Key | Source |
|---|---|
| `BIMS_BASE_URL` | copied on the robot from `/data/ot2-bridge/.env` |
| `BIMS_AGENT_API_KEY` | copied on the robot from `/data/ot2-bridge/.env` |
| `ROBOT_ARM_API_KEY` | the arm Pi's key |
| `RUNNER_DEVICE_ID` | `ot2-b07-steprunner` |
| `ARM_PI_URL` | `http://169.254.42.1:8000` |
| `BRIDGE_ENV` | `/data/ot2-bridge/.env` |
| `OT2_BASE_URL` | `http://localhost:31950` |
| `JOURNAL_DIR` | `/data/ot2-step-runner` |
| `DATA_DIR` | `/data` |

## Service State

| Check | Result |
|---|---|
| `systemctl is-active ot2-step-runner` | active, 0 restarts |
| `systemctl is-enabled ot2-step-runner` | enabled |
| Runner CPU | about 0.6% (54 ticks in 93 s); `top` shows 0% |
| Runner Memory | 36.9 MB VSZ |
| `ot2-bridge` | active, running since 2026-11-22, not restarted |
| Bridge Heartbeat | `/api/agent/scanner/event` 200 every 10 s, latest 4 s old at 21:49 UTC |
| `opentrons-robot-server` | active, not restarted |
| `GET /maintenance_runs/current_run` | `NoCurrentRunFound` |
| `GET /runs` | no current run (5 runs, all `current: false`) |
| Arm Pi `GET /sessions/active` | `{"active":null}` |

## Evidence

The BIMS step-runner endpoints are not deployed yet.
The assignment poll gets 404 and backs off 1, 2, 4, 8, 16, then 30 s, so it does not spin:

```
21:47:34 INFO ot2-step-runner/0.1.0 starting (device ot2-b07-steprunner, robot http://localhost:31950, arm http://169.254.42.1:8000)
21:47:35 WARNING assignment poll failed: assignment answered 404
21:47:36 WARNING assignment poll failed: assignment answered 404
21:47:38 WARNING assignment poll failed: assignment answered 404
21:47:42 WARNING assignment poll failed: assignment answered 404
21:47:51 WARNING assignment poll failed: assignment answered 404
21:48:07 WARNING assignment poll failed: assignment answered 404
21:48:37 WARNING assignment poll failed: assignment answered 404
21:49:07 WARNING assignment poll failed: assignment answered 404
```

Heartbeat failures log at debug level, so they do not show in the journal.
The heartbeat runs every 10 s and only reads robot `/health` and the arm Pi's `/sessions/active`.

## Stop, Disable, Uninstall

Run on B07 as root.

Stop now (comes back at the next boot):

```sh
systemctl stop ot2-step-runner
```

Stop and keep it off across reboots:

```sh
systemctl disable --now ot2-step-runner
```

Uninstall:

```sh
systemctl disable --now ot2-step-runner
mount -o remount,rw /
rm /etc/systemd/system/ot2-step-runner.service
systemctl daemon-reload
mount -o remount,ro /
rm -rf /data/ot2-step-runner
```

A stop during a run does a Safe Stop first (lift, tube, blow out, drop tip, home), up to 180 s.

## Reinstall After A Robot Update

A robot software update drops the unit from `/etc`.
`/data` survives, so put it back with:

```sh
sh /data/ot2-step-runner/reinstall-after-update.sh
```

This restarts the runner.

## Update The Runner Code

Copy the new files over `/data/ot2-step-runner/` (tar piped through the arm Pi, no sftp on B07), then:

```sh
systemctl restart ot2-step-runner
```

Rerun `install.sh` only when the unit file changed.

## Access

- Arm Pi: `ssh -i ~/.ssh/id_ed25519_armpi brevitest3@100.103.204.105`.
- B07 from the arm Pi: `ssh -i ~/.ssh/id_rsa_ot2 root@169.254.199.218`.
- Logs: `journalctl -u ot2-step-runner -f`.

## Update To 0.2.0 (2026-12-04)

Updated at 23:37 UTC on 2026-12-04, on B07 only.
File swap and service restart only.
No run was started. Nothing moved.

| Item | Value |
|---|---|
| Source | `services/ot2-step-runner` on `origin/master` @ `2d6e61a7` (contains `e3ea3385`) |
| Copied | 18 files: all `*.py`, `install.sh`, `reinstall-after-update.sh`, `ot2-step-runner.service` (no tests, no `__pycache__`) |
| Changed Files | `bims.py`, `executor.py`; the other 16 were already identical |
| Backups | `bims.py.bak-0.1.0`, `executor.py.bak-0.1.0` in `/data/ot2-step-runner/` |
| `.env` | not touched; md5 checked before and after the copy |
| Unit File | unchanged (md5 `eb036aa4…` in `/data` and `/etc`), so no remount and no `install.sh` |
| Method | tar piped through the arm Pi into a staging folder, md5 checked, then copied over; staging folder removed |
| Restart | `systemctl restart ot2-step-runner` at 23:37:07; new process started 23:37:24 |

### Checks

| Check | Result |
|---|---|
| Before Restart: `GET /maintenance_runs/current_run` | `NoCurrentRunFound` |
| Before Restart: `GET /runs` | no current run (5 runs, all `current: false`) |
| md5 Of Every Copied File | matches `origin/master` (18 of 18) |
| `ot2-step-runner` | active, running, 0 restarts |
| Journal | `23:37:26 INFO ot2-step-runner/0.2.0 starting (device ot2-b07-steprunner, …)`; no 404 poll warnings after the start |
| After: `GET /maintenance_runs/current_run` | `NoCurrentRunFound` |
| After: `GET /runs` | no current run (5 runs, all `current: false`) |
| `ot2-bridge` | active, 0 restarts, still running since 2026-11-22 08:35:59 UTC |
| Arm Pi `GET /sessions/active` | `{"active":null}` |
| BIMS `step_program_runners` / `ot2-b07-steprunner` | `version: ot2-step-runner/0.2.0`, `state: idle`, `lastSeenAt` 23:38:08 UTC |

The old 0.1.0 process took 17 s to stop after SIGTERM.
It had no program, so this was not a Safe Stop.

Roll back by copying the two `.bak-0.1.0` files over `bims.py` and `executor.py`, then `systemctl restart ot2-step-runner`.

## Update To 0.3.1 (2026-12-07)

Updated at 16:11 UTC on 2026-12-07, on B07 only.
File swap and service restart only.
No run was started. Nothing moved.

| Item | Value |
|---|---|
| Source | `services/ot2-step-runner` on branch `feat/step-program-fast-toggle` @ `f9d6461d` (not on master yet) |
| Copied | 19 files: all `*.py`, `install.sh`, `reinstall-after-update.sh`, `ot2-step-runner.service` (no tests, no dot-files) |
| Changed Files | `executor.py`, `program.py`, `runner.py`; new `cart_check.py` |
| Backups | `executor.py.bak-0.2.0`, `program.py.bak-0.2.0`, `runner.py.bak-0.2.0` |
| `.env` | not touched; md5 `24f401a9…` before and after |
| Unit File | unchanged (md5 `eb036aa4…` in `/data` and `/etc`), so no `install.sh` |
| Method | tar piped through the arm Pi into a staging folder, md5 checked (19 of 19), copied over, staging removed |
| Restart | `systemctl restart ot2-step-runner` at 16:11:45; 0.3.1 started 16:11:47; the old process stopped in 1 s |

### Checks

| Check | Result |
|---|---|
| Before: `GET /runs` | no current run (5 runs); `NoCurrentRunFound` on maintenance runs |
| After: `GET /runs` | no current run |
| `ot2-step-runner` | active, 0 restarts, no warnings in the first 3 min |
| `ot2-bridge` | active, not touched |
| BIMS `step_program_runners` / `ot2-b07-steprunner` | `version: ot2-step-runner/0.3.1`, `state: idle` |
| BIMS active step runs | 0 |

What 0.3.1 adds:
- Cart Check Pre-fetched decides on the Pi (0.2.0 ignored it and asked BIMS live).
- The heartbeat sends the cart list's hash, and takes back a fresh list when BIMS answers with one.
- Production BIMS sends no refresh until this branch is merged; until then the Pi keeps the list it got at the start.

Roll back by copying the three `.bak-0.2.0` files back, deleting `cart_check.py`, then `systemctl restart ot2-step-runner`.

## Update To 0.3.2 (2026-12-07)

Updated at 22:42 UTC on 2026-12-07, on B07 only.
File swap and service restart only.
No run was started. Nothing moved.

| Item | Value |
|---|---|
| Source | `services/ot2-step-runner` on branch `feat/step-runner-arrival-log` @ `e0a31347` (not on master) |
| Changed Files | `arm.py` (md5 `149d5d01…`), `executor.py` (md5 `bbf58825…`) |
| Backups | `arm.py.bak-0.3.1`, `executor.py.bak-0.3.1` |
| `.env` | not touched; md5 `24f401a9…` |
| Unit File | unchanged, so no `install.sh` |
| Method | tar piped through the arm Pi into `/data/sr-stage`, md5 checked, copied over, staging removed |
| Restart | `systemctl restart ot2-step-runner` at 22:42:00; 0.3.2 started 22:42:12 |

### Checks

| Check | Result |
|---|---|
| Before: `GET /runs` | no current run; `NoCurrentRunFound` on maintenance runs |
| md5 Of Both Files | matches the branch (2 of 2) |
| `ot2-step-runner` | active |
| BIMS `step_program_runners` / `ot2-b07-steprunner` | `version: ot2-step-runner/0.3.2`, `state: idle`, `lastSeenAt` 22:42:34 UTC |
| BIMS active step runs | 0 |

What 0.3.2 adds:
- Every arm arrival check is a `note` event (track `arm`): "Arm Arrived  S1 +3  S2 -7 …  Tolerance 150" or "Arm Missed …".
- Its detail holds each servo's target, position, delta and miss, the tolerance, the worst delta and the end pose.
- A miss is the same note with `ok: false`, logged before the run fails "Arm Did Not Arrive".
- Uses the existing `note` kind, so production BIMS stores it with no BIMS change.

Roll back by copying the two `.bak-0.3.1` files back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.3 (2026-12-07)

Updated at 22:47 UTC on 2026-12-07, on B07 only. File swap and service restart only. No run was started. Nothing moved.

| Item | Value |
|---|---|
| Source | branch `feat/step-runner-arrival-log` @ `43f8983d` (not on master) |
| Changed Files | `arm.py` (md5 `f9b4e383…`), `executor.py` (md5 `cc2b4785…`) |
| Backups | `arm.py.bak-0.3.2`, `executor.py.bak-0.3.2` |
| `.env` | not touched; md5 `24f401a9…` |
| Before | no current run, no maintenance run, 0 active step runs (last run 22:43 failed "Arm Torque Off") |
| Restart | 22:47:36; 0.3.3 started 22:47:41; BIMS sees `ot2-step-runner/0.3.3` idle |

What 0.3.3 adds:
- Arm torque off at preflight, or before a play: the runner posts the arm Pi's `/servos/hold` (goal = present, then torque on, so the arm does not jump), reads again and goes on. Note "Arm Torque Turned On". A Pi without the route refuses "Arm Torque Off" as before: never a plain torque-on.
- At setup, before any program step: home, `moveToAddressableAreaForDropTip` 40 mm above the trash rim, `dropTipInPlace` with `homeAfter`, home. Always, since the OT-2 has no tip sensor (BIMS's `dropTipInTrash` unknown-tip moves). Note "Clearing Any Tip Left On". A failure ends the run "Setup Failed" before the arm or the program moves.

Roll back by copying the two `.bak-0.3.2` files back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.4 (2026-12-07)

Updated at 22:51 UTC on 2026-12-07, on B07 only. `executor.py` only (md5 `d1a8726f…`), backup `executor.py.bak-0.3.3`. No maintenance run and 0 active step runs before. BIMS sees `ot2-step-runner/0.3.4` idle.
The leftover-tip clear no longer homes after the eject: the gantry is already high over the trash and every program's first step is its own Home. Roll back by copying `executor.py.bak-0.3.3` back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.5 (2026-12-07)

Updated at 22:55 UTC on 2026-12-07, on B07 only. `executor.py` only (md5 `ee1d13f7…`), backup `executor.py.bak-0.3.4`. No maintenance run and 0 active step runs before (last run 22:52 failed "Arm Not At Start Pose"). BIMS sees `ot2-step-runner/0.3.5` idle.
An arm off the first play's start pose no longer refuses the run. After the leftover-tip clear (OT-2 high over the trash, out of the arm zone), the runner uploads `step-runner-go-to-start` (absolute goals from the arm's read position, smoothstep, ~300 steps/s, 1.5 to 8 s, 0.5 s hold, `hold_at_end`) and plays it with the Pi's preflight, then reads the arm again: still off by more than 50 steps refuses "Arm Not At Start Pose". Notes: "Arm Not At Start Pose: Will Move There", "Arm To Start Pose  S1 -999 …  3.3 s", "Arm At Start Pose". Roll back by copying `executor.py.bak-0.3.4` back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.6 (2026-12-07)

Updated at 23:00:50 UTC on 2026-12-07, on B07 only. `executor.py` only (md5 `ff2324ea…`), backup `executor.py.bak-0.3.5`. 0 active step runs before. A BIMS maintenance run (77ab8a54, Alejandro's Home at 22:58: loadPipette, home, savePosition) was open and idle; the swap did not touch it. BIMS sees `ot2-step-runner/0.3.6` idle.
At 23:01:42 that idle maintenance run was deleted (HTTP 200, no motion) with Alejandro's OK, because the runner's preflight refuses "Robot Busy" while any maintenance run is open.
What 0.3.6 fixes (the first Stop, run `yuHuSCPDzRHwISSgOgjzo`): the control poller now starts before preflight, and setup checks for a Stop before the maintenance run, before the tip clear, before the trash move and before the arm move to the start pose. A Stop during setup starts nothing more. The arm move's 100 ms session polls are summarised in one row. Roll back by copying `executor.py.bak-0.3.5` back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.7 (2026-12-08)

Updated at 14:44 UTC on 2026-12-08, on B07 only. `robot.py` (md5 `c91abba7…`) and `executor.py` (md5 `28e64391…`), backups `robot.py.bak-0.3.6`, `executor.py.bak-0.3.6`. No maintenance run and 0 active step runs before. BIMS sees `ot2-step-runner/0.3.7` idle.
The tip clear now ejects both mounts (Alejandro: "at the same time"; B07 has p300_single_gen2 left, p20_single_gen2 right). Setup reads `GET /instruments` and loads the other mount's pipette into the maintenance run (never used by the program). The clear: home, p20 over the trash (+40 mm), p20 eject, p300 eject with no move between (it sits 34 mm beside, raised, over the same bin). If the robot refuses the in-place p300 eject, the p300 is moved over the trash itself and ejected (note "Other Mount Eject Refused In Place: Moving It Over The Trash"). Roll back by copying the two `.bak-0.3.6` files back, then `systemctl restart ot2-step-runner`.

## Update To 0.3.8 (2026-12-08)

Updated at 15:37 UTC on 2026-12-08, on B07 only. `robot.py` (md5 `4e4376e1…`) and `executor.py` (md5 `478d8880…`), backups `robot.py.bak-0.3.7`, `executor.py.bak-0.3.7`. No maintenance run and 0 active step runs before. BIMS sees `ot2-step-runner/0.3.8` idle.
Start owns the OT-2 (Alejandro: "full control", no working around a left-open run). Preflight no longer refuses "Robot Busy" for an open maintenance run: it reads the run's last commands, waits for any running or queued command to finish (up to 30 s; never ends a run mid-move), logs "Ended Open Maintenance Run <id> (Last: <command> <time>)" with the last five commands, deletes the run and opens its own (fresh racks and arm-line offsets every time). Still moving after 30 s refuses "Robot Busy: Command Running"; a run that will not end refuses "Robot Busy". A Stop during the wait stops the run. Protocol runs are unchanged (still refused "Protocol Run Active"). Roll back by copying the two `.bak-0.3.7` files back, then `systemctl restart ot2-step-runner`.

## 0.3.9: Grab Tip From

Updated at 16:11 UTC on 2026-12-08, on B07 only. `executor.py` only (md5 `a4040204…`), backup `executor.py.bak-0.3.8`. 0 active step runs before (run `6NKsVc5aWgjOFG8tLA82R` had ended). BIMS sees `ot2-step-runner/0.3.9`.
Grab Tip From <slot> (the panel button, was Try Again At): after a missed pick-up the operator picks a tip rack slot. The runner lifts, drops the phantom tip at the trash, picks up at that slot and probes again. It is taken while running or paused at No Tip Detected; refused "Grab Tip Refused: Tip Already Checked" once the probe found the tip, and "Grab Tip Refused: No Slot <x>" for a bad slot. Notes: "Grab Tip From C4", "Grab Tip Not Needed: Tip Found". Roll back by copying `executor.py.bak-0.3.8` back, then `systemctl restart ot2-step-runner`.
