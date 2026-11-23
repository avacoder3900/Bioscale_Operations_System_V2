# LINE-10 — BIMS pages that respect line leases; mirror and conflict views

**Status:** Draft, 2026-11-23
**Owner:** Jacob
**Build now?** Yes (all BIMS code; vitest).
**Depends on:** LINE-01 (SyncConflict, apply-once), LINE-03 (lease record, Line API v1, applier). Used by LINE-09 (idle/maintenance
gating). Feeds LINE-12 (risk controls for H1 wrong cart filled, H6 record lost/duplicated).

---

## 1. Summary

When the line controller (LC) holds a lease on a line, it owns the robots, the arm and the carts in its job. Several BIMS pages and
API routes today assume a browser or BIMS itself is the only actor and will **change robot state or cart state underneath a running
job**: page loads that "self-heal" finished OT-2 runs, a Movement Log page that syncs every OT-2 on load, a maintenance-run opener
that stops any paused protocol run (which is exactly the state the LC's pausing protocol sits in between carts), bulk status tools, the
wax verdict API, bucket actions, robot pruning, and jog/teach/calibrate motion.

LINE-10 adds one server-side guard module (`src/lib/server/line/lease-guard.ts`), a cart reservation record, small flag-gated edits to
each racing route, a read-only mirror of the arm Run tab while the LC drives, and two new pages: `/line` (status) and
`/line/conflicts` (SyncConflict resolution). With `LINE_CONTROLLER_ENABLED` false every guard returns "not leased" without a database
query, so today's behaviour is unchanged.

## 2. Goals

- G1. No BIMS page load or action can stop, finalize, prune, re-sync or move hardware that a leased job is using.
- G2. No BIMS action can change the status, bucket membership or fill record of a cart reserved by a leased job, except through the
  LC's events (applier, LINE-03) or an explicit `line:admin` override that is audited.
- G3. Every refusal is understandable: says which line, which job, since when, last heartbeat, and what the operator can do instead.
- G4. Definition edits (Teach poses, Calibrate values, Animate keyframes, Setup) remain allowed and are clearly labelled "applies to
  the next job".
- G5. One helper, one set of tests; adding a new racing route later is a one-line call.

## 3. Non-goals

- Not the lease protocol itself (LINE-03 defines take/renew/expire/epoch). This PRD consumes it.
- Not the event applier (LINE-03) or apply-once/conflict recording (LINE-01).
- Not a security boundary against a malicious browser: client-side checks on the tailnet direct path (§5.6) are race prevention;
  the authoritative guard is server-side plus the LC's ownership of the device.
- No change to research-app or brevitest-cloud writers of `cartridge_records` (they do not touch carts in wax stages; inference —
  see Open questions).

## 4. Background (citations)

Racing code paths found by grep on master `c605aa7b` (worktree `feat/line-controller`):

1. **Wax wizard self-heal on page load** — `src/lib/server/manufacturing/wax-wizard.ts:164-195`: if a `WaxFillingRun` is `Running`
   with an `opentronsRunId` and no final status, the load polls the robot and, on `succeeded`, calls `advanceCartsToWaxFilled`,
   completes the run and sets the run record. Also `reconcileStartIntent` at `:156-162`. Called from the Robots board
   (`src/routes/manufacturing/cart-mfg/(robots)/robots/+page.server.ts:67,81`) and the wax-filling page
   (`(robots)/wax-filling/+page.server.ts:83`). The arm loop creates exactly such a `WaxFillingRun`
   (`src/lib/server/arm-wax-fill.ts:1851-1875`, `armWaxFill: { loopId, oneRunPerLoop: true }`).
2. **Reagent wizard self-heal** — `src/lib/server/manufacturing/reagent-wizard.ts:165-197` (finalizes via `finalizeReagentRun`), and
   `reconcileStartIntent` at `:156-163`. Called from the Robots board (`robots/+page.server.ts:70,88`) and reagent-filling
   (`(robots)/reagent-filling/+page.server.ts:65`). Diluent wizard has the same pattern (`src/lib/server/manufacturing/diluent-wizard.ts`).
3. **Finish/stop confirm** — `src/lib/server/opentrons/run-lifecycle-records.ts:1308` `finishConfirm` (auto-advance at `:1363`) and
   `:1560` `stopConfirm` (smart-abort advance at `:1588`).
4. **Arm Run tab** — every loop step is a form action (`src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts:97-466`):
   `saveSetup`, `switchRobot`, `saveAnimations`, `addToLibrary`, `deployProtocol`, `setNextTip`, `startLoop`, `resumeArmDriver`,
   `awaitParked`, `cycle*`, `loopFinish`, `stopLoop`, `haltLoop`, `haltHomeGantry`, `resetLoop`, `cancelBlockingRun`, `failLoop`;
   plus `playback`/`settle` from `sharedAnimateActions`. Loop driver field: `ArmWaxFillRun.driver` default `'browser'`
   (`src/lib/server/db/models/arm-wax-fill-run.ts:124`); arm-pi hand-off in `src/lib/server/arm-loop-drive.ts:159-173`.
   Arm-Pi drive endpoints: `src/routes/api/robot-arm/wax-fill/drive/+server.ts`, `.../driver/+server.ts`.
5. **Movement Log sync on load** — `src/routes/manufacturing/cart-mfg/robot-arm/maintenance/moves/+page.server.ts:46-50`
   (`syncOt2Robot` for every active OT-2, 6 s budget, on every page view).
6. **Maintenance run opener stops paused protocol runs** — `clearStaleProtocolRun`
   (`src/lib/opentrons/ot2-protocol.ts:466-483`): a non-terminal, non-active run (paused, idle, blocked-by-open-door…) is stopped and
   deleted unless `keepProtocolRun`. Only caller: `openMaintenanceRun` (`:486`, call at `:506`), reached from
   `src/lib/server/opentrons/maintenance.ts:29-30` → `src/routes/api/opentrons-lab/robots/[id]/maintenance/+server.ts`, and from the
   `mx.open` verb (`ot2-protocol.ts:761-774`) used by browser sessions on Deck Calibration
   (`src/routes/manufacturing/cart-mfg/deck-calibration/+page.svelte:9`) and Stage Calibrate
   (`src/routes/manufacturing/cart-mfg/robot-arm/calibrate/stage/+page.svelte`). Browser sessions may call the robot **directly**
   over the tailnet (`src/lib/opentrons/direct-client.ts:1-30`), bypassing BIMS routes.
7. **Robot prune** — `pruneRobotStore` (`src/lib/server/opentrons/robot-prune.ts`), called at loop end
   (`src/lib/server/arm-wax-fill.ts:3200-3212`).
8. **Cart status tools** — Quick Wax Fill `fill` (`src/routes/manufacturing/cart-mfg/quick-wax-fill/+page.server.ts:35`), State Change
   `changeState` (`state-change/+page.server.ts:90`, already guards protected carts via `findProtectedCarts`,
   `src/lib/server/manufacturing/protected-carts.ts:42`), Scrap `removeWaxStoredCartridges` `:54`, `removeFromBackingLot` `:137`,
   `previewWaxFilledScrap` `:277`, `scrapWaxFilledExcept` `:301`.
9. **Wax verdict** — `src/routes/api/cv/wax-verdict/+server.ts:21-83` (guarded `updateOne({_id, status: from})` at `:68`), used by
   Wax Reject (`wax-reject/+page.svelte:477`) and Wax Inspect (`wax-inspect/+page.svelte:573`). Their `+page.server.ts` files have
   loads only.
10. **Bucket board** — `src/routes/manufacturing/cart-mfg/buckets/+page.server.ts`: `audit` `:134`, `looseScan` `:171`,
    `looseResolve` `:181`, `start` `:228`, `scanIn` `:249`, `unscan` `:260`, `thermosealToggles` `:273`, `finishRoll` `:290`,
    `advance` `:304`, `pull` `:329`, `moveToOven` `:343`; service `src/lib/server/services/bucket-service.ts`. The arm loop draws
    scanned carts from their bucket (note text at `arm-wax-fill.ts:1863-1870`).
11. **Wax/reagent filling pages** — `(robots)/wax-filling/+page.server.ts` actions `createRun` `:117` … `recordWaxRunNote` `:857`
    (incl. `startRun` `:482`, `cancelRun` `:721`, `abortRun` `:735`, `resetToLoading` `:631`); reagent-filling `createRun` `:73` …
    `forceAdvanceStage` `:832`. Both already call `checkRobotConflict` (`src/lib/server/manufacturing/resource-locks.ts:31-50`).
12. **Teach / Calibrate / Animate / Maintenance motion** — Teach (`robot-arm/teach/+page.server.ts`: `poseWithLeader`, `playMoveSet`,
    `playSequence`, `...sharedAnimateActions` incl. `holdArm`, `goToPose`, `...conveyorActions`), `teach/moveset/[id]` (`play`,
    `saveToPi`), `teach/sequence/[id]` (`play`, `stop`, `settle`, `playback`, `saveToPi`), Calibrate Arm (`calibrate/arm`:
    `checkHome`, `stopReturn`, `closeClaw`, `returnHome`, `saveCalibration`, `updateHoming`), Calibrate Stage (`calibrate/stage`:
    `switchRobot`, `resetLoop`, `dryFillRecord`, save* actions), Maintenance Jog (`maintenance/jog`: `jog`, `torqueOn`, `torqueOff`,
    `jogJoint`, `reloadCalibration`, `resetBacklash`), Control (`maintenance/control`: `startTeleop`, `startRecord`, `startReplay`,
    `stop`), Tests (`maintenance/tests`: `run`), Cleanup (`maintenance/cleanup/[id]`: `moveArm`, `saveToPi`), Sync Zero
    (`maintenance/sync-zero`: `capture`, `capturePose`). Shared actions: `src/lib/server/robot-arm-animate-actions.ts`.
13. **Robot-arm and OT-2 APIs that move or reset hardware** — `src/routes/api/robot-arm/{stop,torque,animate/live,trigger-replay,session,ot2-commands,ot2-link}/+server.ts`;
    `src/routes/api/opentrons-lab/robots/[id]/{home,runs,runs/[rid]/actions,maintenance,maintenance/[runId]/*,force-reset,restart-server,verb,relay,protocols,lights}/+server.ts`;
    `src/routes/api/opentrons-lab/robots/[id]/bridge-token/+server.ts` (mints daemon-job tokens, `:40-78`);
    `.../connection/+server.ts` (tells the browser which line to use, already returns `busy`).
14. **Equipment** — `src/routes/equipment/robots/+page.server.ts` `updateRobot`, `toggleActive`, `deleteRobot`.
15. Cron: `src/routes/api/cron/robot-link-daily/+server.ts` (reads robot link samples; inference: read-only), `purge-robot-arm-archive`
    (archive only). Listed for review, no guard proposed unless review shows robot calls.

Existing guard patterns to follow: `checkRobotConflict` returns a message string or null (`resource-locks.ts:48`);
`findProtectedCarts` is a pure lookup used before bulk writes (`protected-carts.ts:1-20`); customer-held helpers in
`src/lib/server/manufacturing/locked-cartridges.ts`.

Sacred middleware runs an extra `findOne` before every `updateOne` on `cartridge_records`
(`src/lib/server/db/middleware/sacred.ts:17-40`), and that collection is shared with the research app
(`scripts/ensure-indexes.ts:11-13`).

## 5. Design

### 5.1 Lease and reservation data

**Lease (owned by LINE-03; fields this PRD relies on).** Collection `line_leases` (proposed name), one active document per `lineId`:
```ts
{ _id: lineId, epoch: number, jobId: string, state: 'running'|'pausing'|'paused'|'stopping'|'stopped'|'estop'|'maintenance'|'idle',
  takenAt: Date, renewedAt: Date, expiresAt: Date, releasedAt: Date | null,
  robotIds: string[],      // OpentronsRobot _ids in the job package
  armIds: string[],        // robot-arm ids ('arm-1')
  stationIds: string[],
  loopId: string | null,   // ArmWaxFillRun _id when the job drives an arm wax loop
  waxRunIds: string[], reagentRunIds: string[],
  unsyncedEvents: number,  // last reported by renew
  swVersion: string, ackSeq: number, lastHeartbeatAt: Date }
```
A lease is **held** when `releasedAt == null` and (`expiresAt > now` **or** `unsyncedEvents > 0`) — matching the charter's "keeps the
lease while unsynced events exist" (README §3.2). An expired lease with unsynced events stays held and shows as "line offline —
holding". Only `line:admin` can force-release it (§5.8).

**Cart reservation (new, this PRD).** Collection `line_cart_reservations`, model `LineCartReservation`
(`src/lib/server/line/models/line-cart-reservation.ts`):
```ts
{ _id: cartridgeId,            // one reservation per cart, enforced by _id
  lineId: string, epoch: number, jobId: string,
  reservedAt: Date, reason: 'allow_list' | 'in_progress',
  releasedAt?: never }          // released = document deleted (audit row records it)
```
Indexes: `{ lineId: 1, epoch: 1 }` (bulk release), `{ jobId: 1 }`.

Why a separate collection instead of `CartridgeRecord.reservedBy`: (a) `cartridge_records` is Sacred and shared with the research app;
every update pays the Sacred `findOne` and a schema edit there is a cross-app contract; (b) release is one `deleteMany({lineId, epoch})`;
(c) a stale reservation from an old epoch is detectable without touching cart documents. The guard API exposes the same shape the
charter suggests — `reservedBy: { lineId, epoch }` — so callers do not care where it lives. If reviewers prefer the field on the cart,
the guard is the only code that changes (see Open questions).

Reservation lifecycle (written by LINE-03's job/applier code, listed here for completeness):
- `POST /api/line/v1/jobs`: reserve every cart on the allow-list (`reason: 'allow_list'`) with `insertMany(ordered:false)`; a duplicate
  key → that cart is reserved by another line → it is dropped from the package and reported.
- Cart events (`cart.filled`, `cart.fill_interrupted`, `cart.rejected`, `cart.skipped`) → the applier deletes that cart's reservation
  after applying.
- Job end / lease release → `deleteMany({ lineId, epoch })`.

### 5.2 The guard module

`src/lib/server/line/lease-guard.ts`:

```ts
export type LeaseRef = { lineId: string; epoch: number; jobId: string; state: string;
                         lastHeartbeatAt: string | null; expiresAt: string; holding: boolean };

export class LineLeaseError extends Error {          // status 409, code 'LINE_LEASED'
  constructor(readonly lease: LeaseRef, readonly action: string, readonly detail?: string) { … }
}

/** Fast path: false when LINE_CONTROLLER_ENABLED is not 'true' — no DB query. */
export function lineControllerEnabled(): boolean;

/** The held lease covering any of these resources, or null. */
export async function findLease(scope: { robotId?: string | null; armId?: string | null; loopId?: string | null;
                                         waxRunId?: string | null; reagentRunId?: string | null }): Promise<LeaseRef | null>;

/** Throws LineLeaseError when a held lease covers the scope and its state is not in `allowWhen`. */
export async function assertNotLeased(scope: Parameters<typeof findLease>[0], action: string,
                                      opts?: { allowWhen?: Array<'idle'|'stopped'|'maintenance'> }): Promise<void>;

/** Hardware motion and run-engine changes: allowed only when no lease, or the line reports idle/stopped/maintenance. */
export async function assertLineIdle(scope: Parameters<typeof findLease>[0], action: string): Promise<void>;
// = assertNotLeased(scope, action, { allowWhen: ['idle', 'stopped', 'maintenance'] })

/** Map cartridgeId → reservedBy for the ids given (only held leases; stale epochs are ignored and reported). */
export async function reservedCarts(ids: string[]): Promise<Map<string, { lineId: string; epoch: number; jobId: string }>>;

/** Split ids into free and reserved; for bulk tools. */
export async function partitionReserved(ids: string[]): Promise<{ free: string[]; reserved: { id: string; lineId: string; jobId: string }[] }>;

/** For read paths that must not side-effect: true when the run/robot is leased (self-heal and sync callers skip). */
export async function isLeased(scope: Parameters<typeof findLease>[0]): Promise<boolean>;

/** fail() payload and JSON body for refusals (§5.7 copy). */
export function refusal(e: LineLeaseError): { status: 409; body: { error: string; code: 'LINE_LEASED'; lineId: string; jobId: string; state: string; lastHeartbeatAt: string | null; linePage: string } };
```

Rules:
- When the flag is off every function returns the "free" answer synchronously-fast (`null`, `false`, empty map) — tested.
- Lease lookups are one indexed query on `line_leases` (`{ robotIds: 1 }`, `{ armIds: 1 }`, `{ loopId: 1 }`, `{ waxRunIds: 1 }`,
  `{ reagentRunIds: 1 }` multikey; all partial on `releasedAt: null`). A per-request memo (keyed in `event.locals.lineLeaseMemo`, no
  global cache) avoids repeated lookups in one load. **Inference:** `App.Locals` typing needs an optional field → `src/app.d.ts` edit
  (listed); alternatively pass a memo object explicitly and avoid touching `app.d.ts` (preferred, chosen).
- `requirePermission` stays first in every action; the guard comes after `connectDB()` and before any write. Never wrap it in
  try/catch that swallows (SECURITY.md anti-pattern 3); actions convert `LineLeaseError` to `fail(409, refusal(e).body)`.
- Every refusal writes nothing to `AuditLog` (it is not a mutation) but increments a counter in the lease document
  (`refusals.<action>`), so `/line` can show "BIMS refused 3 actions during this job".

### 5.3 Per-route behaviour (the contract for coding agents)

`scope` abbreviations: R = robotId of the run/robot in question, A = arm id (single arm today: `'arm-1'`, inference), L = loopId,
W = waxRunId, C = cart ids.

| # | Route / function | Today | With a held lease covering scope |
|---|---|---|---|
| 1 | `wax-wizard.ts:156-195` (reconcileStartIntent + SELF-HEAL) | polls robot, advances carts, completes run | If `isLeased({robotId: run.robot._id, waxRunId: run._id})`: **skip both blocks**; render the run with `lineOwned: {lineId, jobId}` so the wizard shows "Driven by line <id> — see /line". No robot call. |
| 2 | `reagent-wizard.ts:156-197` | same, finalizes reagent run | Same skip; `lineOwned` banner. |
| 3 | `diluent-wizard.ts` (same pattern) | same | Same skip. |
| 4 | `run-lifecycle-records.ts:1308 finishConfirm`, `:1560 stopConfirm` | advance/abort carts | `assertNotLeased({robotId, waxRunId/reagentRunId}, 'finishConfirm'/'stopConfirm')`. The LC's events are the only writer. |
| 5 | Robots board `robots/+page.server.ts:48-90` | loads wizards | No direct edit beyond what #1–3 give; adds `lineOwned` to each row so the card renders read-only with a link to `/line`. |
| 6 | Wax-filling / reagent-filling / diluent-filling page actions (`createRun`, `loadDeck`, `startRun`, `recordRunFinished`, `storeDeckAndComplete`, `resetToLoading`, `cancelRun`, `abortRun`, `requestTipSwap`, `forceAdvanceStage`, `completeRunFilling`, `closeBucket`) | mutate runs/robot | `assertNotLeased({robotId})` beside the existing `checkRobotConflict`. Note-only actions (`recordWaxRunNote`, `recordBatchNote`, `logWellIssue`, `removeWellIssue`) stay allowed. |
| 7 | Arm Run tab load (`run/+page.server.ts:64-69`) | full control page | When the current loop has `driver === 'line-controller'`: load returns `mirror: { lineId, jobId, state, ackSeq, lastHeartbeatAt, lastEvents[50] }` and the page renders **read-only mirror mode** (§5.4). |
| 8 | Arm Run tab actions: all `cycle*`, `awaitParked`, `loopFinish`, `startLoop`, `resumeArmDriver`, `resetLoop`, `failLoop`, `cancelBlockingRun`, `haltHomeGantry`, `setNextTip`, `deployProtocol`, `switchRobot`, `playback`, `settle` | drive the loop | `assertNotLeased({loopId, robotId, armId})`. **Exceptions:** `stopLoop` and `haltLoop` become *remote requests*: they insert a `stop_now` command for the line (LINE-03 commands) instead of touching hardware, and return `{ requested: true }`. `saveSetup`, `saveAnimations`, `addToLibrary` stay allowed with "applies to the next job" copy. |
| 9 | `api/robot-arm/wax-fill/drive` and `/driver` | arm-Pi drive steps | Refuse (409) when the loop's driver is `line-controller` (the arm Pi must not drive a line-owned loop). |
| 10 | `arm-loop-drive.ts:159 startArmDriver` | marks loop `arm-pi` | Refuse when `driver === 'line-controller'` (never overwrite). |
| 11 | Movement Log `maintenance/moves/+page.server.ts:46-50` | `syncOt2Robot` for all OT-2s | Filter out robots for which `isLeased({robotId})`; the page shows "OT-2 <name>: moves arrive from the line's events (job <id>)". The LC uploads OT-2 command logs as blobs (`PUT /api/line/v1/blobs/...`); LINE-03's applier feeds them to the move log. |
| 12 | `arm-wax-fill.ts:3138,3517,3558` `syncOt2Robot` | at loop end | Unchanged for browser/arm-pi loops; never reached for line loops (the LC does not call these BIMS functions). Guard added defensively: skip when `isLeased({robotId})`. |
| 13 | `clearStaleProtocolRun` (`ot2-protocol.ts:466-483`) via `openMaintenanceRun` | stops paused runs | Server path: `src/lib/server/opentrons/maintenance.ts:29` calls `assertLineIdle({robotId})` first; if the line is in `maintenance`/`idle`/`stopped` it passes `keepProtocolRun: true` whenever a lease exists (never kill a run the LC may still own). Browser path: §5.6. `ot2-protocol.ts` itself is isomorphic (`$lib/opentrons`, runs in the browser) and is **not** given a DB dependency. |
| 14 | `robot-prune.ts pruneRobotStore` | deletes old runs/protocols | Takes an optional `protectRunIds` list; callers pass the lease's current OT-2 run id. Plus `assertNotLeased({robotId}, 'pruneRobotStore')` at the caller (`arm-wax-fill.ts:3210`) — skip (not throw) when leased. The LC prunes via its OT-2 driver between jobs (LINE-06). |
| 15 | Quick Wax Fill `fill` (`quick-wax-fill/+page.server.ts:35`) | set carts `wax_filled` | `partitionReserved(barcodes)`; reserved → `failed.push({barcode, reason: 'reserved by line <lineId> (job <jobId>) — not moved'})`, exactly like the customer-held branch. |
| 16 | State Change `changeState` (`state-change/+page.server.ts:90`) | bulk status move | Same partition; reserved carts listed in the result as skipped with the line reason. `line:admin` can tick "include reserved carts" → audit row with `override: 'line_reservation'`. |
| 17 | Scrap actions (`scrap/+page.server.ts:54,137,277,301`) | remove/scrap carts | Same partition; preview shows reserved carts greyed with the reason. |
| 18 | `/api/cv/wax-verdict` (`+server.ts:21-83`) | verdict on a cart | `reservedCarts([cartridgeId])` → 409 `{code:'LINE_LEASED'}` with copy §5.7. A cart becomes inspectable when its `cart.filled` is applied and the reservation is deleted. |
| 19 | Bucket board actions (`buckets/+page.server.ts` `audit`, `looseResolve`, `start`, `scanIn`, `unscan`, `advance`, `pull`, `moveToOven`, `finishRoll`, `thermosealToggles`) and `bucket-service.ts` | change bucket membership/status | For actions taking cart ids: partition; refuse the reserved ones. For bucket-level actions (`advance`, `pull`, `moveToOven`, `finishRoll`) on a bucket containing reserved carts: refuse with the count. `auditScan`, `cartLookup`, `inOvenList` (reads) unaffected. |
| 20a | **Arm motion chokepoint** `claimArmMotion` (`src/lib/server/robot-arm-motion.ts:40-55`; callers `robot-arm-animation.ts`, `robot-arm-vision.ts`) | single-owner arm motion lease (`RobotArmMotion`, `_id: LEASE_ID`) | `assertLineIdle({armId})` first, throwing `LineLeaseError` (callers already surface `ArmMotionBusy`; map both to 409). This one edit covers every playback-based move (Teach/Animate play, Run tab grab/withdraw, vision moves). Required by LINE-07 §8 item 3. |
| 20 | Teach/Calibrate/Animate/Maintenance **motion** actions that do **not** go through `claimArmMotion` (list in §4 item 12 — implementer verifies each by tracing to `claimArmMotion`; guard only those that bypass it, e.g. jog, torque, teleop/record/replay, conveyor; `api/robot-arm/{torque,animate/live,trigger-replay,session,stop}`) | move the arm, torque, record, replay | `assertLineIdle({armId})`. Note `api/robot-arm/stop` stays **allowed** always (stopping never hurts); when leased it also inserts a `stop_now` command for the line. |
| 21 | Teach/Calibrate/Animate **edit** actions (save pose, rename, archive, save calibration, save stage geometry, save dispense depth, saveToPi*) | edit definitions | Allowed. Response adds `appliesToNextJob: true` when a lease is held; page shows the banner (§5.7). `saveToPi` (writes files to the arm Pi) is a device write → `assertLineIdle({armId})`. |
| 22 | OT-2 routes `api/opentrons-lab/robots/[id]/{home,runs (POST),runs/[rid]/actions,maintenance*,force-reset,restart-server,verb (motion verbs),relay (non-GET),protocols (POST/DELETE)}` | robot control | `assertLineIdle({robotId})`; `runs/[rid]/actions` with `actionType: 'stop'` or `'pause'` on the leased run → converted to a line command (`stop_now`/`pause_after_cart`) instead of a direct robot call. GETs unaffected. `lights` allowed. |
| 23 | `bridge-token` (`:40-78`) | mints daemon-job tokens | Refuse motion kinds (`sweep`, `deck_scan`, tip calibrate…) when `assertLineIdle` fails; read-only kinds allowed. |
| 24 | `connection` (`api/opentrons-lab/robots/[id]/connection/+server.ts`) | tells the browser the line + `busy` | Adds `lineLease: LeaseRef | null`. |
| 25 | Equipment robots `updateRobot`, `toggleActive`, `deleteRobot` | edit/deactivate robots | `assertNotLeased({robotId})` for `toggleActive`/`deleteRobot`; `updateRobot` allowed (applies next job). |

### 5.4 Arm Run tab mirror mode

- Load: when `loop.driver === 'line-controller'`, the page gets `mirror` (above) built from `GET`-equivalent server function
  `getLineStatus(lineId)` (shared with `/line`), not by polling robots.
- UI (`run/+page.svelte`): all step buttons hidden; a header "This loop is driven by line **<lineId>** (job <jobId>). Controls are at
  the line." Shows state, cart in progress, last 50 events (time, type, cart, station), ackSeq, last heartbeat age with colour
  (green < 10 s, amber < 60 s, red ≥ 60 s), and two buttons: **Request pause after this cart** and **Request stop** (each inserts a
  command; confirmation dialog copy in §5.7). Polls `?/loopState` every 2 s (existing action, read-only).
- Setup card remains editable with "applies to the next job".

### 5.5 Which setup tools are allowed when

| Line state (from lease) | Motion setup tools (jog, teach play, calibrate moves, OT-2 maintenance, replay) | Definition edits | Cart tools on reserved carts |
|---|---|---|---|
| no lease | allowed | allowed | allowed |
| `idle`, `stopped` | allowed (warning banner: "line <id> holds a lease; the next job will re-check device positions") | allowed, next job | refused (reservations only exist while a job is active) |
| `maintenance` | allowed | allowed, next job | refused |
| `running`, `pausing`, `paused`, `stopping`, `estop` | refused | allowed, next job | refused |
| held but expired (offline, unsynced events) | refused | allowed, next job | refused; `line:admin` force-release available |

### 5.6 Browser direct-to-robot path (tailnet)

`RobotSession` (`src/lib/opentrons/direct-client.ts`) already reads `/connection` once per page. Edit: if `lineLease` is non-null and
`lineLease.state` is not idle/stopped/maintenance, the session refuses `MOTION_VERBS` and `mx.open` locally with the §5.7 copy and
never calls the robot directly. `mx.open` from a browser session always sends `keepProtocolRun: true` when `lineLease` is non-null.
This is race prevention for honest pages, not security; the server-side guards (#13, #22, #23) and the LC's own run ownership
(LINE-06: the LC treats an unexpected maintenance run or a stopped protocol run as a fault and stops the line) are the backstops.

### 5.7 UI copy for refusals and banners

- Generic refusal (409 body `error`):
  "Line **{lineId}** is running job **{jobId}** ({state}, last heartbeat {age} ago). BIMS can't {actionLabel} while the line owns
  this {robot|arm|cartridge}. Use the line's panel, or request a pause/stop from the [Line page](/line)."
- Reserved cart: "Cartridge **{id}** is reserved by line **{lineId}** for job **{jobId}**. It will be released when the line reports
  it filled, rejected or skipped. Not changed."
- Bulk result line: "{n} reserved by line {lineId} — not moved."
- Held-but-offline: "Line **{lineId}** has not been heard from for {age}, and still has {unsynced} events to upload. Its carts and
  devices stay reserved until it reconnects. An admin can force-release the lease on the [Line page](/line) — only do this if the
  line's data is lost."
- Definition edit banner: "Saved. Line {lineId} is running job {jobId}; this change applies from the next job."
- Remote request confirm: "Send a stop request to line {lineId}? The line stops when it receives it (normally within 2 s while it is
  online). **For an emergency use the red button at the line.**"
- Self-heal skip banner on wizards: "Driven by line {lineId} — results arrive from the line's events. [Open line status](/line)."

### 5.8 New pages

**`/line`** (`src/routes/line/+page.server.ts`, `+page.svelte`) — `requirePermission(locals.user, 'line:read')`:
- One card per known line (from `line_leases` + LINE-02 device registry): state, current job (id, recipe, carts done / planned),
  lease epoch, `expiresAt`, last heartbeat and age, `ackSeq` vs last `seq` reported, unsynced events, software versions per device
  (from the heartbeat, LINE-11), e-stop state (LINE-09), refusal counters, open conflicts count (link).
- Actions:
  - `requestPause`, `requestStop` (`line:operate`) → insert LINE-03 command rows, `AuditLog` `line.command_requested`.
  - `requestJob` (`line:operate`) → command `request_job` (LINE-09 §5.5: local confirm required).
  - `forceRelease` (`line:admin`) → requires typed confirmation and reason; sets `releasedAt`, deletes reservations for that epoch,
    increments the line's epoch floor so any later events from the old epoch become conflicts (LINE-01), `AuditLog` with reason.
- `/line/[lineId]/events` — paged event list (from the applied-events collection of LINE-01/03), filters by type/cart/device.

**`/line/conflicts`** (`src/routes/line/conflicts/+page.server.ts`, `+page.svelte`) — `line:read` to view, `line:operate` to resolve
ordinary conflicts, `line:admin` for conflicts touching Sacred records:
- Lists `SyncConflict` (LINE-01) rows: line, event (type, seq, eventId, lineTime), resource (cart/run), what the event wanted, what
  BIMS had, why it conflicted (e.g. `cart status changed by BIMS user X at T`, `stale epoch`, `unknown swVersion` — LINE-11).
- Resolutions (each writes `AuditLog` and sets `resolvedAt/By/resolution/note` on the conflict):
  - `apply_event` — apply the event as if no conflict (re-runs the applier with `force: true`); for finalized Sacred records this is
    refused and the UI offers `create_correction` instead (CLAUDE.md corrections pattern).
  - `keep_bims` — mark the event superseded; nothing changes.
  - `create_correction` (`line:admin`) — opens the Sacred correction form pre-filled.
  - `quarantine` — leave unapplied and flag the cart for QA (adds to the cart's notes via the normal note path).
- Filters: open/resolved, line, type. Count badge in the nav when open conflicts exist (nav edit listed in §6).

**`/line/operators`** — specified in LINE-09 §5.2 (route lives in this group).

### 5.9 Permissions

Follow SECURITY.md and PERM-00 (target model: `bims` membership + admin gates; legacy `resource:action` strings remain assignable until
PERM-06). Proposed:

| Permission | Kind | Grants | Default roles |
|---|---|---|---|
| `line:read` | legacy group `line` (absorbed into `bims` at PERM-06) | `/line`, `/line/[id]/events`, `/line/conflicts` view | Admin, Operator, Viewer |
| `line:operate` | legacy group `line` | request pause/stop/job; resolve non-Sacred conflicts; set own line PIN | Admin, Operator |
| `line:admin` | **gate** (GATE_PERMISSIONS) | force-release lease; include reserved carts in bulk tools; resolve conflicts touching Sacred records; enrol badges; register line devices (LINE-02) | Admin |

The Line API v1 machine routes (`/api/line/v1/*`) authenticate devices (LINE-02), not users; route-policy classification by
credential already exempts API-key callers (`src/lib/server/route-policy.ts:9-11`); LINE-02/03 own that.

## 6. Existing files touched

All edits are small, call into `lease-guard.ts`, and are no-ops when `LINE_CONTROLLER_ENABLED` is not `'true'`.

| File | Edit |
|---|---|
| `src/lib/server/manufacturing/wax-wizard.ts` (~156-195) | wrap reconcile + SELF-HEAL in `if (!(await isLeased(...)))`; add `lineOwned` to returned data |
| `src/lib/server/manufacturing/reagent-wizard.ts` (~156-197) | same |
| `src/lib/server/manufacturing/diluent-wizard.ts` (reconcile/self-heal block) | same |
| `src/lib/server/opentrons/run-lifecycle-records.ts` (`finishConfirm` :1308, `stopConfirm` :1560) | `assertNotLeased` at entry |
| `src/routes/manufacturing/cart-mfg/(robots)/robots/+page.server.ts` (:48-90) | pass through `lineOwned` |
| `src/routes/manufacturing/cart-mfg/(robots)/wax-filling/+page.server.ts` | `assertNotLeased` in the actions listed in §5.3 #6 |
| `src/routes/manufacturing/cart-mfg/(robots)/reagent-filling/+page.server.ts` | same |
| `src/routes/manufacturing/cart-mfg/(robots)/diluent-filling/+page.server.ts` | same |
| `src/lib/components/manufacturing/wax-filling/WaxWizard.svelte`, `.../reagent-filling/ReagentWizard.svelte` | render `lineOwned` banner, disable controls |
| `src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts` | mirror in load; guards in actions; `stopLoop`/`haltLoop` → command when line-driven |
| `src/routes/manufacturing/cart-mfg/robot-arm/run/+page.svelte` | mirror mode rendering |
| `src/lib/server/arm-loop-drive.ts` (:159) | refuse `startArmDriver` for `line-controller` loops |
| `src/routes/api/robot-arm/wax-fill/drive/+server.ts`, `.../driver/+server.ts` | refuse for `line-controller` loops |
| `src/lib/server/arm-wax-fill.ts` (:3138, :3210, :3517, :3558) | `isLeased` skip around `syncOt2Robot`/`pruneRobotStore` |
| `src/lib/server/opentrons/robot-prune.ts` | optional `protectRunIds` parameter |
| `src/routes/manufacturing/cart-mfg/robot-arm/maintenance/moves/+page.server.ts` (:46-50) | skip leased robots; message row |
| `src/lib/server/opentrons/maintenance.ts` (:29) | `assertLineIdle`; force `keepProtocolRun` when leased |
| `src/lib/opentrons/direct-client.ts` | honour `lineLease` from `/connection` (§5.6) |
| `src/routes/api/opentrons-lab/robots/[id]/connection/+server.ts` | add `lineLease` |
| `src/routes/api/opentrons-lab/robots/[id]/bridge-token/+server.ts` | refuse motion kinds when not idle |
| `src/routes/api/opentrons-lab/robots/[id]/{home,runs,runs/[rid]/actions,maintenance,maintenance/[runId]/*,force-reset,restart-server,verb,relay,protocols}/+server.ts` | `assertLineIdle`; stop/pause → command |
| `src/routes/manufacturing/cart-mfg/quick-wax-fill/+page.server.ts` (:35) | `partitionReserved` |
| `src/routes/manufacturing/cart-mfg/state-change/+page.server.ts` (:90) | `partitionReserved`; admin override |
| `src/routes/manufacturing/cart-mfg/scrap/+page.server.ts` (:54, :137, :277, :301) | `partitionReserved` |
| `src/routes/api/cv/wax-verdict/+server.ts` (:21-45) | reserved → 409 |
| `src/routes/manufacturing/cart-mfg/buckets/+page.server.ts` and `src/lib/server/services/bucket-service.ts` | partition / refuse |
| `src/lib/server/robot-arm-motion.ts` (:40 `claimArmMotion`) | `assertLineIdle({armId})` before the claim (LINE-07 prerequisite) |
| `src/lib/server/robot-arm-animate-actions.ts` | `assertLineIdle` only in motion actions that bypass `claimArmMotion` (verify `holdArm`, `goToPose`, `playback`, `settle`) |
| `src/routes/manufacturing/cart-mfg/robot-arm/teach/+page.server.ts`, `teach/moveset/[id]/+page.server.ts`, `teach/sequence/[id]/+page.server.ts` | motion guards; `appliesToNextJob` on edits |
| `src/routes/manufacturing/cart-mfg/robot-arm/calibrate/arm/+page.server.ts`, `calibrate/stage/+page.server.ts` | same |
| `src/routes/manufacturing/cart-mfg/robot-arm/maintenance/{jog,control,tests,cleanup/[id],sync-zero}/+page.server.ts` | motion guards |
| `src/routes/api/robot-arm/{torque,animate/live,trigger-replay,session,stop}/+server.ts` | motion guards; `stop` also sends line command |
| `src/routes/equipment/robots/+page.server.ts` | guard `toggleActive`, `deleteRobot` |
| `src/lib/server/permissions-registry.ts` | add legacy group `line` (`line:read`, `line:operate`), gate `line:admin`; add to Admin/Operator constants |
| `src/lib/server/route-policy.ts` | `/line` prefix policy (membership `bims`; `/line/operators` badge enrolment action gate `line:admin`) |
| Nav (`src/routes/+layout.svelte` or the manufacturing nav component — locate at implementation) | "Line" link + open-conflicts badge, shown only when flag on |

## 7. New files

- `src/lib/server/line/lease-guard.ts`, `src/lib/server/line/lease-guard.test.ts`
- `src/lib/server/line/models/line-cart-reservation.ts` (registered in `src/lib/server/line/models/index.ts`, LINE-01)
- `src/lib/server/line/line-status.ts` (`getLineStatus(lineId)`, shared by `/line` and the Run mirror)
- `src/lib/server/line/line-commands.ts` (`requestLineCommand(lineId, kind, args, user)` — inserts LINE-03 command rows + AuditLog;
  if LINE-03 provides this, use theirs and delete this)
- `src/routes/line/+page.server.ts`, `+page.svelte`
- `src/routes/line/[lineId]/events/+page.server.ts`, `+page.svelte`
- `src/routes/line/conflicts/+page.server.ts`, `+page.svelte`
- `src/lib/components/line/LineOwnedBanner.svelte`, `LineMirror.svelte`, `ReservedCartNotice.svelte`
- `scripts/line/add-line-permissions.ts` — adds `line:read`/`line:operate` to Operator and Admin roles, `line:admin` to Admin
  (report by default, `--apply`), propagating to users per SECURITY.md denormalization.
- Tests: `src/lib/server/line/guards.integration.test.ts` (route-level, mongodb-memory-server if the repo already uses it —
  inference; otherwise mocked models).

## 8. Feature flag behaviour

- `LINE_CONTROLLER_ENABLED !== 'true'` → `lineControllerEnabled()` false → every guard is a no-op without I/O; `/line*` routes return
  404; nav link hidden; `/connection` returns `lineLease: null`. Verified by a test that runs every guarded function with the flag off
  and asserts zero model calls.
- Flag on, no lease → identical behaviour to today except the `/line` pages exist.
- Per loop: mirror mode only when `ArmWaxFillRun.driver === 'line-controller'`.

## 9. Test plan

Vitest:
- `lease-guard.test.ts`: flag off no-ops; held vs released vs expired-with-unsynced; scope matching on each key; `allowWhen` states;
  stale-epoch reservations ignored and reported; `partitionReserved` ordering preserved.
- Per-route tests (one per row of §5.3, table-driven where possible): with a held lease, the action returns 409 with
  `code: 'LINE_LEASED'` and does not call the model write or robot proxy (spies on `robotGet`/`robotPost`/`CartridgeRecord.updateOne`);
  with no lease, existing tests still pass unchanged.
- Self-heal: wizard load with a leased `Running` wax run does not call `robotGet` and does not call `advanceCartsToWaxFilled`.
- Movement Log: leased robot excluded from `syncOt2Robot` calls.
- `openMaintenanceRun` server path: leased + maintenance → `keepProtocolRun: true` passed; leased + running → refused before any robot call.
- Mirror: Run load with a line loop returns `mirror` and no step data; `stopLoop` inserts a command and calls no robot.
- Permissions: `/line` requires `line:read`; `forceRelease` requires `line:admin`; registry snapshot test updated.
- Contract tests (`npm run test:contracts`): add `/line` read and refusal shape.

Manual (preview deployment, flag on, fake lease inserted by a dev script against a **non-production** database):
- Walk every row of §5.3 and confirm the copy.

## 10. Hardware assumptions

None new. Relies on LINE-06's behaviour that the LC detects an unexpected maintenance run/stopped protocol run and faults (proposal
**HA-P13**: the OT-2 robot-server reports a maintenance run opened by another client within one poll of the LC's OT-2 driver, so the
LC can detect interference).

## 11. Rollout & fallback

1. Merge `lease-guard.ts` + reservations + guards with the flag off (safe to merge to master early; zero behaviour change).
2. Preview with flag on and synthetic leases (non-production DB).
3. Shadow phase (REASSEMBLY): LC holds a *shadow* lease flag `shadow: true` → guards log "would refuse" (console + counter) but allow.
   Proposed field `shadow` on the lease (§12 C7).
4. One loop: real lease; guards enforce.
5. Fallback: set the loop's driver back; `forceRelease` (admin) clears leases/reservations; flag off disables all guards instantly.

## 12. Proposed contract changes

- **C6 (event envelope, README §3.1):** add `leaseEpoch: number`. The applier rejects/conflicts events whose epoch is below the line's
  current epoch floor (after a force-release). Without it, reservations `{lineId, epoch}` cannot be checked against events.
- **C7 (lease record, LINE-03):** fields listed in §5.1 (`robotIds`, `armIds`, `stationIds`, `loopId`, `waxRunIds`, `reagentRunIds`,
  `state`, `unsyncedEvents`, `shadow`, `refusals`) and the "held" rule (not released and (unexpired or unsynced > 0)).
- **C8 (new collection):** `line_cart_reservations` keyed by cartridge id, instead of a `reservedBy` field on `CartridgeRecord`.
- **C9 (commands, LINE-03):** BIMS-originated `stop_now` / `pause_after_cart` rows are also created by existing UI stop buttons when
  the line is driving (Run tab `stopLoop`/`haltLoop`, `api/robot-arm/stop`, OT-2 run actions).
- **C10 (`GET /api/line/v1/status` / `/connection`):** `LeaseRef` shape in §5.2 is what pages consume.

## 13. Acceptance criteria

- [ ] Every row in §5.3 has a passing test for "leased → refused/skipped, no side effect" and "not leased → unchanged".
- [ ] With the flag off, the full existing vitest suite and contract tests pass with no diff in behaviour; guard functions make zero
      DB calls (asserted).
- [ ] `/line` shows state, job, ackSeq, heartbeat age, versions, e-stop, conflicts count; `/line/conflicts` resolves with audit rows.
- [ ] Arm Run tab shows the mirror for a line-driven loop and cannot issue a step.
- [ ] A browser on the tailnet cannot open a maintenance run on a leased, running robot from Deck Calibration or Stage Calibrate.
- [ ] `npm run check` error count not above the master baseline.
- [ ] New indexes listed in REASSEMBLY and created with `scripts/ensure-indexes.ts --apply` on the target DB.

## 14. Open questions

1. Reservation as separate collection (proposed) vs `CartridgeRecord.reservedBy` field — confirm with whoever owns the research app's
   writes to `cartridge_records`.
2. Do any research-app or brevitest-cloud writers move carts in `backed`/`wax_*` statuses? If yes they bypass these guards (inference:
   no; check before cut-over).
3. Should `idle`/`stopped` with a held lease allow motion tools (proposed yes, with banner) or require explicit maintenance mode?
4. Arm id: today there is one arm and routes do not carry an arm id (inference). Use `'arm-1'` until LINE-02 assigns device ids.
5. Nav location for the Line link (manufacturing nav vs top level).
6. Should a force-release also mark all carts that were `in_progress` as needing QA review automatically? Proposed yes (via conflict
   rows of kind `forced_release`).
7. Lease storage: this PRD assumes a `line_leases` collection (LINE-03, not yet written when this was drafted). LINE-02 defines
   `lines` with `resources.{ot2RobotId, armId}`; LINE-03 may put the lease on the `lines` document instead. The guard only needs the
   `LeaseRef` fields in §5.2 — adapt the query, not the callers.
8. Overlap with LINE-04 §8: LINE-04 adds a `driver === 'line-controller'` refusal inside `arm-wax-fill.ts runningLoop()`. That covers
   the Run tab `cycle*` actions at the library level; this PRD's route-level guards (row 8) are then belt-and-braces and give the
   lease-aware copy. Keep both; the library check is the authoritative one for the Run tab.
9. Line API v1 machine routes and `/line` user routes are both under the `line` prefix family; LINE-02 also adds `line:admin` to
   `GATE_PERMISSIONS` — one edit, shared.
