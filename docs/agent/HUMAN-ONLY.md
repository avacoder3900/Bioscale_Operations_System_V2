# Human-only actions

Date: 2026-12-29. Source: PRD 01 (key-caller lockdown), rule PERM-05.

Bots propose; people decide. A caller that authenticates with a key (`AGENT_API_KEY`, the Claude
connector, the hub runner) can never perform an action in this list, whatever username it reports.
The single list of action ids is `HUMAN_ONLY_ACTIONS` in `src/lib/server/machine-actor.ts`.

## How it is enforced

- `requireHuman(event, actionId)` (routes) and `requireHumanOrThrow(event, actionId)` (form actions)
  in `src/lib/server/machine-actor.ts` pass only when `event.locals.user` is set from a session cookie.
- Key material and no session: **403**, body `{ success: false, code: 'HUMAN_ONLY', actionId, error }`,
  and one `audit_log` row with `tableName: 'machine_activity'`, `action: 'MACHINE_REFUSED'`.
- Neither a key nor a session: **401**.
- A request with header `x-bims-internal` (the MCP server calling the agent API) is always treated as
  a machine call, even when a cookie rode along.
- `assertHumanOnly()` in the MCP wrapper (`src/lib/server/mcp/bims-mcp.ts`) refuses earlier with a
  message written for the model. The route check is the one that counts.

## Where each action is performed

Every file below calls the check with the action id shown, before the write. The unit test
`src/lib/server/machine-actor.test.ts` reads this table: it fails when a listed file is missing, does
not call the check with that id, or (for a page) also accepts a key. It also fails when an id in
`HUMAN_ONLY_ACTIONS` has no caller anywhere in `src/routes` or `src/lib/server`.

| Action id | File | Handler |
| --- | --- | --- |
| `decide_approval_request` | `src/routes/api/agent/approvals/+server.ts` | `PATCH` with action `approved`, `rejected`, `cancelled`, `escalated` (admin) |
| `document_approve` | `src/routes/documents/[id]/approve/+page.server.ts` | actions `approve`, `reject`, `default` (`document:approve`) |
| `manufacturing_release` | `src/routes/manufacturing/cart-mfg/qa-qc/+page.server.ts` | actions `recordResult`, `scrapCartridge`, `overturnScrap` (`manufacturing:release`) |
| `manufacturing_release` | `src/routes/manufacturing/cart-mfg/scrap/+page.server.ts` | actions `removeWaxStoredCartridges`, `removeFromBackingLot`, `previewWaxFilledScrap`, `scrapWaxFilledExcept` (`manufacturing:release`) |
| `assay_lock` | `src/routes/assays/[assayId]/+page.server.ts` | actions `lock`, `unlock` (`assay:lock`) |
| `research_calibration_activate_curve` | `src/routes/api/agent/research/[...path]/+server.ts` | `POST calibration/curves/<id>/activate` (never forwarded; done in the research app) |
| `research_fill_lot_assign_curve_set` | `src/routes/api/agent/research/[...path]/+server.ts` | `POST calibration/fill-lots/<id>/assign-curve-set` (never forwarded; done in the research app) |
| `hub_settings_write` | `src/routes/api/hub/settings/+server.ts` | `POST` (admin) |
| `hub_settings_write` | `src/routes/api/hub/settings/reviewers/+server.ts` | `POST` (admin; PRD 30 R17) |
| `hub_spawn` | `src/routes/api/list/items/[id]/spawn/+server.ts` | `POST` (`agent:run`, off switch, password again) |
| `hub_spawn` | `src/routes/api/list/morning/[id]/session/+server.ts` | `POST` "Talk It Through" (a reviewer, `agent:run`, off switch, second sign-in step; PRD 30 R19) |
| `hub_stop` | `src/routes/api/hub/sessions/[id]/stop/+server.ts` | `POST` (requester, assignee or admin; PRD 07) |
| `newsletter_generate` | `src/routes/api/hub/newsletter/generate/+server.ts` | `POST` (admin; PRD 14 §7) |
| `newsletter_edit` | `src/routes/api/hub/newsletter/[id]/+server.ts` | `PATCH` (admin; drafts only) |
| `newsletter_publish` | `src/routes/api/hub/newsletter/[id]/publish/+server.ts` | `POST` (admin) |
| `plan_finalize` | `src/routes/api/list/plans/[id]/finalize/+server.ts` | `POST` (kanban:write; PRD 14 §4 C3) |
| `plan_discard` | `src/routes/api/list/plans/[id]/discard/+server.ts` | `POST` (kanban:write; drafts only) |
| `synthesis_apply` | `src/routes/api/list/morning/[id]/apply/+server.ts` | `POST` (a reviewer in `hub_settings.reviewers`; PRD 18 R20, PRD 30 R11, R14) |
| `synthesis_apply` | `src/routes/api/list/morning/[id]/skip/+server.ts` | `POST` (a reviewer; PRD 18 R21) |
| `synthesis_review` | `src/routes/api/list/morning/[id]/instructions/[iid]/+server.ts` | `DELETE` (a reviewer; PRD 30 R9) |
| `goal_manage` | `src/routes/api/list/goals/+server.ts` | `POST` (list:manage or admin; PRD 22 R8) |
| `goal_manage` | `src/routes/api/list/goals/[id]/+server.ts` | `PATCH` (list:manage or admin; PRD 22 R9) |
| `goal_manage` | `src/routes/api/list/goals/reorder/+server.ts` | `POST` (list:manage or admin; PRD 22 R10) |
| `goal_manage` | `src/routes/api/list/goals/[id]/check/+server.ts` | `POST` (list:manage or admin; PRD 22 R14) |
| `goal_manage` | `src/routes/api/list/goals/[id]/tasks/+server.ts` | `POST` (list:manage, admin or the goal's owner; PRD 22 R11) |
| `goal_manage` | `src/routes/api/list/goals/[id]/tasks/[taskId]/+server.ts` | `DELETE` (list:manage, admin or the goal's owner) |
| `goal_manage` | `src/routes/api/list/goals/[id]/tasks/reorder/+server.ts` | `POST` (list:manage, admin or the goal's owner) |
| `goal_manage` | `src/routes/api/list/goals/[id]/tasks/planned-for/+server.ts` | `POST` (list:manage, admin or the goal's owner; PRD 23 R24) |
| `goal_manage` | `src/routes/api/list/goals/caps/+server.ts` | `PATCH` (list:manage or admin; PRD 23 R1) |
| `goal_close` | `src/routes/api/list/goals/[id]/close/+server.ts` | `POST` (list:manage or admin; PRD 22 R13) |
| `now_plan_apply` | `src/routes/api/list/goals/now-plan/apply/+server.ts` | `POST` (list:manage or admin; PRD 23 R6d) |
| `kanban_set_standing_target` | `src/routes/api/agent/operations/kanban/standing/+server.ts` | `POST` (signed-in person; the body's `actor` is ignored) |

PRD 05 (2026-12-29) removed six ids together with their routes and MCP tools: `kanban_replenish`,
`kanban_demote`, `kanban_reorder_ready`, `kanban_set_policy`, `kanban_set_template` and
`kanban_decide_proposal`. With no gates and no commitment point there is nothing left for them to
guard. `kanban_set_standing_target` stays human-only. When a human-only route is deleted, delete its
row here and its entry in `HUMAN_ONLY_ACTIONS` in the same change, or the unit test fails.

## Adding a human-only action

1. Add the id to `HUMAN_ONLY_ACTIONS` with `what` and `where`.
2. Call `requireHuman` (route) or `requireHumanOrThrow` (form action) with that id before the write.
3. Add a row to the table above.
4. Run `npm run test:unit`.

## Keys

| Env var | Presented by | Accepted on | Audit identity |
| --- | --- | --- | --- |
| `AGENT_API_KEY` | Scripts, bridges, legacy agents | Routes that call `requireAgentApiKey` | `agent-shared` |
| `MCP_API_KEY` | The Claude connector | `/api/mcp` only | `mcp-connector` |
| `MCP_INTERNAL_KEY` | The MCP server calling the agent API on the same deployment | Agent API, only with `x-bims-internal: mcp` | `mcp-connector` |
| `HUB_RUNNER_KEY` | The Mini's runner | `/api/hub/runner/**` only | `hub-runner:<X-Hub-Runner-Id>` |
| a session key: HMAC-SHA256 of the session id under `HUB_RUNNER_KEY` (`src/lib/server/hub/session-key.ts`); never stored | The Mini's runner, for one review session it holds | `GET /api/list/morning/[id]` and `POST /api/list/morning/[id]/instructions/propose`, only for the draft that records that session as its review session (PRD 30 R21). It can replace the draft's proposed instruction list and nothing else | `session:<session name>` |
| `FLOOR_SYNC_KEY` | The floor server | Floor sync routes; no fallback to `AGENT_API_KEY` | unchanged |
| `CRON_SECRET` | Vercel Cron | `/api/cron/**` | unchanged |

`AGENT_API_KEY`, `MCP_API_KEY` and `MCP_INTERNAL_KEY`: a value shorter than 32 characters is treated
as unset, and so is a value equal to any other key in this table. The server logs one line naming the
variable (never the value) when that happens.

Rotation: `docs/agent/KEY-ROTATION.md`. Scan that keeps values out of the repo:
`npx tsx scripts/scan-secrets.ts`.
