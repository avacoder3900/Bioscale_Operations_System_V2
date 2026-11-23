# Contract decisions (reconciliation of the first PRD pass)

**Date:** 2026-11-23. **Status:** adopted for the branch, pending Jacob's review. Where a PRD disagrees with this file, **this file wins**
until the PRD is updated. Each PRD's own "Proposed contract changes" section is the source; ids below refer to those sections.

Precedence when building: this file → README §3 (shared contracts) → LINE-03 (API/job package/event catalog) → LINE-05 (driver
interface) → the device PRDs.

## 1. Event envelope (README §3.1) — adopted additions

| Field | Decision | From |
|---|---|---|
| `bootId` | **Add.** `monoMs` is only comparable within one boot; across boots order by `seq` | LINE-05 C-1, LINE-03 PCC-03-3 |
| `leaseEpoch` | **Add.** Events below the line's epoch floor become conflicts (quarantined, never applied) | LINE-03 PCC-03-1, LINE-10 C6 |
| `typeVersion` | **Add.** Per-type payload versioning | LINE-03 PCC-03-2 |
| `clockOffsetMs` | **Change to `number \| null`**; null = unknown | LINE-01 PCC-01-1, LINE-03 PCC-03-4 |
| `wallTrusted` | **Add, optional boolean** | LINE-05 C-1 |
| `swVersion` | Format `<component> <semver>+<sha7>`, with `-dev.<n>` / `.dirty` suffixes; device events may also carry `lcVersion` | LINE-11 C11 |

## 2. Line API v1 (README §3.2) — LINE-03 is authoritative

- `POST /events` response: `{ ackSeq, appliedSeq, stored, duplicates, quarantined[], conflicts[], halted }` (PCC-03-5).
  `ackSeq` = every seq ≤ it is durably stored and either applied or recorded as a conflict (LINE-05 C-3).
  A malformed event becomes conflict `invalid_event` and is acked past; it never fails the batch.
- `GET /status` and `POST /jobs` return the caller's `ackSeq`, so a controller with a fresh database starts above it (LINE-05 C-2).
- `POST /jobs` request adds `clientJobRef` (idempotency), `operatorAuth`, `shadow` (LINE-03 PCC-03-7; LINE-05 C-4: shadow returns a
  package with no lease and writes no cloud records) and `stage: true` for a pre-staged job with a deferred-start lease (LINE-10 C3).
- `GET /commands` kinds: `pause_after_cart`, `stop_now{reason}`, `request_job{jobId}`, `refresh_roster`, each with
  `cmdId/requestedBy/requestedAt`. **No remote `resume` or `start`**; those need a local confirm (LINE-09 C4).
- Status and lease renew carry `state` (incl. `estop`, `maintenance`), `estop: ok|engaged|unknown`, `rosterVersion` (LINE-09 C5),
  and renew carries `devices[{deviceId, component, version, identity}]`; renew may answer `{ok:false, reason:'blocked_version'}` (LINE-11 C12).
- New endpoints: `POST /devices/enroll` (unsigned, one-time code), `POST /devices/keys` (rotation), internal cron `GET /internal/drain`
  (LINE-02 PCC-02-1, LINE-03 PCC-03-6).
- Existing BIMS stop buttons (Run tab stop/halt, `api/robot-arm/stop`, OT-2 run actions) turn into `stop_now` / `pause_after_cart`
  commands when the line drives (LINE-10 C9).

## 3. Auth and identity — LINE-02 is authoritative

- `Authorization: LineSig v1 keyId,ts,nonce,sig` with Ed25519, body hash and an audience value in the signed string (PCC-02-2).
- Formats: deviceId `^[a-z0-9][a-z0-9-]{0,31}$`, unique per line, `lc` reserved; lineId `^line-[a-z0-9]+(?:-[a-z0-9]+)*$` (PCC-02-3).
- Arm sub-devices: one deviceId per owning process; the gates Pico is `stn-1`, owned by the arm service during LINE-07 stage 1
  (LINE-06/07/08 item 7, 8). LINE-02 to confirm.
- Permissions: `line:read`, `line:operate`, `line:admin` — **one shared edit** to the permission registry (LINE-02, LINE-10).

## 4. Leases and reservations

- **Lease record:** collection `line_leases` as defined in **LINE-03 §12** (`resources[{kind,id}]`, `resourceIds[]`, `epoch`, `state`
  `active|stale|released|expired|broken`, `lastReportedSeq`, …). LINE-10's guard reads it through the `LeaseRef` shape and queries
  `resourceIds`; LINE-10's draft fields `robotIds/armIds/stationIds` are replaced by `resourceIds`. LINE-10 C7's extra fields
  (`loopId`, `waxRunIds`, `reagentRunIds`, `unsyncedEvents`, `shadow`, `refusals`) are added to the LINE-03 schema.
- A lease is "held" while not released and (unexpired **or** unsynced events > 0). It never expires while a job is running.
- **Cart reservations:** separate collection `line_cart_reservations` keyed by cartridge id, exposed as `reservedBy {lineId, epoch}`;
  no new field on the Sacred `CartridgeRecord` (LINE-10 C8).

## 5. Job package (README §3.4) — LINE-03 is authoritative; add these blocks

- `packageVersion`, `leaseEpoch`, `sourceVersions`, `packageHash` (LINE-03 PCC-03-8).
- **Per-device blocks** (LINE-06/07/08 item 3): `devices.ot2` (protocol bundle, cloud-computed `rtpBase`, labware offsets, registered
  protocol ids, landmarks, tip cursor, `safeTravelZ`; Phase B hole map), `devices.arm` (pre-rendered move bodies, start/end targets,
  fires, step gains, normal gains, home, arrival tolerance, heat limits, expected routes and md5s), `devices.station.<role>`.
- **Cell block** `cell` (replaces LINE-05 C-5's `armWaxCell`): `stations`, `buffers`, `routes`, `interlockParams`, `interlocks.beadMix`.
- `expects: {lc, arm, ot2d, pico}` — the validated release set (LINE-11 C15).
- **Roster:** `{builtAt, validUntil, salt, kdf, operators[{_id, username, displayName, pinHash, badgeHash, lineRoles}]}` with
  **scrypt** hashes (`scrypt$N=…,r=…,p=…$salt$hash`) — stdlib on both Node and Python. **This overrides LINE-04's argon2id.**
  BIMS has no operator PINs today, so `pinHash` is null until LINE-09 adds enrolment (LINE-03 PCC-03-8, LINE-09 C2).

## 6. Driver interface (README §3.3) — LINE-05 is authoritative

- `command()` returns a handle and never raises for device outcomes; `cmd_id` is set by the caller, persisted, and drivers dedupe on it;
  new calls `refresh()`, `close()`, `reconcile(cmd_id)`, a once-per-job `prepare()`; drivers get an injected Clock, a command journal
  and a `read_only` flag; `state()` is cached and non-blocking (LINE-05 C-6; LINE-06 item 2).
- `DeviceState` carries `read_mono_ns`, `fingerprint`, clock offset + age; `DeviceEvent` carries `dev_seq`, `driver_boot_id` (C-7).
- `CommandHandle` carries **named milestones** (`filled`, `clear`, `at_scan`) so the sequencer can act before completion (LINE-06 item 2).
- **Verbs (final list):**
  - OT-2: `prepare_loop`, `scan_cart`, `fill_cart`, `skip_cart`, `park` (a wait verb), `end_loop`, `stop_run`, `home_gantry`,
    `reissue_instruction`, `resume_paused`, `resume_operator_pause`, `request_tip_swap`, `export_command_log`; `abort` is an
    operator-level verb that composes these.
  - Scanner (separate device): `read(run_id, cart)`.
  - Arm: `play(move_set|sequence)`, `play_chain`, `verify_arrival(which='end'|'start')`, `return_home`, `torque`, `stop(hard)`
    (soft stop leaves the arm holding).
  - Station: `pulse(gate, ms)`, `all_off`, `mixer_home`, `mixer_park`, `mixer_stir`, `mixer_stop`, `aspirate_window`,
    `release_window`, `lot_begin`, `lot_end`.
- Robot-side owner marker `/data/line-controller/owner.json`, honoured by the controller, daemon ≥ 1.8.0 and `ot2_link` (LINE-06 item 6).

## 7. Code locations (charter rule 2) — adopted additions

`scripts/line/` (line scripts and TS fixture generators for Python parity tests), `line-controller/protocols/` (controller protocol
variants), `line-controller/tools/bench/` (bench experiment code, excluded from production images), `line-controller/release/`
(release tooling), `docs/line/hw/`, `docs/line/experiments/`, `docs/line/test-vectors/`.
Install layout `/opt/line-controller/releases/<ver>/` with `current`/`previous` symlinks (LINE-11 C16). Release tags
`lab/<component>/v<semver>` (LINE-11 C14). New collections `lab_software_releases`, `line_device_versions` (LINE-11 C13).

## 8. Conflicts found between PRDs, and how they are resolved

| Conflict | Resolution |
|---|---|
| Lease storage (`line_leases` vs `lines.resources`) | `line_leases` per LINE-03 §12; `lines.resources` stays as the line's static resource list |
| PIN hash argon2id (LINE-04) vs scrypt (LINE-03, LINE-09) | scrypt (§5) |
| `armWaxCell` (LINE-05) vs `devices.*` (LINE-06/07/08) | both: `devices.*` per device, `cell` for line-level structure (§5) |
| **HA-25** assumes a stop at PARKED leaves the tip in the tube | **Likely false.** opentrons engine source (7.3.1 `protocol_engine.py:370-470`, per LINE-06) drops the tip and homes when a started run is stopped or fails: uncommanded gantry motion. LINE-04's HALTING sequence and IL-11 must treat stop as "OT-2 moves after stop" until E3/E6 say otherwise |
| Experiment numbering (LINE-13 vs register) | Register meanings win for E10–E13; LINE-13's extra experiments are E14–E18 |
| HA-D / HA-P / HA-00..03 proposal ids | Merged into the register as HA-28 onward (see `HARDWARE-ASSUMPTIONS.md` §Proposed) |

## 9. Behaviour changes that need a human decision before code relies on them

| # | Decision | Owner | PRD |
|---|---|---|---|
| B1 | Stop at AT_SCAN: send `skip` then `end` (today's stop waits for a PARKED that never comes) | Alejandro | LINE-04 Q2 |
| B2 | Chained withdraw+grab starting at `ARM FILLED i` becomes explicit rule IL-04b, bench-measured (HA-11) | Alejandro | LINE-04 |
| B3 | A cart backed after the job was leased is rejected as unknown; or BIMS pushes allow-list updates/revokes | Jacob | LINE-04 Q3, LINE-03 |
| B4 | Ship LINE-01's always-on fixes F1–F4 unflagged on master (recommended) | Jacob | LINE-01 |
| B5 | Accept the stage protocol's hard-coded cartridge pitch as a frozen, hashed artefact for Phase A (exception to charter rule 7) | Jacob | LINE-06 Q1 |
| B6 | May the controller re-upload a stale protocol bundle itself? | Jacob | LINE-06 Q2 |
| B7 | Controller on the arm Pi or its own box (decided by E13) | Jacob | LINE-06 Q4 |
| B8 | E-stop and the OT-2: mains contactor vs software stop vs delayed (Category 1) cut; arm sag on a Category 0 cut | Qualified safety reviewer | LINE-09 D-ESTOP-1/2 |
| B9 | All station electrical design items tagged [ELEC REVIEW] | Hardware owner | LINE-08 Q1–Q7 |
| B10 | `line:admin` as its own gate permission vs `admin:full` only | Jacob | LINE-02, LINE-10 |
| B11 | Do Vercel preview deployments share the production database? (sets how strict the audience check must be) | Jacob | LINE-02 |
| B12 | Are sub-daily Vercel crons available, and are Atlas transactions from Vercel acceptable? | Jacob | LINE-01, LINE-03 |
| B13 | Is `/servos/hold` installed on arm-pi today? | Gio / Alejandro | LINE-07 Q1 |

## 10. Bugs in today's production code found while writing the PRDs (fix on master, separate branches)

1. Reagent `deckNumber` written after `finalizedAt`, blocked by Sacred middleware, error swallowed — 0 of 11 runs since Nov 10
   (`src/lib/server/opentrons/run-lifecycle-records.ts:301,344`).
2. `advanceCartsToWaxFilled` records wax consumption for every cart passed, not only those advanced; repeat calls double-debit
   PT-CT-105 (`run-lifecycle-records.ts:235-249`).
3. `finalizeReagentRun` read-then-write race: two triggers can both finalize and both debit tubes and top-seal sheets.
4. `consumeCarts` lost-update race on bucket quantity (`bucket-service.ts:1263-1265`); a replay throws instead of being a no-op.
5. `attachCart` sets `wax_filling` with no `status: 'backing'` precondition (`arm-wax-fill.ts:2866`).
6. Wax "Deck Removed" marks carts `wax_filled` after a failed/stopped run (reagent has a guard).
7. Opening a maintenance run from BIMS (`clearStaleProtocolRun`, `src/lib/opentrons/ot2-protocol.ts` ~466-483) stops a paused
   protocol run — including a paused fill.
