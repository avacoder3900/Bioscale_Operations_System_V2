# LINE-03 — Line API v1: contract, event catalog, job package, leases, applier

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Charter:** [`docs/line/README.md`](../README.md) §3 · **Architecture:** [LINE-00](LINE-00-ARCHITECTURE.md)
**Depends on:** [LINE-01](LINE-01-CLOUD-EVENT-READINESS.md) (idempotent writers, `ApplyContext`, `sync_conflicts`, ordering rules O1–O10), [LINE-02](LINE-02-DEVICE-IDENTITY.md) (`LineSig v1`, `lines`, `line_devices`, scopes)
**Depended on by:** LINE-04 (controller core: uploader, lease keeper, package loader), LINE-05 (simulator replays the catalog), LINE-06/07/08 (drivers emit catalog events), LINE-09, LINE-10, LINE-11

---

## 1. Summary

The precise contract between a line controller (LC) and BIMS: request/response schemas for the six charter endpoints
(plus two device endpoints from LINE-02), the complete **event catalog** for the arm wax cell with the BIMS records each
event produces, the **job package** schema field by field with its source in today's collections, **lease** semantics
(creation, renewal, staleness, expiry that never happens while events are unsynced, admin break with epoch bump and
quarantine), the server-side **applier** that turns stored events into BIMS records using the LINE-01 writers, error
codes, versioning, rate limits and an OpenAPI-style appendix. Everything is behind `LINE_CONTROLLER_ENABLED`.

## 2. Goals

- G1. A coding agent can implement either side (TypeScript routes, Python LC) from this document alone.
- G2. Every BIMS record a line job produces is produced by the applier from a stored event, through the same writer
  today's paths use (LINE-00 D-07).
- G3. Any event can be uploaded any number of times, late, and the BIMS result is the same as one on-time upload.
- G4. No step of a fill depends on a cloud request (charter §1): the job package carries everything the LC needs.
- G5. A lease can never silently free the OT-2 while the LC may still hold unsynced records of the job.

## 3. Non-goals

- The LC implementation (LINE-04), drivers (LINE-05..08), BIMS UI (LINE-10), deploy/versioning of lab software (LINE-11).
- Cells other than `arm-wax`. The envelope, endpoints and lease are generic; the catalog and package `cell` section
  are arm-wax only (LINE-00 D-05).
- Offline job start (LINE-00 OQ-2).
- Changing the OT-2 protocol or its pause markers (LINE-00 D-02).

## 4. Background

- A loop today is created by `startLoop` (`src/lib/server/arm-wax-fill.ts:1780-1906`): readiness (`readiness`, `:1362`;
  `activeLoop`, `:1105`; `checkRobotConflict`), an `ArmWaxFillRun` (`:1815-1834`), the start instruction
  (`writeInstruction`, `:2123`), **one** `WaxFillingRun` per loop (`:1852-1880`), then the OT-2 run via
  `startRunQueue('wax', loopRunForm(…))` (`:1886-1892`, `loopRunForm` at `:2931-2965`, `computeRunParameters` at
  `src/lib/server/opentrons/run-lifecycle-records.ts:510`).
- The `WaxFillingRun` partial unique index `robot_active_unique` (`src/lib/server/db/models/wax-filling-run.ts:111-114`)
  is the robot lock for statuses in `WAX_PAGE_OWNED` (`:104-105`). The line reuses it: creating the job's
  `WaxFillingRun` in status `Loading` takes the lock; nothing else can start a wax run on that OT-2 until it leaves
  those statuses.
- Per-cycle state lives in `ArmWaxFillRun.cycles[]` (`src/lib/server/db/models/arm-wax-fill-run.ts:25-90`); the step
  enum (`:18`, plus `fail/failed/skipped/stopped` at `:29`) is what the Run tab and Movement Log read.
- The end of a loop is `loopFinish` (`arm-wax-fill.ts:3093-3150`): `recordRunFinishedQueue('wax', …)` →
  `finishConfirm` (`run-lifecycle-records.ts:1308`) → `advanceCartsToWaxFilled` on success; `stopRunQueue('wax',
  'cancel', …)` otherwise.
- `FillLot` numbers are allocated from server order and the lab-local day (`src/lib/server/db/models/fill-lot.ts:41-51,
  66-99`) — such numbering must happen online at job start (charter context). The arm wax cell allocates
  `ArmWaxFillRun._id` and `WaxFillingRun._id`; it does not use `FillLot` (that is reagent-side); the same rule applies to
  any future cell that does.
- Precedents for device-supplied idempotency: `/api/robot-arm/ot2-commands` (`_id = ot2-<runId>-<seq>`,
  `src/lib/server/ot2-move-log.ts:87,115-124`) and `RobotArmChuteScan.piScanId`
  (`src/lib/server/db/models/robot-arm-chute-scan.ts:48`).
- Rate-limit precedent: `src/lib/server/bims-api/rate-limit.ts` (fixed 1-minute windows in a Mongo collection with a
  TTL index, fail-open).

## 5. Conventions (all endpoints)

- Base path `/api/line/v1`. JSON UTF-8 bodies, `content-type: application/json` (blobs: the blob's type).
- **Auth:** `Authorization: LineSig v1 …` (LINE-02 §6.3) on every route except `POST /devices/enroll`.
  `GET /status` additionally accepts a BIMS session (for BIMS pages).
- **Request headers from the LC:** `x-line-client: lc 0.1.0+<sha>` (required), `x-line-request-id: <nanoid>` (echoed).
- **Response headers:** `x-line-api: 1.<minor>`, `x-line-request-id`, `cache-control: no-store`.
- **Times:** ISO-8601 UTC with milliseconds (`2026-11-23T18:04:05.123Z`). Every response body includes `serverTime`.
- **Ids:** nanoid (21 chars, `[A-Za-z0-9_-]`) unless stated.
- **Errors:** `{ "code": "UPPER_SNAKE", "message": "human sentence", "details": { … }?, "serverTime": "…" }`. Messages
  never contain secrets, stack traces or other lines' data (SECURITY.md anti-pattern 5).
- **Unknown fields** in requests are ignored; clients must ignore unknown response fields.

## 6. Event envelope (normative; charter §3.1 + proposed additions marked ⊕)

```jsonc
{
  "eventId": "V1StGXR8_Z5jdHi6B-myT",   // nanoid; BIMS applies each eventId at most once
  "lineId": "line-arm-wax-1",
  "deviceId": "ot2-b07",                // registered to lineId (LINE-02 §6.6); "lc" = controller
  "jobId": "Uakgb_J5m9g-0JDMbcJqLJ",    // null only for line-level events (device.identity outside a job, line.boot)
  "seq": 1234,                          // integer ≥ 1, strictly increasing per lineId, never reused
  "type": "cart.filled",                // §8
  "typeVersion": 1,                     // ⊕ payload schema version for this type (PCC-03-2)
  "leaseEpoch": 1,                      // ⊕ epoch of the lease the job held when the event was recorded (PCC-03-1); null for line-level
  "lineTime": "2026-11-23T18:04:05.123Z",
  "monoMs": 81234567,                   // controller monotonic ms since boot
  "bootId": "k3Jd…",                    // ⊕ nanoid per LC boot, so monoMs is comparable only within one boot (PCC-03-3)
  "clockOffsetMs": -42,                 // ⊕ number | null; controller − server; null = unknown (PCC-01-1)
  "swVersion": "lc 0.1.0+abc1234",
  "operator": { "_id": "u_123", "username": "alejandro" },   // or null
  "payload": { }
}
```

Validation (zod schema `EnvelopeV1`, `src/lib/server/line/events/envelope.ts`): all fields present (nullable where
noted), `seq` safe integer ≥ 1, `type` in the catalog or matching `^[a-z0-9]+(\.[a-z0-9_]+)+$`, serialized envelope ≤
16 KiB. Structural failure rejects the **whole batch** (`400 ENVELOPE_INVALID`, `details.index`). A structurally valid
event whose `payload` fails its type schema is **stored** and becomes an `invalid_payload` conflict (records are never
dropped because a payload is wrong).

`bodyHash` = SHA-256 of the RFC 8785 (JCS) canonical JSON of the envelope; used to detect a reused `eventId` with a
different body (LINE-01 O3/O4).

## 7. Endpoints

### 7.1 `POST /api/line/v1/jobs` — create/claim a job, take the lease, return the job package

Scope `line.jobs.claim`.

Request:

```jsonc
{
  "lineId": "line-arm-wax-1",
  "clientJobRef": "nanoid",              // LC-generated; retries with the same ref return the same job (idempotency key)
  "cell": "arm-wax",
  "request": {
    "requestedRuns": 12,                 // 1..24 (startLoop limit, arm-wax-fill.ts:1793)
    "startStep": "grab",                 // 'grab' | 'scan' | 'decide' | 'withdraw' (START_STEPS, :210)
    "startBarcode": null,                // required when startStep = 'decide'
    "tiprackRefilled": false
  },
  "operatorAuth": {                      // who starts the job (PERM-05: must resolve to an active user)
    "method": "badge",                   // 'badge' | 'command'
    "badgeCode": "BDG-XXXXXXXXXX",       // method 'badge': the scanned code (sent over TLS, signed; never stored by the LC)
    "commandId": null                    // method 'command': id of a BIMS-issued start_job command (§7.4)
  },
  "lc": {
    "swVersion": "lc 0.1.0+abc1234",
    "bootId": "k3Jd…",
    "lastSeq": 1200,                     // highest seq written locally
    "devices": [ { "deviceId": "ot2-b07", "state": "idle", "swVersion": "8.0.0" } ]
  }
}
```

Server steps (`src/lib/server/line/jobs.ts#createJob`):

1. Auth; `lineId` = principal's line; line `active`; `cell` = line's `cellKind`.
2. Same `(lineId, clientJobRef)` exists → return it (`200`) if its lease is still this line's and live; else `409 JOB_ENDED`.
3. Previous job of the line not `ended`, or its `job.ended` event not yet stored (`ackSeq < job.lastSeq`) →
   `409 PREVIOUS_JOB_UNSYNCED { jobId, ackSeq, needSeq }`. Live lease on the line → `409 LINE_BUSY`.
4. Resolve operator: `badge` → `OperatorBadge` with `status: 'active'` and that `code` (same lookup the bucket board's
   badge gate uses) → user must be active and hold `waxFilling:write` → else `403 OPERATOR_NOT_AUTHORIZED`.
   `command` → a `start_job` command of this line, status `delivered`, not expired; operator = its `createdBy`.
5. Readiness: the same checks as `startLoop` (`readiness(settings, calibration, protocol, active, robotConflict)`,
   `arm-wax-fill.ts:1362`, and the protocol/calibration requirements at `:1807-1809`); `settings.robotId` must equal
   `lines.resources.ot2RobotId`. Blocking → `409 NOT_READY { blocking: [ "…", … ] }`. `startStep = 'decide'`: the
   barcode must pass `cartScanProblem` (`:2675`) unless presence-only.
6. Allocate: `ArmWaxFillRun` (as `startLoop` `:1815-1834`, plus `driver: 'line-controller'`, `driverNote: jobId`),
   `WaxFillingRun` status `Loading` (as `:1852-1880`, `armWaxFill.lineJobId = jobId`). E11000 on
   `robot_active_unique` → roll back the `ArmWaxFillRun` (status `failed`, error "robot locked") and
   `409 ROBOT_LOCKED`. **The OT-2 run is not created here**: the OT-2 driver creates it on the LAN with the frozen
   run-time parameters (§9.6) and reports `ot2.run.created`.
7. Build the job package (§9), compute `packageHash`, store it gzipped in R2 at
   `line/<lineId>/<jobId>/package.json.gz` and its metadata on `line_jobs`.
8. Create the lease (§10) with `epoch: 1`.
9. Audit rows: `line_jobs / CREATE`, `arm_wax_fill_runs / arm_wax_fill.loop_start` (with `driver: 'line-controller'`),
   `wax_filling_runs / arm_wax_fill.wax_run_create` — same action names as today so existing reports keep working.

Response `201` (or `200` for a retried `clientJobRef`):

```jsonc
{
  "jobId": "Uakgb_J5m9g-0JDMbcJqLJ",
  "loopId": "…",                         // ArmWaxFillRun._id
  "waxRunId": "…",                       // WaxFillingRun._id
  "lease": { "leaseId": "…", "epoch": 1, "state": "active", "ttlSec": 120, "renewEverySec": 15,
             "expiresAt": "…" },
  "packageHash": "sha256:4f1c…",
  "package": { /* §9 */ },
  "serverTime": "…"
}
```

### 7.2 `POST /api/line/v1/lease/renew` — heartbeat

Scope `line.lease.renew`. Sent every `renewEverySec` (15 s) whether or not a job is running (an idle line heartbeats
with `jobId: null`).

```jsonc
{
  "lineId": "line-arm-wax-1",
  "jobId": "…",                    // or null when idle
  "leaseId": "…", "epoch": 1,      // null when idle
  "lastSeq": 1288,                 // highest seq written to SQLite
  "pendingCount": 37,              // events with seq > last ackSeq the LC knows
  "oldestPendingLineTime": "…",    // or null
  "release": false,                // true: job ended and LC wants the lease released (honoured only when ackSeq ≥ job.lastSeq)
  "lc": { "swVersion": "…", "bootId": "…", "uptimeS": 86400, "clockOffsetMs": -42,
          "state": "running",      // 'idle' | 'running' | 'paused' | 'stopping' | 'fault' | 'estop'
          "job": { "cycle": 5, "step": "fill" },
          "devices": [ { "deviceId": "arm-1", "state": "busy", "swVersion": "…", "fault": null } ] }
}
```

Response `200`:

```jsonc
{
  "lease": { "leaseId": "…", "epoch": 1, "state": "active", "expiresAt": "…" },   // null when idle
  "ackSeq": 1251, "appliedSeq": 1249,
  "commandsPending": 0,
  "halted": null,                  // or { "code": "SEQ_CONFLICT", "seq": 1250, "at": "…" }
  "serverTime": "…"
}
```

Errors: `409 LEASE_BROKEN { epoch, brokenAt, reason }` (the LC must stop the job if it is still running and keep
uploading its events), `409 LEASE_NOT_HELD` (lease id/epoch unknown for this line).

Side effects: `line_cursors.lastHeartbeat*`, `line_leases.renewedAt/expiresAt/lastReportedSeq` (= `max(lastSeq)`),
`line_devices.lastSeenAt` for listed devices; then the renew drains the applier for up to 3 s (§11.4).

### 7.3 `POST /api/line/v1/events` — batch ingest

Scope `line.events.write`. Body ≤ 1 MiB.

```jsonc
{ "lineId": "line-arm-wax-1", "batchId": "nanoid", "events": [ /* 1..500 envelopes, ascending seq */ ] }
```

Response `200`:

```jsonc
{
  "ackSeq": 1288,                  // highest contiguous stored seq for the line (LINE-01 O2)
  "appliedSeq": 1270,              // highest contiguous processed seq
  "stored": 37, "duplicates": 0,
  "conflicts": [ { "eventId": "…", "seq": 1262, "conflictId": "sc:…", "kind": "precondition_failed",
                   "resourceType": "cartridge_records", "resourceId": "CART123", "message": "…" } ],
  "quarantined": [ { "eventId": "…", "seq": 1263, "reason": "lease_stale" } ],
  "halted": null,
  "serverTime": "…"
}
```

`conflicts` lists conflicts raised **during this request's apply pass** (earlier ones are on `GET /status` and the BIMS
conflict page). The LC treats conflicts as information (shown on its local page); it never re-sends because of one.

Errors: `400 BATCH_INVALID` (empty, > 500, not ascending, mixed `lineId`), `400 ENVELOPE_INVALID`, `403 LINE_MISMATCH`,
`409 SEQ_CONFLICT { seq, existingEventId }` (line halted, LINE-01 O4), `413 BODY_TOO_LARGE`.

### 7.4 `GET /api/line/v1/commands?lineId=…&after=<cmdSeq>` — remote requests

Scope `line.commands.read`. Polled every 1–2 s.

```jsonc
{
  "commands": [
    { "commandId": "…", "seq": 17, "type": "stop", "args": { "reasonCode": "operator_request", "reasonText": "…" },
      "jobId": "…", "createdBy": { "_id": "u_1", "username": "jacob" }, "createdAt": "…", "expiresAt": "…" }
  ],
  "serverTime": "…"
}
```

Returned commands with `seq > after` and status `queued|delivered` are marked `delivered` (`deliveredAt`). The LC reports
the outcome with `command.received` / `command.completed` / `command.rejected` events (§8.6); BIMS sets the command's
status from those. Commands are idempotent by `commandId`.

Command types (all are *requests*; the LC obeys them only within its interlocks, and never for motion it cannot stop
safely):

| type | args | LC behaviour | Default TTL |
|---|---|---|---|
| `pause` | `{ reasonText? }` | finish the current verb, hold before the next | 60 s |
| `resume` | `{}` | continue a paused job | 60 s |
| `stop` | `{ reasonCode, reasonText? }` | same semantics as today's Stop (`stopLoop`, `arm-wax-fill.ts:3152`): a fill in progress completes and withdraws, then `end` | 60 s |
| `start_job` | `{ requestedRuns, startStep, startBarcode?, tiprackRefilled }` | call `POST /jobs` with `operatorAuth.method = 'command'` | 10 min |
| `cancel_command` | `{ commandId }` | drop a not-yet-executed command | 60 s |

There is no remote e-stop or halt (LINE-09: the e-stop is local hardware).

### 7.5 `GET /api/line/v1/status?lineId=…`

Scope `line.status.read`, **or** a BIMS session with `bims` membership (BIMS pages, LINE-10).

```jsonc
{
  "line": { "lineId": "…", "name": "…", "cellKind": "arm-wax", "status": "active" },
  "heartbeat": { "lastAt": "…", "stale": false, "swVersion": "…", "lcState": "running", "clockOffsetMs": -42,
                 "devices": [ … ] },
  "cursor": { "ackSeq": 1288, "appliedSeq": 1270, "lastReportedSeq": 1290, "pending": 2, "halted": null },
  "job": { "jobId": "…", "state": "running", "loopId": "…", "waxRunId": "…", "requestedRuns": 12,
           "completedRuns": 4, "skippedRuns": 0, "cycle": 5, "step": "fill", "packageHash": "…",
           "createdAt": "…", "startedAt": "…" },
  "lease": { "leaseId": "…", "epoch": 1, "state": "active", "expiresAt": "…" },
  "conflicts": { "open": 1 },
  "serverTime": "…"
}
```

`heartbeat.stale` = no renew within `ttlSec`.

### 7.6 `PUT /api/line/v1/blobs/{jobId}/{name}` — large uploads

Scope `line.blobs.write`. `name` matches `^[a-z0-9][a-z0-9._-]{0,63}$`. Known names: `ot2-commands.json` (the OT-2 run's
command log, from which `ArmWaxFillRun.fillProfile` is computed today by `$lib/robot-arm/run-profile`),
`sequencer-trace.jsonl.gz`, `lc-log.jsonl.gz`, `fill-profile.json`.

Headers: `content-type`, `x-line-blob-sha256` (hex, whole blob), `x-line-blob-size` (bytes, whole blob). Body ≤ 4 MiB;
larger blobs use `?part=<1..N>&parts=<N>`; parts are stored at `…/<name>.part<k>` and assembled when all parts are
present (assembly via `downloadViaWorker`/`uploadViaWorker`, `src/lib/server/services/r2.ts:150,212`). Max blob 64 MiB.

Response `200 { "jobId", "name", "size", "sha256", "complete": true|false, "receivedParts": [1,2] }`. Same name + same
sha256 → `200` no-op. Same name, different sha256 → `409 BLOB_EXISTS`. Hash mismatch on completion →
`422 BLOB_HASH_MISMATCH` (parts kept for diagnosis). The job must belong to the line (`404 JOB_NOT_FOUND`).

### 7.7 Device endpoints (from LINE-02)

`POST /api/line/v1/devices/enroll` and `POST /api/line/v1/devices/keys` — schemas in LINE-02 §6.9–6.10.

## 8. Event catalog — arm wax cell (`cell: 'arm-wax'`, all `typeVersion: 1`)

Column key: **Prod.** = device kinds that may produce it (LINE-02 kinds; `lc` = `line-controller`). **B** = blocking
(LINE-01 O6: a failure holds the job). **Effects** = what the applier writes; "mirror" = operational fields on
`ArmWaxFillRun`/`line_jobs` only, no quality record. Every effect that writes an audit row uses the action names
today's code uses (so reports keep working), via `audit(…, ctx)` (LINE-01 §6.2). `cycle` is the 1-based
`ArmWaxFillRun.cycles[].index`.

### 8.1 Line and device

| type | Prod. | B | payload | Effects |
|---|---|---|---|---|
| `line.boot` | lc | | `{ bootId, swVersion, lastSeqBeforeBoot, sqliteIntegrity: 'ok'\|'repaired' }` | `line_cursors.lastBoot`; AuditLog `lines / LINE_BOOT` |
| `device.identity` | any | | `{ model, serial, hardwareRev?, firmwareVersion?, softwareVersion? }` | `line_devices.identity` (only for registered devices; else `unknown_device` conflict) |
| `device.state` | any | | `{ state: 'idle'\|'busy'\|'paused'\|'fault'\|'offline', detail? }` | mirror (`line_cursors.lastHeartbeat.devices`) — LC sends only on change |
| `device.fault` | any | | `{ code, message, verb?, cmdId?, recoverable }` | `line_jobs.faults[]`; AuditLog `arm_wax_fill_runs / arm_wax_fill.device_fault` (when in a job) |

### 8.2 Job lifecycle

| type | Prod. | B | payload | Effects |
|---|---|---|---|---|
| `job.started` | lc | ✓ | `{ packageHash, loopId, waxRunId, requestedRuns, startStep, startBarcode? }` | check `packageHash`, `loopId`, `waxRunId` equal the job's (else blocking `invalid_payload`); `line_jobs.state = 'running'`, `startedAt = at`; `ArmWaxFillRun.startedAt = at`, `cycles[0].startedAt = at` |
| `ot2.run.created` | ot2 | ✓ | `{ opentronsRunId, opentronsProtocolId, rtpHash, labwareOffsetsHash, createdAt }` | `rtpHash` must equal the package's (§9.6) else blocking conflict; `WaxFillingRun`: `opentronsRunId`, `status: 'Running'`, `runStartTime = at`, `protocolParameters` = package RTP values; `ArmWaxFillRun.opentronsRunId`, `cycles[0].opentronsRunId`, `waxRunId`; `OpentronsRunRecord` via `setRunRecordStatus(…, 'running', at)` (`run-lifecycle-records.ts:481`, already takes `at`); AuditLog `wax_filling_runs / UPDATE` with `line: 'line-controller'` |
| `ot2.tips.before` | ot2 | | `{ tiprackLoadName, nextTipIndex, source: 'package'\|'robot' }` | `WaxFillingRun.pipetteTipState.before = { nextTipIndex, capturedAt: at }` (if unset) |
| `ot2.calibrated` | ot2 | | `{ probe: { x, y, z }, tipWell }` | mirror; AuditLog `arm_wax_fill.run_calibrated` |
| `job.pause_requested` / `job.paused` / `job.resumed` | lc | | `{ source: 'local_page'\|'local_button'\|'cloud_command', commandId?, reasonText? }` | mirror; AuditLog |
| `job.stop_requested` | lc | | `{ source: 'local_page'\|'local_button'\|'cloud_command'\|'interlock'\|'fault', commandId?, reasonCode, reasonText? }` | `ArmWaxFillRun.stopRequested = true`; `stopSnapshot = { at, source, reasonCode, reasonText, operator }` (existing Mixed field, `arm-wax-fill-run.ts:110`); AuditLog `arm_wax_fill.loop_stop_requested`. Closes the "20 operator stops with no recorded fault" gap (charter §6): `reasonCode` is required |
| `estop.pressed` / `estop.released` | lc, station-pico | | `{ input: 'panel'\|'pendant'\|…, state }` | `line_jobs.estops[]`; AuditLog `arm_wax_fill.estop` |
| `interlock.blocked` | lc | | `{ interlock, verb, deviceId, waitedMs, detail }` | `line_jobs.interlockWaits[]` (capped 500); no audit row (high volume) |
| `operator.changed` | lc | | `{ operator, method: 'badge'\|'pin', previous }` | `line_jobs.operators[]`; AuditLog `line_jobs / OPERATOR_CHANGE` |
| `ot2.run.ended` | ot2 | | `{ opentronsRunId, status: 'succeeded'\|'failed'\|'stopped', tips: { nextTipIndex, pickUpTipCount }, message?, commandsBlob?: 'ot2-commands.json' }` | §8.4 |
| `job.fill_profile` | lc | | `{ profile }` (the run-profile JSON, ≤ 64 KiB) or `{ blob: 'fill-profile.json' }` | `ArmWaxFillRun.fillProfile` (`arm-wax-fill-run.ts:118`); on error `fillProfileError` |
| `job.ended` | lc | | `{ status: 'completed'\|'stopped'\|'failed', completedRuns, skippedRuns, error?, lastSeq }` | §8.4 |

### 8.3 Per cart (cycle)

| type | Prod. | B | payload | Effects |
|---|---|---|---|---|
| `cycle.started` | lc | | `{ cycle, step: 'grab'\|'scan'\|'decide'\|'withdraw', chainedFromCycle?, barcode? }` | `ArmWaxFillRun $push cycles` only if no cycle with that `index` exists (filter `{ _id, 'cycles.index': { $ne: cycle } }`) |
| `ot2.gantry.homed` | ot2 | | `{ cycle, before: 'grab'\|'withdraw'\|'fail' }` | cycle `gantryHomedFor{Grab,Withdraw,Fail}At = at` |
| `arm.play.started` | arm-pi | | `{ cycle, purpose: 'grab'\|'withdraw'\|'withdraw_grab'\|'fail', animation: { kind, id, name }, armRunId, plannedS }` | cycle `{grab,withdraw,fail}ArmRunId`, `…PlayedAt = at`, `…PlannedS`; `chainedGrab = true` for `withdraw_grab` |
| `arm.play.ended` | arm-pi | | `{ cycle, purpose, armRunId, arrived, durationS, arrival: { checked, poseId, maxErrSteps?, camera? } }` | Movement Log row `robot_arm_moves` kind `loop_step` with `_id = lam:<eventId>` (immutable, deterministic), `at` = play start, `endAt = at`; `arrived: false` ⇒ cycle `arrivalMiss = true` |
| `ot2.instruction` | lc | | `{ cycle, seq, action: 'start'\|'scan'\|'fill'\|'skip'\|'end', barcode?, via: 'cable'\|'lan'\|'file' }` | `ArmWaxFillRun.instructionSeq = max`, `pendingInstruction`; cycle `scanSeq/fillSeq/skipSeq`; AuditLog `arm_wax_fill.instruction` |
| `ot2.paused` | ot2 | | `{ cycle, marker: 'PARKED'\|'FILLED'\|'CLEAR'\|'SCAN'\|…, cart, message }` | mirror (`line_jobs.lastMarker`); AuditLog `arm_wax_fill.run_parked` when marker `PARKED` |
| `cart.scanned` | scanner, ot2, lc | | `{ cycle, ok, barcode, raw, via: 'arm-pi'\|'lan'\|'queue', elapsedMs }` | cycle `barcode`, `scanReadAt = at`, `scanVia`; AuditLog `arm_wax_fill.cycle_scan` |
| `cart.accepted` | lc | | `{ cycle, barcode, waxRunId, mode: 'production'\|'presence_only'\|'rehearsal', synthetic: bool, cartPosition }` | **production:** `attachCartToWaxRun(actor, loop, waxRunId, barcode, testMode, cartPosition, ctx)` (LINE-01 §6.5) → cart `backing → wax_filling`, bucket consume, ledger, audit; then `WaxFillingRun $addToSet cartridgeIds`. Precondition failure ⇒ `precondition_failed` conflict, cart **not** added to the run, cycle flagged `conflict: true` in mirror. **presence_only/rehearsal:** AuditLog `arm_wax_fill.presence_only_cart` / `.rehearsal_cart` only (as `cycleDecide`, `arm-wax-fill.ts:2703-2709`) |
| `cart.rejected` | lc | | `{ cycle, barcode, failedStep: 'scan'\|'decide', reason: 'no_read'\|'not_found'\|'not_backed'\|'bucket_label'\|'not_in_allowlist', message }` | cycle `step: 'fail'`, `failedStep`, `error`; AuditLog `arm_wax_fill.cycle_fail_route` |
| `ot2.fill.started` | ot2 | | `{ cycle, instructionSeq }` | cycle `step: 'fill'`, `fillSeq` |
| `cart.filled` | ot2 | | `{ cycle, barcode, marker: 'FILLED'\|'CLEAR'\|'PARKED', rows: ['a'], gateVolumesUl: { g1, g2, g3, g4 } }` | cycle `filledAt = at`, `step: 'withdraw'`; `line_jobs.filledCarts $addToSet barcode`; AuditLog `arm_wax_fill.cycle_filled` |
| `cart.withdrawn` | lc | | `{ cycle, chained, completedRuns }` | cycle `step: 'done'`, `endedAt = at`; `ArmWaxFillRun.completedRuns = $max(completedRuns)` (idempotent); AuditLog `arm_wax_fill.cycle_done` |
| `cart.skipped` | lc | | `{ cycle, failedStep, error, skippedRuns }` | cycle `step: 'skipped'`, `endedAt = at`; `skippedRuns = $max`; AuditLog `arm_wax_fill.loop_skipped` |

### 8.4 End of job (the quality-relevant decision)

`ot2.run.ended`:

- `succeeded` → `finishConfirm('wax', run, { finalStatus, tips }, actor, 'queue', ctx)` (LINE-01 §6.6): tip state,
  `OpentronsRunRecord` terminal status, `advanceCartsToWaxFilled(run, run.cartridgeIds, …, ctx)` (every cart on the
  run → `wax_filled` + one PT-CT-105 consumption each, natural key), `WaxFillingRun.status = 'completed'`. Rehearsal
  runs advance nothing (`run.armWaxFill.rehearsal`, `run-lifecycle-records.ts:1367`). Today's semantics exactly.
- `failed` / `stopped` → the run did not finish. Carts in `line_jobs.filledCarts` (a `cart.filled` was recorded) →
  `advanceCartsToWaxFilled(run, filledCarts, …, ctx)`; every other cart on the run → `revertToBacked`/`returnCarts`
  through `stopConfirm('wax', 'cancel', …, ctx)` with the filled set as the observation (the "smart abort" semantics of
  `stopConfirm`, `:1560`). *Inferred:* `stopConfirm`'s `filledWells` is deck-well based; the implementation maps the
  stage's single position to the cart barcode list — to be confirmed while coding, and covered by a test either way.
- In both cases: `ArmWaxFillRun.runFinished = true`, `opentronsRunFinalStatus`; AuditLog `arm_wax_fill.loop_run_finished`.

`job.ended`: `ArmWaxFillRun.status = status`, `endedAt = at`, `completedRuns/skippedRuns = $max`, `error`;
`line_jobs.state = 'ended'`, `lastSeq`; AuditLog `arm_wax_fill.loop_complete` / `.loop_stopped` / `.loop_failed`
(today's names). If `ot2.run.ended` was never recorded (OT-2 lost), the job ends with the run open: the applier raises a
`precondition_failed` conflict on `wax_filling_runs` ("run end not recorded") so a human closes it on the Robots page,
the same situation as today's "a failed loop leaves the run open" (`opentronsRunAtFail`, `arm-wax-fill-run.ts:106`).

Lease release happens after `job.ended` is applied and `ackSeq ≥ job.lastSeq` (§10).

### 8.5 Commands

| type | Prod. | B | payload | Effects |
|---|---|---|---|---|
| `command.received` | lc | | `{ commandId }` | `line_commands.status = 'delivered'` if still `queued` |
| `command.completed` | lc | | `{ commandId, result }` | status `done`, `result`, `resultAt = at` |
| `command.rejected` | lc | | `{ commandId, reason }` | status `rejected` |

### 8.6 Unknown types

A structurally valid event with a type not in the catalog is stored with `applyStatus: 'unsupported'` and an
`invalid_payload` conflict (kind detail `unknown_type`); it counts toward `ackSeq` and `appliedSeq`. This lets a newer
LC run against an older BIMS without blocking (§13).

### 8.7 Producer check

`event.deviceId` must resolve (LINE-02 §6.6) and its `kind` must be in the type's **Prod.** column; else
`invalid_payload` (detail `producer_kind`).

## 9. Job package (`packageVersion: 1`)

Built by `src/lib/server/line/job-package.ts#buildPackage(job)` at `POST /jobs`, read-only queries with `.lean()`,
JSON-serialized (CLAUDE.md). Field-by-field, with sources:

### 9.1 Envelope

| Field | Type | Source |
|---|---|---|
| `packageVersion` | `1` | constant |
| `packageHash` | `"sha256:<hex>"` | SHA-256 of JCS(package without `packageHash`) |
| `jobId`, `lineId`, `cell` | string | the job |
| `leaseEpoch` | int | the lease (§10) |
| `createdAt` | ISO | server time |
| `createdBy` | `{ _id, username }` | resolved operator (§7.1 step 4) |
| `loop` | object | §9.2 |
| `settings` | object | §9.3 |
| `robot` | object | §9.4 |
| `calibration` | object | §9.5 |
| `protocol` | object | §9.6 |
| `animations` | object | §9.7 |
| `tipCursor` | object | §9.8 |
| `carts` | object | §9.9 |
| `lots` | object | §9.10 |
| `roster` | object | §9.11 |
| `interlocks` | object | §9.12 |
| `lineSettings` | object | §9.13 |
| `sourceVersions` | object | `updatedAt` of every source document used (settings, calibration, each move set/sequence/pose, protocol entry), for "what changed since" diffs on the BIMS page |

### 9.2 `loop`

`{ loopId, waxRunId, requestedRuns, startStep, startBarcode, tiprackRefilled }` — from the job creation (§7.1 step 6).

### 9.3 `settings` — from `arm_wax_fill_settings` `_id: 'default'` (`src/lib/server/db/models/arm-wax-fill-settings.ts`)

| Field | Source field | Notes |
|---|---|---|
| `robotId` | `robotId` | must equal `lines.resources.ot2RobotId` |
| `cartPosition` | `cartPosition` | default 1 |
| `waxSourceLot` | `waxSourceLot` | traceability string, stamped on the wax run |
| `testMode` | `testMode` | unknown barcodes become synthetic backed carts (applied by `attachCartToWaxRun`) |
| `channels` | `channels.{a,b,c}` | rows filled (`row_pattern_*`) |
| `gateVolumes` | `gateVolumes.{g1..g4}` | µL; ignored by rehearsal |
| `chainGrab` | `chainGrab` | withdraw + next grab as one play |
| `scanPresenceOnly` | `scanPresenceOnly` | any barcode passes; cart untouched |
| `conveyorPulseMs` | `conveyorPulseMs` | default 600 |
| `grabAnimation`, `withdrawAnimation`, `failAnimation` | same | `{ kind, id, name }`; resolved in §9.7 |
| `updatedAt`, `updatedBy` | same | provenance |

Not included: `useArmLink`, `armPiDrives` (meaningless under the LC), `conveyorPulseChangedBy`, `animationsChanged*`.

### 9.4 `robot` — from `opentrons_robots` (`src/lib/server/db/models/opentrons-robot.ts`)

`{ _id, name, slot (robotSlot(name)), ip, port, robotSerial, robotModel, firmwareVersion, apiVersion,
leftPipette?, rightPipette? (latest recentHealthSnapshots entry) }`. `ip`/`port` are the LAN address the OT-2 driver
uses (HA-03b). No `connection.directUrl` (tailnet) and no `studioTip` beyond §9.8.

### 9.5 `calibration` — from `arm_wax_fill_calibrations` `_id = robotId` (`src/lib/server/db/models/arm-wax-fill-calibration.ts`)

| Field | Source | Notes |
|---|---|---|
| `scanPosition` | `scanPosition.{x,y,z,taughtAt,taughtBy}` | required |
| `cartLocation` | `cartLocation.{x,y,z,tipAdjust,live,tipWell,taughtAt,taughtBy}` | required; tip-neutral rim of the first hole |
| `dispenseDepth` | `dispenseDepth.{mm,liveZ,taughtAt}` | required |
| `stageRotationDeg` | `stageRotationDeg` | default 90 |
| `holeOffsets` | `holeOffsets[{name,dx,dy,dz}]` | per-hole corrections |
| `holes` | the computed `calibration.holes[]` as `calibrationView` returns them (`arm-wax-fill.ts:534`) | so the LC never computes geometry (charter rule 7) |
| `pipetteMount`, `pipetteName` | same | |
| `scanPositionSetId` | same | informational |
| `updatedAt` | timestamps | |

Not included: `edits[]` (history).

### 9.6 `protocol`

| Field | Source |
|---|---|
| `opentronsProtocolId`, `protocolName`, `rehearsal`, `declaresLoop`, `declaresCartLocation`, `declaresChannels`, `declaresGateVolumes`, `aspirateRemainder` | `protocolFor(robotId)` (`arm-wax-fill.ts:1111-1129`) from the robot's current `wax-filling` entry |
| `fileHash` | `opentrons_robots.protocols[].fileHash` |
| `parametersSchema` | `opentrons_robots.protocols[].parametersSchema` |
| `labwareDefinitions` | `opentrons_robots.protocols[].labwareDefinitions` |
| `source` | `{ libraryId, fileName, sha256, downloadUrl }` — the library file (`addStageProtocolToLibrary`/`deployStageProtocol`, `:1187-1340`); `downloadUrl` is a 1-hour presigned R2 GET (`getPresignedUploadUrl`'s sibling, inferred), so the OT-2 driver can upload the protocol if the robot lacks `opentronsProtocolId` (LINE-06 decides whether it may) |
| `run.runTimeParameterValues` | exactly what `computeRunParameters('wax', loopRunForm(waxRunId, protocol, calibration, requestedRuns, settings, tiprackRefilled), schema, robotId, …)` returns today (`run-lifecycle-records.ts:510`; `loopRunForm` `arm-wax-fill.ts:2931`) |
| `run.labwareOffsets` | same call's `labwareOffsets` (`rack.applied`, `:642`) |
| `run.rtpHash`, `run.labwareOffsetsHash` | SHA-256 of JCS of each; echoed by `ot2.run.created` |
| `schemaCheck` | result of `assertFormWithinSchema` (`arm-wax-fill.ts:2896`) — the job is refused (`409 NOT_READY`) if any value is out of range, exactly as today |

### 9.7 `animations`

For each of `grab`, `withdraw`, `fail`: `{ kind, id, name }` plus the resolved content:

- `moveSets[]` — from `robot_arm_move_sets` (`src/lib/server/db/models/robot-arm-move-set.ts`): `{ _id, name, rateHz,
  keyframes[{ poseId, holdS, durationS, easing, offsets?, verify?, tolerances?, fire?: { solenoid, pulseMs, scan?,
  scanDelayMs? }, gains?[{ servo, p, d, i }] }], updatedAt }`. Archived move sets refuse the job (`NOT_READY`).
- `sequences[]` — from `robot_arm_sequences` (`robot-arm-sequence.ts`): `{ _id, name, items[{ moveSetId, joinDurationS,
  joinEasing }], updatedAt }`, with every referenced move set included in `moveSets[]`.
- `poses[]` — from `robot_arm_poses` (`robot-arm-pose.ts`): `{ _id, name, positions[6], basis, updatedAt }` for every
  `poseId` referenced. `lastPlay`, `notes`, `createdBy` are excluded.

The arm driver (LINE-07) renders the dense path from these with the same algorithm as `src/lib/robot-arm/animation.ts`
(or asks the arm Pi to, which already has the recordings); the package carries the definitions, never rendered frames.

### 9.8 `tipCursor`

`nextStudioTipWell(robotId, 'wax')` (`src/lib/server/opentrons/tip-cursor.ts:39-…`) → `{ well, index, source:
'run'|'studio'|'manual'|'default', at }`, plus `tiprackLoadName` and `bimsNextTipIndex(…)` (`run-lifecycle-records.ts:649`)
`{ index, exact }`. If `tiprackRefilled`, `index = -1` as today.

### 9.9 `carts` — allow-list and bucket memberships

| Field | Source | Notes |
|---|---|---|
| `allow[]` | `cartridge_records` with `status: 'backing'` | `{ _id (barcode), status, bucketCycleId, synthetic: backing.synthetic === true }` |
| `bucketCycles[]` | `bucket_cycles` `status: 'open'`, `stage: 'backing'` | `{ _id, bucketId, cycleNumber, stage, quantity, cartridgeIds[] }` — what `consumeCarts` will draw from |
| `inOven[]` | `inOvenCarts()` (`bucket-service.ts:1385`) | backed carts on no open pass |
| `bucketLabels[]` | `production_buckets` `{ _id, barcode }` | so "this is a bucket label" (`findBucketLabels`, `:532`) is decided locally |
| `testMode` | settings | unknown barcode ⇒ accept as synthetic (not a bucket label) |
| `asOf` | server time | the LC shows this on its page |

The LC decides `cart.accepted` vs `cart.rejected` from this list (same rules as `cartScanProblem`, `arm-wax-fill.ts:2675-2685`).
A cart whose BIMS status changes during the job is caught at apply time by the `status: 'backing'` precondition
(LINE-01 F3) → conflict. Size cap: if `allow[]` exceeds 5,000 carts the job is refused `409 PACKAGE_TOO_LARGE`
(inferred bound; real counts to be measured read-only before implementation).

### 9.10 `lots`

| Field | Source |
|---|---|
| `wax` | `{ waxSourceLot }` from settings plus, when it matches a receiving lot of PT-CT-105, `{ lotId, partNumber, receivedAt, expiresAt? }` (inferred lookup in `receiving_lots`; null when not found — today it is free text) |
| `consumables[]` | part ids the applier will debit: `{ partNumber: 'PT-CT-105', partDefinitionId }` (`resolvePartId`, `inventory-transaction.ts:17`) — informational for the LC page (no local debit) |

### 9.11 `roster` — operators, hashes only

```jsonc
{
  "salt": "<base64url 16 bytes, random per package>",
  "kdf": { "alg": "scrypt", "N": 16384, "r": 8, "p": 1, "dkLen": 32 },
  "operators": [
    { "_id": "u_123", "username": "alejandro", "displayName": "Alejandro …",
      "badgeHash": "<base64url scrypt(upper(code), salt)>",   // from operator_badges status 'active'
      "pinHash": null,                                          // reserved: BIMS has no operator PIN today (User model has none)
      "canStop": true, "canStart": true }
  ]
}
```

Who is on it: active users with `waxFilling:write` (and the `bims` membership). The LC verifies a scanned badge by
computing scrypt once with the package salt and comparing against every `badgeHash`. Plain badge codes, password
hashes, session data, emails and `jwtSecret`s are never in a package (test-enforced, §19).

### 9.12 `interlocks` — parameters (logic is LINE-04's)

| Parameter | Value today | Source |
|---|---|---|
| `gantryHomeFreshS` | 120 | `GANTRY_HOME_FRESH_S`, `arm-wax-fill.ts:2029` |
| `scanPauseTimeoutS` | 90 | `SCAN_PAUSE_TIMEOUT_S`, `:2053` |
| `scanReadWindowS` | 5 | `SCAN_READ_WINDOW_S`, `:2055` |
| `pauseWaitBudgetMs` | 85000 | `AWAIT_BUDGET_MS`, `:2326` (max wait for an OT-2 marker before the step fails) |
| `playGraceS` | 20 | `PLAY_GRACE_S`, `services/robot-arm/src/server/loop_driver.py` |
| `maxCartsPerRun` | 24 | `startLoop`, `:1793` |
| `haltSettleMs` | 30000 | `HALT_SETTLE_MS`, `:3420` |
| `solenoidMaxOnMs` | *new* (proposed 1000) | LINE-08 hardware max is the backstop; this is the software limit |
| `conveyorPulseMs` | settings | |
| `arrival` | `{ positionMm, angleDeg, steps }` defaults | ARM-09 tolerances (per keyframe in move sets; defaults inferred from `robot-arm-verified` code) |

A parameter the LC does not know (newer BIMS) is ignored with a warning; a parameter the LC requires but is missing
refuses the package (LC side, LINE-04).

### 9.13 `lineSettings`

`{ renewEverySec: 15, leaseTtlSec: 120, commandsPollMs: 1500, eventBatchMax: 500, eventFlushMs: 1000,
blobChunkBytes: 4194304, maxOfflineHoursWarn: 4 }` — env-overridable server defaults (`LINE_*`, listed in REASSEMBLY.md).

## 10. Leases

Model `line_leases` (§12). One live lease per line; a lease names the resources it holds (`ot2` robot id, `arm`).

States and transitions:

```
             POST /jobs
                │
                ▼
   ┌────────► active ◄──────────── renew ───────────┐
   │            │ no renew for ttlSec                │
   │            ▼                                    │
   │          stale ─────────── renew ──────────────┘
   │            │ job never started device work, or job.ended applied,
   │            │ AND lastReportedSeq ≤ ackSeq, for another ttlSec
   │            ▼
   │         expired  (resources free)
   │
   ├── job.ended applied AND ackSeq ≥ job.lastSeq AND (release=true or auto after 60 s) ──► released (resources free)
   │
   └── admin break (from active or stale) ──► broken (epoch+1 recorded on the job; resources free; late events quarantined)
```

Rules:

- **L1 Creation.** Only `POST /jobs`; `epoch = 1`; `expiresAt = now + ttlSec`. Partial unique indexes guarantee one
  live lease per line and per resource (§12).
- **L2 Renewal.** `renew` with matching `leaseId` and `epoch` → `state = 'active'`, `renewedAt = now`,
  `expiresAt = now + ttlSec`, `lastReportedSeq = max(lastReportedSeq, lastSeq)`. Mismatched epoch → `LEASE_BROKEN`.
- **L3 Stale is display-only.** No renewal within `ttlSec` → `stale` (evaluated lazily on read and by the drain cron).
  BIMS pages show "line not heartbeating since …, N events reported but not received". The OT-2 stays locked: the
  `WaxFillingRun` is still `Loading/Running`, so `robot_active_unique` blocks any browser/arm-pi run.
- **L4 Expiry never while unsynced.** A lease moves to `expired` only if it is stale **and**
  `lastReportedSeq ≤ ackSeq` (BIMS has every event the LC ever said it had) **and** the job either never recorded
  `ot2.run.created` or has `job.ended` applied. A running job with a dead LC never expires; it needs a human break.
- **L5 Release.** After `job.ended` is applied and `ackSeq ≥ job.lastSeq`, the lease is released on the next renew with
  `release: true`, or automatically 60 s later. Released ⇒ `line_jobs.state` stays `ended`.
- **L6 Admin break.** `breakLease(user, leaseId, reason)` (gate `line:admin`, LINE-10 page; `src/lib/server/line/lease.ts`):
  conditional update from `active|stale` to `broken` with `brokenAt/By/reason`; the job's `currentEpoch` becomes
  `epoch + 1`; `line_jobs.state = 'aborted'`; AuditLog `line_leases / BREAK` with `lastReportedSeq`, `ackSeq` and the
  count of events that will be quarantined. The UI must show "N events reported by the line are not yet in BIMS —
  they will need review" before confirming. Breaking does **not** change any cart or wax run: the page lists the
  job's `WaxFillingRun` and its `wax_filling` carts and links to the existing Robots-page cancel, which a human uses
  deliberately.
- **L7 Quarantine.** After a break, events of that job with `leaseEpoch < currentEpoch` are stored with
  `applyStatus: 'quarantined'` and one `lease_stale` conflict per event (LINE-01 O7). A human may "apply anyway"
  (re-run through the applier with preconditions, `reapplyEvent`) or dismiss, per event or per job.
- **L8 Resume after break.** Not in v1: a broken job stays aborted. The LC, on `LEASE_BROKEN`, stops the job locally
  (if still running), keeps uploading its events, and needs a new `POST /jobs`.

## 11. The applier

### 11.1 Ingest (`src/lib/server/line/ingest.ts#ingestBatch`)

1. Validate batch and envelopes (§6). Reject structurally invalid batches whole.
2. For each event compute `bodyHash`, `at = eventTime(…)` (LINE-01 §6.8), and insert into `line_events`
   (`_id = eventId`) with `insertMany(…, { ordered: false })`. Duplicate key on `_id` → load the stored row: same
   `seq` and `bodyHash` → duplicate (counted); otherwise → `seq_conflict` (halt). Duplicate key on `(lineId, seq)` with a
   different `eventId` → `seq_conflict` (halt, LINE-01 O4).
3. Device and lease checks per event: unknown device / producer-kind mismatch / stale epoch → stored with
   `applyStatus: 'quarantined'` or `'conflict'` as defined above.
4. Advance `line_cursors.ackSeq` to the highest contiguous stored `seq` (`$max`, computed from a
   `find({ lineId, seq: { $gt: ackSeq } }).sort({ seq: 1 }).select('seq')` walk).
5. Try to drain (§11.3) within the remaining request budget (target total ≤ 8 s per request).

### 11.2 Apply context

For each event the applier builds `ApplyContext` (LINE-01 §6.1): `sourceEventId = eventId`, `at`, `receivedAt`,
`actor = event.operator` if it resolves to an active user, else the job's `createdBy` (PERM-05 attribution), `conflicts`.

### 11.3 Drain (`src/lib/server/line/applier.ts#drain(lineId, budgetMs)`)

1. Take the per-line lock: `LineCursor.findOneAndUpdate({ _id: lineId, $or: [{ 'applyLock.until': { $lt: now } },
   { applyLock: null }] }, { $set: { applyLock: { owner: requestId, until: now + budgetMs + 5 s } } })`. Miss → return
   (another invocation is applying; LINE-01 O8).
2. Loop: load the next event `seq = appliedSeq + 1`; missing (gap) → stop. Status `stored` → dispatch to
   `APPLIERS[type]` (`src/lib/server/line/apply/wax-cell.ts`) with the context; result `applied`/`noop`/`conflict`;
   write `applyStatus`, `appliedAt`, `conflictIds`. `held`/`quarantined`/`unsupported` → just advance.
   An unexpected exception → `writer_error` conflict, `applyStatus: 'error'`, **advance** (never wedge the line on a
   bug; the event is re-appliable from the conflict page after a fix). `appliedSeq = seq` after each event.
3. Stop at budget; release the lock (`applyLock: null`).

### 11.4 Who drains

`POST /events` (after storing), `POST /lease/renew` (up to 3 s), and a cron route
`GET /api/line/v1/internal/drain` (auth `CRON_SECRET`, like the existing `/api/cron/*` routes) that drains every line with
`appliedSeq < ackSeq`. Schedule: every 5 min if the Vercel plan allows sub-daily crons (OQ-2); otherwise the request
triggers suffice whenever the LC is alive.

### 11.5 Idempotency of the dispatch table

Each `APPLIERS[type]` function must be safe to run twice (LINE-01 O10). Mirror writes use `$set` of values from the
payload, `$max` for counters, conditional `$push` for cycles, deterministic `_id`s for inserts. The wax-cell test suite
replays a real loop's event fixture twice and compares snapshots (§19).

## 12. Data model changes

All new models in `src/lib/server/line/models/`, registered from `models/index.ts` (LINE-01), indexes created with
`npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts` then `--apply`.

| Collection | Key fields | Indexes |
|---|---|---|
| `line_events` | `_id: eventId`, `lineId`, `seq`, `jobId`, `deviceId`, `type`, `typeVersion`, `leaseEpoch`, `lineTime`, `monoMs`, `bootId`, `clockOffsetMs`, `swVersion`, `operator`, `payload`, `bodyHash`, `at`, `receivedAt`, `batchId`, `keyId`, `applyStatus` enum `stored\|applied\|noop\|conflict\|held\|quarantined\|unsupported\|error`, `appliedAt`, `applyAttempts`, `conflictIds[]` | `{ lineId: 1, seq: 1 }` **unique**; `{ jobId: 1, seq: 1 }`; `{ lineId: 1, applyStatus: 1, seq: 1 }`; `{ type: 1, receivedAt: -1 }` |
| `line_cursors` | `_id: lineId`, `ackSeq`, `appliedSeq`, `lastReportedSeq`, `commandSeq`, `halted { code, seq, at }`, `applyLock { owner, until }`, `lastHeartbeatAt`, `lastHeartbeat { … }`, `lastBoot` | `_id` only |
| `line_jobs` | `_id: jobId`, `lineId`, `clientJobRef`, `cell`, `state` enum `leased\|running\|ended\|conflicted\|aborted`, `loopId`, `waxRunId`, `request`, `packageHash`, `packageKey` (R2), `packageBytes`, `currentEpoch`, `createdBy`, `createdAt`, `startedAt`, `endedAt`, `endStatus`, `lastSeq`, `operators[]`, `filledCarts[]`, `faults[]`, `estops[]`, `interlockWaits[]`, `lastMarker` | `{ lineId: 1, clientJobRef: 1 }` **unique**; `{ lineId: 1, state: 1, createdAt: -1 }`; `{ loopId: 1 }`; `{ waxRunId: 1 }` |
| `line_leases` | `_id: leaseId`, `lineId`, `jobId`, `epoch`, `state` enum `active\|stale\|released\|expired\|broken`, `resources [{ kind, id }]`, `resourceIds [String]`, `grantedAt`, `renewedAt`, `ttlSec`, `expiresAt`, `lastReportedSeq`, `releasedAt`, `brokenAt`, `brokenBy`, `breakReason` | `{ lineId: 1 }` **unique** partial `{ state: { $in: ['active','stale'] } }`; `{ resourceIds: 1 }` **unique** partial same filter (one live lease per OT-2/arm across lines); `{ jobId: 1 }` |
| `line_commands` | `_id: commandId`, `lineId`, `seq`, `jobId`, `type`, `args`, `createdBy`, `createdAt`, `expiresAt`, `status` enum `queued\|delivered\|done\|rejected\|expired\|cancelled`, `deliveredAt`, `result`, `resultAt` | `{ lineId: 1, seq: 1 }` **unique**; `{ lineId: 1, status: 1 }` |
| `line_blobs` | `_id: "<jobId>:<name>"`, `lineId`, `jobId`, `name`, `r2Key`, `size`, `sha256`, `contentType`, `parts`, `receivedParts[]`, `complete`, `createdAt` | `{ jobId: 1 }` |
| `line_rate_limits` | `_id: "<lineId\|ip>:<endpoint>:<window>"`, `count`, `expiresAt` | `{ expiresAt: 1 }` TTL 0 |

Changes to existing models (small, flagged by usage only):

| Model | Change |
|---|---|
| `arm_wax_fill_runs` (`arm-wax-fill-run.ts`) | `driver` already a free string (`:122`); document the value `'line-controller'`; add optional `lineJobId: String` + index `{ lineJobId: 1 }` sparse |
| `wax_filling_runs` (`wax-filling-run.ts`) | add `lineJobId: String` to the strict nested path `armWaxFill` (`wax-filling-run.ts:93`, today `{ loopId, cycleIndex, rehearsal, oneRunPerLoop }`); set at job creation |

`subdocument arrays` in all new models use `_id: false` (CLAUDE.md).

## 13. Versioning policy

- URL major version `/v1`. A breaking change (removing/renaming a field, changing a meaning, tightening validation of
  an existing field) requires `/v2`, served alongside `/v1` for ≥ 30 days.
- Within v1, additive only: new optional request fields, new response fields, new endpoints, new event types, new
  command types, new package fields. `x-line-api: 1.<minor>` increments on each additive change.
- Event payloads: `typeVersion` per type. A breaking payload change ships as `typeVersion: 2` for the same `type`; BIMS
  keeps appliers for every version it ever accepted (events are records; old ones must stay appliable).
- Unknown event types are stored, not rejected (§8.6). Unknown command types are rejected by the LC with
  `command.rejected { reason: 'unknown_type' }`. Unknown package fields are ignored by the LC; a package whose
  `packageVersion` major is unknown is refused by the LC.
- Minimum client: env `LINE_MIN_CLIENT` (semver); an LC below it gets `426 CLIENT_TOO_OLD { minClient }` on `POST /jobs`
  only — events, renew and status are always accepted, so an old LC can still upload what it recorded.

## 14. Error codes

| HTTP | code | Where | Meaning / client action |
|---|---|---|---|
| 400 | `BAD_REQUEST` | any | malformed JSON / missing field; fix client |
| 400 | `BATCH_INVALID` | events | empty, > 500, not ascending, mixed line |
| 400 | `ENVELOPE_INVALID` | events | `details.index`, `details.issues` |
| 401 | `AUTH_MALFORMED`, `CLOCK_SKEW`, `KEY_INVALID`, `SIGNATURE_INVALID`, `REPLAY`, `ENROLLMENT_INVALID` | all | LINE-02 §6.3; `CLOCK_SKEW` carries `serverTime` |
| 403 | `SCOPE_DENIED`, `LINE_MISMATCH` | all | LINE-02 |
| 403 | `OPERATOR_NOT_AUTHORIZED` | jobs | badge unknown/revoked, user inactive or lacks `waxFilling:write`, command invalid |
| 403 | `LINE_RETIRED` | all | line `retired` |
| 404 | `JOB_NOT_FOUND`, `LINE_NOT_FOUND` | jobs, blobs, status | |
| 409 | `LINE_BUSY` | jobs | live lease exists |
| 409 | `PREVIOUS_JOB_UNSYNCED` | jobs | `{ jobId, ackSeq, needSeq }`; upload events first |
| 409 | `NOT_READY` | jobs | `{ blocking: [ … ] }` from `readiness()` |
| 409 | `ROBOT_LOCKED` | jobs | another wax run holds the OT-2 |
| 409 | `PACKAGE_TOO_LARGE` | jobs | allow-list cap |
| 409 | `JOB_ENDED` | jobs | retried `clientJobRef` of an ended job |
| 409 | `LEASE_BROKEN`, `LEASE_NOT_HELD` | renew | stop the job; keep uploading |
| 409 | `SEQ_CONFLICT` | events, renew | line halted; admin |
| 409 | `BLOB_EXISTS` | blobs | different content under the same name |
| 413 | `BODY_TOO_LARGE` | all | |
| 422 | `BLOB_HASH_MISMATCH` | blobs | re-upload |
| 426 | `CLIENT_TOO_OLD` | jobs | update the LC (LINE-11) |
| 429 | `RATE_LIMITED`, `ROTATION_TOO_SOON` | all | `Retry-After` header and `details.retryAfterSec` |
| 500 | `INTERNAL` | all | retry with backoff; never leaks details |
| 503 | `LINE_DISABLED`, `LINE_MISCONFIGURED` | all | flag off / env missing |

## 15. Rate limits

Fixed 1-minute windows per `lineId` (per source IP for enroll) in `line_rate_limits`, the design of
`bims-api/rate-limit.ts` (atomic `$inc` upsert, TTL expiry, **fail-open** — losing a record is worse than an extra
request). Limits (env-overridable):

| Endpoint | Per line / min | Normal use |
|---|---|---|
| `POST /jobs` | 10 | ≤ 1 per loop |
| `POST /lease/renew` | 12 | 4 |
| `POST /events` | 120 | ~1/s while flushing a backlog |
| `GET /commands` | 120 | 40–60 |
| `GET /status` | 60 | rare (LC) |
| `PUT /blobs/…` | 120 | a few per job |
| `POST /devices/keys` | 1 per hour per device | quarterly |
| `POST /devices/enroll` | 10 per IP, 30 global | once |

## 16. Existing files touched

| File | Change |
|---|---|
| `src/lib/server/arm-wax-fill.ts` | export `protocolFor`, `loopRunForm`, `cartScanProblem` (no body change); in `runningLoop` (`:1909`) refuse loops with `driver === 'line-controller'` (`409 "This loop is run by the line controller."`) so no Run-tab or arm-Pi action can step a line job (≈ 3 lines) |
| `src/lib/server/db/models/arm-wax-fill-run.ts` | optional `lineJobId` + sparse index |
| `src/lib/server/db/models/wax-filling-run.ts` | add `armWaxFill.lineJobId: String` (`:93`) |
| `vercel.json` | one cron entry for `/api/line/v1/internal/drain` (only if OQ-2 allows) |
| (LINE-01 and LINE-02 lists apply in addition) | |

LINE-10 owns the Run-tab UI changes (STOP on a line loop queues a `stop` command rather than calling `stopLoop`).

## 17. New files

- Routes: `src/routes/api/line/v1/jobs/+server.ts`, `lease/renew/+server.ts`, `events/+server.ts`,
  `commands/+server.ts`, `status/+server.ts`, `blobs/[jobId]/[name]/+server.ts`, `internal/drain/+server.ts`.
- Server modules in `src/lib/server/line/`: `events/envelope.ts`, `events/catalog.ts` (zod schemas + producer kinds +
  blocking flag per type), `ingest.ts`, `applier.ts`, `apply/wax-cell.ts`, `jobs.ts`, `job-package.ts`, `jcs.ts`
  (RFC 8785 canonical JSON), `lease.ts`, `commands.ts`, `blobs.ts`, `status.ts`, `rate-limit.ts`.
- Models: `models/line-event.ts`, `line-cursor.ts`, `line-job.ts`, `line-lease.ts`, `line-command.ts`, `line-blob.ts`.
- Contract artifacts: `docs/line/schemas/line-api-v1.json` (JSON Schema generated from the zod schemas by a dev script,
  for the Python LC), `docs/line/fixtures/arm-wax-loop-golden.events.json` (one real loop's events reconstructed
  read-only from its audit trail, operator names replaced).

## 18. Feature flag behaviour

- `LINE_CONTROLLER_ENABLED !== 'true'`: every `/api/line/v1/*` route returns `503 LINE_DISABLED` before reading the
  body; the drain cron is a no-op; no `ArmWaxFillRun` ever gets `driver: 'line-controller'`.
- Per loop: `driver: 'line-controller'` is set only by `POST /jobs`; `runningLoop` refuses such loops for every other
  caller (§16). Browser and arm-Pi loops are untouched and remain the default.
- Shadow mode (LINE-04/10): an LC may run with `LINE_SHADOW=true` on its side, recording events without devices; BIMS
  accepts shadow jobs only if `lines.status === 'active'` and the job request carries `"shadow": true`, in which case
  the applier writes **mirror state only** (no cart, bucket, inventory or wax-run writes) and the job never takes a
  `WaxFillingRun` lock. (Additive request field; listed in the appendix.)

## 19. Test plan (vitest unit config; models mocked)

| File | Cases |
|---|---|
| `src/lib/server/line/events/envelope.test.ts` | valid envelope; each missing field; `seq` bounds; oversize; `clockOffsetMs` null; `bodyHash` stable under key reordering (JCS) |
| `src/lib/server/line/events/catalog.test.ts` | every type has a zod schema, producer kinds and blocking flag; every fixture event validates; unknown type → `unsupported` |
| `src/lib/server/line/jcs.test.ts` | RFC 8785 test vectors (numbers, unicode, nested key order) |
| `src/lib/server/line/ingest.test.ts` | store + ackSeq contiguity with gaps; duplicate same body → counted; same eventId different body → halt; same seq different eventId → halt + `SEQ_CONFLICT`; producer mismatch → conflict; unknown device → quarantined; stale epoch → quarantined |
| `src/lib/server/line/applier.test.ts` | lock contention (second drain returns); stops at gap; budget stop mid-batch then resumes; `writer_error` advances; held job does not block other jobs |
| `src/lib/server/line/apply/wax-cell.test.ts` | each catalog type → expected writer calls with `ctx` (`attachCartToWaxRun`, `finishConfirm`, `advanceCartsToWaxFilled`, `stopConfirm`, `audit`) and mirror `$set`s; **golden loop**: apply `arm-wax-loop-golden.events.json` → snapshot; apply again → identical snapshot; apply with every event duplicated and batches split randomly → identical; `ot2.run.ended` failed → filled carts advanced, others reverted; presence-only loop touches no cart |
| `src/lib/server/line/lease.test.ts` | state machine table (every transition); **never expires while `lastReportedSeq > ackSeq`**; never expires while job running; release only after `ackSeq ≥ lastSeq`; break bumps epoch, aborts job, audit row; renew after break → `LEASE_BROKEN`; partial-unique violation → `LINE_BUSY` |
| `src/lib/server/line/job-package.test.ts` | every field present from fixture documents; archived move set → `NOT_READY`; rtp values equal `computeRunParameters` output for the same inputs; `packageHash` deterministic; **no secrets**: package JSON contains no `BDG-` substring, no `passwordHash`, `jwtSecret`, `email`; roster scrypt verifies the fixture badge |
| `src/lib/server/line/jobs.test.ts` | idempotent `clientJobRef`; `PREVIOUS_JOB_UNSYNCED`; `ROBOT_LOCKED` rolls back the loop; operator via badge / command; readiness blocking passthrough |
| `src/lib/server/line/commands.test.ts` | seq allocation; delivery marking; TTL expiry; status from `command.*` events |
| `src/lib/server/line/rate-limit.test.ts` | windows, 429 with Retry-After, fail-open on write error |
| `src/routes/api/line/v1/{jobs,lease/renew,events,commands,status,blobs/[jobId]/[name]}/server.test.ts` | route wiring: flag off 503, auth required (mock `verifyLineRequest`), body limits, response shapes match the appendix |
| `src/lib/server/arm-wax-fill.line-guard.test.ts` | `runningLoop` refuses `driver: 'line-controller'` for every `cycle*` step and `runDriveStep` still refuses non-`arm-pi` |

The LC side (LINE-04/05) runs the same `arm-wax-loop-golden.events.json` through its simulator and uploader against a
local BIMS dev server (never production).

## 20. Hardware assumptions

### Proposed HA entries

| Proposed ID | Assumption | Code that depends on it | Settled by |
|---|---|---|---|
| HA-03a | The OT-2 run's command log for one 24-cart loop fits in ≤ 64 MiB JSON (blob limit) | `PUT /blobs` max size | LINE-13: export one full loop's `/runs/{id}/commands` and measure |
| HA-03b | The OT-2's `ip`/`port` in `opentrons_robots` is its stable LAN address reachable from the LC (static lease/reservation), or the LC resolves it locally | package `robot.ip` (§9.4), LINE-06 | LINE-13 network survey |
| HA-03c | The arm wax loop produces ≤ ~60 events per cart (≈ 1,500 per 24-cart loop), so a 4-hour outage backlog uploads in < 1 min at 500 events/batch | rate limits, batch size | LINE-05 simulator count + LINE-13 |
| HA-03d | The OT-2 protocol's pause markers carry the cart index for every pause the catalog maps (`PARKED <i>`, `FILLED <i>`, `CLEAR <i>`), so `ot2.paused`/`cart.filled` can always name `cycle` | catalog §8.3 | LINE-06 bench run |

## 21. Rollout & fallback

1. Land behind `LINE_CONTROLLER_ENABLED=false`; indexes `--apply`.
2. Preview deployment with the flag on; LC (LINE-04) runs the golden loop through the simulator against it in shadow
   mode (`shadow: true`) — mirror writes only.
3. Production flag on, shadow jobs only, for one week; compare mirror timelines with the real browser/arm-pi loops.
4. One real loop with `driver: 'line-controller'` and a human at the Run tab; then one shift; then default (charter §5).
5. Fallback at any point: stop starting line jobs (LC config), flag off if needed. A line job already running when the
   flag goes off keeps its lease and its events wait on the LC; turning the flag back on drains them. Browser and arm-Pi
   loops work throughout because nothing on their path changed except LINE-01's backward-compatible writers.

## 22. Acceptance criteria

1. The OpenAPI appendix and zod schemas agree (a test serializes each route's response fixture and validates it).
2. Golden-loop replay (once, twice, shuffled batches) yields identical BIMS records.
3. A simulated 4-hour outage: the LC records ~1,500 events, uploads them on reconnect; `ackSeq` reaches `lastSeq`;
   records match the no-outage run except `recordedAt`/receipt fields.
4. A lease with `lastReportedSeq > ackSeq` stays `stale` indefinitely in tests (fake clock + 7 days).
5. Admin break quarantines every late event of the job and none of another job's.
6. No package contains a plaintext badge code, password hash, email or secret.
7. A browser/arm-Pi loop run before and after this change behaves identically (rehearsal loop, recorded in progress.txt).
8. `npm run check` at or below the master baseline.

## 23. Proposed contract changes (charter §3)

- **PCC-03-1 `leaseEpoch` in the envelope** (integer, null for line-level events). Needed for L7: without it, events
  recorded before a break and after a re-lease of the same job cannot be told apart. (Same as PCC-01-2.)
- **PCC-03-2 `typeVersion` in the envelope** (integer, default 1). Payload schemas need independent versioning from
  the API's URL version (§13).
- **PCC-03-3 `bootId` in the envelope.** `monoMs` restarts at each boot; `bootId` makes `(bootId, monoMs)` an ordering
  key within a boot and tells the simulator where a reboot happened.
- **PCC-03-4 `clockOffsetMs: number | null`** (same as PCC-01-1).
- **PCC-03-5 `POST /events` response adds `appliedSeq`, `stored`, `duplicates`, `quarantined[]`, `halted`** alongside
  the charter's `{ ackSeq, conflicts[] }`, because storing and applying are separated (LINE-01 O2) and the LC page must
  show both.
- **PCC-03-6 Two device endpoints** `POST /devices/enroll`, `POST /devices/keys` (same as PCC-02-1), and one internal
  route `GET /internal/drain` (cron).
- **PCC-03-7 `POST /jobs` request shape:** `clientJobRef` (idempotency) and `operatorAuth` (badge or BIMS command) —
  the charter says only "create/claim a job". Also the optional `shadow: true`.
- **PCC-03-8 Package `packageVersion`, `leaseEpoch`, `sourceVersions`, `roster.salt/kdf`** in addition to the charter's
  list; `roster` carries scrypt badge hashes (the charter's "PIN/badge hashes only"; PINs do not exist in BIMS today).
- **PCC-03-9 Charter rule 2 addition:** allow `scripts/line/` as a new-code location for line-only operational scripts
  (`register-line.ts`, `reconcile-part-counts.ts`, schema export). LINE-01/02 reference it; if refused, those scripts
  move under `src/lib/server/line/scripts/` and are run with `npx tsx`.

## 24. Open questions

- **OQ-1** Allow-list staleness: should BIMS push an `allowlist.revoke { barcodes }` command to the LC when a cart in a
  leased job's allow-list leaves `backing` (bucket board scrap)? It would touch `bucket-service.ts` again; today the
  apply-time precondition catches it as a conflict after the fact (the cart would already have wax in it).
- **OQ-2** Vercel plan: are sub-daily crons available (existing crons are all daily, `vercel.json`)? If not, drain only
  on requests.
- **OQ-3** Should `ot2.run.ended` with `failed`/`stopped` auto-revert unfilled carts (as designed, mirroring smart abort)
  or create a conflict for a human every time? QA preference for ISO 13485 traceability.
- **OQ-4** Package storage: R2 (designed) vs inline in `line_jobs` (simpler; ~100–500 KiB per job, inferred). R2 keeps
  Mongo small and is already used for CV images.
- **OQ-5** Does the arm driver render animations itself from keyframes (needs a Python port of `animation.ts`) or does
  it ask the arm Pi, which already renders/plays recordings? LINE-07 decides; the package supports both.
- **OQ-6** Operator PINs: introduce a hashed PIN on users (LINE-09) for operators without badges, or badges only?

---

## Appendix A — OpenAPI-style specification

```yaml
openapi: 3.1.0
info: { title: BIMS Line API, version: "1.0" }
servers: [ { url: https://bioscale-operations-system-mongodb.vercel.app/api/line/v1 } ]
components:
  securitySchemes:
    LineSig: { type: apiKey, in: header, name: Authorization,
               description: "LineSig v1 keyId=…,ts=…,nonce=…,sig=… (LINE-02 §6.3)" }
  schemas:
    Error:
      type: object
      required: [code, message, serverTime]
      properties:
        code: { type: string }
        message: { type: string }
        details: { type: object }
        serverTime: { type: string, format: date-time }
    Operator:
      type: [object, "null"]
      required: [_id, username]
      properties: { _id: { type: string }, username: { type: string } }
    Envelope:
      type: object
      required: [eventId, lineId, deviceId, jobId, seq, type, typeVersion, leaseEpoch, lineTime, monoMs, bootId, clockOffsetMs, swVersion, operator, payload]
      properties:
        eventId: { type: string, pattern: "^[A-Za-z0-9_-]{21}$" }
        lineId: { type: string, pattern: "^line-[a-z0-9]+(?:-[a-z0-9]+)*$" }
        deviceId: { type: string, pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }
        jobId: { type: [string, "null"] }
        seq: { type: integer, minimum: 1 }
        type: { type: string }
        typeVersion: { type: integer, minimum: 1 }
        leaseEpoch: { type: [integer, "null"], minimum: 1 }
        lineTime: { type: string, format: date-time }
        monoMs: { type: integer, minimum: 0 }
        bootId: { type: string }
        clockOffsetMs: { type: [integer, "null"] }
        swVersion: { type: string }
        operator: { $ref: "#/components/schemas/Operator" }
        payload: { type: object }
    Lease:
      type: [object, "null"]
      required: [leaseId, epoch, state, expiresAt]
      properties:
        leaseId: { type: string }
        epoch: { type: integer }
        state: { enum: [active, stale, released, expired, broken] }
        ttlSec: { type: integer }
        renewEverySec: { type: integer }
        expiresAt: { type: string, format: date-time }
    Conflict:
      type: object
      required: [eventId, seq, conflictId, kind, message]
      properties:
        eventId: { type: string }
        seq: { type: integer }
        conflictId: { type: string }
        kind: { enum: [precondition_failed, not_found, invalid_payload, unknown_device, lease_stale, line_mismatch, seq_conflict, held, writer_error] }
        resourceType: { type: string }
        resourceId: { type: string }
        message: { type: string }
    JobPackage:
      type: object
      required: [packageVersion, packageHash, jobId, lineId, cell, leaseEpoch, createdAt, createdBy, loop, settings, robot, calibration, protocol, animations, tipCursor, carts, lots, roster, interlocks, lineSettings, sourceVersions]
      description: "Field-by-field definition in §9."
security: [ { LineSig: [] } ]
paths:
  /jobs:
    post:
      summary: Create or claim a job, take the lease, return the job package
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [lineId, clientJobRef, cell, request, operatorAuth, lc]
              properties:
                lineId: { type: string }
                clientJobRef: { type: string }
                cell: { enum: [arm-wax] }
                shadow: { type: boolean, default: false }
                request:
                  type: object
                  required: [requestedRuns, startStep]
                  properties:
                    requestedRuns: { type: integer, minimum: 1, maximum: 24 }
                    startStep: { enum: [grab, scan, decide, withdraw] }
                    startBarcode: { type: [string, "null"] }
                    tiprackRefilled: { type: boolean }
                operatorAuth:
                  type: object
                  required: [method]
                  properties:
                    method: { enum: [badge, command] }
                    badgeCode: { type: [string, "null"] }
                    commandId: { type: [string, "null"] }
                lc:
                  type: object
                  properties:
                    swVersion: { type: string }
                    bootId: { type: string }
                    lastSeq: { type: integer }
                    devices: { type: array, items: { type: object } }
      responses:
        "201": &jobCreated
          description: Job created
          content:
            application/json:
              schema:
                type: object
                required: [jobId, loopId, waxRunId, lease, packageHash, package, serverTime]
                properties:
                  jobId: { type: string }
                  loopId: { type: string }
                  waxRunId: { type: string }
                  lease: { $ref: "#/components/schemas/Lease" }
                  packageHash: { type: string }
                  package: { $ref: "#/components/schemas/JobPackage" }
                  serverTime: { type: string, format: date-time }
        "200": *jobCreated
        "403": { description: "OPERATOR_NOT_AUTHORIZED | SCOPE_DENIED | LINE_MISMATCH | LINE_RETIRED" }
        "409": { description: "LINE_BUSY | PREVIOUS_JOB_UNSYNCED | NOT_READY | ROBOT_LOCKED | PACKAGE_TOO_LARGE | JOB_ENDED" }
        "426": { description: CLIENT_TOO_OLD }
  /lease/renew:
    post:
      summary: Heartbeat; keeps the lease while unsynced events exist
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [lineId, jobId, leaseId, epoch, lastSeq, pendingCount, lc]
              properties:
                lineId: { type: string }
                jobId: { type: [string, "null"] }
                leaseId: { type: [string, "null"] }
                epoch: { type: [integer, "null"] }
                lastSeq: { type: integer, minimum: 0 }
                pendingCount: { type: integer, minimum: 0 }
                oldestPendingLineTime: { type: [string, "null"], format: date-time }
                release: { type: boolean, default: false }
                lc: { type: object }
      responses:
        "200":
          content:
            application/json:
              schema:
                type: object
                required: [lease, ackSeq, appliedSeq, commandsPending, halted, serverTime]
                properties:
                  lease: { $ref: "#/components/schemas/Lease" }
                  ackSeq: { type: integer }
                  appliedSeq: { type: integer }
                  commandsPending: { type: integer }
                  halted: { type: [object, "null"] }
                  serverTime: { type: string, format: date-time }
        "409": { description: "LEASE_BROKEN | LEASE_NOT_HELD | SEQ_CONFLICT" }
  /events:
    post:
      summary: Batch ingest
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required: [lineId, batchId, events]
              properties:
                lineId: { type: string }
                batchId: { type: string }
                events: { type: array, minItems: 1, maxItems: 500, items: { $ref: "#/components/schemas/Envelope" } }
      responses:
        "200":
          content:
            application/json:
              schema:
                type: object
                required: [ackSeq, appliedSeq, stored, duplicates, conflicts, quarantined, halted, serverTime]
                properties:
                  ackSeq: { type: integer }
                  appliedSeq: { type: integer }
                  stored: { type: integer }
                  duplicates: { type: integer }
                  conflicts: { type: array, items: { $ref: "#/components/schemas/Conflict" } }
                  quarantined: { type: array, items: { type: object, properties: { eventId: { type: string }, seq: { type: integer }, reason: { type: string } } } }
                  halted: { type: [object, "null"] }
                  serverTime: { type: string, format: date-time }
        "400": { description: "BATCH_INVALID | ENVELOPE_INVALID" }
        "409": { description: SEQ_CONFLICT }
        "413": { description: BODY_TOO_LARGE }
  /commands:
    get:
      summary: Remote requests, polled every 1–2 s
      parameters:
        - { name: lineId, in: query, required: true, schema: { type: string } }
        - { name: after, in: query, required: false, schema: { type: integer, minimum: 0, default: 0 } }
      responses:
        "200":
          content:
            application/json:
              schema:
                type: object
                required: [commands, serverTime]
                properties:
                  commands:
                    type: array
                    items:
                      type: object
                      required: [commandId, seq, type, args, createdBy, createdAt, expiresAt]
                      properties:
                        commandId: { type: string }
                        seq: { type: integer }
                        type: { enum: [pause, resume, stop, start_job, cancel_command] }
                        args: { type: object }
                        jobId: { type: [string, "null"] }
                        createdBy: { $ref: "#/components/schemas/Operator" }
                        createdAt: { type: string, format: date-time }
                        expiresAt: { type: string, format: date-time }
                  serverTime: { type: string, format: date-time }
  /status:
    get:
      summary: Line status (LC or BIMS session)
      parameters: [ { name: lineId, in: query, required: true, schema: { type: string } } ]
      responses:
        "200":
          content:
            application/json:
              schema:
                type: object
                required: [line, heartbeat, cursor, job, lease, conflicts, serverTime]
                properties:
                  line: { type: object }
                  heartbeat: { type: object }
                  cursor: { type: object, properties: { ackSeq: { type: integer }, appliedSeq: { type: integer }, lastReportedSeq: { type: integer }, pending: { type: integer }, halted: { type: [object, "null"] } } }
                  job: { type: [object, "null"] }
                  lease: { $ref: "#/components/schemas/Lease" }
                  conflicts: { type: object, properties: { open: { type: integer } } }
                  serverTime: { type: string, format: date-time }
  /blobs/{jobId}/{name}:
    put:
      summary: Large uploads (chunked)
      parameters:
        - { name: jobId, in: path, required: true, schema: { type: string } }
        - { name: name, in: path, required: true, schema: { type: string, pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" } }
        - { name: part, in: query, required: false, schema: { type: integer, minimum: 1 } }
        - { name: parts, in: query, required: false, schema: { type: integer, minimum: 1, maximum: 16 } }
        - { name: x-line-blob-sha256, in: header, required: true, schema: { type: string } }
        - { name: x-line-blob-size, in: header, required: true, schema: { type: integer, maximum: 67108864 } }
      requestBody: { content: { "*/*": { schema: { type: string, format: binary, maxLength: 4194304 } } } }
      responses:
        "200":
          content:
            application/json:
              schema:
                type: object
                required: [jobId, name, size, sha256, complete, receivedParts]
                properties:
                  jobId: { type: string }
                  name: { type: string }
                  size: { type: integer }
                  sha256: { type: string }
                  complete: { type: boolean }
                  receivedParts: { type: array, items: { type: integer } }
        "404": { description: JOB_NOT_FOUND }
        "409": { description: BLOB_EXISTS }
        "422": { description: BLOB_HASH_MISMATCH }
  /devices/enroll:
    post:
      security: []
      summary: One-time enrollment (LINE-02 §6.9)
  /devices/keys:
    post:
      summary: Key rotation (LINE-02 §6.10)
  /internal/drain:
    get:
      security: []
      summary: "Cron: drain appliers (Authorization: Bearer CRON_SECRET)"
```
