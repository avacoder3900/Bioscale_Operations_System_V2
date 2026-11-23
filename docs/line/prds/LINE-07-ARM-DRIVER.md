# LINE-07 — Arm driver (over the arm Pi's existing robot-arm service)

**Status:** Draft, 2026-11-23
**Owner:** Jacob. Reviewer for arm behaviour, gains and poses: Alejandro.
**Build now?** Code and fake: yes. Done-ness: needs a bench session (LINE-13 E0, E11a, E11b, E14, E6).
**Depends on:** LINE-05. **Feeds:** LINE-04 (sequencer, interlocks), LINE-08 (solenoid migration), LINE-03 (job package, events), LINE-10 (lease).

> "Fact" = cited from code or progress.txt; "*Inference*" = mine, unverified, tied to an HA-D proposal and an experiment. The
> repo's `services/robot-arm/` is **not** what runs on the arm Pi (section 4.6). Every route this driver calls must be confirmed on
> the live Pi before code depends on it (E0 inventory).

---

## 1. Summary

The arm driver is the line controller's only way to move the SO-ARM101 arm. It implements the charter `Driver` interface with these
verbs:
- `play(move_set | sequence | chain)`
- `verify_arrival`
- `return_home`
- `stop`
- `torque`

`state()` reports the pose, servo health (temperature, load, voltage, error flags, gains), the Pi's session, GPIO capability flags and
the Pi's identity and boot.

The driver does what BIMS does today in `writeAndPlay` and its guards (`src/lib/server/robot-arm-animation.ts:1270-1373`),
`checkArrival` (:1656-1665) and `assertReadyToReplay` (`src/lib/server/arm-wax-fill.ts:1993-2014`). It runs locally, against the arm
Pi's FastAPI service over localhost or the LAN.
- **Animations come from the job package.** The cloud pre-renders the paths; the driver adds only the lead-in from wherever the arm is.
- **The motion lease moves into the controller** (today it is Mongo `robot_arm_motion`).
- **Play end is detected on the Pi** by polling `/sessions/active` (as `loop_driver.py` does) instead of through Vercel.

The PRD also covers:
- the servo-gain and step-PID behaviour (2026-11-19)
- the power-loss torque hazard (2026-11-11: every goal reads 0 after a power cut, so a bare torque-on drives the arm toward 0)
- how the trapdoor solenoids, wired today to this Pi's GPIO (`services/robot-arm/src/server/gpio.py`), migrate to the station Pico
  (LINE-08)

## 2. Goals

1. **G1.** `ArmDriver` implements `Driver` with the verbs and state in section 5. `FakeArmDriver` replays recorded timing and arrival
   errors (LINE-05).
2. **G2.** A play, its end and the arrival check use only the LAN or localhost: no Vercel, no tunnel.
3. **G3.** Every guard `writeAndPlay` applies before moving is ported with the same thresholds:
   - torque on
   - servo temperature (`SERVO_TEMP_STOP_C = 65`, `src/lib/robot-arm/animation.ts:865`)
   - no session
   - fire/gain support present when the path needs it
   - preflight ±50 steps
4. **G4.** Torque never comes on in a way that can jump the arm. The driver uses only goal-sync torque-on (`POST /servos/hold`, or the
   Pi's goal-synced `/torque`, once E14 confirms it).
5. **G5.** Exactly one mover at a time across the controller, BIMS and people at the Pi. The lease is local, and the cloud honours it.
6. **G6.** A precise inventory of what the live Pi runs but the repo lacks, so the driver is not built against the stale vendored copy.
7. **G7.** A defined migration path for the solenoids from Pi GPIO to the station Pico without losing the fire-step timing inside a
   move set.

## 3. Non-goals

- No animation editing, teaching, pose calibration, Clean-Up or camera/AprilTag features. They stay in BIMS and on the Pi.
- No change to path rendering in BIMS (`src/lib/robot-arm/animation.ts` `buildPath`/`composeAnimationJsonl`). The cloud renders. The
  LC adds a lead-in only.
- No servo firmware or EEPROM changes. Gains stay RAM-only, as step PID does today.
- No camera-verified Return Home in Phase 1: `return_home` uses the encoder home with the same safety gate (section 7.5). The
  camera variant stays a BIMS feature.
- No leader-arm teleop or recording.

## 4. Background (with citations)

### 4.1 How a BIMS play works today
`writeAndPlay` (`src/lib/server/robot-arm-animation.ts:1270-1373`):
1. Fires-only paths go to `/fires/play` (`playFiresOnly` :1384-1410).
2. It takes the arm-motion lease `play:<id>` for `PLAY_START_LEASE_MS = 30_000` (:1269, :1291-1292).
3. It checks fire support: `requireReplayFire` (GET `/gpio/status` → `replay_fire`, :1418), `requireConveyorFire` (:1435),
   `requireReplayGains` (:1452).
4. It reads the arm with `readArm` (GET `/servos`, :177-200). Torque must be on (:1301), and the temperatures must pass `requireCool`
   (:207-214).
5. It renders from the current positions (`render` → `buildPath` with `leadIn: {from}`), then composes JSONL (`composeAnimationJsonl`).
6. It writes the scratch recording `animate-preview` (`writePreviewRecording`, via `/recordings/restore`).
7. It calls `/replay/start` with `{source, loops:1, enforce_preflight:true, preflight_tolerance_steps:50}`. A "recording not found"
   error triggers one look-up and retry (:1336-1348).
8. It audits and releases the lease (:1370-1372).

`playChain` (:1675-1694) joins several move sets/sequences into one path. The wax line uses it for "withdraw + next grab".

### 4.2 Arrival
`checkArrival` (:1656-1665) reads the arm and compares servos 1–5 (`ARRIVAL_SERVOS`, :1615) with the animation's end. Tolerance:
`ARRIVAL_TOL_STEPS = 150` (:1613). The reason, in the code's own words: "The Pi reports a replay 'finished' even when nothing moved
(torque off, a wedged session — 2026-10-30)".

The wax loop wraps every play in two checks:
- `assertArrived` (`arm-wax-fill.ts:1947-1991`): an `ARM DID NOT ARRIVE:` miss leaves the cycle in place, and the OT-2 is not moved.
- `assertReadyToReplay` (:1993-2014): after a miss, a replay is allowed only if the arm is back at the animation's **start** (same
  tolerance). Otherwise the operator must Return to home and start a new run.

### 4.3 Play-end detection on the Pi
`loop_driver.py:270-293` (`play()`):
- It polls `GET /sessions/active` every `PLAY_POLL_S = 0.1`.
- The end is "inactive after having been seen active, or inactive 2 s after the start".
- The limit is `durationS + leadInS + PLAY_GRACE_S (20)`.
- After the end it sends BIMS's `settle` step, which puts torque back on if it dropped (`afterPlay`, `robot-arm-animation.ts:783-…`).

`SELF_URL` defaults to `http://127.0.0.1:8000` (`loop_driver.py:59`), so the live service listens on port 8000. The repo's `app.py`
docstring says 8765 (:21).

### 4.4 Motion lease
`src/lib/server/robot-arm-motion.ts:1-60`: a single Mongo row `_id:'arm'` with `owner`, `label`, `until`. `claimArmMotion` upserts it
when it has expired or when the same owner renews. `ArmMotionBusy` → 409. Users of the lease:
- Return Home (`robot-arm-vision.ts:958-974`)
- the start of a Play (`writeAndPlay`)

Born from the 2026-11-06 incident where Return Home and a settle fought over the shoulder.

### 4.5 Servo gains, step PID, settle
- Factory-like gains found 2026-11-05: `P_Coefficient 6,6,6,10,15,10`, `D 30,15,15,30,30,32`, `I 0` (progress.txt :26018). The
  shoulder/elbow grid and I tests were run 2026-11-11 (progress.txt :27378-27420). P=6 explains the 80–108-step sag under load.
- Step PID (2026-11-19, progress.txt :28201-28240): `Keyframe.gains [{servo, p?, d?, i?}]`, ranges P 1–64 and D/I 0–254.
  - BIMS marks `gains.set` / `gains.restore` frames.
  - `replay_settle.py` `StepGains` reads the named servos' P/D/I first and keeps them in `~/.bims-arm/step-gains.json`. It restores
    them at the restore frame and in `finally`. A replay that died with gains set leaves the file, and the next replay restores those
    gains first.
  - The writes are RAM only (Lock 1).
  - BIMS refuses a play with gain steps unless `GET /gpio/status` says `replay_gains: true` (installed on the Pi 2026-11-19 15:56Z).
- Settle and droop: `services/robot-arm/src/hardware/replay_settle.py:1-110` covers the settle onto the target (not the goal),
  `MAX_OFFSET 300`, the distance-scaled start ramp, and the replay holding `BUS_LOCK` for its whole run.
  - The replay writes torque off → on at the start. A one-shot read that slipped in once left the shoulder limp (:85-92).
  - A header flag `hold_at_end: true` keeps torque on at the end (BIMS Animate sets it).

### 4.6 Power-loss torque hazard
Progress.txt :27388-27396 (2026-11-11): "after the power loss every servo's Goal_Position reads 0, and the Pi's POST /torque only wrote
Torque_Enable, so torque-on … would have driven the whole arm toward 0."
- **Fixed on arm-pi only:** `manual_control.set_torque` now syncs any goal that is 0 or more than 200 steps from the position before
  enabling. It reports `goals_synced` and refuses if a write fails. `manual_control.py` "is a Pi-only file (not in this repo)".
- BIMS's `torqueBackOn` (`robot-arm-animation.ts:232-243`) still calls `POST /torque`. `POST /servos/hold`
  (`services/robot-arm/src/server/hold.py:1-30`) writes goal := present before enabling, but "never installed on arm-pi as of
  2026-10-22" (:252-256 comment). *Inference: whether it is installed now is unknown → E0.*
- The Pi has no clock battery. Power loss and reboot are detected by kernel `boot_id` in `~/.bims-arm/service-life.json`
  (`bims_changes.py`; progress.txt 2026-11-10 :27170-27180).

### 4.7 What the live Pi runs that the repo does not have (the inventory)
The repo copy is "the stale vendored copy" (progress.txt 2026-10-15 :20892-20894). Routers are added to the live `app.py` by installer
scripts (`services/robot-arm/scripts/install_*_router.py`), which patch a file the repo does not contain.

Known to be missing from `services/robot-arm/`:

| Live-Pi piece | Evidence | Why the driver cares |
|---|---|---|
| `src/server/sessions.py` (`SessionManager`; runs `replay_session` in a worker thread) | `replay_settle.py:28-45`, `install_replay_settle.py` | Session semantics behind `/replay/start`, `/sessions/active`, `/sessions/stop` |
| `src/hardware/dual_arm.py` (`DualArm`, `replay_session`, `JOINT_NAMES`, `NUM_MOTORS`, FeetechBus) | imports in `servo_config.py`, `hold.py`, `move.py` (`from src.hardware.dual_arm import …`) | Replay loop, torque writes, stop behaviour |
| `src/server/manual_control.py` (`_connected_arms`, `_ROLES`, `set_torque` with the 2026-11-11 goal sync) | progress.txt :27390-27396; `hold.py:1-30` | Whether `POST /torque` is safe after a power loss |
| `src/server/calibration.py` | `install_bus_lock.py` (wraps manual_control and calibration) | — |
| The live `app.py` | sync `require_api_key` (`ot2_link.py:103-107`); port 8000; parenthesised imports; **no `async def e_stop(` handler** (progress.txt :20925-20935) | What `/e-stop` does live (does it drop the solenoids? does the route exist at all?) |
| `GET /health/preflight` | used by `robot-arm-client.ts`; progress.txt :20776 | Port health, `DRY_RUN` |
| `GET /servos` (list) on the live layout | repo `app.py:537` exists, but the live implementation differs | `readArm` source |
| `/cameras`, `/cameras/auth`, `/cameras/{name}/snapshot.jpg` | `robot-arm-client.ts` | not needed by the driver |
| `~/gain-grid/pi_gain_grid.py` runner | progress.txt :27385-27387 | not needed; a reminder that ad-hoc Pi scripts exist |

Present in the repo and believed current, because each was copied to the Pi with an md5 match and noted in progress.txt:
`gpio.py`, `replay_settle.py` (2026-11-19), `servo_config.py` (2026-11-05), `ot2_link.py`, `loop_driver.py`, `bims_changes.py`
(2026-11-10), `fires.py`, `conveyor.py`, `hold.py`, `move.py`, `bus_lock.py`, `recordings_admin.py`, `thermal.py`.
*Inference: an md5 check per file at E0 is still required.*

### 4.8 Solenoids today (detail in LINE-08)
`services/robot-arm/src/server/gpio.py:1-40, 72-76, 194-235`:
- BCM 17/27 → UCC27524 → IRLZ44N, own 12 V supply (progress.txt :20766).
- `SOLENOID_MAX_PULSE_MS = 2000`, min 20 ms.
- One coil at a time across REST and the replay thread (`_coil_lock`), because the 12 V supply cannot carry two inrushes (bench
  2026-10-15, progress.txt :20784-20792).
- No watchdog. The live `/e-stop` does not drop the solenoids (progress.txt :20933-20935).

Fire steps inside a move set are timed by the replay's fire timer: `replay_settle` `FireTimer` → `gpio.pulse_blocking` (gpio.py:207-235).
The conveyor is on BCM 22 (`conveyor.py:1-40`).

## 5. Contract: verbs, state, events

### 5.1 Identity
`identity()` → `{model: "SO-ARM101 follower", piHostname, piModel: "Raspberry Pi 5", serviceVersion: GET /health
service_version (repo "0.2.0" app.py:70), bootId, servoBus: {port, chipSerial}, files: {<module>: md5} (from a new read-only GET
/arm/inventory, section 8), driverVersion}`.

A mismatch with the job package's `devices.arm.expected` raises fault `ARM_IDENTITY_MISMATCH`. The expected values are service
version, the required routes, and md5s for `replay_settle.py`, `gpio.py`, `manual_control.py`.

### 5.2 State (`DeviceState`; device fields under `detail`)
`status`:
- `offline`: Pi unreachable
- `idle`: torque on, no session, lease free
- `busy`: our play or return-home is running
- `paused`: not used
- `fault`: needs a human, for any of these: torque off unexpectedly, a servo hot, power-loss detected, an arrival miss, gains mismatch,
  a foreign session

`detail`:

| Field | Source |
|---|---|
| `pose` (6 ints), `torque` (6 bools), `temps`, `loads`, `voltage` | `GET /servos` (port of `readArm`), and `GET /servos/state` (goal, position, load, current, status flags, gains) when idle |
| `goals` (6), `goalsZero` (bool) | `/servos/state`; `goalsZero` = every goal reads 0 (the power-loss signature) |
| `session` `{runId, kind}` or null | `GET /sessions/active` |
| `sessionOwner` | `lc` if the driver started it, else `foreign` |
| `lease` `{owner, label, until}` | local lease (7.4) |
| `caps` `{replayFire, replayGains, conveyorFire, simulated}` | `GET /gpio/status`, `GET /conveyor/status` |
| `gains` per servo `{p, d, i}`, `gainsNormal` (bool) | `GET /servos/config` vs the job package's `devices.arm.normalGains` |
| `lastPlay` `{runId, title, startedAt, endedAt, durationS, leadInS, endTarget}` | driver |
| `arrival` `{ok, worst, off[6], tol}` | last check |
| `arrivalMiss` (bool) | set by a miss, cleared by a successful check |
| `bootId`, `serviceStartedAt`, `uncleanStop` | `GET /arm/inventory` (new) or the Change Log row source |
| `heat` `{hot[], tooHot[]}` | `heatCheck` port |

### 5.3 Verbs

| Verb | Args | Precondition (else `REFUSED` + code) | Completes when | Timeout |
|---|---|---|---|---|
| `play` | `kind: 'move_set'\|'sequence'\|'chain'`, `refs: [{kind, id}]`, `title`, `expectArrival: true` | §7.2 guards | session seen active then inactive (§7.3), then torque settled (§7.3.5), then, if `expectArrival`, `verify_arrival(end)` ok → result `{runId, durationS, leadInS, frames, arrival}` | `durationS + leadInS + 20 s` |
| `verify_arrival` | `which: 'end'\|'start'`, `ref`, `tol?: 150` | no session | one read → `{ok, worst, off, positions, tol}` (no motion) | 5 s |
| `return_home` | `mode: 'encoder'` | no session; lease free; torque on, or `allowHold` | arm within `tol` of the job package's home pose on servos 1–5 and the claw closed (port of the encoder half of `returnToHome`), or `frozen` | 90 s (as `shouldRetryHome`) |
| `stop` | `hard: bool` | always allowed | `/sessions/stop` (+ `/fires/stop`); then hold (soft) or leave torque (hard) | 3 s, never blocks on the network |
| `torque` | `on: bool` | `on`: no session; `goalsZero` false, or the sync path confirmed (§7.6) | `on` via hold (goal := present) → all six on; `off` → all six off (`ARM_TORQUE_OFF` warning event) | 5 s |

LINE-05's `verify_at_start` is `verify_arrival(which='start')`; both names are accepted. `state()` and `events()` as in LINE-05. Verbs are idempotent by `cmd_id` (a repeated `play` with the same `cmd_id` returns the first
handle and never starts a second replay).

### 5.4 Events (proposed LINE-03 types; `deviceId` = `arm-1`)
- Identity, config and leases: `arm.identity`, `arm.inventory` `{routes[], md5s}`, `arm.config` `{gains, limits}`,
  `arm.lease` `{owner, label, claimed|released}`.
- Plays:
  - `arm.play.start` `{runId, title, kind, refs, durationS, leadInS, frames, from, temps, fires[], stepGains[], pathSha256}`
  - `arm.play.end` `{runId, endedBy: 'finished'|'stopped'|'timeout'|'foreign', seenActiveMs, detectMs}`
  - `arm.play.jsonl` (blob ref of the exact JSONL played, as BIMS keeps it today via `withPlayRecording`)
- Arrival and settle:
  - `arm.arrival` `{which, ok, worst, off, positions, tol, target, pose}` (same fields as the `arm_wax_fill.arm_arrived` audit)
  - `arm.settle` (the replay's `replay.settle`/`replay.gains` run events, read from the Pi's run log; see Q3)
- Torque and safety:
  - `arm.torque` `{on, via: 'hold'|'torque', goalsSynced?, positions}`
  - `arm.heat` `{hot, tooHot}`
  - `arm.power_lost` `{bootIdFrom, bootIdTo, goalsZero}`
  - `arm.gains.mismatch` `{servo, expected, actual}`
  - `arm.foreign_session` `{runId, kind}`
- Return home and faults: `arm.return_home` `{result: 'home'|'frozen'|'timeout', attempts}`, `arm.fault` `{code, message}`, plus the
  generic `command.*`.

### 5.5 Fault codes
- Identity and inventory: `ARM_OFFLINE`, `ARM_IDENTITY_MISMATCH`, `ARM_ROUTE_MISSING` (the inventory lacks a required route).
- Preconditions for motion: `ARM_TORQUE_OFF`, `ARM_TOO_HOT`, `ARM_SESSION_ACTIVE`, `ARM_LEASE_BUSY`, `ARM_NO_REPLAY_FIRE`,
  `ARM_NO_REPLAY_GAINS`, `ARM_NO_CONVEYOR_FIRE`, `ARM_PREFLIGHT_FAILED`.
- Play: `ARM_REPLAY_START_FAILED`, `ARM_PLAY_TIMEOUT`, `ARM_DID_NOT_ARRIVE` (the message keeps the `ARM DID NOT ARRIVE:` prefix the
  loop driver keys on), `ARM_NOT_AT_START` (port of the `assertReadyToReplay` refusal).
- Torque, power and gains: `ARM_POWER_LOST`, `ARM_GAINS_MISMATCH`.
- Return home: `ARM_HOME_FROZEN`.

## 6. Job package: the `devices.arm` block (proposed; see section 12)
```jsonc
{
  "expected": { "serviceVersion": "0.2.x", "routes": ["/servos", "/servos/state", "/servos/hold", "/servos/config", "/replay/start",
                 "/sessions/active", "/sessions/stop", "/recordings/restore", "/gpio/status", "/fires/play", "/fires/stop",
                 "/conveyor/status", "/arm/inventory"], "md5": { "replay_settle.py": "…", "gpio.py": "…" } },
  "normalGains": [{ "servo": 1, "p": 32, "d": 15, "i": 0 }],          // what the Pi should read when no play is running
  "home": { "target": [2040, 2100, 2700, 1130, 500, 2500], "baseRangeSteps": 400, "gripperOpenSteps": 300, "tol": 40 },  // example values only, from the job package
  "arrival": { "tol": 150, "servos": [1, 2, 3, 4, 5] },
  "heat": { "stopC": 65, "warnC": 55 },
  "animations": {
    "<ref kind:id>": {
      "name": "r.5 withdraw 3", "kind": "move_set", "rateHz": 30,
      "body": { "jsonl": "<frames without lead-in>", "frames": 812, "durationS": 27.1, "header": { "hold_at_end": true, "gain_steps": 1 } },
      "startTarget": [/* 6 */], "endTarget": [/* 6 */], "endPose": "r.5 withdraw 3",
      "fires": [{ "t": 3.2, "solenoid": "A", "pin": 17, "ms": 400 }], "stepGains": [/* … */], "sha256": "…"
    }
  },
  "chains": { "withdraw+grab": [{ "kind": "move_set", "id": "…" }, { "kind": "move_set", "id": "…" }] }
}
```
The cloud builds `body` with the existing `buildPath` + `composeAnimationJsonl` (`src/lib/robot-arm/animation.ts:536`, :810) **with
no lead-in**, and resolves chains with `flattenSequence` (:691), exactly as `playChain` does. Poses and droop trims are frozen at job
claim. An edit in BIMS during a leased job applies to the next job (README §3.4).

## 7. Design

### 7.1 Placement and transport
- Code: `line-controller/drivers/arm/`. HTTP to `ARM_BASE` (`http://127.0.0.1:8000` on the arm Pi, else its LAN address) with
  `x-api-key` from the LC's secret store.
- All bus-touching reads go through routes that take the Pi's `BUS_LOCK` (`bus_lock.py`). The driver never reads `/servos` while its
  own play runs: the Pi refuses with 409 "session", and `readArm` treats that as busy (`robot-arm-animation.ts:181-186`).
- Timing for every call is recorded locally, as in LINE-06 7.1.

### 7.2 `play` (port of `writeAndPlay` minus rendering)
1. **Lease** (7.4): claim `play:<cmd_id>` locally for 30 s. Busy → `ARM_LEASE_BUSY`.
2. **Capabilities**:
   - coil fire steps → `GET /gpio/status.replay_fire`
   - conveyor steps → `GET /conveyor/status.replay_fire`
   - gain steps → `GET /gpio/status.replay_gains`
   - a fires-only path → `/fires/play` (port of `playFiresOnly`)
   - `simulated:true` → a warning event, and refuse unless the job package allows simulated GPIO (bench only)
3. **Read** `GET /servos` (port of `readArm` incl. the retry `listServosRetry`).
   - any torque false → `ARM_TORQUE_OFF`
   - any temp ≥ `heat.stopC` → `ARM_TOO_HOT` (port of `heatCheck`)
   - `goalsZero` (from a `/servos/state` read made before, while idle) → `ARM_POWER_LOST`
4. **Arrival-miss rule** (port of `assertReadyToReplay`): if `arrivalMiss` is set, the arm must be within `tol` of the animation's
   `startTarget`, else `ARM_NOT_AT_START`.
5. **Lead-in**: prepend a lead-in segment from `pose` to frame 0. This is a port of the lead-in branch of `buildPath`
   (`animation.ts:554-555`: `leadS = autoDurationS(from, first)` when any servo differs, the same easing, at `rateHz`). Shift every
   frame time, settle flag and fire/gain marker by `leadS`. The Python port covers only `autoDurationS`, the easing function and frame
   sampling for one segment. A golden test against TS `buildPath` output with lead-in, on the job's own animations, proves the
   concatenation equals a full render (section 10).
6. **Write and start**:
   - `POST /recordings/restore {name:'line-play', jsonl, meta}`. A scratch name distinct from BIMS's `animate-preview`, so the two
     never overwrite each other's file.
   - Then `POST /replay/start {source: <path the Pi lists>, loops:1, enforce_preflight:true, preflight_tolerance_steps:50, triggered_by:
     {_id:'lc', username:<operator>}}`.
   - "recording not found" → look the path up once and retry.
   - A 409 with `preflight_failed` → `ARM_PREFLIGHT_FAILED` with the deltas.
   - Emit `arm.play.start` with the path's sha256.
7. **Lease handover**: release the start lease once the Pi's session is active (the Pi's own busy check then keeps other movers out,
   as today). Keep a local `busy` flag until the end.

### 7.3 Play end (port of `loop_driver.play`, then `afterPlay`)
1. Poll `GET /sessions/active` every 100 ms. `seen` = active at least once, with our `run_id`.
2. End when inactive after `seen`, or inactive and > 2 s since start (it never started visibly). A different `run_id` active →
   `arm.foreign_session` and fault.
3. Limit `durationS + leadInS + 20 s` → `/sessions/stop`, then `ARM_PLAY_TIMEOUT`.
4. Record `detectMs` (inactive seen − (start + leadIn + duration)) on `arm.play.end`. E11a measures its distribution.
5. **Settle** (port of the `afterPlay` torque half):
   - Read `GET /servos`. If any torque is off, put it back via hold (7.6), never by bare `/torque`, and emit `arm.torque {via:'hold'}`.
   - Wait 400 ms if it was restored.
   - Then, with `expectArrival`, run `verify_arrival(end)`.
   - A miss sets `arrivalMiss`, emits `arm.arrival {ok:false}` and completes the handle as failed with `ARM_DID_NOT_ARRIVE`.
6. **Gains check**: if the path had step gains, read `GET /servos/config` once the session has ended. Any servo ≠ `normalGains` →
   `arm.gains.mismatch` and fault. The replay's `finally` should have restored them; this catches the "died with gains set" case before
   the next play.

### 7.4 The motion lease, moved local
- **In the LC**: a single in-process lease object `{owner, label, until}`, persisted in the LC's SQLite (table `arm_lease`) so a
  restarted LC sees an unexpired lease. Claim, renew and release have the same semantics as `claimArmMotion`/`releaseArmMotion` (same
  owner renews; `until` expiry; `lingerMs`).
  - `play` and `return_home` claim it.
  - `stop` ignores it: a stop that respects the lock fails when you need it (`robot-arm-stop.ts` header).
- **Against the cloud**: while the line lease (LINE-03/10) covers `arm-1`, BIMS's `claimArmMotion` refuses with `ArmMotionBusy({label:
  'Line controller', username: <operator>})`. That is one check added in `robot-arm-motion.ts` (LINE-10). Every BIMS mover (Play, Go To
  Pose, Return Home, verified moves) already goes through it. BIMS Stop stays allowed (operator safety). It reaches the Pi through the
  tunnel, and the LC sees `endedBy:'stopped'`.
- **Against people at the Pi** (curl, Control tab via the tunnel): the Pi's own session gate is the only protection, as today. *Phase 2
  (optional): a Pi-side lease route (`services/robot-arm/src/server/motion_lease.py`) that `replay/start`, `jog`, `move` and `home`
  check. Not in Phase 1. It needs edits to Pi-only files.*

### 7.5 `return_home` (encoder mode; port of `returnToHomeAttempt` without the camera)
The order is the operator spec in `robot-arm-vision.ts:940-957`:
1. **Safety gate.** If servo 1 is further than `home.baseRangeSteps` from home, move nothing, drop torque, report `frozen`
   (`ARM_HOME_FROZEN`), and require a human.
2. Open the gripper (first attempt only).
3. Shoulder (servo 2) to home alone.
4. Servos 1–5 to home.
5. Close the claw until it stops.

Moves are ≤ 300-step jogs (`POST /servos/{sid}/jog` cap, `JOG_CHUNK_STEPS`) with settle, re-read and correction. Each attempt is ≤ 30 s,
repeated until home, Stop, frozen, or 90 s. Holds the lease as `return:<cmd_id>`. *Inference: the jog route on the live Pi matches the
repo's (`app.py:643`); confirm at E0.*

### 7.6 Torque, and the power-loss hazard
- `torque(on)` uses **only** `POST /servos/hold` (goal := present, then enable, `hold.py`). If the inventory shows `/servos/hold`
  missing, torque-on is **refused** (`ARM_ROUTE_MISSING`). The fallback to bare `POST /torque` is allowed only when **both** of these
  are true:
  - the inventory md5 of the live `manual_control.py` matches the 2026-11-11 goal-sync version
  - a `/servos/state` read shows no goal more than 200 steps from its position
- Before **any** torque-on, read `/servos/state`. If `goalsZero`, or `bootId` changed since the last state (`arm.power_lost`), go to
  `fault` (`ARM_POWER_LOST`): no automatic torque-on. The local page (LINE-09) shows the positions, and a person confirms the arm is
  supported or resting. Only then does `torque(on)` run, via hold.
- `torque(off)` emits a warning (the arm sags under gravity) and is refused while the sequencer reports the arm is over the OT-2 or
  holding a cart, unless `force` comes from the local page.
- After `stop(soft)`, the operator rule is "a cancelled run leaves the arm holding where it is, never limp"
  (`robot-arm-stop.ts:10-12`). So it holds via hold, with one 300 ms retry. `stop(hard)` = `/sessions/stop` + `/fires/stop` and no
  torque change. LINE-09 decides when an e-stop drops torque.
- **Power-loss reality check.** On a power cut both the Pi and the servos lose power (progress.txt :27388-27389), so torque drops and
  the arm sags. The LC host is on a UPS (README §4 Phase-0), the arm Pi possibly not. That gives four cases:
  - arm Pi up, servo supply down (`voltage`≈0, bus errors) → `ARM_POWER_LOST`
  - Pi rebooted (`bootId` changed) → `ARM_POWER_LOST`
  - the LC itself rebooted → it reads the persisted lease and the last play, and treats a play that was in flight as
    `endedBy:'unknown'`, with `arrivalMiss` set until a check passes
  - E14 measures what the arm does and what the registers read in each case

### 7.7 Servo gains (state, not control)
- The driver reads `/servos/config` at `prepare` (a once-per-job call the sequencer makes to every driver; LINE-05) and after every
  play with step gains. It compares the reading with `normalGains`. It never writes gains: gains change only through BIMS's
  `POST /servos/gains` path (with Change Log rows) or the replay's step gains.
- `arm.config` snapshots go up with the job, so a quality record can show which gains filled which cart.

### 7.8 Solenoid migration: Pi GPIO → station Pico (with LINE-08)
Today a trapdoor fire is a **frame in the arm's path**. The replay's `FireTimer` calls `gpio.pulse_blocking(pin, ms)` at the frame's
time, on the Pi. Moving the coils to a Pico must not lose that timing or the one-coil-at-a-time rule. Two stages:
- **Stage 1 — Pico behind `gpio.py` (no LC change, no path change).** `gpio.py` gets a backend `PicoBackend` beside gpiozero (selected
  by env `SOLENOID_BACKEND=pico`, default `gpiozero`).
  - `on(pin)`/`off(pin)` become one Pico `PULSE {gate, ms}` command. The Pico enforces the cap and turns the coil off itself.
  - `_coil_lock` stays. `all_off()` sends `ALL_OFF`.
  - The Pico is on the arm Pi's USB.
  - The arm driver is unchanged. Fire steps still ride in the path.
  - The hardware max on-time (LINE-08) is in force from day one of the migration. That is the point of the migration.
- **Stage 2 — fires as sequencer steps (optional, after E15 and E16).** The LC splits fire frames out of the path: the cloud pre-render
  keeps `fires[]` with times relative to frame 0. The station driver (LINE-08) is then commanded `pulse(gate, ms)` at
  `playStart + leadInS + t`. `playStart` is the moment `/sessions/active` first shows our run. *Inference: the jitter is the session
  start latency plus USB serial latency, on the order of tens of ms. E11a and E16 measure both.* Stage 2 only goes ahead if the measured
  jitter is under the move set's tolerance (Alejandro to set, Q2). Otherwise Stage 1 stays. The conveyor (BCM 22) follows the same
  stages if it moves to the Pico.

During both stages the Pi's `gpio.py` remains the only owner of whatever pins remain on the Pi.

## 8. Existing files touched (precise; behind flags; listed in REASSEMBLY.md)
1. `services/robot-arm/src/server/` — new read-only route `GET /arm/inventory`. It returns the service version, `boot_id`, process
   start, the `app.routes` paths, and the md5 of every `.py` under `src/` on the Pi.
   - It lives in a new module `inventory.py`, installed by a new `scripts/install_inventory_router.py`, the same pattern as the other
     installers.
   - Strictly speaking these are new files, but installing them patches the live `app.py`, so it is listed here.
2. `services/robot-arm/src/server/gpio.py` — Stage 1 of 7.8 only: `PicoBackend` + `SOLENOID_BACKEND` env (default unchanged). Detail
   in LINE-08.
3. `src/lib/server/robot-arm-motion.ts` — `claimArmMotion` refuses while a line lease covers the arm, when `LINE_CONTROLLER_ENABLED`.
   Owned by LINE-10, listed here as a prerequisite.
4. No edits to `src/lib/server/robot-arm-animation.ts`, `arm-wax-fill.ts` or `src/lib/robot-arm/animation.ts`. The cloud's job package
   builder (LINE-03, `src/lib/server/line/`) *calls* `buildPath`/`composeAnimationJsonl`/`flattenSequence`/`resolveMoveSet`/
   `resolveSequence`.

## 9. New files
```
line-controller/drivers/arm/__init__.py
line-controller/drivers/arm/driver.py        # ArmDriver(Driver): verbs, state, events
line-controller/drivers/arm/transport.py     # HTTP to the arm service, timing rows
line-controller/drivers/arm/read.py          # read_arm (port of readArm + listServosRetry), read_state, heat_check
line-controller/drivers/arm/leadin.py        # auto_duration_s, easing, lead-in segment + re-timing of the pre-rendered body
line-controller/drivers/arm/play.py          # guards, write + start, play-end watcher, settle
line-controller/drivers/arm/arrival.py       # check_arrival, ready_to_replay
line-controller/drivers/arm/lease.py         # local motion lease (SQLite-backed)
line-controller/drivers/arm/home.py          # encoder return-home
line-controller/drivers/arm/torque.py        # hold-only torque, power-loss detection
line-controller/drivers/arm/inventory.py     # compares GET /arm/inventory with the job package
line-controller/drivers/arm/faults.py
line-controller/drivers/fake/arm.py          # FakeArmDriver + FakeArmService (HTTP double: sessions, servos, hold, recordings, gpio caps)
line-controller/tests/drivers/arm/…
line-controller/tests/fixtures/arm/…         # TS-generated lead-in/buildPath fixtures, recorded play timings, arrival errors
services/robot-arm/src/server/inventory.py
services/robot-arm/scripts/install_inventory_router.py
scripts/line/gen-arm-path-fixtures.ts        # proposed location (LINE-06 §12.6)
```

## 10. Feature-flag behaviour
- `LINE_CONTROLLER_ENABLED=false`: nothing here runs. The `/arm/inventory` route is read-only and harmless. `gpio.py` with the default
  `SOLENOID_BACKEND=gpiozero` behaves exactly as now.
- `ArmWaxFillRun.driver='line-controller'`: the LC's `ArmDriver` plays the loop's animations. BIMS's movers are refused by the lease
  (8.3) while the job holds it. BIMS Stop still works.
- LC config:
  - `drivers.arm.enabled` (false)
  - `drivers.arm.allowSimulatedGpio` (false; bench only)
  - `drivers.arm.torqueFallbackToTorqueRoute` (false; see 7.6)
  - `drivers.arm.fireMode = 'path' | 'station'` (Stage 1 = `path`; `station` refused until LINE-08's driver reports `ready` and E16
    passes)

## 11. Test plan
- `line-controller/tests/drivers/arm/test_leadin.py`: Python lead-in + re-timed body equals TS `buildPath(kfs, {leadIn:{from}})` frame
  for frame (±0 steps, ±1 ms). Fixtures are generated by `scripts/line/gen-arm-path-fixtures.ts` over a fixed set of move sets: one per
  easing, one with fires, one with step gains, one chain, one with no lead-in (arm already at frame 0).
- `test_read.py`: `read_arm` parity with `readArm` (missing servo → error; a 409 "session" → busy); `heat_check` thresholds.
- `test_play_guards.py`: each refusal code from 7.2 (torque off, too hot, power-lost, missing caps, arrival-miss-not-at-start, preflight
  409, recording-not-found retry).
- `test_play_end.py`: the watcher against a fake session timeline (seen then gone; never seen; foreign run_id; timeout → stop); the
  `detectMs` computation.
- `test_arrival.py`: `check_arrival` parity with `checkArrival` (servos 1–5 only, gripper ignored; tol 150) on fixtures.
- `test_lease.py`: claim, renew by the same owner, busy, expiry, persistence across a simulated restart; `stop` bypasses.
- `test_torque.py`: hold-only path; `goalsZero` → `ARM_POWER_LOST` with no torque write; bootId change; fallback gating.
- `test_home.py`: the safety gate freezes when servo 1 is out of range; the jog chunking ≤ 300; the attempt loop ends at 90 s.
- `test_inventory.py`: a missing route / md5 mismatch → the right codes.
- `services/robot-arm/tests_local/test_inventory.py`: the route lists routes and md5s and never touches the bus.
- `FakeArmDriver`: replays recorded play durations, detect latencies and arrival errors from the Movement Log (Nov 3–19 loops: grab,
  withdraw, chain withdraw+grab, fail). It can inject an arrival miss, torque drop, power loss, or a foreign session.

## 12. Proposed contract changes
1. **Verb names.** The charter lists `play(move_set)` and `verify_arrival`. This PRD adds `return_home`, `torque(on)`, and `stop(hard)`
   with arm semantics (soft = hold).
2. **Job package `devices.arm`** (section 6): pre-rendered bodies with no lead-in, `startTarget`/`endTarget`, `fires`, `stepGains`,
   `normalGains`, `home`, `arrival`, `heat`, `expected` (routes + md5s).
3. **A once-per-job `prepare` hook on every driver** (snapshot config and identity before the first command). LINE-05 should add it
   to `Driver` or define it as a standard verb.
4. **Event types** in 5.4. `arm.arrival` keeps the field names of today's `arm_wax_fill.arm_arrived` audit, so the BIMS Movement Log
   can show both.
5. **`deviceId` for the arm Pi's sub-devices**: `arm-1` (servos) vs `arm-1.gpio` (coils while still on the Pi). LINE-02 should decide
   whether identity is per Pi or per sub-device.

## 13. Hardware assumptions (proposed)

Where a row duplicates a register id in `docs/line/HARDWARE-ASSUMPTIONS.md` (HA-01…HA-27), the register id wins at merge. The overlap
table is in LINE-13 §4b.

| Id | Assumption | Depends | Settled by |
|---|---|---|---|
| HA-D15 | `GET /sessions/active` goes null within 200 ms of a replay's last frame, and a replay that never moved still shows active for at least one 100 ms poll | 7.3 | E11a |
| HA-D16 | End-of-play arrival error on servos 1–5 is ≤ 150 steps on ≥ 99.5 % of the loop's plays (grab, withdraw, chain), with the job's gains | 7.3.5, `tol` | E11b |
| HA-D17 | After a servo power loss every `Goal_Position` reads 0. `POST /servos/hold` brings torque on with no motion > 5 steps. The live `POST /torque` goal-syncs (2026-11-11 fix) | 7.6 | E14 |
| HA-D18 | The live arm Pi's routes and files match the inventory in 4.7. Port 8000. The jog cap is 300 steps. `/servos/hold` is installed | 7.1–7.6 | E0 |
| HA-D19 | A Pico-backed `gpio.py` (Stage 1) adds ≤ 10 ms to a fire step's start and keeps one-coil-at-a-time | 7.8 | E16 |
| HA-D20 | Killing the LC, or the arm service, mid-play leaves torque **on** and the arm stopped at its last goal. The replay's own `finally` does not drop torque for a `hold_at_end` path | 7.6, LINE-04 recovery | E6 |
| HA-D21 | Session start latency (`/replay/start` returned → first frame written) is ≤ 300 ms with the distance-scaled ramp. This bounds Stage-2 fire jitter | 7.8 | E11a |

## 14. Rollout and fallback
1. Fakes and the LINE-05 simulator.
2. Bench, at the line arm outside production hours or on a spare arm. Workspace clear, no cart, OT-2 idle with no run, a person at the
   arm's power switch. Run E0 inventory, E11a, E11b, E14.
3. Shadow: BIMS drives the loop. The LC arm driver only *reads*: it records its own play-end detection and arrival checks next to
   BIMS's audit rows. Target: identical `ok` verdicts on ≥ 50 plays and `detectMs` p95 ≤ 300 ms.
4. One loop, one shift, default (with LINE-06 and LINE-04), each with Jacob's and Alejandro's go.
5. Fallback: stop the LC and release the lease. BIMS's movers work again (`claimArmMotion` sees no line lease), and the arm is driven
   exactly as today. `gpio.py` returns to gpiozero by env if the Pico misbehaves (LINE-08).

## 15. Acceptance criteria
- Section 11 tests are green with no hardware. Lead-in parity holds on every animation in the current job package.
- E0 inventory: every route in `devices.arm.expected.routes` is present, and the md5s are recorded in REASSEMBLY.md.
- 50 bench plays of the loop's grab/withdraw/chain:
  - 0 false "ended" (an end reported before the session ended)
  - `detectMs` p95 ≤ 300 ms
  - arrival verdicts equal to a reference read taken 1 s later
  - no torque-on via `/torque`
- Power-loss drill (E14): with the servo supply cut and restored, the driver goes to `ARM_POWER_LOST`, makes no torque write until
  confirmation, then holds with < 5 steps of motion.
- A BIMS Play / Return Home attempted during a leased job → 409 "Line controller". BIMS Stop still stops the play.

## 16. Open questions
- **Q1.** Is `POST /servos/hold` installed on arm-pi today (the 2026-10-22 note says no)? If not, install it before Phase 1, or accept
  the goal-synced `/torque` with the md5 gate?
- **Q2.** Fire-step timing tolerance per move set (needed for the Stage 2 decision): Alejandro.
- **Q3.** Where do `replay.settle` / `replay.gains` run events go under the LC? Today they go to BIMS by webhook
  (`BIMS_WEBHOOK_URL`). Options: (a) point the Pi's webhook at the LC (`http://lc.local/api/arm/webhook`), so they become `arm.settle`
  events; (b) leave them going to BIMS (they are lost while offline). Proposal: (a), as an env change on the Pi, listed in REASSEMBLY.md.
- **Q4.** Should the LC copy the Pi's sources into the repo (a "Pi snapshot" commit) so the missing modules are reviewable? It is
  read-only, but it involves pulling files off a production Pi. That needs Jacob's OK under charter rule 1.
- **Q5.** The arm Pi's e-stop behaviour on the live service (no `e_stop` handler; what does the button do?). It belongs to LINE-09, but
  the driver's `stop(hard)` semantics depend on it.
