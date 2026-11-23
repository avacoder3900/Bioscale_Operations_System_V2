# LINE-09 — Local operator panel, physical buttons, emergency stop

**Status:** Draft, 2026-11-23
**Owner:** Jacob (software); a qualified machine-safety person (to be named) must review the e-stop design before anything here is wired.
**Build now?** Panel, roster, buttons-as-events, fake e-stop driver: yes. Hardwired e-stop: needs hardware and a safety review.
**Depends on:** LINE-04 (sequencer and event log), LINE-05 (driver interface and fakes), LINE-08 (station Pico I/O). Feeds LINE-10 (BIMS idle/maintenance gating) and LINE-12 (risk controls RC-ESTOP-*, RC-PANEL-*).

> Words used here: **LC** = line controller (`line-controller/`). **Panel** = the LC's local web page. **Stop categories** follow
> IEC 60204-1 §9.2.2: Category 0 = remove power at once; Category 1 = controlled stop, then remove power; Category 2 = controlled stop,
> power stays on. Using these terms is a description, not a certification claim.

---

## 1. Summary

At the line, an operator needs to start a job, pause after the current cart, resume, stop now, see every station's state, read the scan
log, see alerts and conflicts, and stop all motion in an emergency. Today all of that is the BIMS Run tab on a laptop browser that
reaches Vercel over Starlink (`src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts:97-466`); when the internet is slow
or down the operator loses both control and visibility, and the only "e-stop" is a software route on the arm Pi
(`services/robot-arm/src/server/app.py:705-713`) that BIMS or a script must call over the network.

LINE-09 adds:

1. **A local panel** served by the LC over the lab LAN (FastAPI + server-rendered HTML, no internet needed, no CDN assets).
2. **A cached operator roster** delivered in the job package: line-only PIN and/or badge hashes, never the BIMS password hash.
   Approvals, e-signatures, releases and Sacred corrections stay in BIMS.
3. **Physical buttons** (Pause, Resume/Start, Stop) wired to a station Pico or LC GPIO. These are ordinary controls (software), not
   safety functions.
4. **A hardwired emergency stop**: latching mushroom buttons in a monitored safety relay circuit that removes motion power (arm servo
   supply, solenoid supply, mixer supply, and — decision required — OT-2 mains) **independent of all software**. The LC reads an
   auxiliary contact and reports `estop.engaged` / `estop.released` / `estop.reset` events.
5. **The BIMS side**: remote pause/stop as polled requests (`GET /api/line/v1/commands`), monitoring via `/line` (LINE-10), and setup
   tools (jog/teach/calibrate) allowed only while the line is idle or in maintenance mode.

## 2. Goals

- G1. An operator at the line can run a whole shift with the internet down: start a pre-staged job, pause, resume, stop, see state.
- G2. "Pause after current cart" and "stop now" have exact, tested meanings in the sequencer (§5.3) and are identical whether they come
  from the panel, a physical button, or a BIMS remote request.
- G3. Every operator action at the line is attributed to a person (`operator` in the event envelope) without the LC ever holding
  BIMS credentials.
- G4. Pressing any e-stop removes the hazardous energy sources named in §5.6 within the response time the safety review sets,
  whether the LC, the Pis, the network or BIMS are working or not.
- G5. The LC always knows and reports the e-stop state, and refuses to resume motion after an e-stop until a deliberate reset plus
  re-homing sequence has completed.
- G6. Setup tools that move hardware are only usable when the LC reports the line idle or in maintenance mode.

## 3. Non-goals

- Not a certified safety system, and this PRD does not claim conformity to ISO 13850, IEC 60204-1, ISO 13849-1 or IEC 62061. It
  borrows their vocabulary and design practice and **requires a qualified person to review** the circuit, the stop categories and the
  risk assessment before use.
- No approvals, e-signatures (21 CFR Part 11 style), release decisions, Sacred corrections or calibration edits on the panel.
- No editing of definitions (recipes, poses, calibrations, rosters) on the LC. Those come down frozen in the job package.
- No remote *start of motion* from BIMS without a local person (see §5.5): BIMS can request a job and request pause/stop; resume and
  start need a local confirmation.
- No access to the panel from the internet (no tunnel, no Funnel). LAN only.
- Not replacing the OT-2's own door handling or the Opentrons App.

## 4. Background (citations)

- Run tab today: every control is a SvelteKit form action on Vercel — `startLoop`, `stopLoop`, `haltLoop`, `haltHomeGantry`,
  `resetLoop`, `failLoop` (`src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts:191-466`); the page file is 1,686 lines
  (`run/+page.svelte`). `export const config = { maxDuration: 120 }` (`run/+page.server.ts:62`) because wait actions poll the robot for
  up to ~85 s.
- Stop recording exists only in BIMS: `stopSnapshot` "what the loop was doing when STOP RUN / Reset ended it"
  (`src/lib/server/db/models/arm-wax-fill-run.ts:113-114`). The review found 20 of 27 stops had no recorded fault/reason
  (README §6).
- Arm software e-stop: `POST /e-stop` drops solenoids then torques the follower off, returns `"warning": "arm may sag under gravity"`
  (`services/robot-arm/src/server/app.py:705-713`). It is an authenticated HTTP route: it needs the Pi, the service, and a caller.
- Solenoids: two low-side channels on BCM 17/27 through a UCC27524 driver; pulse cap `MAX_PULSE_MS` 2000 enforced in software only;
  one coil at a time because the 12 V supply cannot carry two inrushes (`services/robot-arm/src/server/gpio.py:1-40`). A hardware
  max on-time is a Phase-0 item (README §4) and LINE-08's job.
- Arm servos are Feetech bus servos (`services/robot-arm/requirements.txt`: `feetech-servo-sdk==1.0.0`); with torque off the arm sags
  (app.py:712).
- OT-2 stop paths visible in this repo:
  - Run actions `POST /runs/{id}/actions {actionType: 'stop'}` (used by `clearStaleProtocolRun`,
    `src/lib/opentrons/ot2-protocol.ts:466-483`); engine states include `blocked-by-open-door` and `stop-requested`
    (`src/lib/opentrons/openapi-types.ts:7226`).
  - `/motors/disengage`, `/robot/home`, `/robot/door/status` and `/robot/control/estopStatus` appear in the generated robot-server
    API types (`src/lib/opentrons/openapi-types.ts:2001`, `:2041`). **Inference:** the e-stop endpoints are shared with the Opentrons
    Flex; the OT-2 has no e-stop input (Opentrons documents an E-stop pendant only for Flex:
    <https://docs.opentrons.com/flex/system-description/e-stop/>). HA-P5 asks the bench to confirm what `estopStatus` returns on our OT-2s.
  - The OT-2 power switch is on the left side panel below the status LEDs (<https://docs.opentrons.com/ot-2/system-description/robot/>).
    The front LED is a status light; Opentrons documentation describes no pause/stop function for it. **Inference, to be confirmed
    (HA-P4):** the OT-2 has no physical stop control other than its power switch.
  - The door switch pauses a run (`blocked-by-open-door`) only when the robot's door-safety setting is on; it is a software pause,
    not a safety interlock.
- Charter: driver `stop(*, hard)` "always available, never blocks on the network" (README §3.3); job package carries "operator roster
  (PIN/badge hashes only)" (README §3.4); remote requests polled every 1–2 s via `GET /api/line/v1/commands` (README §3.2).
- BIMS sessions: bcrypt password hashes, SHA-256-hashed session tokens (SECURITY.md "Session System"). The `users` collection is
  shared with the research app (SECURITY.md "Shared database considerations"), so this PRD adds no fields to it.

## 5. Design

### 5.1 Panel: process, binding, pages

- Module `line-controller/panel/` mounted into the LC's FastAPI app (LINE-04 owns the process; this PRD owns the routes).
- Binds to the LAN interface only (`LC_PANEL_BIND`, default `0.0.0.0:8080` is **not** acceptable; default `127.0.0.1:8080` and
  the install sets the LAN address). Self-signed TLS optional (`LC_PANEL_TLS_CERT/KEY`); the LAN is trusted-but-not-open.
- Server-rendered Jinja2 templates; one small vanilla JS file polls `GET /panel/api/state` every 1 s (or SSE `GET /panel/api/stream`).
  All CSS/JS vendored under `line-controller/panel/static/` — the page must render with no internet.
- Intended display: a wall-mounted touchscreen or tablet next to the line, plus any LAN laptop. Large touch targets (≥ 48 px),
  high-contrast state colours, works at 800×480.

Pages:

| Path | Who | Content |
|---|---|---|
| `/` (Status) | anyone on the LAN, no sign-in (read-only kiosk) | Line state (`idle`, `running`, `pausing`, `paused`, `stopping`, `stopped`, `faulted`, `estop`, `maintenance`), current job, cart in progress and its step, per-station cards (OT-2, arm, each station Pico, scanner, tip calibrator): `state()` from the driver, identity/version, last event age; e-stop banner; uplink status (last successful upload, unsynced event count, `ackSeq`); lease epoch and expiry. |
| `/job` | signed-in operator | Start job (lists pre-staged job packages, §5.4), Pause after current cart, Resume, Stop now; reason picker required for Stop (§5.3). |
| `/scans` | anyone | Scan log: time, station, barcode, decision (accepted / not on allow-list / wrong status / duplicate / no read), cart outcome. Last 500 from the SQLite log. |
| `/alerts` | anyone; acknowledge = operator | Interlock refusals, device faults, e-stop history, clock-offset warnings, upload backlog, unknown-version warnings (LINE-11). Ack is an event; it does not clear the cause. |
| `/conflicts` | anyone | Conflicts returned by `POST /api/line/v1/events` (`conflicts[]`) and their BIMS resolution state when known. **Read-only**: resolution happens on BIMS `/line/conflicts` (LINE-10). |
| `/maintenance` | signed-in operator with `maintain` role | Enter/leave maintenance mode (§5.8). |
| `/signin`, `/signout` | — | Badge scan or username + PIN. |

`/panel/api/*` returns JSON for the same data; every POST requires a signed-in panel session and a CSRF token (double-submit cookie).

### 5.2 Operator roster and local sign-in

**Where credentials come from (BIMS side).**

- New collection `line_operator_credentials` (model `LineOperatorCredential`, file `src/lib/server/line/models/line-operator-credential.ts`,
  registered from `src/lib/server/line/models/index.ts` (created by LINE-01), so `src/lib/server/db/models/index.ts` is not touched):
  ```ts
  {
    _id: string,                 // nanoid
    userId: string,              // AppUser _id
    username: string,
    pinHash: string | null,      // "scrypt$N=32768,r=8,p=1$<salt b64>$<hash b64>"
    badgeHash: string | null,    // same format; badge UID normalised (uppercase hex, no separators) before hashing
    lineRoles: ('operate' | 'maintain')[],
    lineIds: string[] | null,    // null = every line
    setAt: Date, setBy: { _id, username },
    revokedAt: Date | null, revokedBy: { _id, username } | null,
    failedAttemptsLastPackage: number
  }
  ```
  Indexes: `{ userId: 1 }` unique partial on `revokedAt: null`; `{ badgeHash: 1 }` sparse.
- BIMS page `/line/operators` (LINE-10 hosts the route group): a user sets their own line PIN (6–8 digits) after re-entering their
  BIMS password; an admin with `line:admin` enrols badges and grants `lineRoles`. Hashing is done server-side with Node
  `crypto.scrypt` (N=2^15, r=8, p=1, 16-byte salt, 32-byte key) so the LC can verify with Python's stdlib `hashlib.scrypt` — no new
  dependency on either side. The BIMS password hash is never read, copied or sent.
- Every set/revoke writes an `AuditLog` row (`resourceType: 'line_operator_credential'`).
- A PIN is **not** a BIMS credential: it cannot sign into BIMS and is rejected by BIMS login.

**What the job package carries** (`roster` key of the package from `POST /api/line/v1/jobs`, built by
`src/lib/server/line/operator-roster.ts`):
```jsonc
"roster": {
  "builtAt": "…", "validUntil": "…",          // validUntil = builtAt + LINE_ROSTER_TTL_HOURS (default 72)
  "operators": [ { "_id": "…", "username": "…", "displayName": "…", "pinHash": "scrypt$…", "badgeHash": "scrypt$…",
                    "lineRoles": ["operate"] } ]
}
```
Only users who are active in BIMS, hold `manufacturing:write` (and, until PERM-06, `waxFilling:write` for the wax line), and have an
unrevoked credential for this line. Revocation in BIMS takes effect at the next package or at `validUntil`, whichever first; the LC
also refreshes the roster on every lease renew when online (`lease/renew` response may carry `rosterVersion`; proposed, §12).

**Local verification (LC side, `line-controller/panel/auth.py`).**

- Badge: a USB HID badge reader types the UID + Enter into a focused field, or a serial reader on the station Pico (HA-P8).
  Badge-only sign-in is allowed; PIN-only sign-in requires username + PIN.
- Lockout: 5 failures for a username in 10 minutes → that username locked on this LC for 15 minutes; 20 failures across all users in
  10 minutes → panel sign-in locked 15 minutes and an `operator.signin_lockout` alert. Failure counts are reported up as events
  (never the attempted PIN).
- Panel session: random 32-byte token in an httpOnly, sameSite=strict cookie; server side keeps only its SHA-256 (same pattern as BIMS
  sessions). Idle timeout 15 min (`LC_PANEL_IDLE_MIN`), absolute 10 h. Signing in another operator on the same screen ends the
  previous session (one operator at a time per panel device).
- A roster past `validUntil` with no successful refresh: existing sessions continue; **new sign-ins are refused** and the panel shows
  "Operator list expired — connect the line to BIMS to refresh". Stop and Pause remain available without sign-in (§5.3), so an
  expired roster never prevents stopping.
- Threat note (be honest): 6–8 digit PINs are low-entropy; anyone who copies the LC's disk can brute-force them offline even with
  scrypt. Mitigations: PINs are line-only (cannot reach BIMS), short roster TTL, LC disk encryption is recommended (HA-P9), and a
  stolen LC can be cut off by revoking its device identity (LINE-02).

**Attribution.** Every command from the panel carries the signed-in operator into the event envelope (`operator: {_id, username}`).
Physical-button presses carry the operator currently signed in on the panel, or `null` with `payload.source: 'button'`.

### 5.3 Commands and their exact meanings

The panel, the physical buttons and BIMS remote requests all produce the same sequencer commands (LINE-04 owns the state machine;
this table is the contract LINE-09 needs):

| Command | Allowed from | Requires sign-in | Meaning |
|---|---|---|---|
| `start_job(jobId)` | panel, Start button (confirms the job already selected on the panel) | yes, `operate` | Begin a job whose package is on the LC and whose lease is valid. Pre-start checks (LINE-04 interlocks) run; refusal is an alert. |
| `pause_after_cart` | panel, Pause button, BIMS remote | panel: no; remote: BIMS user with `manufacturing:write` | Finish the cart in progress through withdraw/park, place it in its output position, then hold. No new cart is grabbed. OT-2 parks per its driver (`park`); mixer to its stir/park state per LINE-08 interlock. State `pausing` → `paused`. |
| `resume` | panel, Resume button | yes, `operate` (a press of the Resume button counts as confirmation only while an operator is signed in) | Leave `paused`. Re-runs pre-start checks (devices idle, no faults, no e-stop, lease valid). |
| `stop_now(reason)` | panel, Stop button, BIMS remote | panel: no (reason defaults to `operator_stop_unspecified` and the panel prompts for a reason afterwards); remote: `manufacturing:write` | Controlled stop (Category 2 in IEC 60204-1 terms): every driver gets `stop(hard=False)`; the arm completes or aborts its current segment and holds torque; solenoids off; OT-2 run actions `stop` (its driver decides whether to drop tip first). Cart in progress → `cart.fill_interrupted`, never `cart.filled`. State `stopping` → `stopped`. |
| `ack_alert(alertId)` | panel | yes | Records acknowledgement. |
| `enter_maintenance` / `leave_maintenance` | panel | yes, `maintain` | §5.8. |

Stop reasons (required, picked from a list, optional free text ≤ 200 chars): `cart_jam`, `wrong_cart`, `no_tip`, `wax_issue`,
`arm_fault`, `ot2_fault`, `station_fault`, `network`, `end_of_shift`, `quality_concern`, `test_or_rehearsal`, `other`. This closes the
"20 operator stops with no recorded fault" gap (README §6).

Idempotency: each command gets a `cmdId` (nanoid). Remote commands carry BIMS's command id; the LC acknowledges by emitting
`line.command_accepted` / `line.command_rejected` with that id, so BIMS can show "requested → accepted/rejected".

### 5.4 Starting jobs with and without the internet

- Online: an operator picks a job queued in BIMS (created on the BIMS `/line` page or by `POST /api/line/v1/jobs` from the panel's
  "fetch job" button); the LC claims it, takes the lease, stores the package.
- Offline: the LC can start only a job whose package it already holds and whose lease has not expired. **Proposed** (contract change
  C3): `POST /api/line/v1/jobs` accepts `stage: true`, returning a package and a lease that starts when the job starts, valid for
  `LINE_STAGED_LEASE_HOURS` (default 12). Until LINE-03 accepts this, offline start is not available and the panel says so.
- A job in progress continues through an outage; the uploader catches up later (LINE-04).

### 5.5 Remote control from BIMS

- BIMS remote requests are rows the LC polls (`GET /api/line/v1/commands`, 1–2 s). Kinds this PRD uses: `pause_after_cart`,
  `stop_now`, `request_job` (BIMS operator wants the line to fetch a specific job), `refresh_roster`.
- **No remote resume or remote start.** A remote `request_job` puts the job on the panel as "Requested by <user> from BIMS — confirm
  to start"; a local operator must start it. Rationale: motion should not begin without someone at the line (inference from common
  machine-safety practice; to be confirmed by the safety review).
- Remote stop is best-effort by nature (polling + internet): BIMS copy must say "Request sent — the line stops when it receives it.
  For an emergency use the red button at the line." Remote requests older than 30 s at receipt are still honoured for stop/pause and
  dropped for `request_job`.

### 5.6 Hardwired emergency stop

**Principle.** The e-stop removes energy from motion actuators through hardware alone. Software observes it; software never sits
in the stop path. This is the ISO 13850 notion of an emergency stop function (latching actuator, red on yellow, reset separate from
restart) and the IEC 60204-1 notion of stop categories. **A qualified person must review the circuit, choose categories and confirm
the required performance level before it is built.**

**Proposed circuit (for review; part numbers are examples, not choices):**

```
 E-stop #1 (line, operator side) ─┐  dual-channel NC contacts,
 E-stop #2 (far side / OT-2 end) ─┤  wired in series per channel
                                   ▼
                  Monitored safety relay (dual channel, manual monitored reset,
                  force-guided contacts; e.g. a Pilz PNOZ s / Phoenix PSR class device)
                   │ safety outputs                          │ aux (non-safety) contact
        ┌──────────┼───────────────┬───────────────┐        ▼
        ▼          ▼               ▼               ▼     LC/Pico input "ESTOP_OK" (+ second
   K1: arm      K2: solenoid    K3: mixer /      K4: OT-2 mains       input for relay-ready
   servo DC     12 V supply     station motor    contactor (decision  if the relay offers it)
   supply       (after PSU)     supply           D-ESTOP-1, below)
```

- Actuators: latching red mushroom on yellow background, twist-to-release, at each operator position; count and placement from the
  risk assessment (HA-P1).
- Reset: a blue momentary Reset button on the relay's monitored reset input. Reset re-enables power only; it never starts motion
  (ISO 13850 principle). Motion restarts only via §5.7.
- K-contactors switch the **DC side after each supply** where practical (faster, avoids PSU inrush on reset) — HA-P2 confirms each
  supply's topology.
- LC, Pis, network switch, scanner, cameras and the station Pico logic supply are **not** cut, so the system keeps logging and can
  report. They are on the UPS (README §1).

**Per energy source — what is honestly possible:**

| Source | E-stop action | Consequence / honesty notes |
|---|---|---|
| Solenoids (chute trapdoors, BCM 17/27) | Cat 0: cut the 12 V coil supply (K2). | Coils de-energise. **Must confirm** de-energised = trapdoor closed / stack held (HA-P3). If de-energised drops carts, cutting power is itself a hazard to product (not people) and the review decides. |
| Arm servos (Feetech bus) | Cat 0 cuts servo supply (K1) → arm sags under gravity (app.py:712). Alternative Cat 1: safety relay with a time-delayed output (e.g. 0.5 s) while software issues `pause`/hold first, then power off. | Sag could strike the stage/cart or a hand below it. Choice between Cat 0 and Cat 1 is **D-ESTOP-2** for the safety review. Mechanical rest/stop for the arm is a possible mitigation (HA-P6). On power restore, servos must not move: HA-P7 confirms Feetech torque state at power-up. |
| Bead mixer / station motors | Cat 0 cut (K3). | Beads begin to settle once the mixer stops; LINE-08's interlock then treats the reagent as "needs re-mix" (LINE-12 hazard H5). |
| OT-2 gantry and pipette | **Decision D-ESTOP-1.** Option A: contactor K4 on OT-2 mains → Cat 0. Option B: OT-2 not on the e-stop circuit; LC sends `POST /runs/{id}/actions stop` and `/motors/disengage` when it sees `ESTOP_OK` drop (software, best-effort, not an e-stop). Option C (Cat 1): time-delayed K4 — LC sends the API stop immediately, power drops after the delay. | Known facts: OT-2 has no e-stop input (inference; HA-P4/HA-P5), its own controls are its power switch and software. Option A is the only way the OT-2 is inside a hardwired stop. Cutting mains also powers off the OT-2's internal computer: the run is lost, the robot reboots (~2–3 min, HA-P10), the gantry is unhomed and a tip may stay on the pipette; filesystem risk from repeated hard power loss is unknown (HA-P11). The OT-2 is enclosed with a door; its moving mass and force are low compared with the arm (inference). The review weighs these. **Recommendation for review:** Option C if the delay is acceptable, else A; never B alone. |

**State reporting.** The `ESTOP_OK` aux input is read by an `EStopDriver` (`line-controller/drivers/estop.py`) through either the
station Pico (preferred: reports edges with its own timestamp over its link, LINE-08) or LC GPIO (fallback). The driver:

- Debounces 20 ms, emits `estop.engaged` on loss of `ESTOP_OK`, `estop.released` when the relay reports power-enabled again (after a
  physical reset), with payload `{ source: 'pico'|'gpio', inputs: {...}, durationMs }`.
- Treats loss of the Pico link as **unknown**, not OK: the sequencer refuses to start or resume while e-stop state is unknown.
- On `estop.engaged`, the sequencer immediately calls every driver's `stop(hard=True)` (belt and braces: cuts solenoid GPIO, arm
  `/e-stop`, OT-2 API stop), marks the cart in progress `cart.fill_interrupted` with `payload.cause: 'estop'`, and enters state
  `estop`. These software actions are redundant to the hardware path and their failure changes nothing about it.

### 5.7 Recovery after an e-stop

1. Operator releases every pressed mushroom (twist) and presses the relay's Reset → `estop.released`.
2. Panel shows a recovery checklist (operator must be signed in, `operate`):
   - inspect the cart in progress (disposition happens in BIMS: it is reported `fill_interrupted`, never filled);
   - arm: verify pose / re-home via the arm driver's verb (LINE-07);
   - OT-2: if powered off (Option A/C), wait for reboot, then home; tip check (LINE-06);
   - stations: mixer re-stir per LINE-08 before any bead aspirate.
3. Operator confirms → event `estop.reset` with the checklist answers in `payload`. Only now can `resume` or `start_job` be issued.
4. If the job's lease expired during the stop, the job ends `stopped`; a new job is needed.

### 5.8 Maintenance mode and BIMS setup tools

- `enter_maintenance` is accepted only from `idle`, `stopped` or `paused`-with-no-cart-in-progress. The LC releases its device
  ownership (drivers stop polling for motion; read-only status continues), emits `line.maintenance_entered`, and reports
  `state: 'maintenance'` on lease renew/status.
- BIMS setup tools that move hardware (jog, teach play, calibrate moves, OT-2 maintenance runs — full list in LINE-10 §5.5) use
  `assertLineIdle()` from `src/lib/server/line/lease-guard.ts` (LINE-10). They are allowed when the LC reports `idle`, `stopped`
  or `maintenance`, or when no lease exists. They are refused while `running`, `pausing`, `paused`, `stopping`, `estop`.
- `leave_maintenance` → LC re-reads device identity and state; any device that moved while in maintenance must pass its
  pre-start check before the next job (e.g. arm verify home).
- Edits to definitions in BIMS (poses, calibrations) never affect a running job; they apply at the next job package (README §3.4).

### 5.9 Physical buttons

- Three illuminated momentary pushbuttons in an enclosure at the operator position: **Start/Resume** (green), **Pause** (yellow),
  **Stop** (black or white; red is reserved for the e-stop actuators to avoid confusion — IEC 60204-1 §10.2 colour guidance, to be
  confirmed by the review). Lamps: green steady = running, green flashing = ready to resume; yellow flashing = pausing, steady =
  paused; white/black lamp flashing = stopped with reason pending.
- Wired to station Pico inputs (preferred; LINE-08 provides `button.pressed {button, pressedAt}` events and lamp outputs) or LC GPIO.
- They are **not** safety devices: they map to `pause_after_cart`, `resume`, `stop_now` (§5.3).
- A long press (≥ 2 s) on Stop while `stopped` opens the reason prompt on the panel. Start pressed with nobody signed in flashes the
  panel "Sign in to resume" and is rejected (`panel.command_rejected`).

### 5.10 Events emitted (for the LINE-03 catalog)

`operator.signed_in`, `operator.signed_out`, `operator.signin_failed` (username only, no secret), `operator.signin_lockout`,
`line.command_accepted`, `line.command_rejected`, `line.pause_requested`, `line.paused`, `line.resumed`, `line.stop_requested`
(payload: `reason`, `note`, `source: panel|button|remote`), `line.stopped`, `line.maintenance_entered`, `line.maintenance_left`,
`button.pressed`, `estop.engaged`, `estop.released`, `estop.reset`, `estop.state_unknown`, `alert.raised`, `alert.acknowledged`,
`cart.fill_interrupted` (shared with LINE-04). Payload schemas: §12 C1.

## 6. Existing files touched

LINE-09 itself touches **no existing files** in the BIMS app or the arm/OT-2 services. All BIMS-side work is new files. (The panel's
dependence on BIMS idle gating is implemented in LINE-10, which lists its own edits.)

One optional, later edit (listed for REASSEMBLY, not required for the LC panel to work):

- `services/robot-arm/src/server/app.py:705-713` — after the hardwired circuit exists, the `/e-stop` route's response should state
  that it is a software stop (`"kind": "software"`) so no UI calls it an e-stop. One line, behind no flag (wording only). Owner: LINE-07.

## 7. New files

LC (Python, `line-controller/`):

- `line-controller/panel/__init__.py`, `panel/app.py` (APIRouter for pages + `/panel/api/*`), `panel/auth.py` (roster load, scrypt
  verify, lockout, sessions), `panel/csrf.py`, `panel/state.py` (view model from the sequencer), `panel/templates/{base,status,job,scans,alerts,conflicts,maintenance,signin}.html`,
  `panel/static/panel.js`, `panel/static/panel.css` (vendored, no CDN).
- `line-controller/drivers/estop.py` (EStopDriver), `line-controller/drivers/buttons.py` (ButtonPanelDriver; lamps).
- `line-controller/drivers/fake/estop.py`, `drivers/fake/buttons.py` (scriptable presses/e-stop edges for the simulator).
- `line-controller/tests/panel/test_auth.py`, `test_commands.py`, `test_pages.py`; `tests/drivers/test_estop.py`;
  `tests/sim/test_estop_scenarios.py`.

BIMS (TypeScript):

- `src/lib/server/line/models/line-operator-credential.ts` — model + indexes; add one export line to `src/lib/server/line/models/index.ts` (LINE-01's new file).
- `src/lib/server/line/operator-roster.ts` — `buildRoster(lineId): Promise<Roster>`; `hashLinePin(pin)`, `hashBadge(uid)` (scrypt).
- `src/lib/server/line/operator-roster.test.ts`.
- `src/routes/line/operators/+page.server.ts`, `+page.svelte` — set own PIN (re-auth with BIMS password), admin badge enrolment and
  revocation (`line:admin`).

Docs/hardware:

- `docs/line/estop/ESTOP-CIRCUIT-DRAFT.md` — circuit, BOM candidates, stop-category decisions D-ESTOP-1/2, review sign-off block
  (created when the safety reviewer is named; placeholder until then).

## 8. Feature flag behaviour

- BIMS: `/line/operators` and roster building return 404/empty when `LINE_CONTROLLER_ENABLED` is false. Credentials can be set up in
  advance once the flag is on in a preview environment.
- LC: the panel exists only where the LC runs; the LC only drives loops with `ArmWaxFillRun.driver = 'line-controller'`. With the
  flag off nothing in BIMS changes.
- The hardwired e-stop is independent of every flag: once wired it works for today's browser/arm-pi drivers too. That is intended —
  it is a hardware safety improvement for the current line as well. (Its aux contact is simply unread until the LC runs.)

## 9. Test plan

**pytest (build now):**

- Auth: correct PIN/badge signs in; wrong PIN increments counters; lockout thresholds; expired roster refuses new sign-in but keeps
  sessions; revoked user (absent from new roster) is signed out at refresh; scrypt string format interoperates with a fixture produced
  by Node `crypto.scrypt` (fixture committed in `line-controller/tests/fixtures/scrypt_vectors.json`, generated by the BIMS test).
- Commands: each row of §5.3 from each source; Stop/Pause without sign-in accepted, Resume without sign-in rejected; remote resume
  rejected; remote `request_job` requires local confirm; duplicate `cmdId` ignored; stop reason captured.
- CSRF: POST without token → 403. Session idle/absolute expiry.
- E-stop driver: edge debouncing; Pico link loss → `estop.state_unknown` and start/resume refused; `estop.engaged` mid-fill → cart
  `fill_interrupted`, every fake driver got `stop(hard=True)`.
- Simulator (LINE-05 suite, with fake estop/buttons): pause-after-cart at every step of a cycle ends with the cart placed and no new
  grab; stop-now at every step never produces `cart.filled` for an unfinished cart; e-stop at every step; recovery checklist required
  before resume.

**vitest (build now):** roster builder includes only active users with the permission and an unrevoked credential; never includes any
`passwordHash`; PIN set requires re-auth; audit row written; `line:admin` required for badge enrolment.

**Bench (needs HW; LINE-13 experiments to create):**

- E1: each e-stop actuator in each line state → measured time to power loss on K1–K4 outputs (meter/scope); motion stops; no
  restart on release; no restart on Reset; LC logs engaged/released/reset with correct order.
- E2: cut LC power / unplug the Pico / kill the LC process during motion → e-stop still removes power when pressed.
- E3: solenoid de-energised state (HA-P3); arm sag path and clearance with Cat 0 vs Cat 1 (HA-P6); servo power-up torque (HA-P7).
- E4: OT-2 power-cut recovery ×10 (HA-P10/P11): boot time, robot-server health, run list intact, filesystem errors in journal.
- E5: physical buttons → command latency (target < 300 ms button to `line.command_accepted`).

## 10. Hardware assumptions (proposals for HARDWARE-ASSUMPTIONS.md)

- **HA-P1** Number and placement of e-stop actuators (at least one at the operator position, one reachable from the far side of the
  arm/OT-2) — settled by the risk assessment.
- **HA-P2** Each motion supply (arm servo PSU, 12 V solenoid PSU, mixer supply) can be switched on its DC output by a contactor/safety
  relay output without damaging the PSU or the load, and its capacitance does not keep actuators moving after the cut for longer than
  the review allows.
- **HA-P3** With coil power removed, both chute trapdoor solenoids return to the state that holds the cart stack (spring return).
- **HA-P4** The OT-2 has no physical stop control other than its power switch; the front LED/button provides no pause or stop.
- **HA-P5** `GET /robot/control/estopStatus` on our OT-2s returns no e-stop (or 404) — i.e. the robot-server's e-stop support is
  Flex-only.
- **HA-P6** With servo power cut at any pose in the taught move sets, the arm's sag does not strike a person's likely hand position;
  if it can, a mechanical rest or Cat 1 stop is needed.
- **HA-P7** Feetech servos come up with torque disabled when supply returns and do not move until commanded.
- **HA-P8** Badge technology at the site (125 kHz prox vs 13.56 MHz) and whether a USB HID reader is acceptable at the panel.
- **HA-P9** The LC host supports full-disk encryption with unattended boot (TPM or equivalent) — otherwise roster hashes on disk are
  readable by anyone with the box.
- **HA-P10** OT-2 boot time after mains loss and whether robot-server comes back healthy without manual steps.
- **HA-P11** Repeated hard power loss does not corrupt the OT-2's filesystem (or the risk is acceptable with a recovery procedure).
- **HA-P12** The station Pico (LINE-08) has spare inputs for `ESTOP_OK` (+ relay-ready) and three buttons with lamps, isolated from
  the safety circuit (aux contact only).

## 11. Rollout & fallback

1. Build panel + fakes; run in simulator only.
2. Shadow: LC runs alongside a browser-driven loop, panel shows read-only state from shadow drivers; no commands.
3. Hardwired e-stop installed after safety review, **independent of the LC rollout** (benefits today's line too). Bench E1–E4 first.
4. One loop driven by the LC with panel controls; BIMS Run tab is the mirror (LINE-10).
5. Default.

Fallback at any step: set the loop driver back to `browser`/`arm-pi`; the panel goes read-only ("Line not driving"). The e-stop stays.
Rollback of the e-stop circuit itself is a hardware change under change control (LINE-12 §8), not a software toggle.

## 12. Proposed contract changes

- **C1 (event catalog, LINE-03):** add the event types in §5.10 with payloads:
  `line.stop_requested {reason, note?, source, cmdId}`, `estop.engaged {source, inputs, cartId?, step?}`,
  `estop.released {source, engagedForMs}`, `estop.reset {checklist: {cartInspected, armVerified, ot2Homed, mixerRestirred}}`,
  `button.pressed {button: 'start'|'pause'|'stop', longPress}`, `operator.signin_failed {username, reason: 'bad_pin'|'unknown_badge'|'locked'|'roster_expired'}`.
- **C2 (job package, README §3.4):** `roster` object shape in §5.2 including `validUntil`, `lineRoles`; hash format
  `scrypt$N=…,r=…,p=…$salt$hash`.
- **C3 (Line API v1, `POST /api/line/v1/jobs`):** `stage: true` for pre-staged jobs with a deferred-start lease (§5.4).
- **C4 (`GET /api/line/v1/commands`):** command kinds `pause_after_cart`, `stop_now {reason}`, `request_job {jobId}`, `refresh_roster`;
  each with `cmdId`, `requestedBy`, `requestedAt`. No `resume`/`start` kind.
- **C5 (`GET /api/line/v1/status` and lease renew body):** add `state` (§5.1 list incl. `estop`, `maintenance`), `estop: 'ok'|'engaged'|'unknown'`,
  `rosterVersion`.

## 13. Acceptance criteria

- [ ] Panel renders with the LAN cable to the internet unplugged; all assets local.
- [ ] Sign-in by badge and by username+PIN against a roster built by BIMS; no `passwordHash` ever present in a package (test asserts).
- [ ] All §5.3 commands pass the pytest matrix and the simulator scenarios; no simulated run yields `cart.filled` for an interrupted cart.
- [ ] Stop always records a reason (default + prompt).
- [ ] Remote stop/pause round-trip visible in BIMS as requested → accepted.
- [ ] E-stop circuit reviewed and signed off by the named qualified person; bench E1–E4 recorded with results; power removed with LC
      powered off.
- [ ] `estop.*` events appear in BIMS in order with correct times; resume impossible until `estop.reset`.
- [ ] BIMS setup tools refuse while the LC reports running/paused/estop, allow in maintenance (LINE-10 tests).

## 14. Open questions

1. D-ESTOP-1: OT-2 on the e-stop contactor (A), Cat 1 delayed (C), or software only (B, not recommended)? Owner: safety reviewer + Jacob.
2. D-ESTOP-2: arm Cat 0 (sag) vs Cat 1 (hold then cut)?
3. Who is the qualified person, and does the site need an external machine-safety assessment for a lab-scale line (vs. production)?
4. Should Pause also be allowed from BIMS for a specific station only (e.g. "pause OT-2 refills")? Not in v1.
5. Do we need two-person rules for anything at the panel (e.g. resuming after a `quality_concern` stop)? Proposed: no; the
   quality decision happens in BIMS on the interrupted cart.
6. PIN length and roster TTL: 6 digits / 72 h proposed; QA may want shorter.
7. Is a wall tablet acceptable in the cleanroom/lab environment (cleanability), or is a panel PC needed?
