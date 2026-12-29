# BIMS MCP Server — `/api/mcp`

BIMS exposes a remote [MCP](https://modelcontextprotocol.io) (Model Context Protocol) server at
**`https://<bims-host>/api/mcp`**, so Claude (Desktop app, claude.ai, Claude in Chrome, mobile,
Claude Code) can read and control BIMS in plain English — "what needs attention today?",
"move the wax-fill task to done", "create a subtask under X".

It supersedes the standalone `services/bims-mcp` prototype (which only ran on localhost). The MCP
endpoint now lives **inside the SvelteKit app**, so:

- it deploys automatically with every push (Vercel), at a public HTTPS URL — which is required,
  because Claude custom connectors dial in **from Anthropic's cloud**, never from your machine;
- every tool is a thin wrapper that calls the existing `/api/agent/**` REST endpoints internally
  with `MCP_INTERNAL_KEY` and header `x-bims-internal: mcp` (PRD 01), so audit logging, collection allowlists, and validation remain enforced in
  one place (the REST handlers). No new database access paths.

## Files

| File | Purpose |
|---|---|
| `src/routes/api/mcp/+server.ts` | The Streamable-HTTP endpoint (stateless, per-request server) |
| `src/lib/server/mcp/bims-mcp.ts` | Tool definitions (the MCP ⇄ agent-API mapping) |
| `src/lib/server/mcp/auth.ts` | Connector key check (`MCP_API_KEY` only; no fallback, unset answers 503) |

## Environment variables

| Var | Required | Purpose |
|---|---|---|
| `MCP_INTERNAL_KEY` | yes | Used internally by tools to call `/api/agent/**`, with header `x-bims-internal: mcp`. 32+ characters, different from every other key. |
| `MCP_API_KEY` | yes | The key connectors present, accepted on `/api/mcp` only. 32+ characters, different from every other key. `AGENT_API_KEY` is never accepted here; unset answers 503. |

Set `MCP_API_KEY` in the Vercel project env (Production) and redeploy.

## Connecting Claude clients

> **PRD 01 (2026-12-29).** The key-in-address route `/api/mcp/k/<key>` is removed (404). The
> `?key=` form below is deprecated: each use writes a `query-key deprecated` audit row, and it stops
> being read on **2027-01-28**. Re-add the connector with the key in a header
> (`Authorization: Bearer <MCP_API_KEY>`) before then.

The endpoint accepts the key three ways: `Authorization: Bearer <key>`, `x-api-key: <key>`, or
`?key=<key>` in the URL. The query-param form exists because the claude.ai / Claude Desktop
custom-connector UI only accepts a URL (its only alternative is a full OAuth server, which we have
not built yet — see Future below).

### claude.ai / Claude Desktop / Claude mobile / Claude in Chrome (custom connector)

1. Settings → **Connectors** → **Add custom connector** (Team/Enterprise: an owner adds it under
   Organization settings → Connectors first).
2. URL: `https://<bims-host>/api/mcp?key=<MCP_API_KEY>`
3. Leave the OAuth fields empty → **Add**.
4. In a chat, enable the connector under the tools menu. Claude in Chrome uses the same
   connectors as your claude.ai account.

> The key is embedded in the URL, so treat the connector URL itself as a secret.

### Claude Code

```bash
claude mcp add --transport http bims https://<bims-host>/api/mcp --header "Authorization: Bearer <MCP_API_KEY>"
```

### Claude Desktop via mcp-remote (header-based alternative)

If you prefer not to embed the key in a URL, bridge through stdio with header auth in
`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "bims": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote", "https://<bims-host>/api/mcp",
        "--header", "Authorization: Bearer <MCP_API_KEY>"
      ]
    }
  }
}
```

### Local dev

Run the app (`npm run dev`) and point any client at `http://localhost:5173/api/mcp` with the same
key. Local URLs work for Claude Code and mcp-remote, but **not** for claude.ai custom connectors
(they connect from Anthropic's cloud).

## Tools (v1 surface)

Read-only: `list_collections`, `system_dependencies`, `list_saved_queries`, `run_saved_query`,
`operations_summary`, `operations_dashboard`, `operations_alerts`, `operations_context`,
`inventory_overview`, `equipment_overview`, `documents_overview`, `quality_trends`,
`get_spu_status`, `list_spus`, `list_approvals`, `list_messages`, `get_cartridge_photos`, and the
read tools of the daily list (next section).

Mutating (all audit-logged server-side by the wrapped endpoints): `create_approval_request`,
`send_message`, and the write tools of the daily list. `decide_approval_request` is human-only
(`docs/agent/HUMAN-ONLY.md`). Mutating tools require `actor` = the BIMS username of the human
driving the session; Claude is instructed to ask, never guess.

This replicates the full `/api/agent/**` machine surface except: `ask`/`transcribe` (session-cookie
routes serving the in-app widget, not machine agents) and the OT-2/scanner long-poll daemon queues
(not request/response shaped; the robot bridge keeps using them directly).

## Daily list tools

Since 2026-12-29 (hub PRD 05) there is no board. Each person has a daily list; items that are
nobody's yet sit in one shared holding list. An item has one of six list statuses: `holding`,
`on_list`, `doing`, `waiting`, `done`, `dropped`. There are no gates: no sizing, no Definition of
Ready, no limit on `doing`, no commitment step. Anyone may take, give or re-order any item; every
change is logged with who did it.

The tools keep their `kanban_*` names so existing prompts and skills still work. Each one calls a
route under `/api/agent/operations/kanban/`, and every status, owner and order change goes through
the list service (`src/lib/server/list/service.ts`) by way of
`src/lib/server/kanban/list-tools.ts`. Nothing in the tools writes the old `status` field; the list
service dual-writes it until it is removed.

**Rewritten onto the list service (9)**

| Tool | What it does now |
| --- | --- |
| `kanban_board_snapshot` | The team view: `people[]` (per person: counts and open items by list status, in list order) and `holding`. `summary.byListStatus` counts all six statuses. `columns[]` (the old board shape) is still returned for one release. |
| `kanban_capture` | Creates one list item. `assignee` (username) or `assignedTo` (id) → that person's list; neither → holding. Only `title` is required. |
| `kanban_capture_bulk` | 1–50 items, each created on its own; per-item results. |
| `kanban_my_tasks` | `list`: the person's daily list as list items (open items in their order, then done today), plus what `kanban_memo` needs (team, tags, projects, step ids). |
| `kanban_update_task` | Owner (`assignee`, `null` → holding), then `status`, then fields. `status` is a list status; a legacy name is mapped (table below). |
| `kanban_disposition` | `decline` → `dropped`; `icebox` → `holding`; `thaw` → `holding`. |
| `kanban_close_spike` | Stores `spike.outcome`, sets `done`, files what was learned as holding items. |
| `kanban_create_subtasks` | Each subtask is a list item with `parentTaskId`; it inherits the parent's owner. |
| `kanban_reorder_queue` | Re-orders one person's list: `{ username, orderedTaskIds }`. The old `scope` argument returns "The ready queue no longer exists. Pass a username to re-order that person's list." |

**Kept (10)**

| Tool | Note |
| --- | --- |
| `kanban_memo` | Applies what a person said to their items; status writes go through the list service. |
| `kanban_rename_tag` | Unchanged. |
| `kanban_merge_tasks` | The merged-away item is set `dropped` with the reason "merged into TASK-n", then archived. |
| `kanban_task_transitions` | Status history (entries use the old status names; `currentListStatus` is the list status now). |
| `kanban_file_plan`, `kanban_list_plans`, `kanban_get_plan` | Plans are kept. Items a plan creates go to holding unless an owner is named. |
| `kanban_list_templates` | Read-only. |
| `kanban_standing_status` | Supply check. With `spawn: true` it creates supply items in holding, tagged `supply`. |
| `kanban_set_standing_target` | Human-only: refused for every key caller (`docs/agent/HUMAN-ONLY.md`). |

**Removed (15)** — no longer in the tool list, and their routes are deleted:
`kanban_process`, `kanban_replenish`, `kanban_replenishment_status`, `kanban_demote`,
`kanban_set_estimates`, `kanban_roadmap`, `kanban_velocity_report`, `kanban_flow_metrics`,
`kanban_get_policy`, `kanban_set_policy`, `kanban_set_template`, `kanban_propose_changes`,
`kanban_decide_proposal`, `kanban_report_violation`, `kanban_list_violations`. A prompt or skill
that still calls one of these gets "unknown tool" from the client. There is nothing to replace
them with: write list items directly; people can undo.

**Legacy status names** (accepted wherever a status is taken; the result always carries `listStatus`)

| Sent | Becomes |
| --- | --- |
| `wip`, `in_progress` | `doing` |
| `waiting`, `blocked`, `review` | `waiting` |
| `done` | `done` |
| `declined` | `dropped` |
| `ready`, `captured`, `processed`, `icebox` | `on_list` if the item has an owner, else `holding` |

**Retired arguments** — `landing`, `position`, `sizeClass`, `classOfService`, `rank`, `commitNote`,
`estimateDays`, `effortDays`, `waitingUntil` are accepted and not used. The result lists the ones
that were sent under `ignored`.

**Other readers** — `operations_dashboard` reports `tasks.byListStatus` (the six statuses),
`operations_context` lists items that are `doing`, and `operations_alerts` treats an item as overdue
while it is not `done` or `dropped`.

Tests: `src/lib/server/kanban/list-tools.test.ts`, `src/lib/server/mcp/tools.test.ts`.

## Research analysis tools (v3.12.0)

v3.12.0 — non-calibrated fill lots: `research_fill_lot_create` takes `nonCalibrated: true` instead of a
`reagentLotId` to open a fill lot with NO reagent lot ("non-calibrated reagent lot chemicals"). Most fills
happen before a calibrated reagent lot exists (a lot takes several conjugations and chemistry calibrations
first), so the BIMS fill screen offers the same choice in its "new fill lot" picker. Runs and cartridges on
such a lot are stamped `reagentLotNumber: 'non-calibrated'` with an empty `reagentLotId`;
`research_fill_lot_set_reagent_lot` (or the Curves page) sets the reagent lot later and restamps them.

v3.8.0 — fill lots are explicit: `research_fill_lot_create` (W) opens one on a reagent lot;
`research_fill_lot_assign_runs` (W) moves legacy robot runs into one. The BIMS fill screen now picks a
FILL LOT (defaulting to the one used last, with an inline "new fill lot" that picks the reagent lot) and
stamps `fillLotId`/`fillLotNumber` + `reagentLotId`/`reagentLotNumber` on the run and on every cartridge;
finalize appends the run id to `fill_lots.runIds`.

v3.7.0 adds DOMAIN-32 reagent-lot tools: `research_reagent_lot_list` / `_get` / `_create` (W),
`research_inventory_originate` (W), `research_fill_lot_list`, `research_curve_set_list`,
`research_fill_lot_set_reagent_lot` (W), and the human-only `research_fill_lot_assign_curve_set`.
The fill screen now requires picking a research reagent lot (reagent_set_lots, read-only in BIMS)
and stamps `reagentLotId` / `reagentLotNumber` on the run and on each cartridge's `reagentFilling`.

The brevitest-research-v2 app owns the analysis engine (declarative analysis profiles, stored
per-well results on `cartridge_records.analysis`, and 4PL calibration curves per reagent lot).
BIMS exposes it through this same connector by proxying an allowlisted subset of the research agent
API: `/api/agent/research/<path>` → `${RESEARCH_API_URL}/api/agent/<path>` for `analysis/*` and
`calibration/*` only (`src/lib/server/research-proxy.ts`, route `src/routes/api/agent/research/[...path]`).
Set `RESEARCH_API_URL` (and optionally `RESEARCH_AGENT_API_KEY`; falls back to `AGENT_API_KEY`).

Read-only: `research_analysis_catalog`, `research_analysis_list_profiles`, `research_analysis_get_profile`,
`research_analysis_validate_profile`, `research_analysis_find_cartridges`, `research_analysis_preview` (dry run),
`research_analysis_view`, `research_calibration_list_lots`, `research_calibration_list_curves`,
`research_calibration_get_curve`.

Mutating (`actor` required, machine_activity audit via `machineWrite`; the research app records
`agent:<actor>` on the document): `research_analysis_save_profile` (draft), `research_analysis_activate_profile`,
`research_analysis_archive_profile`, `research_analysis_run` (confirmed gate), `research_assay_attach_profile`,
`research_calibration_fit` (draft), `research_calibration_activate_curve`, `research_calibration_quantify`
(confirmed gate). `research_calibration_activate_curve` is **human-only** (3.6.1): approving a lot's calibration
curve happens on the research Curves page with a note; the tool refuses and says so. `research_calibration_list_runs`
(3.6.1) shows the calibrator wells a fit would use. Everything else never touches manufacturing records.

Authoring doctrine is embedded in the tool descriptions: catalog → validate → find cartridges → preview →
save draft → activate → attach to assay. See research-v2 `docs/prds/DOMAIN-30-ANALYSIS-V3.md`.

## SPU Assembly Work Instruction tools (v3.11.0)

full edit + inventory surface for
SPU → SPU Assembly WI so changes can be made from Claude chat. Steps are addressed as
humans say them (`section` = "sub-assembly 2" / "setup", `step` = "2" / stepId / title phrase).
Read: `device_wi_overview`, `device_wi_get_step` (one step, a section, or `q=` search),
`device_wi_revisions` (vN / who / when / where / what, optional before-after), `device_wi_pull_history`.
Write (each call = one new revision, attributed to `actor`): `device_wi_add_section` /
`device_wi_delete_section` / `device_wi_move_section` (sub-assembly tabs are not fixed at five —
create, remove, reorder them from chat; later ones renumber), `device_wi_update_front_matter`
(purpose/scope/responsibilities/definitions/references/notes), `device_wi_update_metadata` (title,
assembly number, status), `device_wi_rename_section`,
`device_wi_set_section_notes`, `device_wi_update_step` (replace / append instructions, title, ESD,
DHR fields), `device_wi_add_step`, `device_wi_delete_step` (confirmed), `device_wi_move_step`
(between sub-assemblies — how the imported list gets divided), `device_wi_add_image` (url or base64),
`device_wi_remove_image`, `device_wi_set_image_caption`, `device_wi_reorder_image`,
`device_wi_add_material` (document syntax "Name (PT-SPU-000) x1"), `device_wi_update_material`
(incl. fixing part numbers), `device_wi_remove_material`, `device_wi_relink_parts`,
`device_wi_pull_materials` (preview → confirm → deduct via the shared inventory consumption path),
`device_wi_import` (re-parse a .docx URL, confirmed), `device_wi_update_section` (tab text / title /
notes / materials table — tabs default to "Sub-Assembly N" but can be renamed), `device_wi_move_steps` /
`device_wi_delete_steps` (ranges or lists, one revision), `device_wi_copy_step`, `device_wi_revert`
(restore any earlier version from the per-version snapshots in `device_assembly_wi_snapshots`;
recorded as a new revision). Goal: every change visible on the SPU Assembly WI page can be made
from chat without a code change. Backed by `/api/agent/device-assembly/**`
(`GET /`, `GET /step`, `POST /mutate {op}`, `POST /pull`, `GET /revisions`, `GET /pulls`).

## Adding a tool

Add a `server.registerTool(...)` block in `src/lib/server/mcp/bims-mcp.ts` that calls the relevant
`/api/agent/**` endpoint via `callAgentApi`. If the capability doesn't exist as an agent endpoint
yet, build the endpoint first (with `requireAgentApiKey` + AuditLog), then wrap it — keep the MCP
layer thin.

## Future

- **OAuth**: the polished path for custom connectors is an OAuth 2.0 authorization server with
  dynamic client registration (the connector UI's Advanced settings). That removes the
  key-in-URL compromise and enables per-user identity. Deferred until needed.
- **Per-user tools**: today all MCP traffic acts as "the agent" (one shared key, `changedBy:
  'agent'`/`'mcp'`). Per-user attribution needs the OAuth path.
