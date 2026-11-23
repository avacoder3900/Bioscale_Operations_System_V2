# Hardware assumptions register

**Status:** Draft, seeded 2026-11-23 from LINE-04 (controller core) and LINE-05 (drivers + simulator).
**Rule (charter §2.6):** anything only real hardware can confirm is recorded here with an id, the code that depends on it and
the LINE-13 experiment that settles it. Code that relies on an assumption cites its HA id in a comment. When an experiment
settles one, set the status to `confirmed` / `refuted` with the date, the evidence file and what changed in the code.

Status values: `open` (not tested), `confirmed`, `refuted`, `superseded`.

## Experiments referenced (LINE-13 owns the procedures)

| Id | Experiment |
|---|---|
| E0 | Multi-cart loop baseline: a 3- and a 6-cart loop on today's path with full Movement Log capture (the reference the simulator and the LC are compared against) |
| E1 | Per-command latency: robot HTTP floor, `read_pause`, `/ot2/run/{id}/wait` change latency, resume → leave-pause, over cable and LAN |
| E2 | Run coexistence: what the robot-server does with a current run while maintenance runs, `/robot/home`, other runs are requested |
| E3 | Command-failure semantics: refused actions, stop while paused, stop mid-move, home while stopping, error shapes |
| E4 | Calibrator probe from a remote command vs inside the protocol |
| E5 | Clock and ordering: OT-2 vs Pi offset drift over hours, NTP behaviour, RTC/no-RTC cold boots |
| E6 | Failure injection: pull the cable, drop Wi-Fi/Starlink, kill processes, cut power (with and without UPS) mid-loop |
| E7 | One-cart dry fill A/B: today's path vs LC (rehearsal protocol, p300, air), marker timings incl. FILLED → CLEAR |
| E8 | Scanner read during an HTTP-controlled run: read success and latency at AT_SCAN, daemon hello freshness |
| E9 | Overnight soak: LC in shadow then drive for ≥ 8 h of loops; memory, disk, link, clock |
| E10 | Robot run store and run creation: run retention (20), prune, `POST /runs` analysis time vs protocol size |
| E11 | Arm play-end and arrival latency: `/sessions/active` falling edge vs real stop; servo read + arrival check time |
| E12 | Storage power-cut durability: SQLite WAL + `synchronous=FULL` on the actual SD card / SSD under repeated power cuts |
| E13 | Co-residence: LC + robot-arm service (cameras, servo bus, ot2_link) on the arm Pi — CPU, memory, latency under load |

## Register

| Id | Assumption | Code that depends on it | How to confirm | Status |
|---|---|---|---|---|
| HA-01 | The USB-B cable link between the arm Pi (`eth1`, 169.254.42.1/16) and the OT-2 is available for a whole loop, and the arm service falls back to the robot's LAN address within one request when it is not (`Link.request` tries the other path once). | LINE-04 interlock freshness (IL-10), LINE-06 OT-2 driver transport, sim fault `F-NETDROP-LAN` | E1 (both paths), E6 (pull the cable mid-loop), E9 (link-up % overnight) | open |
| HA-02 | The Pi's pause long-poll (`/ot2/run/{id}/wait`, 150 ms robot poll) reports a new pause/marker within ≤ 0.5 s p99 of the robot entering it; so a 1.5 s `state_max_age_ms` is never hit by a healthy link. | LINE-04 `InterlockParams.state_max_age_ms`, LINE-06 event source, LINE-05 S-12 handshake KPI | E1 | open |
| HA-03 | The OT-2 clock offset against the Pi (`measure_clock`, best of 3 every 60 s) is stable to ±50 ms between measurements and does not step during a run (the robot has no NTP in the lab). | LINE-04 §5.10 device time conversion, `ot2_offset_max_age_s = 120`, event `deviceClockOffsetMs` | E5 | open |
| HA-04 | The robot-server keeps at most 20 runs and deletes the oldest on `POST /runs` (`src/lib/server/opentrons/robot-prune.ts:4-5`); a run's command log stays readable until then, so LC has ≥ 19 later runs of time to export it. | LINE-04 `ot2.export_command_log` timing, LINE-05 fixture export | E10 | open |
| HA-05 | The stage protocol homes all axes exactly twice per run (start-up, end; Home All median 20.4 s, p90 22.5 s) and does 8–14 Z-lift homes (median 2.24 s); per-cart work has no Home All. | LINE-05 timing model, S-11 timing sanity, start-up/end timeouts | E0, E7 | open |
| HA-06 | The arm Pi's `GET /sessions/active` turns false within 0.1 s of the play actually ending (and the arm being still), so play-end detection adds ≤ 0.2 s. | LINE-07 arm driver play end, LINE-04 IL-05 (OT-2 leaves only after the arm settled), FakeArm observation lag | E11 | open |
| HA-07 | SQLite in WAL mode with `synchronous=FULL` on the controller's storage does not lose a committed transaction on power loss (the medium honours fsync/flush). | LINE-04 write-ahead rule, crash recovery, event durability | E12 (≥ 200 power cuts during writes), E6 | open |
| HA-08 | Robot HTTP floor is 50–60 ms per command over the cable; a `read_pause` (GET run + commands page, occasionally a second page) costs ~150–320 ms robot-side. | LINE-06 polling budget, LINE-05 timing model (link costs), IL-10 freshness | E1 | open |
| HA-09 | `POST /runs` takes ~10 s robot-side (analysis) and start-up to `ARM PARKED 1` takes 64–73 s (median 65.6 s); `prepare_loop` timeout 60 s and first `park` timeout 150 s are safe. | LINE-04/05 timeouts, sim start-up segment | E10, E0 | open |
| HA-10 | ARM announcements (`ARM CLEAR i`, `ARM FILLED i`, `ARM CALIBRATED`) appear in the run's command log in protocol order, and `ARM CLEAR i` is logged only after the move to the tube top has completed (protocol `park_for` / `finish`). Pi announce POSTs are hints that may be lost; the run log is authoritative. | IL-01/IL-04 (grant on CLEAR/FILLED), LINE-06 marker events, sim `F-ANNLOSS` | E3, E7 | open |
| HA-11 | The time from `ARM FILLED i` to `ARM CLEAR i` (gantry leaving the stage for the tube) is shorter than the withdraw animation's lead-in + duration minus a 3 s margin, so a chained withdraw+grab granted at FILLED never brings the grab half over the stage before CLEAR. | LINE-04 IL-04b (`filled_to_clear_p99_s`, `chain_at_filled_min_margin_s`), sim oracle O-1 | E7 (measure FILLED→CLEAR over ≥ 30 carts) | open |
| HA-12 | A `play` action on a run paused at an ARM pause leaves the pause within 0.12–0.60 s (median 0.22 s PARKED, 0.28 s AT_SCAN); `play` on a running run is refused and is never needed. | LINE-06 resume, IL-08, sim device-side handshake latency | E1, E3 | open |
| HA-13 | At `ARM AT_SCAN i` the gantry scanner decodes a present, good label within the first 5 s window (observed 0.67–0.84 s) while the run is HTTP-controlled; a no-read on a good label is rare (assumed 2 % per attempt). | LINE-04 `SCAN_READING` (5 s window, one retry), sim `F-NOREAD` rate | E8 | open |
| HA-14 | The OT-2 bridge daemon (≥ 1.7.0, `ARM_PI_URLS` set) keeps saying hello to the arm Pi (< 90 s old) and serves scan requests over the cable for a whole shift. | LINE-05 scanner driver `ready`, LINE-04 readiness check before `start_loop` | E8, E9 | open |
| HA-15 | After `ot2.stop_run`, the run reaches a terminal status within 30 s, and `POST /robot/home` (with `timeout_s ≤ 60`; 80 was refused with 422 on 2026-11-06) returns only once all axes are home. | LINE-04 `HALTING`, IL-11 (arm home after OT-2 home), LINE-06 `home_gantry` | E3 | open |
| HA-16 | An arm play runs inside the robot-arm service on the Pi and completes even if the line-controller process dies or restarts mid-play. | LINE-04 crash recovery (`*_PLAYING` reconcile), sim `F-LCCRASH` | E6 (kill LC mid-grab) | open |
| HA-17 | A tip parked in the warm wax tube for up to 300 s (controller restart, operator hold) does not harm the next fill (observed parks of 189 s and 2270 s with no recorded problem, but wax quality was not checked). | LINE-04 `max_resume_downtime_s = 300`, HOLD policy | E7 variant (park 60/300/900 s then fill; inspect), process owner review | open |
| HA-18 | The controller host has no battery-backed RTC (Pi 4; Pi 5 without battery): after a power loss without network, wall time comes from `fake-hwclock` and may be minutes to hours wrong until chrony syncs. | LINE-04 §5.10 `wallTrusted`, `lc.clock.jump`, envelope `bootId` | E5 (cold boots with and without uplink) | open |
| HA-19 | The arm Pi has enough CPU and memory headroom to run LC beside the robot-arm service (cameras, servo bus, ot2_link threads) without raising servo-bus or link latency. | LINE-04 deployment choice (Q1), watchdog 10 s | E13, E9 | open |
| HA-20 | The OT-2 run is `paused` only at a waitForResume (ARM pauses, NO TIP DETECTED, the calibration-check pause) — door-open or other engine pauses do not occur on this robot setup — and any pause message not starting with `ARM ` means the arm must not move. | IL-03, LINE-06 `fault` mapping, sim model | E3 | open |
| HA-21 | Loss of the building uplink (Starlink/Wi-Fi to the internet) does not disturb the cable link or LAN traffic between the arm Pi, the controller and the OT-2. | LINE-04 G1 (runs through outages), sim `F-NET` | E6 | open |
| HA-22 | The timing distributions exported from 2026-11-05 … 11-19 represent the stage protocol as currently deployed (`Wax_Filling_GEN7_ArmStage.py`); a protocol change invalidates them. | LINE-05 fixtures, S-11/S-12, `test_fixture_protocol_current.py` | E0 (re-baseline after each protocol change) | open |
| HA-23 | The fault rates from 63 loops (small sample, mostly 1-cart development loops) are a usable default for stochastic testing; they are not a prediction of production rates. | LINE-05 default `FaultPlan`, AC-5 | E9 (rates from soak), re-export after 100 more loops | open |
| HA-24 | The arrival check (servo positions vs the animation's end pose, tolerance 150 steps, `robot-arm-animation.ts:1613`) reads all servos within ~0.5 s after a play and a real miss is rare (assumed 1 % per play). | LINE-07 `verify_arrival` timeout 5 s, IL-06, sim `F-ARRIVAL` | E11 | open |
| HA-25 | A stop action on a run that is paused at `ARM PARKED i` leaves the tip in the wax tube and the gantry clear of the stage, so the arm may return home once the OT-2 has homed. | LINE-04 `HALTING` sequence, IL-11 | E3 | **doubtful** — LINE-06 reads the opentrons engine as dropping the tip and homing when a started run is stopped (see CONTRACT-DECISIONS §8); treat stop as uncommanded OT-2 motion until E3/E6 |
| HA-26 | The arm Pi and the OT-2 are on a UPS (charter Phase-0); without it a power cut loses the OT-2 run and stops the arm wherever it is. | LINE-04 recovery (`F-POWER` outcomes), LINE-05 S-07 | E6 (with and without UPS) | open |
| HA-27 | The arm service's play endpoint has no idempotency key: a duplicate request would start a second play. (Inference from the code paths; not tested.) | LINE-07 arm driver (no play retry after `OUTCOME_UNKNOWN`), LINE-05 §5.3 idempotency | E3 (send the same play twice), LINE-07 design review | open |

## Proposed entries (from the first PRD pass, merged 2026-11-23)

Provisional ids assigned in order; each row names its source proposal. Where a proposal restates an existing entry it is listed
under **Duplicates** instead of getting a new id. Columns `settledBy` and `evidence` are added when an experiment runs
(LINE-13 item 9). Details live in the source PRD.

| Id | Assumption (short) | Source | Settled by | Status |
|---|---|---|---|---|
| HA-28 | Controller host, arm Pi, OT-2 network path and switch on a UPS ≥ 10 min with a low-battery signal | LINE-03 HA-00a | E6, install check | proposed |
| HA-29 | All line devices on wired Ethernet to one switch with the controller | LINE-03 HA-00b | install check | proposed |
| HA-30 | Controller can drive the OT-2 with no cloud hop (LAN :31950 or the arm Pi cable) | LINE-03 HA-00c | E1 | proposed |
| HA-31 | With the uplink up, outbound HTTPS to Vercel p95 < 2 s; no inbound requirement | LINE-03 HA-00d | E9 | proposed |
| HA-32 | Line devices on an isolated segment/VLAN | LINE-03 HA-02b | install check | proposed |
| HA-33 | Controller has a persistent, non-removable disk for its key and SQLite log | LINE-03 HA-02c | E12 | proposed |
| HA-34 | OS randomness available at first boot (key generation) | LINE-03 HA-02d | install check | proposed |
| HA-35 | One 24-cart loop's OT-2 command log ≤ 64 MiB JSON | LINE-03 HA-03a | E9 | proposed |
| HA-36 | OT-2 `ip`/`port` in `opentrons_robots` is a stable LAN address | LINE-03 HA-03b | install check | proposed |
| HA-37 | ≤ ~60 events per cart, so a 4-hour backlog uploads in under a minute | LINE-03 HA-03c | E0, E9 | proposed |
| HA-38 | Every OT-2 pause marker the catalog relies on carries the cart index | LINE-03 HA-03d | E0 | proposed |
| HA-39 | A paused protocol run blocks `POST /maintenance_runs`; a maintenance run blocks or clears a protocol run (exact behaviour) | LINE-06 HA-D2, D3 | E2 | proposed |
| HA-40 | A failed command fails the whole run; stop/fail drops the tip and homes | LINE-06 HA-D4 | E3, E6 | proposed |
| HA-41 | A robot-server restart loses the run, keeps the tip on, needs a home | LINE-06 HA-D5 | E6 | proposed |
| HA-42 | A pulled cable leaves a paused run paused | LINE-06 HA-D6 | E6 | proposed |
| HA-43 | A protocol-less run stays `running` with an empty queue and is not auto-cleared | LINE-06 HA-D7 | E1, E2, E9 | proposed |
| HA-44 | The gantry scanner works during an HTTP-driven run | LINE-06 HA-D9 | E8 | proposed |
| HA-45 | `retractAxis` or a direct Z move is faster than a Z home and stays above safe Z | LINE-06 HA-D10 | E1, E7 | proposed |
| HA-46 | Daemon probe at 2.0 mm/s gives the same tip adjust as the protocol at 5 mm/s | LINE-06 HA-D12 | E4 | proposed |
| HA-47 | Instruction-file write over SSH < 1 s | LINE-06 HA-D13 | E0 | proposed |
| HA-48 | Target OT-2 runs daemon ≥ 1.7.0 with `ARM_PI_URLS` set | LINE-06 HA-D14 | E0 | proposed |
| HA-49 | Arm goals read 0 after power loss; `/servos/hold` moves ≤ 5 steps; live `/torque` goal-syncs | LINE-07 HA-D17 | E14 | proposed |
| HA-50 | The live arm Pi matches the code inventory in LINE-07 | LINE-07 HA-D18 | E0 | proposed |
| HA-51 | The Pico solenoid backend adds ≤ 10 ms to a fire step | LINE-07 HA-D19 | E16 | proposed |
| HA-52 | Killing the controller or arm service mid-play leaves torque on | LINE-07 HA-D20 | E6, E14 | proposed |
| HA-53 | Arm session start ≤ 300 ms | LINE-07 HA-D21 | E11a | proposed |
| HA-54 | Hardware solenoid on-time and lockout hold whatever the MCU does; outputs off in every MCU non-running state | LINE-08 HA-D22, D23 | E15 + datasheet | proposed |
| HA-55 | The 12 V supply cannot carry two solenoid inrushes at once; coil thermal limits respected at the duty cap | LINE-08 HA-D24, D25 | E15 + datasheet | proposed |
| HA-56 | Mixer parks within ±2° in ≤ 1.5 s; rpm within ±2 %; stall caught within 2 revolutions | LINE-08 HA-D26, D27 | E17 | proposed |
| HA-57 | Motor and paddle magnets do not disturb the beads | LINE-08 HA-D28 | E18 | proposed |
| HA-58 | Pico USB round trip and main-loop latency within budget; UCC27524 EN and floating-input behaviour as assumed | LINE-08 HA-D29, D30 | E16 + datasheet | proposed |
| HA-59 | 8-hour soak stays stable | LINE-13 HA-D33 | E9 | proposed |
| HA-60 | Number and placement of e-stop buttons | LINE-09 HA-P1 | safety review | proposed |
| HA-61 | Each motion supply can be switched on its DC side safely and fast enough | LINE-09 HA-P2 | safety review, bench | proposed |
| HA-62 | Solenoids with power removed hold the cart stack (spring return) | LINE-09 HA-P3 | E15 | proposed |
| HA-63 | The OT-2 has no physical stop other than its power switch; `/robot/control/estopStatus` is Flex-only | LINE-09 HA-P4, P5 | bench | proposed |
| HA-64 | Arm sag on servo power loss is safe, or a Category 1 stop / mechanical rest is needed | LINE-09 HA-P6 | safety review, E14 | proposed |
| HA-65 | Feetech servos power up with torque off | LINE-09 HA-P7 | E14 | proposed |
| HA-66 | Badge technology and reader type at the site | LINE-09 HA-P8 | site check | proposed |
| HA-67 | Controller host supports disk encryption with unattended boot | LINE-09 HA-P9 | install check | proposed |
| HA-68 | OT-2 boot time and health after mains loss; filesystem tolerates repeated hard power loss | LINE-09 HA-P10, P11 | E6 | proposed |
| HA-69 | Station Pico has spare isolated inputs and lamp outputs for the e-stop aux contact and buttons | LINE-09 HA-P12 | ELEC review | proposed |
| HA-70 | The controller's OT-2 driver sees a maintenance run opened by someone else within one poll | LINE-10 HA-P13 | E2 | proposed |
| HA-71 | Arm Pi service user and uv project can be recreated under the release layout (GPIO/serial permissions) | LINE-11 HA-P14 | install check | proposed |
| HA-72 | OT-2 Python is stable and the daemon's dependencies are pure Python | LINE-11 HA-P15 | install check | proposed |
| HA-73 | Pico can enter BOOTSEL without opening the enclosure; each device has disk for 5 releases | LINE-11 HA-P16, P17 | install check | proposed |
| HA-74 | Wax inspection detects under-fill at a known rate (needed to count it as a hazard control) | LINE-12 HA-P19 | QA study | proposed |
| HA-75 | An internet outage can be simulated safely at the lab | LINE-12 HA-P20 | site check | proposed |

**Duplicates (not given new ids):** LINE-06 HA-D1 = HA-04; HA-D8 = HA-08; HA-D11 = HA-03; LINE-07 HA-D15 = HA-06; HA-D16 = HA-24;
LINE-13 HA-D31 = HA-07; HA-D32 and LINE-03 HA-02a and LINE-11 HA-P18 = HA-18 (clock without RTC / lab time).
