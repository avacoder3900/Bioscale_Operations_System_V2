# REASSEMBLY — turning the line controller on

**Status:** Skeleton, 2026-11-23. Kept current as work lands (charter §5: *if it isn't in REASSEMBLY.md, it doesn't exist*).
**Audience:** one human (Jacob or delegate) plus one coding agent, working together.
**Branch:** `feat/line-controller` (worktree `..\BIMS-line-controller`). Production deploys `master` via the Vercel GitHub integration.

> How to keep this file current: every PRD's "Existing files touched", new collections/indexes, env vars and migrations are copied
> here when the PRD is written or changes. Rows marked **TBD (LINE-nn)** are placeholders for PRDs not written when this skeleton was
> made (LINE-03, LINE-08, LINE-13 at the time of writing). When you merge a piece, tick it in §10 and log it in `progress.txt`.

---

## 1. Prerequisites

People and decisions:
- [ ] QA lead named; LINE-12 plan reviewed (production use waits for PQ approval — LINE-12 §8).
- [ ] Qualified machine-safety reviewer named; e-stop circuit (LINE-09 §5.6) reviewed; D-ESTOP-1 (OT-2 power) and D-ESTOP-2 (arm
      stop category) decided.
- [ ] Phase-0 master fixes landed (charter §4): reagent `deckNumber`, wax "Deck Removed" status, server-side recording of finished
      runs, operator stop reasons, Ethernet + UPS for arm Pi and OT-2s, solenoid hardware max on-time, arm Pi on versioned builds.

Environment:
- [ ] `npm run check` baseline on current `origin/master` recorded (error count) — every step below compares against it.
- [ ] A **non-production** MongoDB database for preview/shadow testing (never test guards or leases against production data).
- [ ] Vercel preview for `feat/line-controller` builds from GitHub pushes (CLAUDE.md: never deploy from local).
- [ ] LC host chosen (arm Pi or separate box, LINE-04 / HA E13), on UPS and wired Ethernet; disk encryption decision (HA-P9).
- [ ] Device registry entries (LINE-02) for LC, arm Pi, each OT-2, each station Pico.
- [ ] All open hardware assumptions in §6 either confirmed or explicitly accepted as risk for the step you are on.

## 2. Existing files touched (every PRD)

Rule (charter §2.3): small, behind the flag, listed here. Columns: PRD, file, change, flag/guard, merge status.

### LINE-00 Architecture
None (documentation only).

### LINE-01 Cloud event readiness (can merge to master early)
| File | Change | Flag | Status |
|---|---|---|---|
| `src/lib/server/services/inventory-transaction.ts` | `idempotencyKey`, `at`, `sourceEventId`, `lineId` params; transaction path; `recordedAt` | optional params | ☐ |
| `src/lib/server/db/models/inventory-transaction.ts` | 3 fields, 1 index | optional fields | ☐ |
| `src/lib/server/services/bucket-service.ts` | `consumeCarts` (F1 + ctx), `logTx` optional `id`/`at`, `audit` optional `ctx`, `closeCycle` conditional + `ctx`, `returnCarts` optional `ctx` | optional params | ☐ |
| `src/lib/server/db/models/bucket-transaction.ts` | 2 fields, 1 index | optional fields | ☐ |
| `src/lib/server/arm-wax-fill.ts` | `audit` optional `ctx`; `attachCart` → exported `attachCartToWaxRun` (claim-first, `ctx`) | optional params | ☐ |
| `src/lib/server/db/models/cartridge-record.ts` | 2 fields in `waxFilling` | optional fields | ☐ |
| `src/lib/server/opentrons/run-lifecycle-records.ts` | `advanceCartsToWaxFilled` (F2 + ctx), `finishConfirm` ctx, `revertToBacked`/`stopConfirm` ctx, `finalizeReagentRun` (F4 + ctx) | optional params | ☐ |
| `scripts/ensure-indexes.ts` | one import line (`../src/lib/server/line/models/index.js`) | — | ☐ |

### LINE-02 Device identity
| File | Change | Flag | Status |
|---|---|---|---|
| `src/lib/server/permissions-registry.ts` | add `'line:admin'` to `GATE_PERMISSIONS` (shared with LINE-10) | — | ☐ |
| `scripts/ensure-indexes.ts` | none beyond LINE-01 | — | — |

### LINE-03 Line API v1, event catalog, applier
**TBD (LINE-03).** Expected: none or very few (new routes under `src/routes/api/line/v1/`, applier under `src/lib/server/line/`).
Must define the lease record LINE-10 consumes (LINE-10 §5.1, C7).

### LINE-04 Controller core
| File | Change | Flag | Status |
|---|---|---|---|
| `src/lib/server/arm-wax-fill.ts` `runningLoop()` (~1909) | refuse when `loop.driver === 'line-controller'` (409) | value only exists when flag created it | ☐ |
| `src/lib/server/arm-wax-fill.ts` `loopView()` (~1038–1052) | `driver` union adds `'line-controller'` | inert | ☐ |
| `src/lib/server/db/models/arm-wax-fill-run.ts` (~123) | doc comment lists `'line-controller'` | — | ☐ |

### LINE-05 Driver interface and simulator
None (export script under `line-controller/sim/tools/` reads only).

### LINE-06 OT-2 driver
| File | Change | Flag | Status |
|---|---|---|---|
| `services/robot-arm/src/server/ot2_link.py` | `write_robot_file`/`POST /ot2/loop/file` allow-listed `path` (owner marker); `DELETE /ot2/loop/file`; env `OT2_STREAM_TO_BIMS` (default 1) | defaults unchanged | ☐ |
| `scripts/ot2-bridge.py` → 1.8.0 | `_line_owner()`; `clear_stale_protocol_run`, `restart_robot_server`, `execute_auto_resume_run`, `execute_http` respect the owner run | no marker file = 1.7.0 behaviour | ☐ |
| Phase B: `ot2_link.py` probe routes; `ot2-bridge.py` `calibrate_tip runKind:'protocol'` + probe link thread | | Phase B only | ☐ |
| Prerequisite (owned by LINE-10): maintenance route, `maintenance.ts`, run-action proxy lease checks | | | ☐ |

### LINE-07 Arm driver
| File | Change | Flag | Status |
|---|---|---|---|
| `services/robot-arm/src/server/inventory.py` (new) + `scripts/install_inventory_router.py` (new) — patches live `app.py` | read-only `GET /arm/inventory` | — | ☐ |
| `services/robot-arm/src/server/gpio.py` | `PicoBackend` + `SOLENOID_BACKEND` env (default unchanged) — detail in LINE-08 | env | ☐ |
| `src/lib/server/robot-arm-motion.ts` `claimArmMotion` | lease refusal (owned by LINE-10) | flag | ☐ |

### LINE-08 Station Pico
**TBD (LINE-08).** Known so far: `gpio.py` backend (above). LINE-09 needs Pico inputs for `ESTOP_OK` and three buttons + lamps (HA-P12).

### LINE-09 Operator panel and e-stop
None required. Optional later: `services/robot-arm/src/server/app.py:705-713` `/e-stop` response adds `"kind": "software"` (wording;
owner LINE-07). Hardware: e-stop circuit (not a file; change-controlled per LINE-12 §5.8).

### LINE-10 BIMS lease-aware pages (all no-ops unless `LINE_CONTROLLER_ENABLED==='true'`)
| File | Change | Status |
|---|---|---|
| `src/lib/server/manufacturing/wax-wizard.ts` (~156-195) | skip reconcile + SELF-HEAL when leased; `lineOwned` | ☐ |
| `src/lib/server/manufacturing/reagent-wizard.ts` (~156-197) | same | ☐ |
| `src/lib/server/manufacturing/diluent-wizard.ts` | same | ☐ |
| `src/lib/server/opentrons/run-lifecycle-records.ts` (`finishConfirm` :1308, `stopConfirm` :1560) | `assertNotLeased` (also touched by LINE-01 — merge order: LINE-01 first) | ☐ |
| `src/routes/manufacturing/cart-mfg/(robots)/robots/+page.server.ts` | pass `lineOwned` | ☐ |
| `src/routes/manufacturing/cart-mfg/(robots)/{wax,reagent,diluent}-filling/+page.server.ts` | `assertNotLeased` in mutating actions | ☐ |
| `src/lib/components/manufacturing/wax-filling/WaxWizard.svelte`, `.../reagent-filling/ReagentWizard.svelte` | `lineOwned` banner, controls disabled | ☐ |
| `src/routes/manufacturing/cart-mfg/robot-arm/run/+page.server.ts`, `+page.svelte` | mirror mode; guards; stop/halt → line command | ☐ |
| `src/lib/server/arm-loop-drive.ts` (:159) | refuse `startArmDriver` for line loops | ☐ |
| `src/routes/api/robot-arm/wax-fill/drive/+server.ts`, `.../driver/+server.ts` | refuse for line loops | ☐ |
| `src/lib/server/arm-wax-fill.ts` (:3138, :3210, :3517, :3558) | `isLeased` skip around sync/prune (also touched by LINE-01/04) | ☐ |
| `src/lib/server/opentrons/robot-prune.ts` | optional `protectRunIds` | ☐ |
| `src/routes/manufacturing/cart-mfg/robot-arm/maintenance/moves/+page.server.ts` (:46-50) | skip leased robots | ☐ |
| `src/lib/server/opentrons/maintenance.ts` (:29) | `assertLineIdle`; force `keepProtocolRun` | ☐ |
| `src/lib/opentrons/direct-client.ts` | honour `lineLease` (tailnet direct path) | ☐ |
| `src/routes/api/opentrons-lab/robots/[id]/connection/+server.ts` | add `lineLease` | ☐ |
| `src/routes/api/opentrons-lab/robots/[id]/bridge-token/+server.ts` | refuse motion kinds when not idle | ☐ |
| `src/routes/api/opentrons-lab/robots/[id]/{home,runs,runs/[rid]/actions,maintenance,maintenance/[runId]/*,force-reset,restart-server,verb,relay,protocols}/+server.ts` | `assertLineIdle`; stop/pause → line command | ☐ |
| `src/routes/manufacturing/cart-mfg/quick-wax-fill/+page.server.ts` | `partitionReserved` | ☐ |
| `src/routes/manufacturing/cart-mfg/state-change/+page.server.ts` | `partitionReserved`; admin override | ☐ |
| `src/routes/manufacturing/cart-mfg/scrap/+page.server.ts` | `partitionReserved` | ☐ |
| `src/routes/api/cv/wax-verdict/+server.ts` | reserved → 409 | ☐ |
| `src/routes/manufacturing/cart-mfg/buckets/+page.server.ts`, `src/lib/server/services/bucket-service.ts` (also LINE-01) | partition/refuse | ☐ |
| `src/lib/server/robot-arm-motion.ts` (:40) | `assertLineIdle` in `claimArmMotion` | ☐ |
| `src/lib/server/robot-arm-animate-actions.ts` | guard motion actions that bypass `claimArmMotion` | ☐ |
| `src/routes/manufacturing/cart-mfg/robot-arm/teach/**/+page.server.ts`, `calibrate/{arm,stage}/+page.server.ts`, `maintenance/{jog,control,tests,cleanup/[id],sync-zero}/+page.server.ts` | motion guards; `appliesToNextJob` on edits | ☐ |
| `src/routes/api/robot-arm/{torque,animate/live,trigger-replay,session,stop}/+server.ts` | motion guards; stop → also line command | ☐ |
| `src/routes/equipment/robots/+page.server.ts` | guard `toggleActive`, `deleteRobot` | ☐ |
| `src/lib/server/permissions-registry.ts` | legacy group `line` (`line:read`, `line:operate`); `line:admin` gate (shared with LINE-02); role constants | ☐ |
| `src/lib/server/route-policy.ts` | `/line` prefix policy | ☐ |
| Nav component (locate at implementation) | "Line" link + conflicts badge when flag on | ☐ |

### LINE-11 Lab software deploy
| File | Change | Status |
|---|---|---|
| `services/robot-arm/src/server/app.py` (:70, :524 + router includes) | version from generated file; installers' edits become source (separate reviewed PR after capturing the live Pi) | ☐ |
| `services/robot-arm/scripts/install_*_router.py` (~20) | exit "superseded" unless `--legacy` | ☐ |
| `services/robot-arm/requirements.txt` | regenerated from lock | ☐ |
| `scripts/ot2-bridge.py` (:117) | `VERSION` from generated file (coordinate with LINE-06's 1.8.0) | ☐ |
| `scripts/ot2-bridge-run.sh` | release `PYTHONPATH`, `current` path | ☐ |
| `scripts/OT2-BRIDGE-DEPLOYMENT.md` | release install section | ☐ |
| `services/bims-capture-agent/agent.py` (:31), `requirements.txt`, `RUNBOOK.md`, `provision-station.sh` | version + release install | ☐ |
| `.gitignore` | `*.env`, release `dist/` | ☐ |

### LINE-12 Validation plan
None (new files under `docs/line/validation/`).

### LINE-13 Experiments
**TBD (LINE-13).**

### Files touched by more than one PRD (merge order matters)
| File | PRDs | Order |
|---|---|---|
| `src/lib/server/arm-wax-fill.ts` | 01, 04, 10 | 01 → 04 → 10 |
| `src/lib/server/opentrons/run-lifecycle-records.ts` | 01, 10 | 01 → 10 |
| `src/lib/server/services/bucket-service.ts` | 01, 10 | 01 → 10 |
| `src/lib/server/permissions-registry.ts` | 02, 10 | 02 → 10 |
| `scripts/ot2-bridge.py` | 06, 11 | 11 version plumbing first, then 06's 1.8.0 bump uses it |
| `services/robot-arm/src/server/app.py` / installers | 07, 09, 11 | 11 capture first (it changes how everything else installs) |
| `src/lib/server/robot-arm-motion.ts` | 07, 10 | one edit (LINE-10) |

## 3. New collections and indexes

Indexes are **not** created on boot (CLAUDE.md, PERF-01 BM-05). After each merge that declares indexes, on the target database:
```
npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts           # report
npx tsx --tsconfig tsconfig.json scripts/ensure-indexes.ts --apply   # create missing
```
Never `syncIndexes()` (shared collections carry research-app indexes). All line models register from
`src/lib/server/line/models/index.ts` (LINE-01), which `ensure-indexes.ts` imports.

| Collection | PRD | Indexes | Created (preview / prod) |
|---|---|---|---|
| `sync_conflicts` | 01 | `{status:1, detectedAt:-1}`, `{lineId:1, seq:1}`, `{jobId:1, status:1}`, `{resourceType:1, resourceId:1}`, `{eventId:1}` | ☐ / ☐ |
| `inventory_transactions` (existing) | 01 | `{sourceEventId:1}` partial `{sourceEventId:{$type:'string'}}` | ☐ / ☐ |
| `bucket_transactions` (existing) | 01 | `{cycleId:1, type:1, relatedId:1}` | ☐ / ☐ |
| `lines` | 02 | `{status:1}` | ☐ / ☐ |
| `line_devices` | 02 | `{'keys.keyId':1}` unique partial; `{lineId:1, status:1}`; `{lineId:1, kind:1}` unique partial (one LC per line); `{'legacy.fleet':1, 'legacy.ref':1}` | ☐ / ☐ |
| `line_enrollments` | 02 | `{expiresAt:1}` TTL 86400; `{lineDeviceId:1, createdAt:-1}` | ☐ / ☐ |
| `line_nonces` | 02 | `{expiresAt:1}` TTL 0 | ☐ / ☐ |
| lease record (`line_leases` or on `lines`) | 03 (TBD) / 10 | `{robotIds:1}`, `{armIds:1}`, `{loopId:1}`, `{waxRunIds:1}`, `{reagentRunIds:1}` partial `{releasedAt:null}` (LINE-10 §5.2) | ☐ / ☐ |
| applied events / commands / blobs | 03 (TBD) | TBD | ☐ / ☐ |
| `line_cart_reservations` | 10 | `_id` = cartridgeId; `{lineId:1, epoch:1}`; `{jobId:1}` | ☐ / ☐ |
| `line_operator_credentials` | 09 | `{userId:1}` unique partial `{revokedAt:null}`; `{badgeHash:1}` sparse | ☐ / ☐ |
| `lab_software_releases` | 11 | `{component:1, status:1}` | ☐ / ☐ |
| `line_device_versions` | 11 | `{deviceId:1, lastSeenAt:-1}` | ☐ / ☐ |

## 4. Env vars and flags

| Name | Where | Default | PRD | Notes |
|---|---|---|---|---|
| `LINE_CONTROLLER_ENABLED` | BIMS (Vercel) | `false` | charter | master switch; per loop `ArmWaxFillRun.driver='line-controller'` |
| `LINE_SIG_AUDIENCE` | BIMS | — (required when enabled) | 02 | previews use a different value from production |
| `LINE_SIG_MAX_SKEW_S` | BIMS | 300 | 02 | |
| `LINE_ENROLL_TTL_MIN` | BIMS | 30 | 02 | |
| `LINE_ROSTER_TTL_HOURS` | BIMS | 72 | 09 | operator roster validity in job packages |
| `LINE_STAGED_LEASE_HOURS` | BIMS | 12 | 09 | only if C3 (staged jobs) is accepted |
| `LINE_ALLOW_UNKNOWN_VERSIONS` | BIMS | `false` | 11 | refused on production (`VERCEL_ENV==='production'`) |
| `OT2_STREAM_TO_BIMS` | arm Pi | `1` | 06 | `0` at default cut-over stage |
| `SOLENOID_BACKEND` | arm Pi | current GPIO | 07/08 | |
| `LC_DEVICE_TOKEN`, `ROBOT_ARM_API_KEY` | LC `/etc/line-controller/secrets.env` | — | 04 | secrets, 0600, never in git |
| LC `mode` (`off`/`shadow`/`drive`) | LC `/etc/line-controller/line-controller.toml` | `off` | 04 | |
| `LC_PANEL_BIND`, `LC_PANEL_TLS_CERT`, `LC_PANEL_TLS_KEY`, `LC_PANEL_IDLE_MIN` | LC | `127.0.0.1:8080`, none, none, 15 | 09 | set LAN address at install |
| TBD | | | 03, 08, 13 | |

Every env file has a `*.env.example` in git (LINE-11 §5.7). Secrets never in git, never printed in logs or progress.txt.

## 5. Migrations and one-time steps

| Step | PRD | Command / action | Reversible? | Done |
|---|---|---|---|---|
| Line permissions on roles | 10 | `npx tsx --tsconfig tsconfig.json scripts/line/add-line-permissions.ts` (report) then `--apply` | yes (script `--revert`) | ☐ |
| Register line, devices, enrol keys | 02 | `/line` admin pages (LINE-02 §6.14) | revoke | ☐ |
| Register today's lab versions as `allowed` | 11 | `scripts/line/register-lab-release.ts` per component | status change | ☐ |
| Capture live arm Pi code into the repo | 11 §5.3 | read-only tar over SSH; commit on a branch | n/a | ☐ |
| Install lab releases (LC, ot2d, capture, arm, pico) | 11 | `line-controller/release/install.sh` per device | `rollback.sh` | ☐ |
| Operators set line PINs / badges | 09 | `/line/operators` | revoke | ☐ |
| E-stop circuit installed and tested | 09 | bench E1–E4 | hardware change control | ☐ |
| TBD | 03, 08, 13 | | | |

No data migration of existing cartridges/runs is planned: line fields are optional and new collections start empty (LINE-01 §7).

## 6. Open hardware assumptions to settle

Register: `docs/line/HARDWARE-ASSUMPTIONS.md` (HA-01…HA-27 at time of writing, experiments E0–E13). Proposals from LINE-09…12 not yet
in the register (owner of the register to assign HA ids):

| Proposal | Short | Blocks step |
|---|---|---|
| HA-P1 | e-stop actuator count/placement | e-stop install |
| HA-P2 | DC-side switching of each motion supply is safe/fast | e-stop install |
| HA-P3 | solenoid de-energised = stack held | e-stop install |
| HA-P4 | OT-2 has no physical stop other than power switch | D-ESTOP-1 |
| HA-P5 | OT-2 `estopStatus` reports none/404 | D-ESTOP-1 |
| HA-P6 | arm sag on servo power loss is safe (or needs Cat 1 / rest) | D-ESTOP-2 |
| HA-P7 | Feetech servos power up with torque off | e-stop reset |
| HA-P8 | badge technology / reader | panel badges |
| HA-P9 | LC disk encryption with unattended boot | roster on LC |
| HA-P10 | OT-2 boot time + health after mains loss | D-ESTOP-1 |
| HA-P11 | OT-2 filesystem tolerates hard power loss | D-ESTOP-1 |
| HA-P12 | Pico has spare isolated inputs/lamps | buttons + e-stop monitoring |
| HA-P13 | LC's OT-2 driver sees a foreign maintenance run within one poll | one loop |
| HA-P14 | arm service user/uv project recreatable under release layout | arm release |
| HA-P15 | OT-2 Python stable; deps pure-Python | ot2d release |
| HA-P16 | Pico BOOTSEL reachable without opening enclosure | pico release |
| HA-P17 | disk space for 5 releases | all releases |
| HA-P18 | lab device time sync | shadow |
| HA-P19 | wax inspection detection rate for under-fill | PQ (H2 control) |
| HA-P20 | internet outage can be simulated safely | OQ-10, PQ |

## 7. Cut-over order

Each stage has entry criteria, what changes, how long, exit criteria, and rollback. Log every stage change in `progress.txt` (with
deployment entries per CLAUDE.md when a deploy is involved).

| Stage | Entry criteria | What changes | Duration | Exit criteria |
|---|---|---|---|---|
| 0. Merged dark | LINE-01 (and others as ready) merged to master with flag off; `npm run check` ≤ baseline; contract tests pass | nothing visible | — | production unchanged for ≥ 3 days |
| 1. Shadow | flag on (preview first, then production); LC `mode=shadow`; releases installed with versions `shadow_only`; lease `shadow:true` | LC observes and records; events stored, **not applied**; guards log "would refuse" | ≥ 1 week of normal loops | shadow comparisons match today's records (LINE-04/05); no unexplained would-refuse; E9 soak passed |
| 2. One loop | e-stop installed + reviewed; OQ simulation suite passed on the release; HA items for this stage confirmed; QA agrees | one loop started with `driver='line-controller'`, real lease, guards enforce; Run tab mirror | 1 loop, then ~5 loops over days | all carts recorded once; no conflicts unexplained; operator stop reasons recorded |
| 3. One shift | stage 2 exit; operators trained; roster in use | all loops of one shift on the LC | ≥ 3 shifts | PQ-style criteria (LINE-12 §5.6) met on these shifts |
| 4. Default | PQ report approved (LINE-12) | Run tab offers LC by default; `OT2_STREAM_TO_BIMS=0`; browser/arm-pi kept as fallback | — | periodic review |

### Rollback at each step
| Stage | Rollback | Data consequence |
|---|---|---|
| 0 | revert the merge commit on master (normal PR) | none |
| 1 | LC `mode=off`; flag off | shadow events remain stored, unapplied |
| 2 | stop the loop at the line; next loop uses `browser`/`arm-pi`; if the lease is stuck offline, `line:admin` force-release (LINE-10 §5.8) | interrupted carts flagged; conflicts for review |
| 3 | same as 2, per loop | same |
| 4 | Setup default back to `arm-pi`; `OT2_STREAM_TO_BIMS=1` | none |
| Any | lab software: `rollback.sh <component>` (LINE-11 §5.5) | logged as a deploy |

The hardwired e-stop is not rolled back with software; it stays (it protects today's paths too).

## 8. Final checklist (before stage 4)

- [ ] Every row in §2 merged or explicitly dropped (with a note); no unlisted edits to existing files (`git diff origin/master --stat`
      compared to §2).
- [ ] Every index in §3 created on production and `ensure-indexes.ts` report clean.
- [ ] Every env var in §4 set where required; `LINE_ALLOW_UNKNOWN_VERSIONS` false on production.
- [ ] Every migration in §5 done.
- [ ] Every HA in §6 needed for stage 4 confirmed (status + evidence in the register).
- [ ] All lab devices on releases; versions `allowed` in the registry; heartbeats show them.
- [ ] LINE-12 IQ/OQ/PQ executed and approved; validation report signed.
- [ ] E-stop review signed; bench E1–E4 records filed.
- [ ] Operators trained; SOP updated (who does what at the panel; when to use BIMS remote stop vs the red button).
- [ ] `progress.txt` has entries for every stage change and every deployment.

## 9. Rebase log and weekly rebase procedure

Charter §2.11: rebase onto `origin/master` at least weekly; note it in `progress.txt` and here.

Procedure (human + agent, in the worktree only; never `git add -A`; verify branch first):
1. `git -C ..\BIMS-line-controller status` — clean tree, on `feat/line-controller`.
2. `git fetch origin`.
3. `git log --oneline feat/line-controller..origin/master` — read what changed; grep it for every file in §2
   (`git diff --stat feat/line-controller...origin/master -- <files>`). Note any file in §2 that master changed.
4. `git rebase origin/master`. Resolve conflicts file by file; for any §2 file, re-check the cited line numbers in the PRDs and
   update them in the PRD and here.
5. `npm run check` (record count vs the new master baseline), `npx vitest run`, `pytest line-controller` (when it exists).
6. `git push --force-with-lease origin feat/line-controller` (branch is ours; never force-push master).
7. Add a row below and a progress.txt entry.

| Date | From master | To master | Conflicts | §2 files master changed | `npm run check` (branch / master) | By |
|---|---|---|---|---|---|---|
| 2026-11-23 | — | `c605aa7b` (branch start) | — | — | baseline TBD | — |

## 10. Merge tracker

| PRD | Merged to branch | Merged to master | Notes |
|---|---|---|---|
| LINE-01 | ☐ | ☐ | may merge to master early (backward compatible) |
| LINE-02 | ☐ | ☐ | |
| LINE-03 | ☐ | ☐ | |
| LINE-04 | ☐ | ☐ | |
| LINE-05 | ☐ | ☐ | |
| LINE-06 | ☐ | ☐ | Phase A needs LINE-10 guards first |
| LINE-07 | ☐ | ☐ | |
| LINE-08 | ☐ | ☐ | |
| LINE-09 | ☐ | ☐ | e-stop is hardware, tracked in §5 |
| LINE-10 | ☐ | ☐ | can merge dark early |
| LINE-11 | ☐ | ☐ | capture the arm Pi before anything else touches its install |
| LINE-12 | ☐ | ☐ | docs; approvals live in QA records |
| LINE-13 | ☐ | ☐ | |
