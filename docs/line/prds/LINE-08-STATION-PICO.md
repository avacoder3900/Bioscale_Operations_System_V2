# LINE-08 — Station microcontroller (Raspberry Pi Pico): gate solenoids with a hardware max on-time, bead mixer, USB protocol, driver

**Status:** Draft, 2026-11-23
**Owner:** Jacob. **Electrical review: REQUIRED by whoever owns the hardware (today Nick Cox's handoff / Alejandro at the bench).**
**Build now?** Firmware logic, the USB protocol, the LC driver and the fake: yes. Done-ness: needs a board and bench time (LINE-13 E15–E18).
**Depends on:** LINE-05. **Feeds:** LINE-04 (interlocks), LINE-07 §7.8 (solenoid migration), LINE-09 (e-stop), LINE-12 (risk analysis).

> **Everything electrical in this PRD is a proposal for review, not a design to build from.** Part numbers, pins, component values and
> timings are starting points chosen to make the requirements concrete. Each is marked **[ELEC REVIEW]**. "*Inference*" = my reading,
> not verified. Facts are cited.

---

## 1. Summary

A small, single-purpose board per station, built around a Raspberry Pi Pico (RP2040), that owns two kinds of actuator:

1. **Gate solenoids** (the chute trapdoors on the arm line today).
   - Firmware cap on how long a gate may stay on, plus a watchdog. Under both, a **hardware max on-time** that holds even if the
     firmware hangs, the Pico resets, or the USB host misbehaves.
   - Every gate is off by default in every non-running state of the microcontroller.
   - This fixes three gaps on the arm Pi today: a software-only 2 s cap, no watchdog, and an e-stop that does not drop the coils
     (section 4.1).
2. **A bead mixer**.
   - A NEMA 8 stepper on a TMC2209 driver at 12 V, with an optical slot sensor for speed and home.
   - It parks at a known angle before each aspiration and tracks how long ago it last stirred.
   - It records what a quality record needs: commanded vs measured speed, time since last stir at each aspiration, park confirmations,
     stall/fault events, total stirring time per lot, paddle id and firmware version.

The Pico talks to the line controller over USB serial with a framed, acknowledged, heart-beaten protocol, and reports its identity and
version. The firmware is **MicroPython, with PIO for the time-critical parts** (section 7.6). A `StationDriver` implements the charter
`Driver` interface, and a fake runs the real firmware logic under CPython.

One interlock lives in the controller and is backed by an atomic grant from the Pico: **aspirate only after the mixer confirms it is
parked and stirred within N s.**

## 2. Goals

1. **G1 — Gates can't stay on.**
   - Coil on-time is bounded by hardware (`T_hw`), independent of firmware.
   - Firmware caps it lower (`T_fw ≤ 2000 ms`, the same as today's `SOLENOID_MAX_PULSE_MS`).
   - A watchdog resets a hung MCU into an all-off state.
2. **G2 — Default off.** Reset, BOOTSEL, unpowered, USB unplugged, brown-out, firmware crash and e-stop all leave every gate de-energised
   and the stepper driver disabled.
3. **G3 — One coil at a time.** The 12 V supply cannot carry two inrushes (bench 2026-10-15), so the rule moves from `gpio.py`'s lock
   into firmware, with an optional hardware interlock **[ELEC REVIEW]**.
4. **G4 — Mixer facts are measured, not assumed.** Speed comes from the slot sensor. Park is confirmed by the sensor. Stalls and driver
   faults are detected and reported.
5. **G5 — The aspiration interlock** is atomic: a single Pico exchange both checks "parked + stirred within N s" and locks the mixer
   parked for the aspiration window.
6. **G6 — A protocol a person can read** on a serial terminal, with acks, heartbeats, identity and version.
7. **G7 — The fake is the firmware.** Host tests run the same modules that run on the Pico.

## 3. Non-goals

- No change to arm motion or to how fire steps are authored in BIMS (LINE-07 §7.8 covers the timing hand-off).
- No e-stop circuit design beyond the station's input and its required behaviour (LINE-09 owns the e-stop chain).
- No heater, valve or pump control in v1. The protocol leaves room (capability flags) for them.
- No wireless (no Pico W). USB only.
- No in-field firmware update over the protocol in v1. Updates are by drag-and-drop UF2 at the bench, versioned by LINE-11.

## 4. Background (facts)

### 4.1 The solenoids today
- Wiring: BCM 17 and 27 on the arm Pi → UCC27524 dual low-side gate driver → IRLZ44N logic-level MOSFETs → the trapdoor solenoids, on
  their own 12 V supply. Sources: `services/robot-arm/src/server/gpio.py:1-8`; progress.txt 2026-10-15 :20766. The PCB was ordered
  2026-10-14, with 2200 µF bulk and screw terminals (:20784-20792).
- Software caps (gpio.py):
  - `MAX_PULSE_MS = SOLENOID_MAX_PULSE_MS = 2000`, `MIN_PULSE_MS = 20` (:73-74).
  - Every `on()` is paired with `off()` in a `finally` (:194-200, :222-230).
  - Initial LOW on claim, matching the board's 10 k pull-downs (:97-100).
  - Pulses are serialised with `_lock` + `_coil_lock` (:163-165).
  - REST callers get 409 when busy; the replay thread waits up to 3 s (:207-235).
- Why one coil at a time: "firing both together rapidly lights the module's MOSFET LEDs … but neither solenoid pulls in until the
  command stops, then recovers after ~1 s". This is consistent with the supply's current limit on double inrush (progress.txt
  :20784-20792). The supply should be checked against the **pull-in** current, not the holding current (:20791-20792).
- Ground rule from the bench: "the solenoid board GND joins Pi GND at J2 pin 3 only; no second ground tie between the supplies"
  (:20797-20799).
- **No watchdog. The live e-stop does not drop them**: "the Pi's app.py has no e-stop handler to hook, so today 'stop' does not drop
  the solenoids — a pulse is at most 2 s anyway and the lock prevents stacking" (:20933-20935). The repo's `app.py:705-712` calls
  `all_off()`, but that file is not the one running (LINE-07 §4.7).
- A hang in the Python service, the Pi kernel or gpiozero while a pin is high leaves the coil on indefinitely. Nothing in hardware
  bounds it. *Inference from the design: no hardware timer is described anywhere in the repo or progress.txt.*
- Fire steps inside arm move sets are fired by the replay's timer through `gpio.pulse_blocking` (gpio.py:207-235). The fires-only
  route is `/fires/play` (`fires.py:1-30`). The conveyor belt enable is BCM 22 with a 10 min cap (`conveyor.py:1-40`).

### 4.2 The bead mixer
No mixer exists in the repo yet. Requirements come from the charter (README §3.3: station verbs `pulse(gate, ms)`, `mixer_park`,
`mixer_stir`) and from the assignment for this PRD. Magnetic beads are the assay's transport (bead amount delivered drives the curve;
memory notes 2026-09-23/25), so a stepper's and paddle's magnetic field near the reservoir is a real risk (HA-D28).

## 5. Requirements (numbered, testable)

| Id | Requirement |
|---|---|
| R1 | Every gate output is **off** whenever the MCU is in reset, in BOOTSEL, unpowered, browned out, or running firmware that has not explicitly enabled outputs since boot. |
| R2 | A gate cannot be energised for more than **`T_hw`** continuously, whatever the MCU does (stuck pin, tight toggling loop, hang). **[ELEC REVIEW]** Proposal: `T_hw` nominal 3.0 s, guaranteed range 2.4–3.6 s across tolerance, above `T_fw` so firmware always acts first. |
| R3 | After a hardware-terminated pulse, the gate cannot re-energise until a **lockout** `T_lock` (proposal ≥ 1.0 s) has passed and the MCU has released and re-asserted the input. This prevents a toggling loop from producing near-continuous duty. **[ELEC REVIEW]** |
| R4 | Firmware caps each pulse at `T_fw` (default 2000 ms, compile-time max 2000, configurable lower per job) and refuses `< 20 ms`. It enforces a per-gate minimum off-time (default 250 ms) and a duty cap (default ≤ 25 % over any 60 s window, **[ELEC REVIEW]** against the coil datasheet). |
| R5 | **One coil at a time** across gates (firmware). Optional hardware: an interlock so both gate drives cannot be enabled together. **[ELEC REVIEW]** |
| R6 | The RP2040 hardware watchdog is enabled from boot (timeout 300 ms) and fed only by the main loop after it has checked output consistency. A watchdog reset satisfies R1. |
| R7 | **Host-loss:** no valid host frame for `T_host` (default 1000 ms) → all gates off immediately; the mixer does what `onHostLoss` says (default: stop, then park when the host returns). |
| R8 | **E-stop input:** a dedicated, isolated input. When engaged: all gates off (hardware path, section 6.3, plus firmware), stepper driver disabled, every actuating command refused with `ESTOP`. Release does not restart anything by itself. |
| R9 | The stepper driver is **disabled by default** (TMC2209 `EN` high through an external pull-up) in all R1 states. |
| R10 | The mixer reports **measured** speed (from slot-sensor periods), confirms **park** by the sensor, and detects a **stall** (no slot edge within 1.5× the expected period, or TMC2209 `DIAG`) within 2 revolutions. |
| R11 | `ASPIRATE_WINDOW {maxAgeS, holdMs}` is **atomic**: in one step the firmware checks *parked-confirmed* ∧ *last stir ended ≤ maxAgeS ago* ∧ *no mixer fault* ∧ *not e-stopped*. If all hold, it **locks the mixer parked** for `holdMs` (any stir command is refused with `HELD`) and returns a grant token. Otherwise it returns the failed condition. |
| R12 | Identity and version on every connect and in every heartbeat: firmware version + git sha, board revision, RP2040 unique id, role, caps, `T_fw`, declared `T_hw`, boot id, boot count, last reset reason. |
| R13 | Recorded data (section 8) is emitted as events with a per-boot sequence number, so the controller detects any lost events. |

## 6. Hardware (proposals; all **[ELEC REVIEW]**)

### 6.1 Board blocks
1. **MCU:** Raspberry Pi Pico (RP2040), powered from USB 5 V (VBUS), with VSYS diode-OR from a 5 V buck off the 12 V rail. The board
   stays up if USB is unplugged but 12 V is present: logging continues and gates are off per R7. Or USB-only power: then USB unplugged
   = MCU off = R1. **Choose one. Simplest first: USB-only.**
2. **Gate channels (×2, extendable to 4):**
   - Pico GPIO → the per-channel **window circuit** (6.2) → UCC27524 `INx`; `ENx` from the enable chain (6.3) → IRLZ44N → coil, with a
     flyback diode (or diode + Zener for faster release) across each coil.
   - 10 k pull-down on each `INx` (as on today's board).
   - *Inference: the UCC27524 holds its outputs low when inputs float and has ENA/ENB enable pins. Verify the exact part variant and
     package pinout.*
3. **Enable chain (shared by both gate channels):** `EN_GATES` = e-stop OK ∧ external watchdog OK ∧ 12 V-in-range. It drives both
   `ENA`/`ENB` of the UCC27524. With pull-downs on `ENx` **[ELEC REVIEW: the UCC27524's ENx has an internal pull-up; it must be
   overridden so that "chain open" = disabled]**.
4. **Optional coil current sense:** a low-side shunt + comparator → a Pico input (`COIL_SENSE_x`). This lets the firmware measure the
   *actual* on-time and detect an open coil or a stuck-on MOSFET (current with no command → fault `GATE_STUCK_ON`). Recommended.
5. **Mixer:**
   - NEMA 8 stepper; TMC2209 module at VM = 12 V. Current set over UART (`IRUN`/`IHOLD`) within the motor's rating.
   - `EN` (active low) has an external pull-up to VIO, so the driver is disabled at reset (R9).
   - `STEP`/`DIR` from PIO. Single-wire UART (`PDN_UART`, 1 k series) to Pico UART0. `DIAG` → Pico input.
6. **Slot sensor:** an optical interrupter (e.g. a TCST2103-class, 5 V or 3.3 V variant) read through a Schmitt buffer into a Pico
   input. A flag on the paddle hub gives one edge pair per revolution (index + speed). The park position is defined with the flag
   **inside** the slot, so "parked" is a direct sensor read, not a step count.
7. **Paddle id (optional):** a 1-Wire ID chip in the paddle hub (DS28E07-class), read on connect and after every e-stop release.
   Without it, the paddle id comes from an operator scan on the LC page (LINE-09).
8. **E-stop input:** the e-stop chain's auxiliary contact (LINE-09) through an optocoupler into a Pico input, plus the hardware path in
   6.3.
9. **12 V sense:** a divider into an ADC pin, so the firmware reports supply presence and sag during a pulse (inrush evidence for HA-D24).

### 6.2 The window circuit (enforces R2/R3 in hardware) — two options for review
- **Option A — edge-triggered, non-retriggerable one-shot AND level.**
  - The rising edge of `GATE_x` (Pico) triggers a monostable of width `T_hw`; the drive input is `GATE_x ∧ MONO_x`. A stuck-high pin
    ends at `T_hw`.
  - A second monostable (or the same part's refractory configuration) enforces `T_lock` before a new edge can re-arm it (R3).
  - Candidate parts: dual monostable (74xx123/4538-class) or a 555 per channel. RC tolerance must keep `T_hw` inside 2.4–3.6 s over
    temperature.
- **Option B — AC coupling plus a Schmitt buffer.**
  - `GATE_x` passes through a series capacitor to a pull-down resistor into a Schmitt buffer, so a DC-held level decays below threshold
    after ≈ RC·ln(V/Vth). Simpler; fewer parts.
  - Weaker against toggling (each edge re-charges it), so Option B **requires** the external watchdog (6.3) to bound a toggling hang.
- **Proposal: Option A**, because it covers R2 and R3 on its own.
- Either option: the hardware-terminated pulse is **detectable** by firmware, through current sense or a readback of `MONO_x`, and is
  reported as `GATE_HW_CUTOFF` (it should never happen; when it does, it is a firmware bug or a hang).

### 6.3 The enable chain (enforces R1/R6/R8 in hardware)
- **External watchdog:** a supervisor/watchdog IC (TPS3823/TPL5010-class) needing a kick edge from a Pico GPIO every ≤ 200 ms. A missed
  kick drops `EN_GATES` and asserts `RUN` (resetting the Pico). This is independent of the RP2040's internal watchdog, so a corrupted
  firmware that keeps feeding the internal one but stops the main loop is still caught. The kick pin is toggled **only** by the main
  loop, after its consistency check.
- **E-stop:** the e-stop chain removes the **12 V coil supply** (contactor or safety relay, LINE-09) **and** opens `EN_GATES`. Coils are
  de-energised by removing their energy, not only by logic. The stepper's VM is removed too (the paddle coasts to a stop; acceptable
  for a slow paddle; confirm in E17).
- **Ground and isolation:** keep the existing single ground-tie rule. With the Pico USB-powered from the LC host, consider a USB
  isolator (ADuM3160-class) or opto-isolated gate inputs so coil-supply transients cannot reach the host's USB.

### 6.4 Proposed pin map (Pico) — **[ELEC REVIEW]**

| Pico | Signal | Notes |
|---|---|---|
| GP2, GP3 | `GATE_A`, `GATE_B` | → window circuit → UCC27524 INA/INB |
| GP4 | `WDT_KICK` | → external watchdog |
| GP5 | `ESTOP_OK` (in) | opto; high = chain closed |
| GP6, GP7 | `COIL_SENSE_A/B` (in) | comparator outputs (optional) |
| GP8 | `MONO_A/B readback` (in, or 2 pins) | optional |
| GP10 | `STEP` | PIO |
| GP11 | `DIR` | |
| GP12 | `DRV_EN_N` | external pull-up to VIO (R9) |
| GP0/GP1 | UART0 TX/RX → TMC2209 PDN_UART | 1 k on TX |
| GP13 | `DIAG` (in) | stall / fault |
| GP14 | `SLOT` (in) | Schmitt-buffered; PIO edge timestamping |
| GP15 | `PADDLE_ID` | 1-Wire (optional) |
| GP26 (ADC0) | `V12_SENSE` | divider |
| GP25 | on-board LED | heartbeat |

## 7. Firmware

### 7.1 Structure (`firmware/station-pico/`)
```
firmware/station-pico/
  main.py               # boot: outputs safe, WDT start, identity, main loop
  board.py              # pin map + board revision (the only file that knows pins)
  gates.py              # GateController: caps, refractory, duty window, one-at-a-time, host-loss, estop
  pio_pulse.py          # PIO program: a pulse of exactly N µs per gate (ends without the VM)
  mixer.py              # MixerController: home, stir, stop, park, stall detection, stir bookkeeping
  pio_step.py           # PIO step generator (constant rate + ramp table)
  slot.py               # PIO/IRQ edge timestamps → period → rpm; index; parked-sensor read
  tmc2209.py            # UART register access (GCONF, IHOLD_IRUN, CHOPCONF, DRV_STATUS, SG_RESULT)
  proto.py              # framing, CRC, parse, dispatch, ack/done/event/heartbeat
  interlock.py          # ASPIRATE_WINDOW (atomic)
  counters.py           # per-boot seq, per-lot stir time, pulse counts
  version.py            # FW_VERSION, GIT_SHA (written by the build)
  shim/                 # host-side stand-ins for machine/rp2/time (used by tests and the fake)
  tests/                # pytest under CPython against shim/
  hil/                  # bench scripts for LINE-13 E15–E18 (host side)
  build.py              # freezes modules into a UF2 with version.py stamped; records MicroPython version + sha256
```

### 7.2 Boot order
1. First statements: set `GATE_*` low, `DRV_EN_N` high (driver disabled), PIO pulse SMs stopped.
2. Start the RP2040 WDT (300 ms).
3. Read the reset reason (`machine.reset_cause()`), increment the boot counter, generate a random 32-bit boot id.
4. Read the paddle id, if fitted.
5. Configure the TMC2209 over UART; read `DRV_STATUS`.
6. Emit `hello`.
7. Outputs remain *disarmed* until the host sends `ARM_OUTPUTS` after a successful `HELLO` exchange (R1's "not explicitly enabled").

### 7.3 Gates (firmware layer under the hardware window)
- `PULSE {gate, ms}`:
  - Checks: armed, not e-stopped, `20 ≤ ms ≤ T_fw`, no other gate active, per-gate off-time elapsed, duty window OK. Else `REFUSED`
    with a reason.
  - The pulse is generated by a **PIO state machine** loaded with the pulse length in µs. The pin goes low when the SM's counter
    expires, **even if the MicroPython VM stalls** (GC, exception, hang). The VM only starts it and polls completion. This is an extra,
    firmware-level cap between the VM and the hardware window.
  - `done` reports `msCommanded` and, with current sense, `msMeasured` and `peakSagMv` from `V12_SENSE`.
- `ALL_OFF`: stops every pulse SM and forces the pins low. Always accepted, including when e-stopped or disarmed.
- Host-loss (R7): checked in the main loop every 10 ms.

### 7.4 Mixer
- **Home** (`MIXER_HOME`): enable the driver, rotate slowly until the slot edge, then move to the park offset (`parkOffsetSteps`, from
  the job package; default 0 = flag centred in the slot). Confirm by the sensor read; time out after 3 revolutions → `MIXER_HOME_FAILED`.
- **Stir** (`MIXER_STIR {rpm, durationS | continuous, rampS}`): refused while `HELD`, e-stopped or faulted.
  - PIO step generation with a linear ramp.
  - Measured rpm comes from slot periods (one edge/rev; median of the last 3), reported at 1 Hz.
  - Stall: no edge within 1.5 × the expected period after the ramp, or `DIAG` asserted → stop, `MIXER_STALL` fault.
  - `stirEndedAt` (monotonic ms) is set at the end of the ramp-down.
- **Park** (`MIXER_PARK {offsetSteps?}`): from a stop, rotate to the next flag edge, then the offset. Confirm by the sensor →
  `parked:true, parkedAt`. Any motion afterwards clears `parked`.
- **Stop** (`MIXER_STOP`): ramp down (or hard stop with `hard:true`); `parked:false` unless already parked.
- **Faults:** read TMC2209 `DRV_STATUS` every 250 ms while enabled: `ot`, `otpw`, `s2ga/s2gb`, `s2vsa/s2vsb`, `ola/olb`. Any fault →
  stop, disable, `MIXER_FAULT {bits}`.
- **StallGuard:** use SG4 / `DIAG` only if E17 shows it is reliable at the stir speeds (*inference: StallGuard needs a minimum velocity;
  low-rpm stirring may be below it*). Otherwise the slot period is the stall detector.
- **Bookkeeping:**
  - Per-boot `stirMsTotal`.
  - Per-lot `stirMsLot` between `LOT_BEGIN {lotId, paddleId}` and `LOT_END`. The controller persists them: the Pico's numbers are the
    ones it measured; the LC stores them.
  - `lastStirEndedAt`, `parkConfirmations`, `stallCount`.

### 7.5 Interlock primitive (R11)
`ASPIRATE_WINDOW {maxAgeS, holdMs}` → `{granted, token?, parked, ageS, fault?, estop}`.
- On grant, the firmware sets `heldUntil = now + holdMs`. Stir, home and park are refused with `HELD` until then, or until
  `RELEASE_WINDOW {token}`. `holdMs` is capped at 120 000.
- The **sequencer** (LINE-04) asks for the window immediately before commanding the OT-2 to aspirate beads. It refuses the aspiration
  if the grant is not given, and passes the token in its `station.aspirate_window` event, so the quality record links every aspiration
  to a mixer state.
- *Inference: the OT-2 cannot read the Pico, so the interlock is enforced by the LC. The Pico's role is to make the fact atomic and
  truthful.*

### 7.6 MicroPython vs C — recommendation: **MicroPython + PIO**

| | MicroPython (+PIO, frozen modules) | C / C++ (Pico SDK) |
|---|---|---|
| Time-critical paths (coil pulse end, step timing, edge timestamps) | In PIO: deterministic and independent of the VM | Deterministic |
| GC pauses / VM stalls | Can stall the main loop by ms. PIO keeps pulses and steps exact. The WDT covers a hang | None |
| Host-side testing | **Same modules run under CPython with a shim.** The fake *is* the firmware (G7) | Needs a separate model or a HIL rig |
| JSON / text protocol | Built in (`json`) | Library needed |
| Change speed / readability for this team (Python everywhere else) | High | Lower |
| Validation (ISO 13485 §4.1.6) | MicroPython runtime = SOUP; pin an exact release; the frozen UF2 sha256 is the configuration item | SDK = SOUP; similar |
| Flash/RAM | Ample for this scope | Ample |

**Switch to C** if E15/E16 show any of:
- main-loop latency p99 > 20 ms
- a WDT reset under normal load
- PIO + VM interaction problems

The protocol and the board stay the same, so the LC driver does not change.

## 8. Data the station records (events → LC SQLite → cloud)

| Data | Event | When |
|---|---|---|
| Firmware version, git sha, board rev, uid, role, caps, `T_fw`, declared `T_hw`, boot id/count, reset reason, MicroPython version | `station.identity` | connect, every reset |
| Paddle id (1-Wire or operator scan) | `station.paddle` | connect, e-stop release, `LOT_BEGIN` |
| Every gate pulse: gate, ms commanded, ms measured, sag, source (`cmd_id`), refused reason | `station.gate.pulse` / `station.gate.refused` | each |
| Hardware cutoff observed | `station.gate.hw_cutoff` (fault) | each |
| Commanded vs measured rpm (1 Hz while stirring), ramp | `station.mixer.speed` | stirring |
| Stir start/end, duration | `station.mixer.stir` | each |
| Park result: confirmed by sensor, offset, time to park | `station.mixer.parked` | each |
| Time since last stir **at each aspiration**, parked, grant/refuse, token | `station.aspirate_window` | each |
| Stall / driver fault bits / home failure | `station.mixer.fault` | each |
| Total stirring time per lot | `station.lot.stir_total {lotId, stirMs, paddleId}` | `LOT_END` and every 10 min |
| E-stop engaged/released | `station.estop` | each |
| Host-loss trip | `station.host_loss` | each |
| 12 V presence/sag | `station.supply` | on change, and per pulse |

## 9. USB serial protocol (v1)

**Transport:** USB CDC-ACM, 115200 nominal (*CDC ignores the baud setting*). The LC host gets a udev symlink
`/dev/station-<role>-<uid8>` from the Pico's USB serial number. One owner process per port (section 11).

**Framing:** one frame per line, `<json>*<crc16-ccitt hex4>\n`, at most 512 bytes. The CRC is over the JSON bytes. A bad CRC is
dropped and counted. The format is human-readable on any serial terminal; a person types a frame with `*----` to skip the CRC, and only
in a `dev` firmware build.

**Envelope:**
```jsonc
// host → Pico
{"v":1,"t":"cmd","id":4711,"c":"PULSE","a":{"gate":"A","ms":400}}
// Pico → host
{"v":1,"t":"ack","id":4711,"ok":true}                                   // accepted (≤ 5 ms after receipt)
{"v":1,"t":"ack","id":4711,"ok":false,"err":"BUSY","msg":"gate B active"}
{"v":1,"t":"done","id":4711,"ok":true,"r":{"msCmd":400,"msMeas":402,"sagMv":610}}
{"v":1,"t":"evt","seq":981,"boot":"9f3a…","e":"mixer.speed","d":{"rpmCmd":60,"rpmMeas":59.6}}
{"v":1,"t":"hb","seq":982,"boot":"9f3a…","upMs":123456,"s":{"armed":true,"estop":false,"gate":null,"mixer":"stirring","parked":false,"held":false,"faults":[]}}
```
- `id`: host-chosen u32, unique per connection. **The Pico de-duplicates the last 32 ids:** a re-sent command returns the original
  ack/done and is never executed twice.
- `seq`: per-boot, strictly increasing, shared by `evt` and `hb`. A gap means lost events. The host asks `REPLAY {fromSeq}` from a
  64-event ring; beyond the ring the gap is reported as `station.events_lost`.
- **Heartbeat:** the Pico sends `hb` every 200 ms. The host sends `PING` (or any command) at least every 250 ms. Host-loss (R7) trips
  at 1000 ms of host silence. The LC marks the station `offline` after 600 ms of no `hb`.

**Command ids (v1):**

| Command | Args | Result / notes |
|---|---|---|
| `HELLO` | `{host, lcVersion}` | → identity (R12); required first |
| `ARM_OUTPUTS` / `DISARM_OUTPUTS` | — | gates/mixer allowed after ARM; DISARM = ALL_OFF + mixer stop |
| `PING` | — | → `ack` |
| `PULSE` | `{gate:"A"\|"B", ms}` | `done` at the pulse end |
| `ALL_OFF` | — | always accepted |
| `MIXER_HOME` | `{}` | `done {parked, steps, ms}` |
| `MIXER_STIR` | `{rpm, durationS?, continuous?, rampS?}` | `ack` at start; `done` at the end (timed) or at stop |
| `MIXER_STOP` | `{hard?}` | `done` |
| `MIXER_PARK` | `{offsetSteps?}` | `done {confirmed, msToPark}` |
| `ASPIRATE_WINDOW` | `{maxAgeS, holdMs}` | `done {granted, token?, parked, ageS, reason?}` |
| `RELEASE_WINDOW` | `{token}` | `done` |
| `LOT_BEGIN` / `LOT_END` | `{lotId, paddleId?}` | `done {stirMsLot}` |
| `STATUS` | — | full state |
| `COUNTERS` | — | pulses per gate, stir totals, faults, crc errors, host-loss trips |
| `CONFIG_SET` | `{tFwMs?, minOffMs?, dutyPct?, parkOffsetSteps?, irun?, ihold?, onHostLoss?}` | each clamped to compile-time limits; refused while armed for safety keys |
| `CLEAR_FAULT` | `{code}` | only when the cause has cleared |
| `REPLAY` | `{fromSeq}` | re-sends ring events |

Error codes: `BUSY`, `REFUSED`, `ESTOP`, `DISARMED`, `HELD`, `RANGE`, `DUTY`, `OFFTIME`, `FAULT`, `UNKNOWN_CMD`, `BAD_FRAME`.

## 10. LC driver (`StationDriver`)

### 10.1 Verbs (charter names + additions; section 13)

| Verb | Maps to | Completion | Timeout |
|---|---|---|---|
| `pulse(gate, ms)` | `PULSE` | `done` | ms + 500 |
| `all_off()` (also `stop(hard)`) | `ALL_OFF` (+ `MIXER_STOP {hard}` when hard) | `ack` | 200 ms; never blocks: write and return |
| `mixer_home()` | `MIXER_HOME` | `done` | 10 s |
| `mixer_stir(rpm, duration_s)` | `MIXER_STIR` | `done` | duration + ramps + 5 s |
| `mixer_stop()` | `MIXER_STOP` | `done` | 5 s |
| `mixer_park(offset?)` | `MIXER_PARK` | `done` with `confirmed:true`, else fault | 5 s |
| `aspirate_window(max_age_s, hold_ms)` | `ASPIRATE_WINDOW` | `done` (granted or not; not granted is a result, not a fault) | 1 s |
| `release_window(token)` | `RELEASE_WINDOW` | `done` | 1 s |
| `lot_begin(lot_id, paddle_id)` / `lot_end()` | `LOT_*` | `done` | 1 s |

### 10.2 State
`status`:
- `offline`: no `hb` within 600 ms
- `idle`: armed, nothing active
- `busy`: pulse or stir active
- `fault`: any of: e-stop engaged, a mixer fault, a hardware cutoff seen, the boot id changed unexpectedly (a reset during a job),
  `events_lost`

`detail` holds the last `hb.s`, identity, counters, `parked`, `parkedAt`, `lastStirEndedAt`, `ageS` (computed on the Pico clock),
`held`/`heldUntil`, `paddleId`, `lotId`, `stirMsLot`, `supplyMv`.

### 10.3 Transport
- `pyserial` on the udev symlink. A reader thread parses frames and checks the CRC; a writer adds `id`s and CRC.
- Reconnect: re-open on USB re-enumeration (poll for the symlink every 500 ms), then `HELLO` → compare identity with the job package's
  `devices.station.expected`. A changed boot id since the last connect = the Pico reset; emit `station.reset` and treat any in-flight
  command as **unknown outcome**, never as done.
- **Time:** the driver records `(lcMonoMs, picoUpMs)` pairs from heartbeats, so Pico event times map onto the controller clock to
  ±(USB jitter) (E16).

### 10.4 The aspiration interlock in the sequencer (LINE-04 consumes)
Before each bead aspiration:
1. Is `mixer_stir` done and the mixer parked?
2. If not, `mixer_park`.
3. `aspirate_window(N, hold)`. `N` and `hold` come from the job package's interlock parameters (`interlocks.beadMix.maxAgeS`,
   `interlocks.beadMix.holdMs`). Never hard-coded.
4. Only on `granted`: command the OT-2 aspirate.
5. Afterwards: `release_window`.

On `granted:false` the sequencer re-stirs or faults, per the job's rule. Every aspiration event carries the grant token and `ageS`.

## 11. Existing files touched
1. `services/robot-arm/src/server/gpio.py` (Stage 1 of the LINE-07 §7.8 migration, behind env `SOLENOID_BACKEND=pico`, default
   `gpiozero` = unchanged):
   - Add `_PicoBackend` (same `on/off/state/all_off/close` surface).
   - `on(pin)` is replaced by `pulse(pin, ms)` semantics: `_pulse_locked` and `pulse_blocking` call the backend's `pulse`, which sends
     `PULSE` and waits for `done`.
   - The mapping is `SOLENOID_PICO_GATES="17:A,27:B"`, so BIMS and the replay keep addressing pins 17/27.
   - `GET /gpio/status` adds `backend` and the Pico identity.
   - `_coil_lock` stays (belt and braces with the firmware rule).
   - `simulated` stays true only for the gpiozero-missing case; a missing Pico is `503`, not simulated.
2. Nothing else. The conveyor (BCM 22) stays on the Pi until a later revision decides (Q4).

## 12. New files
```
firmware/station-pico/**            # section 7.1
line-controller/drivers/station/__init__.py
line-controller/drivers/station/driver.py      # StationDriver(Driver)
line-controller/drivers/station/serial_link.py # framing, CRC, ids, de-dup, reconnect, heartbeat, clock pairs
line-controller/drivers/station/faults.py
line-controller/drivers/fake/station.py        # FakeStationDriver: runs firmware/station-pico modules under shim/, with a virtual board model
                                               # (coil, slot sensor, stepper with stall injection, e-stop, USB drop)
line-controller/tests/drivers/station/…
docs/line/hw/station-pico-rev-A.md             # the electrical proposal (block diagram, pin map, open review items) for the hardware owner
```

## 13. Feature-flag behaviour
- `LINE_CONTROLLER_ENABLED=false` and `SOLENOID_BACKEND` unset: nothing changes on the line.
- `SOLENOID_BACKEND=pico` on the arm Pi (Stage 1; independent of the LC flag): the coils are driven through the Pico; BIMS and the
  replay are unchanged.
- LC config:
  - `drivers.station.<role>.enabled` (false), `port`, `expected`
  - `drivers.station.<role>.onHostLoss` (`stop`)
  - `fireMode` (LINE-07 §10): `station` only once Stage 2 is approved

## 14. Test plan
- **Firmware, host-side (pytest under CPython with `shim/`):**
  - `firmware/station-pico/tests/test_proto.py`: framing, CRC, bad frames, de-dup of re-sent ids, REPLAY ring, seq gaps.
  - `test_gates.py`: R4 caps, off-time, duty window, one-at-a-time, refusal codes; ALL_OFF always accepted; disarmed at boot; host-loss
    → off within 1000 ms (shim clock); e-stop → refuse + off.
  - `test_mixer.py`: rpm from synthetic slot periods; stall on a missing edge and on DIAG; home success/timeout; park confirm;
    DRV_STATUS fault → stop; stir bookkeeping per lot.
  - `test_interlock.py`: ASPIRATE_WINDOW grant/refuse on each condition; HELD blocks stir/home/park; release; expiry; atomicity (a stir
    command racing the window is refused).
  - `test_boot.py`: the first actions leave outputs safe; the WDT starts before anything else that can block; the reset reason is
    reported.
- **LC driver (pytest):** `line-controller/tests/drivers/station/test_serial_link.py` (reconnect, identity mismatch, boot-id change →
  unknown outcome, heartbeat → offline at 600 ms), `test_driver_fake.py` (every verb against `FakeStationDriver`), and `test_clock.py`
  (heartbeat pairs → offset/jitter).
- **arm Pi (pytest):** `services/robot-arm/tests_local/test_gpio_pico_backend.py`: the backend maps pins to gates, the lock is kept, a
  missing Pico → 503, the default backend is unchanged.
- **HIL (bench, LINE-13):** `firmware/station-pico/hil/e15_max_on_time.py`, `e17_mixer.py`, `e16_usb.py`. A dummy load or the real coil,
  with a scope or logic analyser on the gate and coil current.

## 15. Proposed contract changes
1. Station verbs: the charter names `pulse(gate, ms)`, `mixer_park`, `mixer_stir`. Add `all_off`, `mixer_home`, `mixer_stop`,
   `aspirate_window`, `release_window`, `lot_begin`, `lot_end`.
2. Job package `devices.station.<role>`: `expected {fwMin, boardRev, role}`, `tFwMs`, `minOffMs`, `dutyPct`, `parkOffsetSteps`, `irun`,
   `ihold`, `stirRpm`, `stirDurationS`, `onHostLoss`.
   `interlocks.beadMix {maxAgeS, holdMs, onRefuse: 'restir'|'fault'}`.
3. Event types in section 8 for the LINE-03 catalog.
4. New docs place `docs/line/hw/` for electrical proposals (under `docs/line/`, so within the charter).
5. **Charter clarification:** a USB device has exactly one owning process. While Stage 1 runs, the gates Pico belongs to the arm service,
   not the LC.

## 16. Hardware assumptions (proposed)

Where a row duplicates a register id in `docs/line/HARDWARE-ASSUMPTIONS.md` (HA-01…HA-27), the register id wins at merge. The overlap
table is in LINE-13 §4b.

| Id | Assumption | Depends | Settled by |
|---|---|---|---|
| HA-D22 | The window circuit bounds coil on-time to `T_hw` (2.4–3.6 s) with the MCU stuck high, toggling, hung or reset, and enforces `T_lock` | R2, R3 | E15 |
| HA-D23 | Gates are off and the stepper is disabled in every MCU non-running state: reset, BOOTSEL, unpowered, USB unplugged, brown-out, WDT reset (RP2040 pad reset state + pull-downs + UCC27524 input/EN behaviour + TMC2209 EN pull-up) | R1, R9 | E15 + datasheet review |
| HA-D24 | The 12 V supply cannot carry two simultaneous pull-in inrushes (bench 2026-10-15, breadboard); the PCB's 2200 µF may change this | R5 | E15 (sag measured on `V12_SENSE`) |
| HA-D25 | The coils tolerate the firmware duty cap (≤ 25 %/60 s) and `T_hw` continuous without overheating (datasheet + thermocouple on the coil) | R2, R4 | E15 + datasheet |
| HA-D26 | Park accuracy is ±2° at the paddle with slot-sensor homing, and time-to-park is ≤ 1.5 s from a stop | 7.4 | E17 |
| HA-D27 | Slot-sensor rpm is within ±2 % of commanded at the stir speeds; a blocked paddle is detected within 2 revolutions; StallGuard is (or is not) usable at those speeds | R10 | E17 |
| HA-D28 | The stepper's and paddle's magnetic fields, at the planned mounting distance, do not move or aggregate the magnetic beads in the reservoir, or change bead delivery | 6.1 placement | E18 |
| HA-D29 | USB CDC round trip host↔Pico ≤ 5 ms p99; re-enumeration after a reset ≤ 3 s; heartbeat jitter ≤ 20 ms; MicroPython main-loop latency p99 ≤ 20 ms | 9, 10.3, 7.6 | E16 |
| HA-D30 | The UCC27524 variant used has ENA/ENB, its inputs hold the outputs low when floating, and the enable chain can override its internal EN pull-up | 6.1, 6.3 | datasheet review (no experiment) |

## 17. Rollout and fallback
1. **Firmware logic + fake** (no hardware): all host tests are green. The LC sequencer runs against `FakeStationDriver` in the LINE-05
   simulator.
2. **Rev-A board on the bench, dummy loads** (power resistors sized to the coil current): E15, E16. Only then the real coils, off the
   line.
3. **Mixer on the bench, water then beads in a spare reservoir:** E17, E18.
4. **Stage 1 on the arm Pi** (`SOLENOID_BACKEND=pico`) for the trapdoors. The BIMS loop runs as today with the Pico driving the coils.
   Watch `station.gate.*` events, by local logging while the LC is not yet in charge.
5. **Stage 2 and the mixer under the LC** with LINE-04/LINE-06, per README §5.

Fallback: unset `SOLENOID_BACKEND` and re-plug the coil inputs to the Pi's driver board, which is unchanged hardware. The Pico board
must therefore **not** require modifying the existing UCC27524 board's Pi-side connector. Proposal: the Pico board is the new driver
board; the old board stays on the shelf as the fallback.

## 18. Acceptance criteria
- Host tests are green. 100 % of the commands in section 9 are covered by `test_proto.py`.
- **E15 passes:** with the firmware forced to hold a gate high (a dev build command `TEST_STUCK_HIGH`, compiled out of release), with it
  hung in a tight loop, and with it reset mid-pulse, every coil-current trace ends at ≤ 3.6 s and respects `T_lock`. 10 trials per case
  per channel. Every state in R1 shows 0 coil current.
- E-stop engaged during a pulse and during a stir: the coil current is 0 within 20 ms; the stepper is disabled; commands are refused;
  release restarts nothing.
- **E17:** park is confirmed by the sensor on 200/200 parks; the measured rpm error is ≤ 2 %; a blocked paddle is detected ≤ 2 revs.
- **E18:** no measurable change in bead delivery attributable to the mixer at the chosen distance (criteria in LINE-13).
- `aspirate_window` grants and refusals are recorded for every aspiration in a bench run, each with `ageS`.
- The electrical review sign-off is recorded in `docs/line/hw/station-pico-rev-A.md` by the hardware owner.

## 19. Open questions
- **Q1.** Window circuit Option A vs B, and the exact `T_hw`/`T_lock`: hardware owner.
- **Q2.** Power the Pico from USB only, or also from 12 V (keeps logging through a USB drop)?
- **Q3.** Where does the mixer live (the reagent OT-2 deck? a separate station?), what is the mounting distance to the reservoir (E18),
  and is it the same board as the gates (`role: both`) or a second Pico?
- **Q4.** Move the conveyor (BCM 22, up to 10 min pulses) to the Pico too? It does not fit the gate caps; it would be a third output
  class (`belt`) with its own cap.
- **Q5.** What should the mixer do on host loss: stop (default; beads settle) or finish the current timed stir?
- **Q6.** Isolation between the coil supply and the USB host: required, or is the single ground tie enough?
- **Q7.** Is the e-stop chain (LINE-09) a safety relay that cuts 12 V, and does it also cut the OT-2 and arm power? This PRD assumes
  it cuts at least the station's 12 V.
