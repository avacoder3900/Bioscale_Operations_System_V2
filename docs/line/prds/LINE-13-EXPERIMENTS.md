# LINE-13 — Bench experiments that settle the hardware assumptions

**Status:** Draft, 2026-11-23
**Owner:** Jacob (approves every session). Bench operators: Alejandro / whoever holds the robot that day. Electrical items: the hardware owner.
**Depends on:** nothing to plan. Some experiments need code from LINE-06/07/08 (noted per experiment).
**Feeds:** every "Needs HW" PRD (LINE-06, 07, 08, 09, 04) and `docs/line/HARDWARE-ASSUMPTIONS.md`.

> Charter rule 1 applies in full. **No agent on this branch runs any of these.** Each session needs Jacob's explicit go for that day.
> The session is run by a person, or by an agent the person explicitly authorises for that session. Everything here is a plan.
> "*Inference*" marks my reading where nothing has been measured yet.

---

## 1. Purpose

The line-controller PRDs rest on assumptions about how the OT-2, the arm, the Pico and the host hardware behave. Each one is recorded as
an HA id. This document gives, per experiment:
- the hypothesis
- the setup
- the minimal code
- what is measured and where the data lands
- the pass and kill criteria
- the risk controls
- the effort
- which HA ids it settles
- which PRD decision it feeds

The experiments are listed **in execution order: cheapest decisive first** (section 3). IDs follow the register already seeded in
`docs/line/HARDWARE-ASSUMPTIONS.md` (E0–E13, written by the LINE-04/05 author): E10 run store, E11 arm play-end and arrival, E12
storage power cuts, E13 co-residence. This PRD adds E14–E18 (arm power loss, the station Pico, the mixer, beads). E11 is split into
E11a (play-end) and E11b (arrival repeatability).

## 2. Standing rules for every session

1. **Robot.** Only a **non-production OT-2: B14 or R04.** Confirm with Jacob on the day that neither is booked for production. *Never*
   the arm line's production robot. *Inference: that is B07, per the `robot-prune.ts` header and the `ot2-commands` route's "slot
   (B07)" example; confirm.*
2. **No product.** Air only, no cart (or a scrap cart where stated), p300 rehearsal protocol or empty deck. No wax, beads or reagent,
   except E18, which uses a spare, non-pooled bead lot named by Jacob. Do not use the stability lot A67AC662-41434773772.
3. **Arm state for OT-2 experiments:** parked at its rest pose, **torque off**, its 12 V off where possible, and the workspace clear. For
   arm experiments (E11, E14): the OT-2 has no run and its gantry is homed, there is no cart, and the workspace is clear of people.
4. **A person at the power switches** (OT-2, arm 12 V, solenoid 12 V) for the whole session. Video the deck or arm for any experiment
   that moves anything.
5. **Software state** is recorded at the start of each session in its README:
   - robot-server and firmware versions (`GET /health`)
   - daemon version
   - arm service md5s (E0 inventory)
   - LC git sha
   - Pico firmware sha
6. **Data lands** in `docs/line/experiments/E<nn>-<slug>/` (proposed; created when the experiment runs, not now): `README.md`
   (protocol as run, deviations, result, the HA verdict) plus `data/` (CSV/JSONL ≤ 5 MB; larger raw files go to the LC blob store with a
   pointer). The HA row in `docs/line/HARDWARE-ASSUMPTIONS.md` is updated to `settled: <true|false|partial>` with a link.
7. **Stop rule.** Anything unexpected that moves is a stop: power off, write it up, then continue.
8. **Secrets.** Scripts read keys from the environment or the LC secret store and never print them.

## 3. Execution order (cheapest decisive first)

| Order | Exp | Why here | Needs code? | Effort (person-h) | Settles (HA-D; register HA-nn in brackets) |
|---|---|---|---|---|---|
| 1 | **E0** Loop baseline + inventory | No code; it decides what the drivers can rely on (routes, versions) and gives the timing floor | none (curl, ssh, read-only queries) | 4 | HA-D13, D14, D18 [HA-05, 14, 22] |
| 2 | **E12** SQLite power loss, SD vs SSD | No robot; decides the LC host hardware early | `e12_sqlite_powercut.py` | 3 + unattended | HA-D31 [HA-07] |
| 3 | **E1** Per-command latency | Small script; decides whether Phase B is worth anything | `e1_latency.py` | 4 | HA-D8, D10 (timing half) [HA-08, 12] |
| 4 | **E10** Run store and run creation | Small script on the same session as E1 | `e10_run_store.py` | 2 | HA-D1 [HA-04, 09] |
| 5 | **E2** Run-coexistence matrix | Decides which guards are mandatory (H1–H5) | `e2_coexist.py` + manual page actions | 5 | HA-D2, D3, D7 (partial) |
| 6 | **E3** Command-failure semantics | Decides abort sequencing and `postRunSettleS` | `e3_failures.py` | 4 | HA-D4 [HA-15, 25] |
| 7 | **E5** Clock and ordering | Cheap; fixes the event envelope's time story | `e5_clocks.py` | 3 | HA-D11, D32 [HA-03, 18] |
| 8 | **E11a** Arm play-end detection latency | Cheap with the arm; decides `detectMs` budget and Stage-2 fires | `e11a_play_end.py` | 3 | HA-D15, D21 [HA-06] |
| 9 | **E11b** Arrival repeatability | Sets the arrival tolerance on evidence | `e11b_arrival.py` | 4 | HA-D16 [HA-24] |
| 10 | **E14** Arm power loss / torque | Safety-critical; decides the torque path | `e14_power.py` (reads only) | 3 | HA-D17, D20 (part) |
| 11 | **E13** Co-residence on the arm Pi | Decides whether the LC can live on the arm Pi (LINE-06 Q4) | LC skeleton + `e13_coresidence.py` | 3 | [HA-19] |
| 12 | **E8** Scanner during an HTTP run | Only if E1–E3 keep Phase B alive | `e8_scan_http.py` | 2 | HA-D9 [HA-13] |
| 13 | **E4** Probe remote vs in-protocol | Phase B only | `e4_probe.py` | 5 | HA-D12 |
| 14 | **E6** Failure injection | Needs the LINE-06 driver (at least `prepare_loop`/watcher) | driver + `e6_inject.md` checklist | 6 | HA-D4, D5, D6, D20 [HA-01, 16, 21, 26] |
| 15 | **E7** One-cart dry fill A/B | Needs the LC protocol variant (LINE-06 §7.9) | variant + `e7_ab.py` | 6 | HA-D10 [HA-11] |
| 16 | **E15** Pico max on-time under hang | Needs the rev-A board | `hil/e15_max_on_time.py` + dev firmware | 5 | HA-D22, D23, D24, D25 |
| 17 | **E16** USB serial latency / reset | Needs the board | `hil/e16_usb.py` | 3 | HA-D19, D29 |
| 18 | **E18a** Motor field at the reservoir | Needs only a motor + magnetometer; can move earlier | `e18_field.py` | 2 | HA-D28 (screen) |
| 19 | **E17** Mixer park / speed / stall | Needs the mixer build | `hil/e17_mixer.py` | 5 | HA-D26, D27 |
| 20 | **E18b** Bead disturbance (only if E18a is not clearly negligible) | Needs beads + mixer | protocol in §E18 | 8 | HA-D28 |
| 21 | **E9** Overnight soak | Last: needs the Phase A drivers | driver + `e9_soak.py` | 2 + overnight | HA-D33, D7 (if Phase B) [HA-23] |

Minimal code for all experiments lives in `line-controller/tools/bench/` (new files, written when each experiment is scheduled). Every
script:
- takes `--robot`, `--dry-run` and `--out` arguments
- refuses to run if `GET /health` name is not B14/R04 (or `--i-know` with the robot name typed out)
- refuses if `GET /runs` shows a non-terminal run it did not create

---

## E0 — Multi-cart loop baseline and inventory (no new code)

- **Hypothesis.** Three things are true:
  - The OT-2-only part of a loop has a floor well below today's cycle; the difference is handshakes.
  - The bench robot and the arm Pi run what the PRDs assume (routes, versions, daemon ≥ 1.7.0 with `ARM_PI_URLS`, SSH file write).
  - The robot's run store behaves as the spec says.
- **Setup.**
  - Part 1, data (read-only): query the `ArmWaxFillRun`, `WaxFillingRun` and Movement Log rows for every loop from 2026-11-03 to the
    session date. Read-only DB access is allowed by the charter.
  - Part 2, bench robot B14 or R04, arm parked with torque off, no cart, air:
    1. Upload the **stock p300 rehearsal** stage protocol (`protocols/Wax_Filling_GEN7_ArmStage_Rehearsal_p300.py`) as today.
    2. Create a run with RTPs copied from a real loop, but **`arm_cart_z` and `arm_scan_z` raised by +30 mm** so every move is in air
       above the empty stage. Use `cartridges=3`.
    3. Drive it by hand: `ssh` writes `/data/arm_loop.json` records (start, scan, fill, …, end) and `curl` resumes. The same handshake
       BIMS does, at human speed. Time each phase from the command log, not the wall clock.
  - Part 3, inventory (read-only): on the bench robot, `GET /health`, `GET /runs` (count), `GET /protocols` (count), the daemon version
    (heartbeat), and `ls -l /data` via ssh. On the **arm Pi** (read-only, with Jacob's OK): `GET /openapi.json`, `GET /health`,
    `GET /gpio/status`, `GET /conveyor/status`, `GET /ot2/link`, and `md5sum` of every `.py` under `~/robot-arm/src/`. No restarts, no
    writes.
- **Minimal code.** None; the commands are listed in the session README. Part 1's queries are an ad-hoc read-only script in the
  scratchpad, not committed.
- **Measurements → where.**
  - Per-loop and per-cart phase durations: start→CALIBRATED, CALIBRATED→PARKED 1, PARKED→AT_SCAN, AT_SCAN→FILLED, FILLED→CLEAR,
    CLEAR→PARKED next, end→LOOP END.
  - The number of Z-home commands per run and their durations.
  - Handshake gaps: a pause's `completedAt` to the next command's `startedAt`.
  - Results go to `E00-baseline/data/phases.csv`. The inventory goes to `E00-baseline/data/inventory.json`. Missing routes or md5s are
    copied into LINE-07 §4.7 and REASSEMBLY.md.
- **Pass / kill.**
  - Pass if the inventory shows every route LINE-06/07 need. If not, the driver PRDs get a "Pi install" prerequisite. That is not a
    kill.
  - Kill (for the program's speed claims only, not its reasons) if handshake gaps are < 1 s/cart already. The charter does not claim
    speed.
- **Risk controls.** Raised Z (+30 mm) so nothing can touch the stage. The arm is off. Inventory is read-only.
- **Effort.** 4 h.
- **Settles.** HA-D13 (SSH write timing), HA-D14 (daemon/scanner link), HA-D18 (arm Pi inventory); register HA-05 (Z-home counts), HA-22 (timing fixtures). HA-D1 is settled in E10. Also gives the
  `FakeOt2Driver` timing fixtures (LINE-05).
- **Feeds.** LINE-06 §7.1/§7.2 preconditions; LINE-07 §4.7; LINE-05 simulator data.

## E1 — Per-command latency over the cable (protocol run vs maintenance run vs protocol-less run)

- **Hypothesis.** The HTTP command overhead over the cable is ~50–60 ms (the review's floor). A protocol-less run's
  `POST /runs/{id}/commands?waitUntilComplete=true` adds ≤ 80 ms median over the motion itself. A protocol run's pause → instruction →
  resume → next command handshake costs ≤ 0.5 s on the cable. `retractAxis` Z is faster than `home` Z (~2.24 s).
- **Setup.** Bench robot, empty deck except the tip rack in slot 11 (no tips used), arm off. The script runs **on the arm Pi** (over the
  cable) and again from a LAN host (to compare paths).
  1. `GET /health` × 200 (pure RTT).
  2. **Maintenance run:** open; `loadPipette`; `home`; then × 100 each of `savePosition`, `moveRelative z +0.1/−0.1` at Z ≥ 150 mm,
     `home {axes:[Z]}`, `retractAxis {axis: Z}`, `moveToCoordinates` 1 mm hops; close.
  3. **Protocol-less run:** `POST /runs {}`; `loadPipette`; `home`; `play`; the same command set × 100.
  4. **Protocol run:** a 20-line bench protocol (new, in `line-controller/tools/bench/protocols/e1_pause_loop.py`) that loops 50×:
     `pause('E1 PARK i')` → read the instruction from the arm Pi broker (the same `ArmLoopInstructions` code) → `comment('E1 GO i')`.
     The script sets the instruction and resumes.
- **Minimal code.** `line-controller/tools/bench/e1_latency.py` (httpx), plus the bench protocol.
- **Measurements → where.** Per command: request sent, response received, command `startedAt`/`completedAt` (robot clock), and the link
  in use. For the protocol run: pause-seen, instruction-set, resume-sent, and the `startedAt` of the next command. Output
  `E01-latency/data/*.jsonl`, summary table median/p95/p99 by path × run kind × command.
- **Pass / kill.**
  - HA-D8 passes if the protocol-less overhead median ≤ 80 ms and p99 ≤ 250 ms.
  - **Phase B is killed** if its per-cart command overhead, estimated from the fill's command count (from E0: ~N commands/cart) × the
    measured overhead, exceeds the Phase A handshake cost per cart. Phase B then has no time case; it may still have a recovery case
    (E3).
  - HA-D10 (timing half) passes if `retractAxis` ≤ 1.5 s or a direct move ≤ 0.8 s for the same travel.
- **Risk controls.** All moves at Z ≥ 150 mm, XY hops ≤ 1 mm. The deck is empty. Each move is only issued after a `savePosition` check,
  and the script aborts on any position outside a 10 mm box.
- **Effort.** 4 h.
- **Settles.** HA-D8; the timing half of HA-D10.
- **Feeds.** The LINE-06 Phase B gate; LINE-06 §7.9 lift-mode choice; the LINE-04 timing model.

## E2 — Run-coexistence matrix (does an open run block maintenance runs / Studio / Jog / sweep; setup intent after play)

- **Hypothesis.** Four parts:
  - A paused protocol run blocks `POST /maintenance_runs`, so BIMS's opener reaches `clearStaleProtocolRun` and stops that run unless
    `keepProtocolRun` is set (HA-D2).
  - A maintenance run blocks creating or playing a protocol run, or is cleared by it (HA-D3, unknown which).
  - A played protocol-less run with an empty queue reads `running`, not `idle` (HA-D7).
  - `setup`-intent commands are refused after play (spec: "Setup commands may be enqueued before the run has been started").
- **Setup.** Bench robot, empty deck, arm off. The **cloud lease guards from LINE-10 are not in place yet**, so BIMS page actions in this
  experiment target only the bench robot, with nobody else using it.
  - Rows (robot state): none; protocol run `idle` (created, not played); protocol run paused at `protocol.pause()`; protocol run paused
    by the `pause` action; protocol run running; protocol-less run played with an empty queue; maintenance run open.
  - Columns (action):
    - `POST /maintenance_runs`
    - the BIMS Jog page opening a maintenance run with `keepProtocolRun` false, then true
    - Stage Calibration open
    - Deck Calibration Studio open
    - daemon `sweep` via the queue
    - daemon `calibrate_tip` STANDALONE
    - `POST /runs`
    - `POST /runs/{other}/actions play`
    - Opentrons App connect (view only)
    - a `setup`-intent command into the existing run
- **Minimal code.** `line-controller/tools/bench/e2_coexist.py` (puts the robot into each row state and fires the API columns). The
  BIMS page columns are done by hand, with timestamps noted.
- **Measurements → where.** For each cell:
  - the HTTP status and error detail
  - whether the original run survived, and its status before and after
  - any `actions[]` added to the run (who stopped it)
  - the daemon log lines (`clear_stale_protocol_run`, tier-1/2 heal)
  - whether a robot-server restart was attempted

  Output `E02-coexist/data/matrix.csv`, plus a rendered table in the README.
- **Pass / kill.**
  - Not pass/fail; each cell is a fact.
  - **Decision rule:** any cell where the original run is stopped, deleted or restarted makes the corresponding LINE-06 §7.5 guard
    **mandatory before Phase A touches a robot**. H1 is expected mandatory.
  - If a played protocol-less run reads `idle`, the owner marker becomes mandatory for Phase B, and the daemon's 600 s idle clear must
    honour it.
- **Risk controls.** No motion beyond what the opened runs do on their own (homing). The deck is empty. A run in `running` is a bench
  protocol that only waits (`delay`).
- **Effort.** 5 h.
- **Settles.** HA-D2, HA-D3, HA-D7 (state half).
- **Feeds.** LINE-06 §7.5 guard list; LINE-10 scope (which BIMS routes must check the lease); LINE-06 Phase B.

## E3 — Command-failure semantics

- **Hypothesis.** On an OT-2 with robot-server 8.7.0:
  - A failed command in a protocol-less or protocol run moves the run to `failed`. The run cannot be set to `waitForRecovery` (any
    policy is ignored or rejected).
  - The engine's `finish` then drops the tip (if any) and homes, which is motion we did not command.
  - A `stop` on a started run does the same.
  - A `stop` on a run that was never played does not move.
  - *Inference from the 7.3.1 package source; HA-D4.*
- **Setup.** Bench robot; tip rack slot 11 with **air-only tips**; empty elsewhere; arm off; video of the deck.
  1. Protocol-less run: `PUT /errorRecoveryPolicy` with `waitForRecovery` for all errors, and record the answer.
  2. Then provoke, one per run: `moveToCoordinates` outside the reachable volume; `aspirate` with no tip; `dropTip` with no tip; a
     `pickUpTip` on an empty well (no tip present; *inference: the OT-2 does not detect it, which is itself a finding*).
  3. With a tip on: `stop` mid-`moveToCoordinates`; `stop` while paused; `stop` on an unplayed run.
  4. Protocol run: a bench protocol that raises after picking up a tip.
- **Minimal code.** `line-controller/tools/bench/e3_failures.py`.
- **Measurements → where.**
  - The run status sequence with timestamps.
  - `commandErrors`; the error codes.
  - Gantry position sampled every 200 ms (`GET /runs/{id}/currentState` while available; else `GET /robot/positions` *if exposed in
    8.7*). Sampled from the failure or stop until no change for 5 s.
  - Whether the tip was dropped and where.
  - The time from stop or failure to the last motion, which becomes `postRunSettleS`.

  Output `E03-failures/data/*.jsonl` + videos.
- **Pass / kill.**
  - HA-D4 is confirmed if every started-run termination shows the drop-tip + home motion. Record the maximum duration; LINE-06
    `postRunSettleS` = max + 5 s.
  - If `waitForRecovery` works on the OT-2, LINE-06 Phase B gains an in-run recovery path. Update the PRD.
  - Kill: none. This is a fact-finding experiment.
- **Risk controls.** Out-of-reach moves are only issued at Z ≥ 150 mm, in a direction that clears the deck (*the engine should refuse
  before moving; verify on video*). Air-only tips. A person on the robot's power.
- **Effort.** 4 h.
- **Settles.** HA-D4.
- **Feeds.** LINE-06 §7.6 abort sequencing and `postRunSettleS`; LINE-04 recovery rules (the arm must not be in the OT-2 workspace when
  the controller stops a run); LINE-06 Phase B failure path.

## E4 — Calibrator probe: remote (daemon) vs in-protocol

- **Hypothesis.** The daemon's probe gives the same adjust as the protocol's, within ±0.05 mm mean and with a comparable spread.
  - Daemon: `CAL_PROBE_SPEED 2.0`, approach 7.0 (`ot2-bridge.py:2188-2191`).
  - Protocol: 5 / 20 mm/s (`protocols/Wax_Filling_GEN7_ArmStage.py:955-1013`).
  - The speed difference does not bias the result.
- **Setup.** Bench robot with the tip calibrator fitted; one rack of tips (air); arm off. Alternate, with the same tip, 20 rounds:
  - (a) the stock stage protocol with `run_calibration_check=true`, as a probe-only run (stop after the check pause)
  - (b) daemon `calibrate_tip` ATTACHED in a maintenance run at 2.0/7.0
  - (c) the same at 5.0/20 (payload speeds; needs the LINE-06 Phase B daemon change, or a bench copy of the daemon on the bench robot
    only)

  Then repeat (a)–(c) with 10 fresh tips (tip-to-tip variation).
- **Minimal code.** `line-controller/tools/bench/e4_probe.py` (it orchestrates (b)/(c) through the daemon queue's bench path or its
  `/bridge` job server on the robot, and parses (a) from the run's comments).
- **Measurements → where.** adjust x/y per probe, the probe time, retries and rejections. Output `E04-probe/data/probes.csv`; the
  summary gives mean and SD per method, with a paired difference.
- **Pass / kill.**
  - Pass: |Δmean| ≤ 0.05 mm on both axes and SD(b or c) ≤ 1.5 × SD(a).
  - If only (c) passes, Phase B uses protocol speeds in the daemon.
  - **Kill Phase B's remote probe** if neither (b) nor (c) passes. Phase B would then have to keep the protocol for the probe, which
    defeats most of Phase B.
- **Risk controls.** Air-only tips. The calibrator is at its taught position. The probe moves are the existing code's own.
- **Effort.** 5 h.
- **Settles.** HA-D12.
- **Feeds.** LINE-06 Phase B gate and probe design.

## E5 — Clock and ordering

- **Hypothesis.** Four parts:
  - The robot's clock offset vs the LC host can be measured to ±10 ms over the cable (`GET /system/time` midpoint method, as
    `ot2_link.measure_clock` does).
  - Pico heartbeat times map to LC time to ±20 ms.
  - Marker order seen via announcements and via the command log never inverts.
  - After an uplink outage plus a reboot, the arm Pi's clock is wrong until NTP returns, because it has no RTC (progress.txt 2026-11-10:
    it came up 19 min behind).
- **Setup.** Bench robot + arm Pi (no arm motion) + LC host + (when available) the Pico.
  1. One hour of the E0 manual rehearsal loop with an offset measured every 10 s.
  2. Block the WAN at the LC host (firewall rule) and reboot the arm Pi. Measure its offset at boot and until NTP. Repeat with the LC host
     as a local NTP server (chrony) for the lab LAN.
- **Minimal code.** `line-controller/tools/bench/e5_clocks.py`.
- **Measurements → where.**
  - The offset series per device pair.
  - RTT distributions.
  - Marker timestamps from the three sources: announce arrival on the arm Pi, the command `completedAt`, and the LC's read.
  - Ordering violations.
  - The boot offset without NTP.

  Output `E05-clocks/data/*.csv`.
- **Pass / kill.**
  - HA-D11 passes if the offset SD ≤ 10 ms.
  - HA-D32 is confirmed if the no-NTP boot offset is large. Decision: **the LC host serves NTP on the lab LAN** and has an RTC (or is an
    x86 box with one). Events carry `monoMs` + `clockOffsetMs` (the charter already has them).
- **Risk controls.** No motion beyond the E0 rehearsal settings. The firewall rule is on the LC host only, never the building router.
- **Effort.** 3 h.
- **Settles.** HA-D11, HA-D32.
- **Feeds.** LINE-03 envelope semantics (`lineTime` vs `monoMs`); LINE-00 host choice; LINE-06 Q6.

## E6 — Failure injection (kill the controller, pull the cable, restart robot-server, power-cycle Pis)

- **Hypothesis.** Five parts:
  - Killing the LC mid-loop leaves the OT-2 run paused or continuing exactly as the protocol dictates. The owner marker goes stale in
    ≤ 120 s. A restarted LC can re-attach (read the run, rebuild the phase).
  - Pulling the cable mid-pause leaves the run paused. Mid-run, the protocol falls back to the file (≤ 10 s back-off) and pauses
    NO_INSTRUCTION when it gets no instruction.
  - Restarting robot-server with a run paused loses the run, causes no motion of its own, leaves the tip on, and requires a home before
    the next motion.
  - Power-cycling the arm Pi mid-loop loses the broker state but `~/.bims-arm/arm_loop_instruction.json` restores the last record.
  - Killing the arm service mid-play leaves torque on.
- **Setup.** Bench robot, stock p300 rehearsal with raised Z (as in E0), air, no cart, arm parked with torque off for the OT-2 cases. The
  LINE-06 driver must be able to `prepare_loop` and watch. The arm cases (kill the arm service mid-play) are a separate block under the
  E11a rules, with the arm playing a short move in free air.
- **Minimal code.** The LINE-06 driver + `line-controller/tools/bench/e6_inject.md`: a step-by-step checklist with expected and
  observed columns. `e6_observe.py` samples positions and status at 5 Hz.
- **Injections** (each at three points: parked, at_scan, mid-fill):
  - (a) `kill -9` the LC
  - (b) unplug the USB-B cable for 30 s
  - (c) `systemctl restart opentrons-robot-server` on the robot by a person over ssh. The daemon will refuse to do it; that refusal is
    part of the check.
  - (d) cut the arm Pi's power for 30 s
  - (e) `kill -9` the arm service during a play (arm block)
- **Measurements → where.**
  - The run status before, during and after.
  - Gantry position before and after (`savePosition` or `currentState`), and any motion on video.
  - Whether the next motion command errors with "must home" (*inference: the OT-2 error text needs capturing*).
  - Tip present (visual).
  - The re-attach time and correctness of the LC's rebuilt phase.
  - Arm: torque state and encoder delta after the kill.

  Output `E06-inject/data/*.jsonl` + videos; a table in the README.
- **Pass / kill.**
  - Pass if there is no uncommanded motion except the HA-D4 post-run motion after a stop, and every LC re-attach recovers the right
    phase.
  - **Kill (blocking for rollout):** any uncommanded gantry motion in (a), (b) or (d), or an arm torque drop in (e). Either one requires
    a design change before any shadow run.
- **Risk controls.** Raised Z. The arm is off for the OT-2 block. In the arm block the arm plays only a ≤ 200-step move in free air at
  low speed.
- **Effort.** 6 h.
- **Settles.** HA-D4 (stop path, again), HA-D5, HA-D6, HA-D20.
- **Feeds.** LINE-04 recovery and re-attach; LINE-06 §7.6; LINE-07 §7.6; LINE-11 (service restart policy).

## E7 — One-cart dry fill A/B (air, p300 rehearsal)

- **Hypothesis.** The LC protocol variant with `lift_mode=direct` (or `retract`) fills one cart's 12 hole positions in air with the same
  hole positions as `home` (±0.1 mm at each hole, from `savePosition`). It never travels below `safe_travel_z` between stations. It
  saves ≥ 10 s per 3-cart loop. *Inference: the planner keeps the travel height at the origin Z when that is above the minimum; HA-D10.*
- **Setup.** Bench robot; tip rack (air); tube rack slot 10 with an **empty** 2 mL tube; stage with **no cart**, `arm_cart_z` and
  `arm_scan_z` raised +30 mm; arm off. Run 5 one-cart loops each of: stock (`home`), variant `retract`, variant `direct`, with
  `safe_travel_z` from the bench calibration. If Phase B exists, add the HTTP fill as a fourth arm of the A/B.
- **Minimal code.** `line-controller/protocols/Wax_Filling_GEN7_ArmStage_LC.py` (LINE-06 §7.9) and
  `line-controller/tools/bench/e7_ab.py`. The latter drives the loops through the LINE-06 driver and samples the gantry position at
  10 Hz with a separate read.
- **Measurements → where.**
  - The per-phase durations (as E0).
  - The number of Z homes.
  - The minimum Z during every XY travel segment.
  - The position at each hole stop vs `home` mode.
  - The total loop time.

  Output `E07-ab/data/*.csv`.
- **Pass / kill.**
  - Pass `direct` if min-Z-during-XY ≥ `safe_travel_z` − 0.5 mm in 100 % of segments, hole positions are within ±0.1 mm, and it saves
    ≥ 10 s per 3-cart loop.
  - `retract` passes on the same position criteria with any saving.
  - **Kill** a mode on any segment below `safe_travel_z` − 0.5 mm.
- **Risk controls.** Raised Z (+30 mm) and an empty tube. The variant refuses `direct` without `safe_travel_z`. Video. A person on power.
- **Effort.** 6 h.
- **Settles.** HA-D10.
- **Feeds.** LINE-06 §7.9 (`liftMode` default); the LINE-06 Phase B gate (the A/B arm).

## E8 — Scanner read during an HTTP run

- **Hypothesis.** With a protocol-less run holding the gantry at the scan point (no pause, no maintenance run), the daemon's serial
  scanner read (`scan_with_retry`) works as it does at a protocol pause (HA-D9).
  - Note: the daemon's cable scan path (`_wait_at_scan`, `ot2-bridge.py:2528-2541`) **requires** the run to be paused at `ARM AT_SCAN
    <cart>`. Phase B therefore needs a daemon change (a scan request with `mode:'hold'`), or a direct read.
  - This experiment uses the daemon's local test scan (`POST /bridge/scan`, 127.0.0.1 on the robot, via ssh) to isolate the scanner
    question.
- **Setup.** Bench robot; a printed test barcode taped at the stage scan point (raised to the scan Z); arm off. Protocol-less run:
  `loadPipette`, `home`, `moveToCoordinates` to the scan point; then 50 × `/bridge/scan`. Compare with 50 reads at a protocol pause (the
  E0 setup).
- **Minimal code.** `line-controller/tools/bench/e8_scan_http.py`.
- **Measurements → where.** Read success, attempts and latency per read, under both conditions. Output `E08-scan/data/reads.csv`.
- **Pass / kill.**
  - Pass: success rate equal within 1 read in 50, and latency within 20 %.
  - Kill Phase B's scan design if the scanner cannot be read while an HTTP run holds the gantry. *Inference: no reason it should fail;
    the serial port is the daemon's, not the run's.*
- **Risk controls.** One move to the raised scan point. The arm is off.
- **Effort.** 2 h.
- **Settles.** HA-D9.
- **Feeds.** LINE-06 Phase B scanning and its §8 daemon edits.

## E9 — Overnight soak

- **Hypothesis.** The Phase A stack runs continuous rehearsal loops for ≥ 8 h with:
  - ≥ 99 % of loops completing
  - no growth trend in handshake latency
  - no robot-server 500s (B07 had a notifier crash on 2026-11-06)
  - no memory growth in robot-server, the daemon, the arm service or the LC beyond 10 %
  - every event uploaded and acked once the uplink is allowed

  The stack is the LC + `Ot2Driver` + the arm Pi link + daemon 1.8.0.
- **Setup.** Bench robot, stock p300 rehearsal (raised Z, empty tube, air tips), 3-cart loops back to back. The tip rack is refilled by
  the operator at shift end, or the rehearsal reuses one tip per loop (`tiprack_refilled` rules unchanged). The arm is **not** moving:
  the LC's sequencer runs against `FakeArmDriver` for the arm steps, with real timing. The uplink is blocked for the first 4 h, then
  allowed (it tests the uploader backlog).
- **Minimal code.** The LINE-06 driver + `line-controller/tools/bench/e9_soak.py`. It starts loops and samples `ps`/`free` on the three
  hosts every 5 min, read-only over ssh.
- **Measurements → where.**
  - Loop outcomes and per-phase durations over time.
  - Process memory/CPU per host.
  - The robot's `/runs` count (the prune works).
  - The SQLite size; the event backlog and the ack time once the uplink is up.
  - The clock offsets.

  Output `E09-soak/data/*`.
- **Pass / kill.**
  - Pass on all of the hypothesis's numbers.
  - **Kill the rollout stage** (not the program) on any unrecovered failure. Fix, then repeat.
- **Risk controls.** Raised Z, air, empty tube. A person checks every 2 h, or a camera with the robot's power on a switch someone can
  reach. Stop at the first anomaly.
- **Effort.** 2 h set-up + overnight + 1 h analysis.
- **Settles.** HA-D33; HA-D7 (duration half, if Phase B runs instead).
- **Feeds.** The LINE-06/07/04 rollout gates (README §5: shadow → one loop).

## E10 — Robot run store and run creation

- **Hypothesis.**
  - The robot keeps at most 20 runs and deletes the oldest on `POST /runs` (spec; `robot-prune.ts:4-5`).
  - Deleting terminal runs and unregistered protocols while another run is current is harmless.
  - `POST /runs` for the stage protocol takes ~10 s robot-side (register HA-09), and this time does not grow with the run-store size.
- **Setup.** The bench robot after E1, empty deck, arm off.
  1. Create and immediately delete (never play) runs of the stock stage protocol, until the store holds 20.
  2. Then create one more and record which run disappeared.
  3. Time `POST /runs` at store sizes 1, 10, 19 and 20, ×5 each.
  4. Run the LINE-06 `prune_plan` against the listing and execute it (`KEEP_RUNS = 5`) with one run current and paused (a bench
     protocol that only pauses).
- **Minimal code.** `line-controller/tools/bench/e10_run_store.py`.
- **Measurements → where.** Create times vs store size; the identity of the auto-deleted run; the paused run's status before and after
  the prune; prune errors. Output `E10-run-store/data/*.csv`.
- **Pass / kill.**
  - Pass if the auto-delete removes the oldest terminal run, the prune never touches the current run, and create time is flat within
    20 %.
  - Kill the "prune before create" rule (LINE-06 §7.2.2) if the prune itself disturbs a current run.
- **Risk controls.** Runs are never played, except the bench pause-only protocol. Nothing moves except its start-up home.
- **Effort.** 2 h.
- **Settles.** HA-D1 (register HA-04, HA-09).
- **Feeds.** LINE-06 §7.2.2 and §7.7.3; LINE-04/05 timeouts.

## E11a — Arm play-end detection latency

- **Hypothesis.** `GET /sessions/active` goes null ≤ 200 ms after the replay's last frame (HA-D15). A play that never moved still shows
  active for at least one 100 ms poll. The session start latency (`/replay/start` returned → first frame) is ≤ 300 ms (HA-D21).
- **Setup.** The line arm outside production hours (or a spare arm), workspace clear, no cart, OT-2 with no run and gantry homed. Play
  the loop's grab, withdraw and chain paths × 15 each, plus 5 plays with torque deliberately off (BIMS-style refusal expected) and 5
  with a path that does not move. Only paths the arm already plays on the line; no new poses.
- **Minimal code.** `line-controller/tools/bench/e11a_play_end.py`. Poll `/sessions/active` at 50 ms from localhost on the arm Pi, and
  fetch `/replay/measured/{runId}` (`servo_config.py:355`) for the replay's own frame timestamps.
- **Measurements → where.** `/replay/start` latency, first-frame time, last-frame time, the first inactive poll, `detectMs`, and the
  never-moved cases. Output `E11a-play-end/data/*.csv`.
- **Pass / kill.**
  - Pass if p95 `detectMs` ≤ 200 ms and session start ≤ 300 ms.
  - If the start jitter is > 50 ms, **LINE-07 Stage-2 fires (station-timed) are killed**, and Stage 1 (fires in the path) stays.
- **Risk controls.** Only existing, line-proven paths. A person at the arm's 12 V switch. No cart.
- **Effort.** 3 h.
- **Settles.** HA-D15, HA-D21.
- **Feeds.** LINE-07 §7.3 limits; LINE-07 §7.8 Stage 2 decision; `FakeArmDriver` timing.

## E11b — Arrival-check repeatability

- **Hypothesis.** With the job's gains, the end-of-play error on servos 1–5 is ≤ 150 steps (`ARRIVAL_TOL_STEPS`) in ≥ 99.5 % of plays,
  and the error at +1 s and +3 s is not larger than at 0 s (no drift or wobble). The r.6 withdraw wobble (progress.txt 2026-11-19) shows
  up as variance at that pose only.
- **Setup.** As E11a. 100 plays each of grab, withdraw, chain. After each play, read at 0 / +1 / +3 s; use `GET /servos/trace` (≤ 10 s,
  ≤ 100 Hz) on 10 of them. Record `/servos/config` before and after.
- **Minimal code.** `line-controller/tools/bench/e11b_arrival.py`.
- **Measurements → where.** Per play and servo: the error at 0/1/3 s, temperatures, loads. A per-pose distribution and the worst servo.
  Output `E11b-arrival/data/*.csv`.
- **Pass / kill.**
  - Pass if ≥ 99.5 % are within 150 steps.
  - If the 99.5th percentile is < 60 steps, propose a tighter tolerance to Alejandro (a tighter check catches more real misses).
  - If it is > 150, the tolerance or the gains need work before the LC goes ahead. Not a kill; a LINE-07 prerequisite.
- **Risk controls.** As E11a. Stop if any servo reaches 55 °C (`SERVO_TEMP_STOP_C` is 65; keep margin).
- **Effort.** 4 h.
- **Settles.** HA-D16.
- **Feeds.** LINE-07 `arrival.tol`; the LINE-04 retry rule after `ARM_DID_NOT_ARRIVE`.

## E12 — SQLite power loss: SD card vs SSD

- **Hypothesis.** With WAL and `synchronous=FULL`:
  - The LC's event log never loses an event it reported as committed.
  - It never fails `PRAGMA integrity_check` across 200 random power cuts on an SSD (USB or NVMe).
  - On a microSD card it either holds the same (acceptable) or shows corruption or loss (reject SD for the LC host).
  - `synchronous=NORMAL` can lose the last transactions but never corrupts.
- **Setup.** Three host candidates: a Pi 5 with a microSD (an industrial-grade card and a consumer card), a Pi 5 with an NVMe/USB SSD,
  and (optionally) a small x86 box. A smart plug, or a relay the script controls from a second machine, cuts power at random 60–180 s
  intervals. The writer inserts events (the LINE-03 envelope, ~1 KB) at 50/s in transactions of 1–20. After each insert it records
  "acked seq" to a **second machine over UDP** after the commit returns (the ground truth of what was promised).
- **Minimal code.** `line-controller/tools/bench/e12_sqlite_powercut.py` (writer + verifier) and `e12_power_relay.py` (on the second
  machine).
- **Measurements → where.** Per cut:
  - `integrity_check` result
  - the max committed seq on disk vs the last acked seq received by the second machine (loss = acked but absent)
  - recovery time; filesystem errors (`dmesg`/`fsck`)

  Totals per host × synchronous mode. Output `E12-sqlite/data/*.csv`.
- **Pass / kill.**
  - The SSD host passes if there are 0 corruptions and 0 acked-but-lost events in 200 cuts with `FULL`.
  - **Reject SD** as the LC's event store if there is any corruption or acked loss on SD with `FULL`.
  - If even SSD fails: LINE-04 must add an append-only journal file with `fsync`, or a UPS-signalled clean shutdown, before SQLite is
    trusted.
- **Risk controls.** No robots involved. The power cuts are on bench hosts only, never the arm Pi or an OT-2.
- **Effort.** 3 h + unattended runs (~8 h for 200 cuts per host).
- **Settles.** HA-D31.
- **Feeds.** LINE-04 storage settings; the LINE-00 host decision (SSD/UPS requirement); LINE-11 deploy (image on SSD).

## E13 — Co-residence: the LC beside the robot-arm service on the arm Pi

- **Hypothesis.** The arm Pi (a Pi 5) has the headroom to run the LC process (sequencer, SQLite, drivers, local page) beside the
  robot-arm service. With the LC loaded, the servo-bus read latency, the `/ot2/run/{id}/wait` change latency, and the camera frame rate
  each change by ≤ 10 % (register HA-19). The service runs cameras, the servo bus, the ot2_link threads and the command stream.
- **Setup.** A **non-line Pi 5** with the same image as arm-pi, preferred, if one exists. Otherwise arm-pi with the arm parked, torque
  off and no session, with Jacob's go. The robot-arm service runs with its cameras on.
  - Baseline: `GET /servos` latency ×500 (arm powered, no session), `/ot2/run/{id}/wait` against the bench robot running the E0 rehearsal
    loop, CPU/memory/temperature.
  - Then start the LC with `FakeOt2Driver` + `FakeArmDriver` running the simulator at 10× speed (the CPU load of a busy controller), with
    SQLite writing at 50 events/s, and repeat.
- **Minimal code.** The LC skeleton (LINE-04) + `line-controller/tools/bench/e13_coresidence.py`.
- **Measurements → where.** The latency distributions with and without the LC, CPU %, memory, SoC temperature, throttling
  (`vcgencmd get_throttled`), any servo-bus errors in the journal. Output `E13-coresidence/data/*`.
- **Pass / kill.**
  - Pass if every latency p95 changes by ≤ 10 %, there are no bus errors, and there is no throttling.
  - **Kill co-residence** (the LC goes on its own box, LINE-00) on any bus error or any p95 change > 25 %.
- **Risk controls.** No arm motion; torque off. A non-line Pi preferred.
- **Effort.** 3 h.
- **Settles.** Register HA-19.
- **Feeds.** LINE-00/04 host placement; LINE-06 Q4 (transport); LINE-07 §7.1.

## E14 — Arm power loss and torque

- **Hypothesis.** After a servo-supply cut, every `Goal_Position` reads 0 (progress.txt :27390). `POST /servos/hold` brings torque on
  with ≤ 5 steps of motion. The live `POST /torque` goal-syncs (the 2026-11-11 Pi-only fix). A Pi power cut gives a new `boot_id`.
  Killing the arm service with `hold_at_end` torque on leaves torque on.
- **Setup.** The arm resting on a padded support, or at a low pose where a sag cannot hit anything; workspace clear. Read-only reads
  first.
  1. Cut the **servo 12 V** for 10 s and restore it. Read `/servos/state` (goals, positions). Then a person triggers `POST /servos/hold`,
     and a person watches.
  2. Repeat with `/torque` **only if** the inventory md5 shows the goal-sync `manual_control.py`, with the arm supported.
  3. Cut the **Pi** power. Read `boot_id`/`service-life.json` after boot.
- **Minimal code.** `line-controller/tools/bench/e14_power.py` (reads and logs; the two torque writes are single commands typed by the
  person).
- **Measurements → where.** Goals and positions before and after, the encoder delta after the torque-on, `goals_synced`, the boot ids.
  Output `E14-power/data/*.json`.
- **Pass / kill.**
  - Pass if hold moves ≤ 5 steps.
  - **Kill the `/torque` fallback** (LINE-07 `torqueFallbackToTorqueRoute` stays false for good) if `/torque` moves > 5 steps in any
    trial.
- **Risk controls.** The arm is supported; nothing is under it. One person on the 12 V switch, one on the keyboard.
- **Effort.** 3 h.
- **Settles.** HA-D17; HA-D20 (the torque half).
- **Feeds.** LINE-07 §7.6.

## E15 — Station Pico: max on-time under firmware hang

- **Hypothesis.** Every case below ends coil current in ≤ 3.6 s, respects `T_lock`, and shows 0 coil current in every R1 state
  (HA-D22, HA-D23). It also checks whether two coils' inrush together sags the 12 V supply below the pull-in voltage (HA-D24), and that
  the coil and MOSFET temperatures stay within ratings at the duty cap (HA-D25).
  - The cases are a firmware stuck high (`TEST_STUCK_HIGH`, dev build only), a tight toggle loop (`TEST_TOGGLE`), a hang
    (`TEST_HANG`: stop feeding both watchdogs), and a reset mid-pulse (the `RUN` pin pulled by hand).
  - The R1 states are reset held, BOOTSEL, USB unplugged, 12 V present with the Pico unpowered, and brown-out (a bench supply ramp).
- **Setup.** The rev-A board on the bench, **dummy loads first** (power resistors sized to the coil's pull-in current), then the real
  coils off the line. A scope with current probes on both coils, a logic analyser on GATE_A/B, MONO, EN_GATES and WDT_KICK, a
  thermocouple on a coil and on a MOSFET.
- **Minimal code.** The dev firmware's test commands; `firmware/station-pico/hil/e15_max_on_time.py` (drives the cases over USB, triggers
  the scope by GPIO).
- **Measurements → where.** On-time per case per channel (10 trials), `T_lock`, the current in each R1 state, the 12 V sag for single and
  forced-double inrush (double only on dummy loads, firmware lock bypassed in dev), and temperatures at the duty cap for 10 min. Output
  `E15-max-on-time/data/` (scope CSVs + summary).
- **Pass / kill.**
  - Pass per LINE-08 §18.
  - **Kill the board revision** (not the program) on any on-time > 3.6 s or any current in an R1 state. Fix the circuit, then repeat.
- **Risk controls.** Dummy loads before coils. Coils off the line, clamped. The 12 V supply is current-limited for the dummy-load phase.
  The hardware owner is present. Dev firmware is never flashed to a line board (the build refuses `TEST_*` in release).
- **Effort.** 5 h.
- **Settles.** HA-D22, HA-D23, HA-D24, HA-D25.
- **Feeds.** LINE-08 §6.2 option choice and component values; LINE-07 §7.8 Stage 1 go.

## E16 — USB serial latency, reset and re-enumeration

- **Hypothesis.** All of these hold (HA-D29):
  - Host↔Pico round trip ≤ 5 ms p99.
  - Heartbeat jitter ≤ 20 ms.
  - MicroPython main-loop latency p99 ≤ 20 ms under stir + pulse load.
  - Re-enumeration after a reset ≤ 3 s.
  - Host-loss trips all gates off at 1000 ms ± 20 ms.
  - Stage 1 (`gpio.py` Pico backend) adds ≤ 10 ms to a fire step's start (HA-D19).
- **Setup.** The rev-A board on the LC host candidate and on the arm Pi. Dummy loads.
- **Minimal code.** `firmware/station-pico/hil/e16_usb.py`; for Stage 1, a bench copy of `gpio.py` with the `_PicoBackend` on a
  **non-line Pi**.
- **Measurements → where.** RTT over 10 000 `PING`s; heartbeat interval stats; loop-latency counters from `COUNTERS`; the
  re-enumeration time over 20 resets; the host-loss trip time (USB unplug and host process freeze), ×20; the Stage 1 fire latency
  (logic analyser on the coil current vs the replay frame time). Output `E16-usb/data/*`.
- **Pass / kill.**
  - Pass on all of the hypothesis's numbers.
  - **Switch the firmware to C** (LINE-08 §7.6) if the loop latency p99 > 20 ms or any WDT reset happens under normal load.
  - Kill Stage 1 if the added fire latency is > 10 ms.
- **Risk controls.** Dummy loads; a non-line Pi for Stage 1.
- **Effort.** 3 h.
- **Settles.** HA-D19, HA-D29.
- **Feeds.** LINE-08 §7.6 language choice; LINE-08 §10.3 timeouts; LINE-07 §7.8 Stage 1 go.

## E17 — Mixer park accuracy, speed measurement, stall detection

- **Hypothesis.**
  - Slot-sensor homing parks the paddle within ±2° (HA-D26), in ≤ 1.5 s from a stop.
  - The measured rpm is within ±2 % of commanded across the stir range.
  - A blocked paddle is detected within 2 revolutions.
  - StallGuard is (or is not) usable at stir speeds (HA-D27).
  - The paddle coasts to rest within an acceptable angle on e-stop (VM cut).
- **Setup.** The mixer on a bench stand with the real paddle in **water** in a spare reservoir. A protractor disc or camera on the
  paddle hub for the ground-truth angle; a tachometer (optical) for ground-truth rpm.
- **Minimal code.** `firmware/station-pico/hil/e17_mixer.py`.
- **Measurements → where.** Park angle error over 200 parks from random stop angles; time to park; rpm error at 5 speeds; stall
  detection latency (paddle blocked by a soft stop) ×20; StallGuard `SG_RESULT` vs speed; the e-stop coast angle. Output
  `E17-mixer/data/*.csv`.
- **Pass / kill.**
  - Pass per LINE-08 §18.
  - If StallGuard is unreliable at the stir speeds, the slot period is the only stall detector (no kill).
  - Kill the sensor arrangement if park confirmation fails at any rate > 0/200. Move the flag or add a second sensor.
- **Risk controls.** Water only. A finger guard on the paddle. A low current setting first.
- **Effort.** 5 h.
- **Settles.** HA-D26, HA-D27.
- **Feeds.** LINE-08 §7.4 constants; LINE-04 interlock timing (`holdMs`, park before aspiration).

## E18 — Bead disturbance by the motor's magnets at distance

- **Hypothesis.** At the planned mounting distance, the field from the NEMA 8 stepper (permanent-magnet rotor; holding current and
  moving) and from any paddle magnet adds ≤ 5 µT at the reservoir. That is well below the Earth's field (~50 µT) and orders below the
  assay magnets. At that level there is no change in magnetic-bead behaviour or delivery (HA-D28).
- **Setup.**
  - **E18a (screen):** the motor energised (hold, and stirring at the planned rpm) on a non-magnetic stand. Field measured with a
    magnetometer (the team's magnetometer tooling, or a 3-axis Hall sensor) at the reservoir position for distances 20/40/60/100 mm,
    with the motor off as the baseline.
  - **E18b (only if E18a shows > 5 µT at the planned distance):**
    1. A spare, non-pooled bead lot in the reservoir, stirred at the planned rpm.
    2. The motor at the planned distance vs the motor removed (control), 3 runs each, 30 min.
    3. Sample top/middle/bottom aliquots at 0/10/30 min and measure bead concentration (*method to be chosen by the assay team: OD, a
       particle count, or loaded/baseline F3 from filled cartridges, the metric that tracks assay throughput*).
- **Minimal code.** `line-controller/tools/bench/e18_field.py` (logs the magnetometer). E18b is a lab protocol in its README.
- **Measurements → where.** Field vs distance and state. For E18b: concentration by position and time, motor vs control. Output
  `E18-beads/data/*`.
- **Pass / kill.**
  - E18a passes if ≤ 5 µT at the planned distance. E18b is then skipped.
  - E18b passes if the motor-vs-control difference is within the control's run-to-run spread.
  - **Kill the mounting position** if either fails. Increase the distance, add mu-metal shielding, or change the motor type. Repeat.
- **Risk controls.** Spare bead lot only (Jacob names it; never the stability lot). Beads are disposed of per the lab SOP. No
  cartridges from this go to any customer or study.
- **Effort.** E18a 2 h; E18b 8 h.
- **Settles.** HA-D28.
- **Feeds.** LINE-08 §6.1 mixer placement; the LINE-12 risk analysis.

---

## 4. HA-D ids defined here (in addition to those proposed in LINE-06/07/08)

| Id | Assumption | Depends | Settled by |
|---|---|---|---|
| HA-D31 | SQLite (WAL, `synchronous=FULL`) on the LC host's storage survives power cuts without corruption or loss of committed events; SD may not | LINE-04 event log | E12 |
| HA-D32 | The arm Pi (no RTC) boots with a wrong clock until NTP is reachable; a lab-LAN time source on the LC host fixes it | LINE-03 envelope, LINE-06 Q6 | E5 |
| HA-D33 | Robot-server, the daemon, the arm service and the LC run ≥ 8 h of continuous loops with no leaks, no 500s and no latency drift | rollout gates | E9 |

Cross-reference of every HA-D id to the experiment that settles it:

| HA-D | Exp | | HA-D | Exp | | HA-D | Exp |
|---|---|---|---|---|---|---|---|
| D1 | E10 | | D12 | E4 | | D23 | E15 |
| D2 | E2 | | D13 | E0 | | D24 | E15 |
| D3 | E2 | | D14 | E0 | | D25 | E15 |
| D4 | E3, E6 | | D15 | E11a | | D26 | E17 |
| D5 | E6 | | D16 | E11b | | D27 | E17 |
| D6 | E6 | | D17 | E14 | | D28 | E18 |
| D7 | E1, E2, E9 | | D18 | E0 | | D29 | E16 |
| D8 | E1 | | D19 | E16 | | D30 | datasheet review |
| D9 | E8 | | D20 | E6, E14 | | D31 | E12 |
| D10 | E1, E7 | | D21 | E11a | | D32 | E5 |
| D11 | E5 | | D22 | E15 | | D33 | E9 |

### 4b. Overlap with the register (`HARDWARE-ASSUMPTIONS.md`, HA-01…HA-27) — merge guidance

Where an HA-D proposal says the same thing as a register id, **the register id wins at merge**. The HA-D row then becomes a note on it.

| HA-D | Register | Note |
|---|---|---|
| D1 | HA-04, HA-09 | same assumption |
| D6 | HA-01, HA-21 | D6 adds "a paused run stays paused when the cable is pulled" |
| D8 | HA-08 | D8 adds the protocol-less command overhead |
| D9 | HA-13 | D9 is the HTTP-run variant |
| D11 | HA-03 | ±10 ms vs ±50 ms; keep the stricter one as the target |
| D14 | HA-14 | same |
| D15 | HA-06 | same, with a 200 ms vs 100 ms bound |
| D16 | HA-24 | D16 adds the ≥ 99.5 % repeatability target |
| D20 | HA-16 | D20 adds "torque stays on" |
| D31 | HA-07 | same |
| D32 | HA-18 | same, for the arm Pi specifically |

**Conflict to resolve before LINE-04 relies on it: register HA-25 vs HA-D4.** HA-25 assumes "a stop action on a run that is paused at
`ARM PARKED i` leaves the tip in the wax tube and the gantry clear of the stage". The opentrons engine source (7.3.1,
`protocol_engine/protocol_engine.py:370-470`, `protocol_runner.py:107-115`) says otherwise: stopping a **started** run finishes it with
`drop_tips_after_run=True` and `HOME_AND_STAY_ENGAGED`. So after the stop the gantry would move to the trash, drop the tip and home,
crossing the deck. E3 and E6 test exactly this. Until they do, LINE-04's `HALTING` sequence must assume post-stop motion (LINE-06 §7.6).

## 5. Decisions each experiment feeds (summary)

| Decision | PRD | Decided by |
|---|---|---|
| Which bystander guards are mandatory before Phase A | LINE-06 §7.5, LINE-10 | E2 |
| `postRunSettleS`, and how the arm stays out during an abort | LINE-06 §7.6, LINE-04 | E3, E6 |
| Build Phase B at all | LINE-06 §7B | E1 (time), E2 (coexistence), E3 (recovery value), E4 (probe), E7 (A/B), E8 (scan) |
| Lift mode default | LINE-06 §7.9 | E1, E7 |
| Event time semantics; NTP on the LC host | LINE-03, LINE-00 | E5 |
| Arrival tolerance; retry rule | LINE-07, LINE-04 | E11b |
| Torque path (`/servos/hold` only?) | LINE-07 §7.6 | E14 |
| Fire steps in the path vs station-timed | LINE-07 §7.8 | E11a, E16 |
| Window circuit option and values; board rev go | LINE-08 §6 | E15 |
| MicroPython vs C | LINE-08 §7.6 | E16 |
| Mixer placement / shielding | LINE-08 §6.1 | E18 |
| LC host storage (SSD/UPS) | LINE-04, LINE-00 | E12 |
| Shadow → one loop go | README §5 | E6, E9 |

## 6. Proposed contract changes
1. New docs place `docs/line/experiments/E<nn>-<slug>/` for results (within `docs/line/`).
2. New code place `line-controller/tools/bench/` for bench scripts. It is inside `line-controller/`, but these scripts command hardware,
   so LINE-11 must exclude them from production images, and they must refuse non-bench robots by name.
3. Each HA row in `HARDWARE-ASSUMPTIONS.md` gains `settledBy` (experiment id), `status` and `evidence` (link) columns.

## 7. Open questions
- **Q1.** Is R04 or B14 free for a multi-day bench block, and which one has the tip calibrator fitted (E4)?
- **Q2.** Who owns the magnetometer and its calibration for E18a? The SPU magnetometer sweep tooling may already fit.
- **Q3.** For E9, may the rehearsal reuse one tip per loop, or must each loop take a new tip (rack refills overnight)?
- **Q4.** For E12, an industrial SD card vs consumer: which one would be deployed if SD were acceptable?
- **Q5.** E6(c) and E14 involve deliberately restarting robot-server and cutting power. They need Jacob's explicit go per session, even
  on bench hardware.
