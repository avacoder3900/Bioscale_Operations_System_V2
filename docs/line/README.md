# Line Controller program (branch `feat/line-controller`)

**Status:** building on a branch. **Nothing here is wired to the production line.** Started 2026-11-23.
**Owner:** Jacob. **Architecture reference:** https://claude.ai/artifact/CdnB9SDvNxoQVmL4jUsNjL (private; "Filling Line Architecture").
**Origin:** Nick Cox's filling-line controls handoff (2026-11-23) and the same-day review of master `c605aa7b`.

This file is the charter for every human and agent working on this branch. Read it fully before writing code, then read
[`CONTRACT-DECISIONS.md`](CONTRACT-DECISIONS.md): it reconciles the first PRD pass and **overrides §3 below and any PRD** where they differ.

---

## 1. What we are building and why

Today the arm wax line runs one OT-2 protocol run per loop (ARM-WAX-LOOP-B, `docs/prds/ARM-WAX-LOOP-B-ONE-RUN-PER-LOOP.md`).
The arm Pi "drives" the loop, but every step is an HTTPS call to Vercel (`src/lib/server/arm-wax-fill.ts`, ~3.5k lines), which calls back
into the Pi through a Cloudflare quick tunnel / Tailscale Funnel to reach the OT-2 over the USB cable. The building's uplink is Starlink
(hard NAT). Coordination between devices is pairwise and bespoke (pause-message strings parsed in TypeScript and Python).

Target: three layers.

| Layer | What | Where |
|---|---|---|
| 3. Cloud | BIMS: master copy of definitions (lots, recipes, calibrations, cart state, operators) and quality records; dashboards; editing studios | Vercel + MongoDB Atlas (this repo) |
| 2. Line controller (LC) | Sequencer (carts as tokens through stations and buffers), interlocks written once, SQLite event log, uploader, local operator page | Arm Pi or a small Linux box on the lab LAN, on a UPS |
| 1. Devices | Each device behind the same driver interface (state, commands, events, identity + version) | Arm Pis, OT-2s, station Picos, scanners, tip calibrator |

Only **jobs down** and **events up** cross the internet, through a small versioned API (Line API v1). No step of a fill crosses it.

**Why (in order):** runs through internet outages; new devices plug in as drivers instead of pairwise handshakes; one place to audit
(ISO 13485 §4.1.6/§7.5.6 software validation, §7.5.8/§7.5.9 traceability, §4.2.5 records). **Not** speed: the logs show
~6–8 s/cart saved of a ~140–229 s cycle.

## 2. Ground rules (non-negotiable for agents)

1. **Do not touch production.** No deploys (CLAUDE.md: never deploy from local), no writes to the production database, no commands to
   robots, Pis or Picos. Read-only DB queries are allowed for designing against real data; never print secrets.
2. **New code goes in new places** so rebasing stays cheap and reassembly is small:
   - `line-controller/` — the Python line controller (new top-level package, Python 3.11, stdlib `sqlite3`, FastAPI for the local page/API).
   - `line-controller/drivers/` — device drivers, plus `fake/` drivers that replay recorded timing.
   - `firmware/station-pico/` — station microcontroller firmware (MicroPython or C, decided in LINE-08).
   - `src/lib/server/line/` — BIMS-side line modules (applier, lease, device identity).
   - `src/routes/api/line/v1/` — Line API v1 routes.
   - `src/routes/line/` — BIMS mirror/conflict pages.
   - `docs/line/` — this charter, PRDs, the hardware-assumption register, the reassembly guide, `hw/`, `experiments/`, `test-vectors/`.
   - `scripts/line/` — line scripts and TypeScript fixture generators for Python parity tests.
   - `line-controller/protocols/`, `line-controller/tools/bench/` (bench-only, never in production images), `line-controller/release/`.
3. **Edits to existing files are allowed only when a PRD lists them** in its "Existing files touched" section, and must be small and
   behind the flag. Every such edit is listed in `docs/line/REASSEMBLY.md`.
4. **Everything new is off by default** behind the BIMS setting/env flag `LINE_CONTROLLER_ENABLED` (default false) and, per loop,
   `ArmWaxFillRun.driver = 'line-controller'`. Today's paths (`browser`, `arm-pi`) remain the default and the fallback.
5. **Tests are the definition of done.** Vitest for BIMS code, pytest for `line-controller/`. Every driver ships with a fake.
   The sequencer must pass the log-replay simulator suite (LINE-05) before anything touches hardware.
6. **Hardware assumptions are recorded, not guessed silently.** Anything that only real hardware can confirm goes in
   `docs/line/HARDWARE-ASSUMPTIONS.md` with an ID (HA-nn), the code that depends on it, and the experiment (LINE-13) that settles it.
7. **Don't encode cartridge geometry.** The cartridge is moving to welded acrylic (roadmap v5). Stage geometry, hole maps, poses and
   fixtures come from BIMS calibration data in the job package; never hard-code them.
8. **Follow repo standards:** CLAUDE.md and SECURITY.md (permissions, `connectDB()`, `.lean()`, JSON serialization, audit logs,
   `_id: false` on subdocs, nanoid ids, Sacred/immutable middleware). Indexes are not auto-created: list new ones in the PRD and in
   REASSEMBLY.md (`scripts/ensure-indexes.ts`).
9. **Shared checkout etiquette:** work only in this worktree (`..\BIMS-line-controller`). Stage files by name, never `git add -A`.
   Verify the branch before committing. Commit messages follow the repo's style and attribution lines.
10. **Log progress** in `progress.txt` per CLAUDE.md, with `npm run check` error count vs the master baseline.
11. **Rebase onto `origin/master` at least weekly.** Note the rebase in progress.txt.

## 3. Shared contracts (every PRD uses these names)

These are the seams that let work proceed in parallel. LINE-03 and LINE-05 make them precise; until then, these are the agreed shapes.

### 3.1 Event envelope (line → cloud)
```jsonc
{
  "eventId": "nanoid",          // globally unique; the cloud applies each eventId at most once
  "lineId": "line-arm-wax-1",   // which line controller
  "deviceId": "arm-1",          // which device produced it ("lc" for the controller itself)
  "jobId": "nanoid",            // job package it belongs to
  "seq": 1234,                  // strictly increasing per lineId, never reused
  "type": "cart.filled",        // dotted, from the event catalog in LINE-03
  "lineTime": "2026-11-23T18:04:05.123Z", // controller wall clock
  "monoMs": 81234567,           // controller monotonic ms (ordering when wall clock is wrong)
  "clockOffsetMs": 0,           // controller clock vs reference when known
  "swVersion": "lc 0.1.0+<git sha>",
  "operator": { "_id": "…", "username": "…" } , // or null
  "payload": { }
}
```

### 3.2 Line API v1 (cloud endpoints, all outbound from the lab)
| Endpoint | Purpose |
|---|---|
| `POST /api/line/v1/jobs` | Create/claim a job, take the lease, return the **job package** (frozen definitions) |
| `POST /api/line/v1/lease/renew` | Heartbeat; keeps the lease while unsynced events exist |
| `POST /api/line/v1/events` | Batch ingest `{lineId, events[]}` → `{ackSeq, conflicts[]}` |
| `GET  /api/line/v1/commands` | Remote requests (pause, stop, start next job), polled every 1–2 s |
| `GET  /api/line/v1/status` | What BIMS pages show: last heartbeat, ackSeq, current job |
| `PUT  /api/line/v1/blobs/{jobId}/{name}` | Large uploads (OT-2 command logs, fill profiles) |

### 3.3 Device driver interface (controller side)
Shaped after SiLA 2 concepts (properties, commands, observable commands) without implementing SiLA.
```python
class Driver(Protocol):
    device_id: str
    def identity(self) -> Identity            # model, serial, firmware/software version
    def state(self) -> DeviceState            # idle | busy | paused | fault | offline, plus device-specific fields
    def command(self, name: str, args: dict, *, cmd_id: str, timeout_s: float) -> CommandHandle
    def events(self) -> Iterator[DeviceEvent] # pushed or polled; every command start/end/fault is an event
    def stop(self, *, hard: bool) -> None     # always available, never blocks on the network
```
Device commands are **verbs at the level the sequencer needs** (e.g. OT-2: `prepare_loop`, `scan_cart`, `fill_cart`, `park`, `end_loop`;
arm: `play(move_set)`, `verify_arrival`; station: `pulse(gate, ms)`, `mixer_park`, `mixer_stir`). How a driver carries out a verb is its
own business (the OT-2 driver starts by wrapping today's pausing protocol).

### 3.4 Job package (cloud → line)
Frozen snapshot for one job: line settings, calibration, protocol bundle id + version, animation keyframes, cart allow-list with statuses
and bucket memberships, lots, tip cursor, operator roster (PIN/badge hashes only), interlock parameters, `packageHash`. Edits in BIMS
during a leased job apply to the next job.

## 4. Work packages

`Build now` = can be built and fully tested without hardware. `Needs HW` = code can be written, but done-ness needs a bench session.

| PRD | Title | Build now? | Depends on |
|---|---|---|---|
| [LINE-00](prds/LINE-00-ARCHITECTURE.md) | Architecture, glossary, decisions log | Docs | — |
| [LINE-01](prds/LINE-01-CLOUD-EVENT-READINESS.md) | Cloud writers apply once, take event time, record conflicts | Build now (can merge to master early) | — |
| [LINE-02](prds/LINE-02-DEVICE-IDENTITY.md) | Per-device identity and auth for lab devices | Build now | — |
| [LINE-03](prds/LINE-03-LINE-API-V1.md) | Line API v1 contract, event catalog, applier | Build now | 01, 02 |
| [LINE-04](prds/LINE-04-CONTROLLER-CORE.md) | Controller core: sequencer, interlocks, SQLite event log, uploader | Build now | 03, 05 |
| [LINE-05](prds/LINE-05-DRIVER-INTERFACE-AND-SIM.md) | Driver interface, fake drivers, log-replay simulator | Build now | — |
| [LINE-06](prds/LINE-06-OT2-DRIVER.md) | OT-2 driver wrapping the pausing stage protocol | Needs HW | 05 |
| [LINE-07](prds/LINE-07-ARM-DRIVER.md) | Arm driver over the arm Pi's existing service | Needs HW | 05 |
| [LINE-08](prds/LINE-08-STATION-PICO.md) | Station Pico: solenoids with hardware max on-time; bead mixer | Needs HW | 05 |
| [LINE-09](prds/LINE-09-OPERATOR-PANEL-ESTOP.md) | Local operator page, physical buttons, emergency stop | Page: build now; e-stop: needs HW | 04 |
| [LINE-10](prds/LINE-10-BIMS-LEASE-AWARE-PAGES.md) | BIMS pages that respect leases; mirror and conflict views | Build now | 03 |
| [LINE-11](prds/LINE-11-LAB-SOFTWARE-DEPLOY.md) | Versioned deploys of lab software; version in every heartbeat | Build now, rollout needs HW | — |
| [LINE-12](prds/LINE-12-VALIDATION-PLAN.md) | Validation plan: requirements, risk analysis, IQ/OQ/PQ | Docs | all |
| [LINE-13](prds/LINE-13-EXPERIMENTS.md) | Bench experiments that settle each hardware assumption | Needs HW | — |

Phase-0 fixes that should land on master before A4M (separate small branches, not this one): reagent `deckNumber` written after
finalize (`src/lib/server/opentrons/run-lifecycle-records.ts:344`; 0 of 11 runs since Nov 10 have one), wax "Deck Removed" marking
failed runs `wax_filled`, server-side recording of finished carriage/reagent runs, operator stop reasons, Ethernet + UPS for the arm Pi
and OT-2s, a hardware max on-time for the solenoids, arm Pi code deployed from versioned builds.

## 5. Reassembly

`docs/line/REASSEMBLY.md` is the guide a human plus an agent follow to turn this on. It is kept current as work lands: every existing
file touched, every new index, every env var, every migration, every hardware assumption still open, and the cut-over order
(shadow → one loop → one shift → default). If it isn't in REASSEMBLY.md, it doesn't exist.

## 6. Facts from the 2026-11-23 review (for context, not requirements)

- 63 arm loops Nov 3–19: 11 completed, 25 failed, 27 stopped. Causes: 20 operator stops with no recorded fault, 7 NO TIP DETECTED,
  6 cart-status checks, 6 protocol deploy errors, 4 OT-2 errors, 3 cloud/network, 2–3 pause/instruction mechanism.
- One 12-hole cart: 229 s (Oct 29 baseline 345 s). Handshakes 9–10 s/cart on the cable link. Homing 26% of a one-cart loop.
- Drive step network ~0.45–0.5 s median; two lost answers stalled loops 86–130 s. Robot HTTP floor ~50–60 ms per command.
- Analysis scripts and CSVs: produced in a scratch directory during the review; rerun from LINE-05's simulator tooling if needed.
