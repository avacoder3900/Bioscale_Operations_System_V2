# LINE-00 — Line Controller Architecture Reference

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Program charter:** [`docs/line/README.md`](../README.md) (read it first; this document never overrides it)
**Depends on:** —
**Depended on by:** every LINE-nn PRD

---

## 1. Summary

This is the architecture reference for the line controller program. It fixes the vocabulary, the three-layer split, what
each layer owns, what moves off Vercel and out of the browser, the decisions already taken (with their reasons), what is
explicitly out of scope, and the questions still open. It contains no code. Every other LINE PRD cites the terms and
decisions here instead of restating them.

## 2. Goals

1. One shared picture of the system that a coding agent can read in ten minutes and then work on any LINE PRD.
2. A glossary with exact meanings, so "job", "lease", "event", "ackSeq", "conflict" and so on mean the same thing in the
   TypeScript, the Python, the database and the operator pages.
3. A decisions log that records *why*, so later work does not re-open settled questions without new evidence.
4. A clear list of what moves out of Vercel and the browser, and what stays.
5. Non-goals and open questions written down, so scope does not creep silently.

## 3. Non-goals

- Specifying any endpoint, schema or algorithm in detail (LINE-01..05 do that).
- Choosing controller hardware (open question OQ-1).
- Replacing BIMS as the system of record. BIMS stays the master copy of every definition and every quality record.
- Faster cycle time as a goal. The 2026-11-23 review measured ~6–8 s/cart saved of a ~140–229 s cycle; speed is a side
  effect, not a requirement (charter §1).
- Changing today's browser-driven or arm-Pi-driven loops. They remain the default and the fallback.

## 4. Background

### 4.1 How the arm wax line runs today (master `c605aa7b`, worktree copy)

- One OT-2 protocol run serves a whole loop of up to 24 carts (ARM-WAX-LOOP-B, `docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md`).
  `startLoop` enforces the 1–24 limit (`src/lib/server/arm-wax-fill.ts:1793`).
- All loop logic lives in `src/lib/server/arm-wax-fill.ts` (3,559 lines), running on Vercel. Each cart is a fixed chain
  of server steps: `cycleGrab` (`:2495`) → `cycleGrabDone` (`:2510`) → `cycleScanStart` (`:2523`) → `cycleScanRead`
  (`:2571`) → `cycleDecide` (`:2693`) → `cycleFillWait` (`:2732`) → `cycleWithdraw` (`:2975`) → `cycleWithdrawDone`
  (`:3046`), with a fail route `cycleFailPrepare`/`cycleFail`/`cycleFailDone` (`:2761`–`:2833`) and `loopFinish` (`:3093`).
- Who calls those steps is `ArmWaxFillRun.driver` (`src/lib/server/db/models/arm-wax-fill-run.ts:122`): `'browser'`
  (the Run tab's form actions) or `'arm-pi'` (the Pi's `services/robot-arm/src/server/loop_driver.py`, which calls
  `POST /api/robot-arm/wax-fill/drive` → `runDriveStep` in `src/lib/server/arm-loop-drive.ts:94`). Either way every step
  is an HTTPS round trip to Vercel, and the drive steps reach the OT-2 by calling *back* into the Pi
  (`robotArmFetchRaw`, `src/lib/server/robot-arm-client.ts:428`) through a Cloudflare quick tunnel or Tailscale Funnel
  (`src/routes/api/robot-arm/tunnel/+server.ts`), and from the Pi over the USB cable (`services/robot-arm/src/server/ot2_link.py`).
- The OT-2 protocol is steered by an instruction record (`writeInstruction`, `arm-wax-fill.ts:2123`) and pause-message
  strings (`ARM PARKED <i>`, `ARM FILLED <i>`, `ARM CLEAR <i>`) parsed in TypeScript (`readRunPause`, `:2178`;
  `awaitPause`, `:2344`) and in Python.
- The building uplink is Starlink (hard NAT). The 2026-11-23 review found drive-step network time ~0.45–0.5 s median, and two
  lost answers that stalled loops for 86–130 s (charter §6). `DRIVE_WAIT_BUDGET_MS` was cut to 25 s
  (`arm-loop-drive.ts:87`) as a mitigation.
- Quality records are written directly by those steps: cart status (`attachCart`, `arm-wax-fill.ts:2835`), bucket
  consumption (`consumeCarts`, `src/lib/server/services/bucket-service.ts:1250`), wax consumption and `wax_filled`
  (`advanceCartsToWaxFilled`, `src/lib/server/opentrons/run-lifecycle-records.ts:201`), audit rows (`audit`,
  `arm-wax-fill.ts:222`). They assume they run *now*, *once*, on the server's clock (LINE-01 covers this).

### 4.2 Loop outcomes Nov 3–19 (charter §6)

63 loops: 11 completed, 25 failed, 27 stopped. Causes: 20 operator stops with no recorded fault, 7 NO TIP DETECTED,
6 cart-status checks, 6 protocol deploy errors, 4 OT-2 errors, 3 cloud/network, 2–3 pause/instruction mechanism. Only
the 3 cloud/network failures and part of the pause mechanism are directly fixed by moving the sequencer local; the rest
are fixed by the *other* things this program brings (recorded stop reasons, one interlock implementation, versioned
deploys, validated drivers).

## 5. Design

### 5.1 The three layers

```
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │ Layer 3 — CLOUD: BIMS (Vercel + MongoDB Atlas)                                │
 │  master definitions · quality records · dashboards · editing studios         │
 │  Line API v1 (/api/line/v1/*) · applier · leases · device registry           │
 └───────────────▲───────────────────────────────────────┬──────────────────────┘
                 │ events up (batched, signed, at-least-  │ jobs down (frozen job package),
                 │ once, applied exactly-once by eventId) │ commands (polled), lease renewals
                 │            ── outbound HTTPS only from the lab ──              │
 ┌───────────────┴───────────────────────────────────────▼──────────────────────┐
 │ Layer 2 — LINE CONTROLLER (LC): one per line, on the lab LAN, on a UPS        │
 │  sequencer (carts as tokens) · interlocks (written once) · SQLite event log  │
 │  uploader · lease keeper · local operator page · e-stop input                │
 └───────▲──────────────────▲──────────────────▲──────────────────▲─────────────┘
         │ driver           │ driver           │ driver           │ driver
 ┌───────┴──────┐  ┌────────┴──────┐  ┌────────┴──────┐  ┌────────┴──────┐
 │ arm Pi       │  │ OT-2          │  │ station Pico  │  │ scanner / tip │
 │ (servos,     │  │ (pausing      │  │ (solenoids,   │  │ calibrator    │
 │  cameras)    │  │  protocol)    │  │  mixer)       │  │               │
 └──────────────┘  └───────────────┘  └───────────────┘  └───────────────┘
   Layer 1 — DEVICES: each behind the same driver interface (charter §3.3)
```

### 5.2 Responsibilities

| Concern | Cloud (BIMS) | Line controller | Device / driver |
|---|---|---|---|
| Definitions (settings, calibration, animations, protocols, lots, operators) | **Owns** (master copy, editing studios) | Holds a **frozen copy** for one job (job package) | Holds what its driver pushes to it |
| Cart state (`cartridge_records.status`) | **Owns** (applied from events) | Tracks carts as tokens *for the current job only*; never the master | — |
| Sequencing a fill (grab → scan → decide → fill → withdraw) | — (no step of a fill crosses the internet) | **Owns** | Executes verbs |
| Interlocks (gantry homed before arm moves, arm parked before OT-2 resumes, solenoid max on-time …) | Supplies parameters in the job package | **Owns** the logic, written once | Hardware-level backstops (e.g. Pico max on-time, LINE-08) |
| Quality records (audit, inventory, wax_filled, run records) | **Owns**; written by the applier from events using existing writers (LINE-01/03) | Records events durably in SQLite first | Reports command start/end/fault as events |
| Time | Stores event time (`at`) and receipt time separately | Stamps `lineTime` + `monoMs`, measures `clockOffsetMs` | Reports its own timestamps where it has them |
| Identity | Device registry, keys, scopes, revocation (LINE-02) | Holds its private key; asserts `deviceId` of its devices | Reports identity + version |
| Operator auth on the floor | Supplies roster (hashes only) | Verifies badge/PIN offline | — |
| Remote control | Queues commands (pause, stop, start next job) | Polls and obeys within interlocks | — |

### 5.3 What moves out of Vercel and the browser

Moves to the line controller:

- The per-cart step chain now in `arm-wax-fill.ts` (`cycle*`, `awaitPause`, `assertArmMayMove`, `assertArrived`,
  `assertReadyToReplay`, the gantry-homed freshness rule `GANTRY_HOME_FRESH_S = 120` at `:2029`), and the Pi's
  `loop_driver.py` loop. The *rules* move; the TypeScript stays for the browser/arm-pi drivers until cut-over.
- Pause-string parsing of the OT-2 protocol (moves into the OT-2 driver, LINE-06).
- Play-end detection (today in `loop_driver.py` at 0.1 s and the browser at 0.5 s; moves into the arm driver, LINE-07).
- Instruction writing to the OT-2 (`writeInstruction`) and the cable link calls (`ot2_link.py`) — driver internals.
- The OT-2 run creation for a line job (today `startRunQueue` on the server, `run-lifecycle-records.ts:1257`): the
  OT-2 driver creates the run on the LAN with run-time parameters frozen in the job package.
- STOP/HALT for a line job (today `stopLoop`/`haltLoop`, `arm-wax-fill.ts:3152`/`:3379`): local first, e-stop never
  depends on the network (LINE-09).

Stays in the cloud:

- Every definition and its editing studio (Setup, Stage Calibration, Animate, protocol library, bucket board).
- Every quality record and its writer (applied from events; LINE-01 makes the writers safe to apply late and twice).
- Allocation of anything that is numbered by server order or by day (WaxFillingRun ids, ArmWaxFillRun ids,
  `FillLot` numbers `FL-YYYYMMDD-NNN` from `src/lib/server/db/models/fill-lot.ts:47-51`, which count a day's lots by
  `countDocuments` at `:72`): these are allocated **online at job start** (`POST /api/line/v1/jobs`) and frozen into the
  job package. A job cannot start offline (see OQ-2).
- Dashboards, mirror pages and conflict resolution (LINE-10).

Leaves the browser entirely for line jobs: the browser becomes a viewer of BIMS records and of the LC's mirror status.
The local operator page (LINE-09) is served by the LC on the LAN, not by Vercel.

### 5.4 Data flow of one job (arm wax cell)

1. Operator presses Start on the LC's local page (or in BIMS, which queues a `start_next_job` command).
2. LC calls `POST /api/line/v1/jobs`. BIMS validates readiness (same checks as `readiness()`, `arm-wax-fill.ts:1362`),
   allocates `ArmWaxFillRun` (driver `'line-controller'`) and `WaxFillingRun` (this takes the partial-unique robot lock
   `robot_active_unique`, `src/lib/server/db/models/wax-filling-run.ts:111-114`), creates the lease, and returns the job
   package with `packageHash`.
3. LC runs the job entirely locally. Every state change is an event appended to SQLite (`seq` strictly increasing per
   `lineId`) *before* it is acted on externally where that matters (LINE-04 defines write-ahead rules).
4. The uploader sends batches to `POST /api/line/v1/events`; BIMS stores them, applies them in `seq` order with the
   LINE-01 writers, returns `ackSeq` and any `conflicts[]`.
5. `POST /api/line/v1/lease/renew` every N seconds keeps the lease. A lease is never allowed to expire while the LC
   reports events beyond `ackSeq`.
6. Job ends with a `job.ended` event; once BIMS has applied it and `ackSeq` covers it, the lease is released.

If the internet drops at step 3–6, the job continues; events queue in SQLite; the lease holds (no expiry while unsynced);
BIMS pages show "line offline since …, N events pending" from the last heartbeat.

### 5.5 Glossary

| Term | Meaning |
|---|---|
| **Line** | One physical production line with one line controller, identified by `lineId` (e.g. `line-arm-wax-1`). A line has one or more cells. Registered in BIMS (`lines`, LINE-02). |
| **Cell** | A group of stations that run one process together and share one sequencer state machine, e.g. the *arm wax cell* = arm + one OT-2 stage + scanner + tip calibrator. The first and only cell in scope is `arm-wax`. |
| **Station** | One position where a cart is worked on (the OT-2 stage, a scan position, a solenoid trapdoor). A station is served by one or more devices. |
| **Buffer** | A place where carts wait between stations with a known capacity (input tray/chute, output conveyor). The sequencer models buffers explicitly so a full buffer blocks upstream instead of being guessed. |
| **Job** | One unit of work the LC runs under one lease, e.g. one arm wax loop of N carts. `jobId` is a nanoid issued by BIMS. A job maps 1:1 to today's `ArmWaxFillRun` (loop) and its `WaxFillingRun`. |
| **Job package** | The frozen JSON snapshot of every definition the job needs (settings, calibration, protocol bundle + RTP values, animations with keyframes and poses, cart allow-list, bucket memberships, lots, tip cursor, operator roster as hashes, interlock parameters), plus `packageHash`. Edits in BIMS during a leased job apply to the next job. Schema in LINE-03. |
| **Lease** | BIMS's record that a line holds the right to run a job and the resources it needs (OT-2, arm). Has an `epoch`, `expiresAt`, and is renewed by heartbeat. It never expires while the LC has unsynced events; an admin may *break* it, which bumps the epoch and quarantines late events from the old epoch. |
| **Event** | An immutable fact the LC recorded, in the envelope of charter §3.1 (`eventId`, `lineId`, `deviceId`, `jobId`, `seq`, `type`, `lineTime`, `monoMs`, `clockOffsetMs`, `swVersion`, `operator`, `payload`). The only way the line changes BIMS records. Catalog in LINE-03. |
| **seq** | Per-`lineId` strictly increasing integer assigned by the LC when the event is written to SQLite. Never reused, never reset (survives LC restarts and SQLite restores; LINE-04). |
| **ackSeq** | The highest `seq` S for a line such that BIMS has durably *stored* every event with `seq ≤ S`. The LC may compact its log up to `ackSeq`. Storing ≠ applying cleanly: an event that produced a conflict is still acked. |
| **appliedSeq** | The highest contiguous `seq` the applier has *processed* (applied or turned into a conflict). `appliedSeq ≤ ackSeq`. (Proposed in LINE-03.) |
| **Conflict** | A recorded case where an event could not be applied as-is because the BIMS record was not in the state the event expected (e.g. the cart is no longer `backing`), or the event is invalid, quarantined, or from an unknown device. Stored in `sync_conflicts` (LINE-01) for a human to resolve; never silently dropped, never silently forced. |
| **Applier** | The BIMS server code that turns stored events into BIMS records by calling the existing writers with an `ApplyContext` (`sourceEventId`, `at`, `lineId`, …). LINE-03. |
| **Driver** | The LC-side adapter for one device, implementing the interface in charter §3.3 (`identity`, `state`, `command`, `events`, `stop`). Every driver ships with a fake (LINE-05). |
| **Verb** | A device command at the level the sequencer needs (`prepare_loop`, `scan_cart`, `fill_cart`, `park`, `end_loop`; `play(move_set)`, `verify_arrival`; `pulse(gate, ms)`, `mixer_park`, `mixer_stir`). How a driver carries out a verb is its own business. |
| **Interlock** | A rule that must hold before a verb may run (e.g. "the arm may move only while the OT-2 gantry was reported home within 120 s", `GANTRY_HOME_FRESH_S`, `arm-wax-fill.ts:2029`; "the OT-2 may resume only when the arm reports parked"). Written once in the LC (LINE-04); parameters come from the job package; hardware backstops where possible. |
| **Device** | A physical thing on the line with its own identity (arm Pi, OT-2, station Pico, scanner, tip calibrator) or the LC itself (`deviceId` `"lc"`). Registered in `line_devices` (LINE-02). |
| **Quarantine** | State of an event that BIMS stored but will not apply without a human decision (lease epoch stale, unknown device, line mismatch). Shows on the conflict page. |
| **Mirror** | BIMS's read-only view of what the LC reports (heartbeat, current job, step, pending events), LINE-10. |

### 5.6 Decisions log

Each entry: decision, date, why, what would reopen it.

**D-01 — A line controller runs the sequence, not Vercel step logic.** (2026-11-23)
Why: runs through internet outages (Starlink, hard NAT); removes the two-hop BIMS→tunnel→Pi→cable round trip per step
(two lost answers stalled loops 86–130 s); one auditable place for interlocks (ISO 13485 §4.1.6/§7.5.6 software
validation, §7.5.8/§7.5.9 traceability, §4.2.5 records). Not chosen for speed (≈6–8 s/cart of 140–229 s).
Rejected alternative: harden the Vercel step chain (shorter budgets, retries). It keeps the internet in every step and
the pairwise handshakes. Reopen if: the lab gets a reliable wired uplink *and* a second cell never materializes.

**D-02 — The OT-2 driver wraps today's pausing protocol first; OT-2 HTTP API commands only if LINE-13 justifies it.** (2026-11-23)
Why: the pausing stage protocol (`protocols/Wax_Filling_GEN7_ArmStage.py`, referenced in
`src/lib/server/db/models/arm-wax-fill-settings.ts`) is the validated, in-use path; replacing it with per-command
HTTP control is a protocol rewrite plus a re-validation. Wrapping keeps the protocol and moves only who reads the pause
markers. Reopen if: LINE-13 measures that the pause/resume handshake (9–10 s/cart on the cable link, charter §6) is the
dominant cost *and* direct commands are reliable on the robot's firmware.

**D-03 — SQLite on the controller, not a local MongoDB.** (2026-11-23)
Why: the LC's local store is an append-only event log plus a small job state; SQLite (stdlib `sqlite3`, WAL mode) is a
single file, needs no daemon, survives power loss with `synchronous=FULL`, and is trivially backed up. A local MongoDB
would invite "sync two databases" designs, which is exactly the coupling we are removing: BIMS's records are built only
from events. Reopen if: the LC must serve multi-line queries locally (not planned).

**D-04 — Outbound-only connectivity from the lab.** (2026-11-23)
Why: Starlink hard NAT; today's inbound paths (Cloudflare quick tunnel `src/routes/api/robot-arm/tunnel/+server.ts`,
Tailscale Funnel) are the fragile part and carry a shared key to a URL that changes on restart. With jobs down /
events up / commands polled every 1–2 s, nothing in the cloud ever needs to reach into the lab. Reopen if: a command
needs < 1 s cloud→lab latency (none identified; e-stop is local by design).

**D-05 — One cell first; generalize when a second station type has a date.** (2026-11-23)
Why: the only cell with real logs is the arm wax cell. Designing a general multi-cell scheduler without a second real
cell produces abstractions fitted to guesses. The contracts (event envelope, driver interface, job package) are
generic; the sequencer and the event catalog are arm-wax-specific until a second cell is dated. Reopen when: a second
cell (e.g. reagent fill, welded-acrylic cartridge station) has a planned start date.

**D-06 — Build on a branch, reassemble deliberately.** (2026-11-23)
Why: production runs daily on master. New code goes in new directories (charter §2.2); edits to existing files are
small, flagged, and listed in each PRD's "Existing files touched" and in `docs/line/REASSEMBLY.md`. Exception: LINE-01
is backward compatible and may merge to master early, because it makes today's writers safer for today's paths too.
Reopen if: rebase cost becomes higher than trunk-based development behind the flag.

**D-07 — Events are applied with the existing BIMS writers, not a parallel set.** (2026-11-23)
Why: there must be one implementation of "a cart becomes `wax_filled`" for both today's paths and the line. LINE-01
adds an optional `ApplyContext` to those writers rather than copying them into `src/lib/server/line/`.

**D-08 — No multi-document transactions as a general mechanism; idempotent effects instead.** (2026-11-23)
Why: the codebase uses none today (no `startSession`/`withTransaction` in `src/`), and every applied effect can be made
idempotent individually (natural-key ids, conditional updates, membership preconditions). The single exception is the
inventory counter + its ledger row, where LINE-01 uses one narrowly-scoped transaction (see LINE-01 §6.3). Reopen if:
Atlas transaction latency on Vercel proves unacceptable (then LINE-01's fallback ordering applies).

**D-09 — Per-device asymmetric identity for line traffic; shared keys never accepted on `/api/line/v1/*`.** (2026-11-23)
Why: PERM-05 fleet keys (`src/lib/server/fleet-keys.ts`) still accept the shared `AGENT_API_KEY` during rollout; a new
surface can be strict from day one. Ed25519 request signing chosen in LINE-02.

### 5.7 Security model in one paragraph

Line traffic is machine traffic: it is authenticated by a per-device Ed25519 signature (LINE-02) presented in the
`Authorization` header, so `hasApiKeyMaterial` (`src/lib/server/route-policy.ts:64-73`) classifies it as machine
surface without route-policy changes. Devices never hold user permissions (PERM-05, `src/lib/server/machine-actor.ts`).
Every applied record is attributed to the operator named in the event, falling back to the job's starting operator,
never to a device alone. Humans resolve conflicts and break leases in BIMS with a real session and a gate permission.

### 5.8 Feature flag model (program-wide)

- `LINE_CONTROLLER_ENABLED` (env, default `false`): when false, every `/api/line/v1/*` route answers
  `503 {code:"LINE_DISABLED"}`, no BIMS page shows line controls, and LINE-01's `ApplyContext` paths are never invoked.
- `ArmWaxFillRun.driver = 'line-controller'`: per loop; only `POST /api/line/v1/jobs` sets it. `runDriveStep` already
  refuses any driver other than `'arm-pi'` (`arm-loop-drive.ts:99`), and the Run tab's actions must refuse
  `'line-controller'` loops (LINE-10).
- Cut-over order (charter §5): shadow → one loop → one shift → default.

## 6. Data model changes

None in this PRD. Summary of the collections the program adds (owners in brackets):

| Collection | Owner | Purpose |
|---|---|---|
| `sync_conflicts` | LINE-01 | Events that could not be applied as-is |
| `lines` | LINE-02 | Line registry (identity, cell kind, bound resources) |
| `line_devices` | LINE-02 | Device registry, public keys, scopes, status |
| `line_enrollments` | LINE-02 | One-time enrollment codes (hashed, TTL) |
| `line_nonces` | LINE-02 | Signature replay cache (TTL) |
| `line_events` | LINE-03 | Stored event envelopes + apply status |
| `line_cursors` | LINE-03 | Per-line `ackSeq`, `appliedSeq`, apply lock, last heartbeat |
| `line_leases` | LINE-03 | Leases with epoch |
| `line_jobs` | LINE-03 | Job records + frozen package reference/hash |
| `line_commands` | LINE-03 | Queued remote commands |
| `line_blobs` | LINE-03 | Blob metadata (bytes in R2) |

## 7. Existing files touched

None (documentation only).

## 8. New files

- `docs/line/prds/LINE-00-ARCHITECTURE.md` (this file).

## 9. Feature flag behaviour

Not applicable to this document; the program-wide model is §5.8.

## 10. Test plan

None (no code). Each PRD's test plan is checked against the glossary terms here during review: a PRD that uses a term
from §5.5 with a different meaning fails review.

## 11. Hardware assumptions

This document depends on no single assumption, but the architecture as a whole rests on these (proposed, see list below):
HA-00a (LC host on a UPS survives a building power blip), HA-00b (LAN between LC and devices is wired Ethernet),
HA-00c (OT-2 reachable from the LC without the cloud, over LAN or the existing USB cable link).

### Proposed HA entries

IDs are provisional (`HA-00x`); the owner of `docs/line/HARDWARE-ASSUMPTIONS.md` assigns final `HA-nn` numbers.

| Proposed ID | Assumption | Code that depends on it | Settled by |
|---|---|---|---|
| HA-00a | The LC host sits on a UPS that keeps it, the arm Pi, the OT-2 network path and the switch up for ≥ 10 min and signals low battery | LINE-04 shutdown/flush, LINE-09 | LINE-13 power-pull test |
| HA-00b | Every line device can be on wired Ethernet to one switch with the LC (no Wi-Fi in the control path) | LINE-04 timeouts, LINE-06/07 drivers | LINE-13 network survey |
| HA-00c | The OT-2 can be driven from the LC without any cloud hop (LAN HTTP port 31950 or the arm Pi's USB-cable link) | LINE-06 | LINE-13 OT-2 link test |
| HA-00d | The building uplink, when up, sustains outbound HTTPS to Vercel with p95 < 2 s per request and no inbound requirement | LINE-03 rate limits, LINE-04 uploader | LINE-13 uplink soak |

## 12. Rollout & fallback

Documentation is live on the branch from today. Fallback for the whole program: `LINE_CONTROLLER_ENABLED=false`, and
loops keep `driver = 'browser' | 'arm-pi'`.

## 13. Acceptance criteria

1. Every LINE-01..13 PRD links here and uses glossary terms with these meanings.
2. Every decision D-01..D-09 is either still standing or superseded by a later dated entry here (never edited in place).
3. Open questions below are either answered (moved into the decisions log with a date) or still listed.

## 14. Non-goals of the program (consolidated)

- No SiLA 2 implementation (only its concepts in the driver interface).
- No PLC replacement of the Pis/Picos in this program (OQ-3 may change that).
- No new cartridge geometry in code (charter rule 7).
- No local copy of BIMS; the LC never queries Atlas.
- No offline job *start* in v1 (OQ-2).
- No change to the research app.

## 15. Open questions

- **OQ-1 Controller hardware.** Arm Pi (already on the line; adds load to a box that drives servos and cameras) vs a
  small dedicated Linux box (Intel NUC-class or Pi 5 + NVMe) on the UPS. Leaning: dedicated box, so an arm Pi crash
  does not take the sequencer and the event log with it. Needs: CPU/RAM budget from LINE-04, LINE-13 power test.
- **OQ-2 Offline scope.** v1: a running job survives an outage of any length; a *new* job needs the cloud (number
  allocation, lease). Option for v2: BIMS pre-issues K job reservations (ids + lease slots) so the line can start
  jobs offline. Cost: number gaps, harder conflict cases (cart allow-list goes stale). Decide after one month of
  outage data from heartbeats.
- **OQ-3 Build vs PLC vs commercial scheduler.** Build (this program), a PLC for interlocks + our software for jobs,
  or a commercial lab scheduler (e.g. Green Button Go, Cellario-class). Build is chosen for now because the devices
  are custom (arm, Picos) and BIMS owns the data; revisit at the second-cell date with a costed comparison.
- **OQ-4 QMS scope.** Which parts of the LC are "software used in production" under ISO 13485 §4.1.6/§7.5.6 and
  need full IQ/OQ/PQ (LINE-12) vs tool validation? Proposal: sequencer + interlocks + event log + applier are in scope;
  the local page is in scope only for operator authentication and stop. Needs QA sign-off.
- **OQ-5 One LC per line or one per building?** v1 assumes one per line. A building-level LC would need a scheduler
  across lines; out of scope until a second line exists.
