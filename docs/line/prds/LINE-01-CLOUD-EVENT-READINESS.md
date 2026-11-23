# LINE-01 — Cloud Event Readiness: writers that apply once, take event time, and record conflicts

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Charter:** [`docs/line/README.md`](../README.md) · **Architecture:** [LINE-00](LINE-00-ARCHITECTURE.md)
**Depends on:** —
**Depended on by:** LINE-03 (applier), LINE-10 (conflict pages)
**Merge policy:** backward compatible; may merge to `master` early (charter §4).

---

## 1. Summary

Today every BIMS quality writer assumes it runs *now*, *once*, on the server's clock, against a record that is in the
state the caller just read. Events from a line controller break all three assumptions: they arrive late (after an
outage), more than once (at-least-once upload), and stamped with the line's time. This PRD changes the specific writers
the arm wax cell needs so that:

1. applying the same effect twice is a no-op (**idempotent**), keyed by natural keys where they exist and by
   `sourceEventId` otherwise, with **deterministic `_id`s** for immutable inserts;
2. record-facing timestamps take an **event time** (`at`) instead of `new Date()`, while a separate server receipt time
   is kept;
3. state-changing updates carry a **precondition** (the state the event expects), and a failed precondition produces a
   row in a new **`sync_conflicts`** collection instead of a silent overwrite or a thrown 500;
4. **ordering rules per `lineId`** are fixed, so the applier (LINE-03) has one rule set to implement.

Every change is opt-in through an optional `ApplyContext` argument. Called without it, every writer behaves as today,
except four always-on correctness fixes (§6.7) that make today's paths safer too and change no happy-path outcome.

## 2. Goals

- G1. Every effect the arm wax cell's events produce can be applied ≥ 2 times with the same final database state as
  applying it once (inventory counts, bucket quantities, ledger rows, audit rows, cart status).
- G2. Every record a line event produces carries the event's time in its domain timestamp field and the server's
  receipt time in a separate field.
- G3. No line-applied update overwrites a record that is not in the expected state; every such case is a
  `SyncConflict` row a human can resolve.
- G4. Zero behaviour change for callers that do not pass an `ApplyContext` (browser and arm-Pi drivers), apart from §6.7.
- G5. A written, testable ordering contract for events of one line.

## 3. Non-goals

- The ingest endpoint, event storage, lease logic and the applier dispatch table (LINE-03).
- Conflict resolution UI (LINE-10). This PRD supplies the model and the `recordConflict`/`resolveConflict` service.
- Making *every* BIMS writer event-ready. Only writers on the arm wax cell's event path (§5) and `finalizeReagentRun`
  (named by the charter, needed by the second cell) are in scope.
- Multi-document transactions as a general mechanism (LINE-00 D-08). One narrow exception in §6.3.

## 4. Background — what the code does today

### 4.1 Inventory consumption: `$inc` with no dedupe key

`recordTransaction` (`src/lib/server/services/inventory-transaction.ts:55-142`):

- stamps `const now = new Date()` (`:56`) and writes it as `performedAt` (`:133`);
- `$inc`s `PartDefinition.inventoryCount` in one round trip (`:75-79`, fixed 2026-09-25 from read-then-`$set`);
- then inserts an `InventoryTransaction` with `_id: generateId()` (`:117-139`).

A second call with the same params debits again: there is no key that identifies "the wax consumption for cart X on run
R". The ledger collection is immutable (`applyImmutableMiddleware`, `src/lib/server/db/models/inventory-transaction.ts:53`;
middleware `src/lib/server/db/middleware/immutable.ts:8-23`), so a wrong row can only be retracted, never removed.

### 4.2 Wax consumption is recorded for carts that were not advanced

`advanceCartsToWaxFilled` (`src/lib/server/opentrons/run-lifecycle-records.ts:201-269`) bulk-writes `status: 'wax_filled'`
with a correct precondition `{ _id, status: 'wax_filling' }` (`:212-230`), but then records a PT-CT-105 consumption for
**every** `safeId` (`:235-249`), not for the carts the bulk write actually modified. A repeat call (auto-advance racing the
load reconcile, or an event applied twice) debits wax again for carts that were already `wax_filled`. Its `now`
(`:208`) becomes both `waxFilling.runEndTime` and `waxFilling.recordedAt` (`:224-225`).

### 4.3 Bucket consumption: read-compute-`$set`, not idempotent

`consumeCarts` (`src/lib/server/services/bucket-service.ts:1250-1274`):

- reads the cycle (`:1252`), checks membership and throws `BucketError` "Not in …" for any non-member (`:1258-1260`);
- computes `after = before - ids.length` from the read (`:1263-1264`) and `$set`s it (`:1265`) — the same lost-update
  pattern fixed in `recordTransaction` on 2026-09-25: two concurrent consumers of one pass both compute from the same
  `before`;
- writes the `BucketTransaction` ledger row with `generateId()` and `createdAt: new Date()` (`logTx`, `:184-210`) and an
  `AuditLog` row with `changedAt: new Date()` (`audit`, `:332-351`);
- closes the cycle when empty (`closeCycle`, `:802-818`) with an unconditional `updateOne` (`:804`).

Calling it a second time for the same barcode throws "Not in …" (the first call `$pull`ed it), so a replay fails loudly
instead of being a no-op.

### 4.4 Cart attach: status write with no precondition

`cycleDecide` (`src/lib/server/arm-wax-fill.ts:2693-2722`) calls `attachCart` (`:2835-2880`):

- reads the cart (`:2836`); if missing and test mode, upserts a synthetic backed cart with `$setOnInsert` (`:2846-2850`,
  already idempotent);
- returns early when the cart is already `wax_filling` on this run (`:2852-2853`, "a retry of this very cycle" — an
  idempotency precedent);
- throws if the cart is not `backing` (`:2854-2856`) — **based on the read**;
- consumes it out of every open bucket pass it is a member of (`:2857-2865`);
- then writes `status: 'wax_filling'` with filter `{ _id: barcode }` only (`:2866-2878`). Nothing stops this write from
  overwriting a status another writer set between the read at `:2836` and this write (bucket board scrap, Loose pile,
  a second loop). The order also means a refused consume leaves nothing to undo, but a successful consume followed by a
  failed status write leaves a cart pulled from its bucket and not on the run.

Audit rows here use `audit()` (`:222-235`): `_id: generateId()`, `changedAt: new Date()`.

### 4.5 Reagent finalize: server time, read-then-write idempotency, and a write the Sacred middleware blocks

`finalizeReagentRun` (`run-lifecycle-records.ts:288-479`):

- idempotency is a read (`:292-294`) followed by an unconditional `findByIdAndUpdate` (`:296-309`); two triggers that
  both pass the read both finalize, and both consume 4× PT-CT-107 tubes (`:405-416`) and top-seal sheets (`:428-441`);
- `finalizedAt`, `runEndTime`, `robotReleasedAt`, `reagentFilling.fillDate`, `reagentFilling.recordedAt` all take the
  server `now` (`:289`, `:301-305`, `:367-368`);
- **the `deckNumber` write at `:344` runs after `finalizedAt` was set at `:301`.** `ReagentBatchRecord` has the Sacred
  middleware (`src/lib/server/db/models/reagent-batch-record.ts:242`), whose `checkFinalized`
  (`src/lib/server/db/middleware/sacred.ts:22-36`) throws on any `updateOne` of a finalized document; the `.catch(() =>
  undefined)` at `:344` swallows it. Confirmed in the 2026-11-23 review: 0 of 11 reagent runs finalized since
  2026-11-10 have a `deckNumber`. (The per-cart `reagentFilling.deckNumber` stamp at `:358` *is* written, because
  `CartridgeRecord.bulkWrite` does not run query middleware — inferred from Mongoose semantics, consistent with the
  observed data.)

### 4.6 Precedents already in the codebase

- **Natural-key `_id` + duplicate-key-is-success:** OT-2 Movement Log rows use `_id: ot2-${runId}-${seq}`
  (`src/lib/server/ot2-move-log.ts:87`) and `insertOt2Docs` treats E11000 as "already logged" (`:115-124`); the
  `/api/robot-arm/ot2-commands` route relies on it (`src/routes/api/robot-arm/ot2-commands/+server.ts:9-11`).
- **Device-supplied dedupe key with a partial unique index:** `RobotArmChuteScan.piScanId`
  (`src/lib/server/db/models/robot-arm-chute-scan.ts:39-40,48`), with the route checking `exists` then catching 11000
  (`src/lib/server/robot-arm-chute-scan.ts:24-34`).
- **Filter-as-guard idempotency:** `finishConfirm` (`run-lifecycle-records.ts:1319-1337`) filters on
  `'pipetteTipState.after.nextTipIndex': null` and returns `alreadyRecorded` on `matchedCount === 0`;
  `pullIntoProcess` claims with a conditional filter (`bucket-service.ts:1311-1315`).
- **Event-time parameter:** `setRunRecordStatus(…, at: Date = new Date())` (`run-lifecycle-records.ts:481-485`).
- **Sacred annotation opt-in:** `allowFinalized: true` (`sacred.ts:5-20`) — for annotations only, with an AuditLog row.
- **Partial unique "lock" indexes:** `robot_active_unique` / `deck_active_unique` on `wax_filling_runs`
  (`wax-filling-run.ts:111-118`) and `reagent_batch_records` (`reagent-batch-record.ts:229-236`).
- **No multi-document transactions anywhere in `src/`** (no `startSession`/`withTransaction`).

## 5. Scope: the writers on the arm wax event path

| Event (LINE-03 catalog) | Writer(s) it calls | Problem today | §  |
|---|---|---|---|
| `cart.accepted` | `attachCart` → `consumeCarts` → `logTx`, `audit`, `closeCycle`; `WaxFillingRun $addToSet` | no status precondition; non-idempotent consume; lost-update quantity; server time | 6.4, 6.5 |
| `cart.filled` | (loop record only; no quality writer) | — | LINE-03 |
| `ot2.run.ended` (succeeded) | `finishConfirm` → `advanceCartsToWaxFilled` → `recordTransaction` | double wax debit; server time | 6.3, 6.6 |
| `ot2.run.ended` (not succeeded) / `job.ended` with unfilled carts | `revertToBacked` → `returnCarts`; `advanceCartsToWaxFilled` for proven-filled carts | server time; ctx pass-through | 6.6 |
| every event | `audit()` (arm-wax-fill), `AuditLog.create` sites above | random `_id`, server time | 6.2 |
| (second cell) reagent finish | `finalizeReagentRun` | racy idempotency, double tube debit, blocked `deckNumber` write | 6.6 |

## 6. Design

### 6.1 `ApplyContext`

New file `src/lib/server/line/apply-context.ts`:

```ts
export interface ApplyContext {
  /** Envelope eventId (nanoid). Every effect of this event derives its keys from it. */
  sourceEventId: string;
  lineId: string;
  jobId: string;
  seq: number;
  deviceId: string;
  swVersion: string;
  /** Event time: lineTime corrected by clockOffsetMs, bounded (eventTime()). Goes into domain timestamps. */
  at: Date;
  /** When BIMS stored the event (line_events.receivedAt). Goes into recordedAt / appliedAt fields. */
  receivedAt: Date;
  /** Who the record is attributed to: envelope operator, else the job's starting operator (never a device). */
  actor: { _id: string; username: string };
  /** Collects conflicts raised while applying; LINE-03 returns them in the ingest response. */
  conflicts: ConflictSink;
  /** Set when eventTime() had to bound the time; copied into audit newData. */
  timeAdjusted?: { from: string; to: string; reason: 'future' | 'before_job' };
}

export interface ConflictSink { add(c: NewConflict): void; list(): NewConflict[] }

/** Deterministic id for the n-th effect of kind `kind` of an event. ':' never occurs in nanoid. */
export function effectId(prefix: 'al' | 'itx' | 'btx' | 'sc', ctx: Pick<ApplyContext, 'sourceEventId'>, slot: string): string;
/** Natural-key id independent of any event (used by both today's paths and the line). */
export function naturalId(prefix: 'itx' | 'btx', ...parts: string[]): string;
/** Event time from an envelope; see §6.8. */
export function eventTime(env: { lineTime: string; clockOffsetMs: number | null }, bounds: { receivedAt: Date; jobCreatedAt: Date | null }): { at: Date; adjusted?: ApplyContext['timeAdjusted'] };
/** E11000 test shared by every idempotent insert (same rule as insertOt2Docs). */
export function isDuplicateKey(e: unknown): boolean;
```

Id format rules (all strings, no ObjectId — CLAUDE.md):

| Prefix | Collection | Natural key form | Event key form |
|---|---|---|---|
| `al` | `audit_log` | — | `al:<eventId>:<slot>` (slot = action name + recordId, e.g. `al:Vx3…:arm_wax_fill.cycle_fill:Loop42`) |
| `itx` | `inventory_transactions` | `itx:<step>:<runId>:<cartId or partNumber>` | `itx:<eventId>:<slot>` |
| `btx` | `bucket_transactions` | — | `btx:<eventId>:<type>:<cycleId>` |
| `sc` | `sync_conflicts` | — | `sc:<eventId>:<slot>` |

`slot` strings are built by the writer from stable inputs only (action, record id, part number), never from time or
random values, so a replay computes the same id. Ids are ≤ 200 chars (inferred safe; Mongo's `_id` limit is the
1 KB index key bound).

`audit_log` rows written from events can be listed by prefix (`{ _id: /^al:<eventId>:/ }` is an index-backed prefix
scan on `_id`), so the AuditLog schema (`src/lib/server/db/models/audit-log.ts`, shared with the research app) does
**not** change: line provenance goes into `newData` (`sourceEventId`, `lineId`, `seq`, `deviceId`, `swVersion`,
`receivedAt`, `timeAdjusted?`).

### 6.2 Audit rows

Every audit helper on the event path gains an optional `ctx`:

- `audit()` in `arm-wax-fill.ts:222` → `audit(user, action, tableName, recordId, newData, ctx?)`.
  With `ctx`: `_id = effectId('al', ctx, `${action}:${recordId}`)`, `changedAt = ctx.at`, `changedBy = ctx.actor.username`,
  `newData` gets the provenance fields. Insert; on `isDuplicateKey` return (already written). `logChangesFromAudit` is
  skipped when `ctx` is set (the line never applies Setup/calibration changes).
- `audit()` in `bucket-service.ts:332` → same optional trailing `ctx`, same rules.
- The inline `AuditLog.create` calls in `advanceCartsToWaxFilled` (`run-lifecycle-records.ts:256`) and
  `finalizeReagentRun` (`:462`) and `finishConfirm` (`:1339`) take `_id`/`changedAt` from `ctx` when given.

Without `ctx` nothing changes (random `_id`, server time).

### 6.3 `recordTransaction`: idempotency key, event time, one narrow transaction

New optional fields on `RecordTransactionParams` (`inventory-transaction.ts:37-53`):

```ts
/** Stable key of this debit/credit. Same key ⇒ applied at most once. */
idempotencyKey?: string;      // e.g. 'wax_filling:<runId>:<cartId>' or an effectId slot
/** Domain time of the movement (performedAt). Defaults to now. */
at?: Date;
/** Line provenance, stored on the row. */
sourceEventId?: string;
lineId?: string;
```

Behaviour when `idempotencyKey` is set:

1. `_id = 'itx:' + idempotencyKey`.
2. If a row with that `_id` exists → return its id, **no `$inc`**, no low-inventory notification.
3. Otherwise, inside `mongoose.connection.transaction(async (session) => …)`:
   `PartDefinition.findOneAndUpdate({ _id }, { $inc }, { new: true, lean: true, session })` then
   `InventoryTransaction.create([{ _id, … }], { session })`. If the insert raises a duplicate key (a concurrent apply won
   the race), the transaction aborts — the `$inc` rolls back — and the function returns the existing id.
4. The supply-check and low-inventory side effects (`:85-114`) run only after a committed transaction.
5. `performedAt = params.at ?? now`; new field `recordedAt = now` (server time) is always written (both paths).

This is the only multi-document transaction the program introduces (LINE-00 D-08): a counter and its ledger row cannot
be made jointly idempotent otherwise, because the ledger is immutable and the counter is not keyed. Atlas replica sets
support transactions (inferred: the cluster is Atlas; to be verified on the dev cluster, OQ-1). **Fallback** when
transactions are unavailable (`LINE_INV_TXN=off`, or the driver error "Transaction numbers are only allowed on a replica
set member"): insert the ledger row first, then `$inc`. A crash between the two under-counts by one instead of
double-counting; `scripts/line/reconcile-part-counts.ts` (new, read-only report) lists parts whose `inventoryCount`
disagrees with the ledger sum since a given date.

Without `idempotencyKey`, behaviour is exactly today's plus the `recordedAt` field.

`recordTransactionBatch` (`:147-154`) passes the new fields through unchanged.

### 6.4 `consumeCarts`: membership is the guard

New signature (backward compatible): `consumeCarts(input: ConsumeInput & { ctx?: ApplyContext })`.

Replace `:1257-1272` with:

1. Read the cycle (as today); pass/stage checks unchanged (`:1253-1256`).
2. For the requested `ids`, split into `members` and `nonMembers` from the read.
3. For each `nonMember`: if a `BucketTransaction` exists with `{ cycleId, type: 'consume', relatedId: waxRunId,
   cartridgeIds: id }` the cart was already consumed for this run → treat as **already applied** (skip). Otherwise throw
   `BucketError("Not in …")` exactly as today.
4. Consume members with one atomic update whose filter *is* the guard:
   ```ts
   BucketCycle.updateOne(
     { _id: cycle._id, status: 'open', cartridgeIds: { $all: members } },
     [{ $set: {
         cartridgeIds: { $setDifference: ['$cartridgeIds', members] },
         quantity: { $max: [0, { $subtract: ['$quantity', members.length] }] }
     } }]
   )
   ```
   `modifiedCount === 0` → re-read and retry once with the fresh membership (another consumer took some); if still 0 and
   the remaining ids are now non-members, go to step 3 for them.
5. Ledger row via `logTx` with new optional `id` and `at`: with `ctx`, `id = effectId('btx', ctx, 'consume:' + cycleId)`
   and `createdAt = ctx.at`; duplicate key ⇒ skip. `qtyBefore`/`qtyAfter` come from the update's pre/post image
   (`findOneAndUpdate` with `returnDocument: 'before'` in place of `updateOne`).
6. `audit(…, ctx)` per §6.2.
7. `closeCycle(cycle, 'consumed', user, waxRunId, ctx?)`: its update becomes conditional
   `{ _id, status: 'open', quantity: 0 }`; `matchedCount === 0` ⇒ already closed ⇒ skip the release ledger row,
   custody release and audit. `closedAt = ctx?.at ?? now`.

The atomic quantity update is always on (§6.7 fix F1); steps 3, 5-with-id and the `ctx` timestamps only with `ctx`.

Return value gains `alreadyConsumed: string[]` (additive).

### 6.5 `attachCart` (cycleDecide): claim first, with a precondition

`attachCart` (`arm-wax-fill.ts:2835-2880`) is exported as `attachCartToWaxRun` (same body, the old private name kept
as an alias so `cycleDecide` is untouched) and gains `ctx?: ApplyContext`. New order:

1. Read the cart (as today). Missing + test mode → synthetic upsert (`:2846-2850`), with `backing.recordedAt = ctx?.at ?? now`.
2. Already `wax_filling` on this `waxRunId` → return (as today, `:2852-2853`).
3. **Claim** with a precondition:
   ```ts
   CartridgeRecord.updateOne(
     { _id: barcode, status: 'backing' },
     { $set: { status: 'wax_filling', 'waxFilling.runId': waxRunId, …robot/position/operator as today…,
               'waxFilling.attachedAt': ctx?.at ?? now, 'waxFilling.sourceEventId': ctx?.sourceEventId } }
   )
   ```
   `matchedCount === 0`: re-read. If now `wax_filling` on this run → return (a concurrent apply). Otherwise:
   - without `ctx`: throw `ArmWaxFillError("Cartridge … is at "<status>" — only backed carts …", 409)` (same message as
     `:2855`); `cycleDecide` routes it to the fail route as today (`:2714-2716`).
   - with `ctx`: `recordConflict({ kind: 'precondition_failed', resourceType: 'cartridge_records', resourceId: barcode,
     expected: { status: 'backing' }, actual: { status, waxFillingRunId } })` and return `{ attached: false, conflict }`.
4. Consume from open passes (`:2857-2865`) with `consumeCarts({ …, ctx })`. If it throws `BucketError`, **compensate**:
   `CartridgeRecord.updateOne({ _id: barcode, status: 'wax_filling', 'waxFilling.runId': waxRunId },
   { $set: { status: 'backing' }, $unset: { waxFilling: '' } })`, then rethrow (no ctx) or record a
   `precondition_failed` conflict on `bucket_cycles` (ctx).
5. Return `{ attached: true }`.

`cycleDecide` keeps calling it exactly as today; its subsequent `WaxFillingRun.updateOne($addToSet)` (`:2713`) is
already idempotent.

New cart fields (`cartridge-record.ts:63-67`, `waxFilling`): `attachedAt: Date`, `sourceEventId: String`.

### 6.6 Run-lifecycle writers

**`advanceCartsToWaxFilled(run, cartIds, user, via, ctx?)`** (`run-lifecycle-records.ts:201`):

- `at = ctx?.at ?? new Date()`; set `waxFilling.runEndTime = at`, `waxFilling.recordedAt = new Date()` (server).
  Without `ctx` both are the same `now`, as today.
- With `ctx`, the bulk filter adds `'waxFilling.runId': String(run._id)` (the line attached every cart itself, so a
  cart on another run is a conflict, not a steal). Without `ctx` the filter is unchanged (the legacy wizard path may
  load carts without a run id — inferred; not changed here).
- After the bulk write, determine the carts this call advanced:
  `CartridgeRecord.find({ _id: { $in: safeIds }, status: 'wax_filled', 'waxFilling.runId': run._id }).select('_id')`.
- Consumption: for each of those carts `recordTransaction({ …, idempotencyKey: `wax_filling:${run._id}:${cid}`, at,
  sourceEventId: ctx?.sourceEventId, lineId: ctx?.lineId })`. The natural key makes this a no-op on any repeat, from any
  path (§6.7 fix F2).
- With `ctx`, every requested cart that is neither advanced nor already `wax_filled` on this run becomes a
  `precondition_failed` conflict (expected `wax_filling` on run R, actual status/run).
- Audit row per §6.2.

**`finishConfirm(kind, run, obs, user, line, ctx?)`** (`:1308`): `capturedAt = ctx?.at ?? now`; passes `ctx` to
`advanceCartsToWaxFilled`; the wax-run completion `WaxFillingRun.findByIdAndUpdate` (`:1371`) becomes
`updateOne({ _id: runId, status: { $ne: 'completed' } }, …)` with `runEndTime = at`, `robotReleasedAt = at`. The
`Line` type (`'queue' | 'tailnet'`, imported from `$lib/opentrons/ot2-protocol` at `run-lifecycle-records.ts:55`) is
**not** widened, to avoid touching shared client code: callers with `ctx` pass `'queue'`, and the audit row's
`newData.line` is written as `'line-controller'` whenever `ctx` is present.

**`revertToBacked(…, ctx?)`** (`:1516`) and **`stopConfirm(…, ctx?)`** (`:1560`): pass `ctx` through to `returnCarts`
(audit/ledger ids, `at`) and audit rows. The existing `find` precondition (`:1523-1533`) already makes the revert
idempotent.

**`finalizeReagentRun(runId, user, trigger, ctx?)`** (`:288`):

1. Compute the fill-lot deck number **before** finalizing: `FillLot.findOneAndUpdate({ _id: run.fillLotId },
   { $addToSet: { runIds } }, { new: true })` → `deckNumber`.
2. Finalize with a conditional update that is the idempotency guard and carries `deckNumber` in the same `$set`:
   `ReagentBatchRecord.findOneAndUpdate({ _id: runId, finalizedAt: { $exists: false }, status: { $ne: 'Completed' } },
   { $set: { status: 'Completed', finalizedAt: at, runEndTime: at, robotReleasedAt: at, deckNumber } }, { new: true })`.
   `null` ⇒ already finalized ⇒ `return { ok: true }` (no second consumption). The Sacred middleware's pre-hook reads the
   doc first and sees it unfinalized, so this single update is allowed.
3. Delete the post-finalize `updateOne({ $set: { deckNumber } })` at `:344`.
4. Tube and top-seal consumption get `idempotencyKey`s `reagent_filling:${runId}:PT-CT-107` and
   `top_seal:${runId}:PT-CT-113`.
5. `fillDate`/`recordedAt` stamps: `fillDate = at`, `recordedAt = now`.

This overlaps the charter's Phase-0 fix ("reagent `deckNumber` written after finalize", README §4). If the Phase-0
branch lands on master first, this PRD rebases onto it and adds only `ctx`/`at`/idempotency keys. A one-off backfill
for the 11+ runs missing `deckNumber` is Phase-0's job (it must use the Sacred `corrections` pattern or
`allowFinalized` with an AuditLog row, not a raw update).

### 6.7 Always-on fixes (no `ctx` needed)

These change behaviour for today's paths, only in failure/race cases. They are listed separately in REASSEMBLY.md so they
can be split onto a small master branch if Jacob prefers (OQ-3).

| Id | Fix | Today's visible effect | After |
|---|---|---|---|
| F1 | `consumeCarts` atomic quantity update (§6.4 step 4) | concurrent consumes can leave `quantity` too high | exact |
| F2 | `advanceCartsToWaxFilled` debits only carts it advanced, with a natural key (§6.6) | repeat calls double-debit PT-CT-105 | at most one debit per cart per run |
| F3 | `attachCart` claims with `status: 'backing'` precondition and compensates a failed consume (§6.5) | a racing status change is overwritten | 409 → fail route, as for a non-backed cart |
| F4 | `finalizeReagentRun` conditional finalize + `deckNumber` before finalize (§6.6) | racing triggers double-debit tubes/sheets; `deckNumber` never stored | single finalize; `deckNumber` stored |

### 6.8 Event time

`eventTime(env, bounds)`:

- `clockOffsetMs` = controller clock − reference clock (positive = controller ahead), measured by the LC against the
  `serverTime` in lease-renew responses (LINE-03). `at = lineTime − clockOffsetMs`. If `clockOffsetMs` is `null`
  (unknown; see Proposed contract changes), `at = lineTime`.
- Bounds: if `at > receivedAt + 5 min` → `at = receivedAt`, `timeAdjusted.reason = 'future'`. If the job is known and
  `at < job.createdAt − 5 min` → `at = job.createdAt`, reason `before_job`. No other clamping: a 3-day-old event after a
  long outage keeps its 3-day-old time.
- `at` is **never** used to order application (only `seq`, §6.9). It only stamps records.

Fields that take `at` vs server time:

| Record | Event time (`at`) | Server time |
|---|---|---|
| `inventory_transactions` | `performedAt` | `recordedAt` (new) |
| `bucket_transactions` | `createdAt` | `recordedAt` (new) |
| `audit_log` | `changedAt` | `newData.receivedAt` |
| `cartridge_records.waxFilling` | `attachedAt` (new), `runEndTime` | `recordedAt` |
| `wax_filling_runs` | `runEndTime`, `robotReleasedAt` | `updatedAt` (timestamps) |
| `reagent_batch_records` | `finalizedAt`, `runEndTime`, `robotReleasedAt` | `updatedAt` |
| `sync_conflicts` | `eventAt` | `detectedAt` |

### 6.9 Ordering rules per `lineId`

These are normative for LINE-03's applier.

- **O1 — Apply in `seq` order.** Events of one line are applied strictly in ascending `seq`. Never by `lineTime`.
- **O2 — Store everything, apply contiguously.** Every well-formed, authenticated event is stored on receipt, even
  past a gap. The applier stops at the first missing `seq`; later stored events wait. `ackSeq` = highest contiguous
  *stored* `seq`; `appliedSeq` = highest contiguous *processed* `seq` (applied, no-op, or turned into a conflict).
- **O3 — Duplicates are no-ops.** Same `eventId`, same `seq`, same body hash ⇒ already stored, acked, not re-applied.
- **O4 — Reused `seq` halts the line.** Same `seq`, different `eventId` (or same `eventId`, different body hash) ⇒
  `seq_conflict` conflict, ingest for that line refuses further batches with `409 SEQ_CONFLICT` until an admin clears
  it. Reuse means the LC's log is corrupt; guessing is worse than stopping.
- **O5 — A cart conflict does not block the line.** A `precondition_failed`/`not_found` conflict on one record is
  recorded and the applier moves on to the next `seq`.
- **O6 — A job-level failure holds that job only.** If `job.started` (or any event of kind `blocking` in the LINE-03
  catalog) cannot be applied, the job is marked `conflicted`; its later events are stored with
  `applyStatus: 'held'` (and one `held` conflict row for the job, not one per event) until a human resolves the job.
  Events of other jobs on the same line continue.
- **O7 — Lease epoch.** Events whose lease epoch is older than the job's current epoch (lease was broken) are stored
  with `applyStatus: 'quarantined'` and a `lease_stale` conflict; never auto-applied (LINE-03 §lease).
- **O8 — One applier per line at a time.** The applier takes a per-line lock (`line_cursors.applyLock`, LINE-03)
  with a conditional `findOneAndUpdate`; a concurrent invocation stores its batch and returns without applying.
- **O9 — No cross-line ordering.** Lines are independent. Contention with humans (bucket board, scrap) is handled by
  preconditions (§6.4–6.6), not ordering.
- **O10 — Retries are by `seq`, not by effect.** Re-applying an event re-runs *all* its effects; each effect is a
  no-op if already done (§6.1–6.6). There is no per-effect "done" bookkeeping.

### 6.10 `SyncConflict` model and service

New model `src/lib/server/line/models/sync-conflict.ts`, collection `sync_conflicts`:

```ts
{
  _id: String,                         // effectId('sc', ctx, slot) — deterministic, so a replay does not duplicate
  lineId: { type: String, required: true },
  jobId: String,
  eventId: { type: String, required: true },
  seq: Number,
  eventType: String,                   // 'cart.accepted', …
  deviceId: String,
  kind: { type: String, required: true, enum: [
    'precondition_failed',  // record not in the expected state
    'not_found',            // referenced record does not exist (and test mode does not synthesize it)
    'invalid_payload',      // schema/semantic validation failed
    'unknown_device',       // deviceId not an active LineDevice of this line (LINE-02)
    'lease_stale',          // event from a broken lease epoch (quarantined)
    'line_mismatch',        // event lineId ≠ credential lineId
    'seq_conflict',         // O4
    'held',                 // O6: job held behind a blocking conflict
    'writer_error'          // unexpected exception in a writer (message only, no stack)
  ] },
  resourceType: String,                // 'cartridge_records' | 'bucket_cycles' | 'wax_filling_runs' | 'arm_wax_fill_runs' | 'line_jobs' | …
  resourceId: String,
  expected: Schema.Types.Mixed,        // e.g. { status: 'backing' }
  actual: Schema.Types.Mixed,          // e.g. { status: 'scrapped' }
  message: String,                     // operator-readable, ≤ 500 chars
  eventAt: Date,                       // ctx.at
  detectedAt: { type: Date, required: true },
  operator: { _id: String, username: String },   // from the event
  status: { type: String, enum: ['open', 'resolved', 'dismissed'], default: 'open' },
  resolution: {
    action: { type: String, enum: ['reapplied', 'correction', 'manual_fix', 'dismissed'] },
    note: String,
    by: { _id: String, username: String },
    at: Date,
    auditLogId: String
  },
  occurrences: { type: Number, default: 1 }     // bumped when the same conflict is re-detected on a replay
}  // { timestamps: true }, subdocs _id: false
```

Indexes (declared on the schema, created via `scripts/ensure-indexes.ts --apply`):

- `{ status: 1, detectedAt: -1 }` — the conflict page's default list
- `{ lineId: 1, seq: 1 }`
- `{ jobId: 1, status: 1 }`
- `{ resourceType: 1, resourceId: 1 }` — "conflicts for this cart" on the cart page
- `{ eventId: 1 }`

Service `src/lib/server/line/conflicts.ts`:

- `recordConflict(ctx, c)`: insert with deterministic `_id`; on duplicate key `$inc: { occurrences: 1 }`;
  adds to `ctx.conflicts`.
- `resolveConflict(user, id, action, note)`: `requirePermission(user, …)` is the caller's job (LINE-10); conditional
  update `{ _id, status: 'open' }` → `resolved`/`dismissed`, AuditLog row (`tableName: 'sync_conflicts'`), returns the
  updated row. `reapplied` re-runs the event through the applier (LINE-03 `reapplyEvent`), which must now succeed or
  produce a new conflict.

Not immutable (resolution is a one-time conditional update), but no delete path exists.

### 6.11 What does NOT change

- `ArmWaxFillRun` cycle writes (`patchCycle`, `arm-wax-fill.ts:1923`) are operational mirror state; LINE-03's applier
  writes them for line jobs with its own rules.
- `logChangesFromAudit` / Change Log: not on the event path.
- `WaxFillingRun $addToSet cartridgeIds` (`:2713`): already idempotent.
- `protectLockedCarts` (`src/lib/server/manufacturing/locked-cartridges.ts:54`): unchanged; its own audit rows get no
  `ctx` (it fires only for locked carts, which a line job's allow-list excludes — inferred; recorded as a conflict by the
  caller if it ever blocks a line cart).

## 7. Data model changes

| Collection / model file | Change | Index (via `scripts/ensure-indexes.ts`) |
|---|---|---|
| `inventory_transactions` (`src/lib/server/db/models/inventory-transaction.ts`) | add `recordedAt: Date`, `sourceEventId: String`, `lineId: String` | `{ sourceEventId: 1 }` partial `{ sourceEventId: { $type: 'string' } }` |
| `bucket_transactions` (`src/lib/server/db/models/bucket-transaction.ts`) | add `recordedAt: Date`, `sourceEventId: String` | `{ cycleId: 1, type: 1, relatedId: 1 }` (the §6.4 step 3 "already consumed" lookup) |
| `cartridge_records` (`src/lib/server/db/models/cartridge-record.ts`) | add `waxFilling.attachedAt: Date`, `waxFilling.sourceEventId: String` | none |
| `audit_log` | none (provenance in `newData`, deterministic `_id` prefix) | none |
| `sync_conflicts` (new) | §6.10 | five listed in §6.10 |

All additions are optional fields; existing documents validate unchanged. `cartridge_records` and `audit_log` are
shared with the research app; adding optional fields is safe there (it reads, it does not validate BIMS fields —
inferred from the shared-collection note in `scripts/ensure-indexes.ts:11-12`).

`scripts/ensure-indexes.ts` gains one import line so it sees the line models (same pattern as the BIMS API rate-limit
model, `:19`): `import '../src/lib/server/line/models/index.js';`.

## 8. Existing files touched

| File | Change | Size |
|---|---|---|
| `src/lib/server/services/inventory-transaction.ts` | `idempotencyKey`, `at`, `sourceEventId`, `lineId` params; transaction path; `recordedAt` | ~50 lines |
| `src/lib/server/db/models/inventory-transaction.ts` | 3 fields, 1 index | ~5 lines |
| `src/lib/server/services/bucket-service.ts` | `consumeCarts` body (F1 + ctx), `logTx` optional `id`/`at`, `audit` optional `ctx`, `closeCycle` conditional + `ctx`, `returnCarts` optional trailing `ctx` (ledger/audit ids + `at` only; its logic is unchanged) | ~70 lines |
| `src/lib/server/db/models/bucket-transaction.ts` | 2 fields, 1 index | ~4 lines |
| `src/lib/server/arm-wax-fill.ts` | `audit` optional `ctx`; `attachCart` → exported `attachCartToWaxRun` with claim-first order (F3) and `ctx` | ~45 lines |
| `src/lib/server/db/models/cartridge-record.ts` | 2 fields in `waxFilling` | ~2 lines |
| `src/lib/server/opentrons/run-lifecycle-records.ts` | `advanceCartsToWaxFilled` (F2 + ctx), `finishConfirm` ctx + conditional completion, `revertToBacked`/`stopConfirm` ctx pass-through, `finalizeReagentRun` (F4 + ctx) | ~80 lines |
| `scripts/ensure-indexes.ts` | one import line | 1 line |

Every touched function keeps its existing positional parameters; new parameters are optional and trailing.

## 9. New files

- `src/lib/server/line/apply-context.ts` — `ApplyContext`, `effectId`, `naturalId`, `eventTime`, `isDuplicateKey`.
- `src/lib/server/line/conflicts.ts` — `recordConflict`, `resolveConflict`, `ConflictSink` implementation.
- `src/lib/server/line/ordering.ts` — pure `planApply(cursor, storedEvents)` implementing O1–O8 (no DB), used by
  LINE-03's drain.
- `src/lib/server/line/models/sync-conflict.ts` — model.
- `src/lib/server/line/models/index.ts` — registers line models (this PRD: `SyncConflict`; LINE-02/03 add theirs).
- `scripts/line/reconcile-part-counts.ts` — read-only report (§6.3 fallback).
- Tests in §11.

## 10. Feature flag behaviour

- No new flag gates the `ctx` paths: they are reachable only from the applier, which is behind
  `LINE_CONTROLLER_ENABLED` (LINE-03). With the flag off, no code passes a `ctx`, so every writer runs today's path.
- `LINE_INV_TXN` (env, default `on`): `off` selects the insert-first fallback in §6.3. Only meaningful when an
  `idempotencyKey` is passed (F2 passes one on today's path too).
- Fixes F1–F4 are unflagged (§6.7). If Jacob wants them flagged, wrap each in `env.LINE01_FIXES !== 'off'` (default on);
  see OQ-3.

## 11. Test plan (vitest, `npm run test:unit`, models mocked — no DB, same style as `run-lifecycle-records.test.ts`)

| File | Cases |
|---|---|
| `src/lib/server/line/apply-context.test.ts` | `effectId` deterministic for same inputs, differs per slot; no `:` collisions with nanoid alphabet; `eventTime` offset math (positive/negative/null offset); future clamp; before-job clamp; 3-day-late event keeps its time; `isDuplicateKey` on `code 11000`, `writeErrors[]`, and non-dup errors |
| `src/lib/server/services/inventory-transaction.test.ts` | no key ⇒ today's behaviour (random id, one `$inc`); with key ⇒ `_id = itx:<key>`; second call with same key ⇒ no `$inc`, returns same id; duplicate on insert inside the transaction ⇒ abort (mock asserts `$inc` rolled back) and returns existing id; `performedAt = at`, `recordedAt = now`; fallback order with `LINE_INV_TXN=off`; low-inventory notify fires once |
| `src/lib/server/services/bucket-service.consume.test.ts` | F1: filter contains `$all` membership, pipeline floors at 0; two concurrent consumers (mock returns `modifiedCount 0` then fresh membership) ⇒ exact quantity; replay of a consumed barcode with ledger row ⇒ no-op + `alreadyConsumed`; non-member without ledger row ⇒ `BucketError` (today's message); `ctx` ⇒ ledger `_id = btx:<eventId>:consume:<cycleId>`, `createdAt = at`; `closeCycle` second call ⇒ no second release row |
| `src/lib/server/arm-wax-fill.attach-cart.test.ts` | claim filter includes `status: 'backing'`; claim miss + cart now `wax_filling` on same run ⇒ success; claim miss + other status ⇒ 409 without ctx / `precondition_failed` conflict with ctx; consume `BucketError` ⇒ compensating revert filter `{status:'wax_filling', 'waxFilling.runId'}`; synthetic upsert idempotent; `cycleDecide` path unchanged (fail route on 409) |
| `src/lib/server/opentrons/run-lifecycle-records.apply.test.ts` | F2: consumption only for carts found `wax_filled` on the run after the write; repeat call ⇒ zero new `$inc` (natural key); `ctx` adds `waxFilling.runId` to filter and raises conflicts for carts not advanced; `finishConfirm` conditional completion; F4: finalize filter has `finalizedAt: {$exists:false}`; `deckNumber` in the finalize `$set`; no post-finalize `updateOne`; second finalize ⇒ no tube/sheet consumption; `ctx.at` stamped on `finalizedAt`/`fillDate` |
| `src/lib/server/line/conflicts.test.ts` | deterministic id; duplicate ⇒ `occurrences` +1; `resolveConflict` conditional on `open`; second resolve ⇒ 409; audit row written without secrets |
| `src/lib/server/line/ordering.test.ts` | pure `planApply(cursor, storedEvents)` (`src/lib/server/line/ordering.ts`, new here; LINE-03's drain calls it): contiguous apply; gap stops; duplicates no-op; reused seq ⇒ halt; held job does not block other jobs |
| `src/lib/server/db/middleware/sacred.test.ts` (existing, extended) | a conditional finalize update on an unfinalized doc passes `checkFinalized`; a later update throws (documents the §4.5 root cause) |

Regression: the existing suites `src/lib/server/opentrons/run-lifecycle-records.test.ts` and
`src/lib/server/arm-loop-drive.test.ts` must pass unchanged. `npm run check` error count ≤ master baseline.

Optional, opt-in integration suite (not run in CI by default): `tests/line-db/writers.idempotency.test.ts` with
`tests/vitest.line-db.config.ts`, against a **local** throwaway MongoDB replica set (docker `mongo:7 --replSet rs0`),
never Atlas. It verifies the real unique-`_id` and transaction behaviour that mocks cannot. See OQ-2.

## 12. Hardware assumptions

None. This PRD is cloud-only. (It depends on LC behaviour — monotonic `seq`, accurate `clockOffsetMs` — which LINE-04
specifies; those are software properties, not hardware assumptions.)

### Proposed HA entries

None.

## 13. Rollout & fallback

1. Land on `feat/line-controller`; run unit suites; `npm run check` at or below baseline.
2. Optionally split F1–F4 onto a small branch off master (OQ-3) and merge first; then rebase this branch.
3. Merge LINE-01 to master (backward compatible). Run `scripts/ensure-indexes.ts` (report) then `--apply` for the
   new indexes. Note it in `progress.txt` and REASSEMBLY.md.
4. Watch for a week: `npx tsx scripts/line/reconcile-part-counts.ts --since <merge date>` shows no new drift; no new
   409s on the Run tab beyond genuine non-backed carts (F3).
5. Fallback: every change is in a small number of functions; revert the commit. Data written in the meantime is
   forward compatible (optional fields, string ids).

## 14. Acceptance criteria

1. With no `ctx`, all existing unit tests pass unchanged and a browser-driven loop behaves identically (manual check
   on a rehearsal loop, recorded in `progress.txt`).
2. Applying the effects of a recorded arm wax loop's events twice (unit test fixtures built from one real loop's audit
   rows) yields identical `inventoryCount`, `bucket_cycles.quantity`, ledger rows, audit rows and cart statuses as
   applying them once.
3. A cart moved to `scrapped` between `cart.accepted` being produced and applied produces exactly one
   `precondition_failed` conflict and no status change.
4. `finalizeReagentRun` called twice concurrently (mocked race) finalizes once, consumes tubes/sheets once, and stores
   `deckNumber`.
5. Every record produced with a `ctx` carries `at` in its domain timestamp and server time in its `recordedAt`/receipt
   field (§6.8 table).
6. All new indexes are declared on schemas and listed in REASSEMBLY.md.

## 15. Proposed contract changes

- **PCC-01-1: `clockOffsetMs` is `number | null`.** The charter envelope shows `"clockOffsetMs": 0 // … when known`,
  which cannot distinguish "known to be 0" from "unknown". Propose `null` = unknown; `eventTime` then uses `lineTime`
  as-is. (Also listed in LINE-03.)
- **PCC-01-2: envelope gains `leaseEpoch`** (integer) so rule O7 can tell events produced under a broken lease from
  events produced under the job's current lease. Defined in LINE-03.
- **PCC-01-3: `scripts/line/` as a new-code location** (charter rule 2) for `reconcile-part-counts.ts`. Same as
  PCC-03-9; if refused, the script lives under `src/lib/server/line/scripts/`.

## 16. Open questions

- **OQ-1** Confirm the Atlas cluster tier supports multi-document transactions from Vercel functions with acceptable
  latency (expected yes; measure one `recordTransaction` with key on the dev cluster, read-only elsewhere).
- **OQ-2** Is a docker-based local Mongo integration suite acceptable in this repo (new dev dependency on docker, no new
  npm dependency), or should real-index behaviour be verified only by a manual script on a dev database?
- **OQ-3** Ship F1–F4 unflagged (recommended; they change only race/failure outcomes) or behind `LINE01_FIXES`?
- **OQ-4** Should `advanceCartsToWaxFilled` add the `waxFilling.runId` precondition on today's path too? It would stop a
  run from "stealing" a `wax_filling` cart of another run, but needs confirmation that the legacy wax wizard always
  sets `waxFilling.runId` at load (not verified here).
- **OQ-5** The 11+ reagent runs missing `deckNumber`: backfill under Phase-0 via Sacred corrections (recommended) or
  `allowFinalized` annotation?
