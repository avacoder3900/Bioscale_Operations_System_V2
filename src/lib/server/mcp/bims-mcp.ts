import { TASK_STANDARD_TEXT } from '$lib/server/list/task-standard';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { configuredKey, INTERNAL_HEADER, INTERNAL_MCP } from '$lib/server/api-auth';
import { LIST_STATUSES } from '$lib/shared/list-status';
import {
	resolveActor,
	assertHumanOnly,
	logMachineActivity,
	ActorError,
	HumanOnlyError,
	HUMAN_ONLY_ACTIONS
} from '$lib/server/machine-actor';
import { connectDB, ValidationSession } from '$lib/server/db';
import { exportRecording } from '$lib/server/sonic/data-export';

// The six list statuses (hub PRD 00-contracts), for tool descriptions.
const LIST_STATUS_NAMES = LIST_STATUSES as unknown as string[];

/**
 * BIMS MCP server — a thin MCP layer over the existing /api/agent/** REST API.
 *
 * Design (carried over from services/bims-mcp, Alejandro's v0.1):
 * - Every tool makes an internal authenticated call to the agent API using
 *   MCP_INTERNAL_KEY + `x-bims-internal: mcp` (PRD 01 R11), so server-side audit logging, collection allowlists, and
 *   validation stay enforced in exactly one place (the REST handlers).
 * - Stateless: a fresh McpServer is built per HTTP request by the /api/mcp route.
 * - The `fetcher` is SvelteKit's event.fetch, so internal calls are routed
 *   directly to the handlers without a network round-trip.
 */

type Fetcher = typeof fetch;
type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** MCP tool annotations: readOnlyHint lets clients run reads without write-gating;
 *  write tools are explicitly non-destructive (append-only records, reversible). */
const READ_ONLY = { readOnlyHint: true } as const;
const WRITE_TOOL = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;

function toolError(text: string): ToolResult {
	return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * PERM-05: wrapper for every MUTATING tool.
 *
 * 1. Admin-gated actions are refused outright — bots are permanent non-admins.
 * 2. Otherwise the caller must name the human it acts for; an absent or
 *    unrecognised name refuses the write with instructions to ask. Because the
 *    refusal is the only path forward, the model asks.
 * 3. Whatever happens is recorded with both identities (key + claimed human).
 *
 * `actionId` doubles as the audit label and the human-only lookup key.
 */
async function machineWrite(
	actionId: string,
	actor: string | undefined,
	run: (resolvedActor: string) => Promise<ToolResult>
): Promise<ToolResult> {
	try {
		assertHumanOnly(actionId);
		const resolved = await resolveActor(actor);
		const result = await run(resolved.username);
		await logMachineActivity({
			keyIdentity: 'mcp-connector',
			reportedActor: resolved.username,
			channel: 'mcp',
			tool: actionId,
			path: actionId,
			method: 'WRITE',
			ok: !result.isError,
			detail: result.isError ? result.content?.[0]?.text : undefined
		});
		return result;
	} catch (e) {
		if (e instanceof HumanOnlyError || e instanceof ActorError) {
			await logMachineActivity({
				keyIdentity: 'mcp-connector',
				reportedActor: actor ?? null,
				channel: 'mcp',
				tool: actionId,
				path: actionId,
				method: 'WRITE',
				ok: false,
				detail: e.name
			});
			return toolError(e.message);
		}
		throw e;
	}
}

/** Schema fragment for the mandatory attribution field on every write tool. */
const ACTOR_FIELD = z
	.string()
	.describe(
		'REQUIRED. BIMS username of the human you are working with — the person this ' +
			'change is on behalf of. Never guess or use your own name; if you do not know it, ask ' +
			'them, then reuse the same name for the rest of the conversation.'
	);

// ---- shared list-item schemas ---------------------------------------------
const DOR_FIELD = z
	.object({
		deliverable: z.string().optional().describe("The final output: what will exist or be true when this is done — and how you'd verify it. Outcome, not steps."),
		handoffBrief: z.string().optional().describe('A handoff brief for a coding agent, when the item is software work.')
	})
	.optional()
	.describe('Optional. Never required.');

/**
 * Arguments from the retired board (hub PRD 05 R17). Still accepted so old
 * prompts do not fail; never used. The result names the ones that were sent in
 * `ignored`.
 */
const RETIRED = 'Retired with the board. Accepted and ignored; the result lists it under ignored.';
const RETIRED_ARGS = {
	landing: z.unknown().optional().describe(RETIRED),
	position: z.unknown().optional().describe(RETIRED),
	sizeClass: z.unknown().optional().describe(RETIRED),
	classOfService: z.unknown().optional().describe(RETIRED),
	rank: z.unknown().optional().describe(RETIRED),
	commitNote: z.unknown().optional().describe(RETIRED),
	estimateDays: z.unknown().optional().describe(RETIRED),
	effortDays: z.unknown().optional().describe(RETIRED),
	waitingUntil: z.unknown().optional().describe(RETIRED)
};

const LINK_TYPES = ['blocks', 'blocked_by', 'relates_to'] as const;
const LINKS_FIELD = z
	.array(
		z.object({
			taskId: z.string().describe('The other task _id.'),
			type: z.enum(LINK_TYPES).optional().describe("'blocks' = this task must finish before taskId starts; 'blocked_by' = taskId must finish first; 'relates_to' = soft association (default)."),
			note: z.string().optional()
		})
	)
	.optional()
	.describe('Typed task links. Stored once, visible from both sides. Blocking edges are cycle-checked.');
const BLOCKED_BY_FIELD = z
	.array(z.string())
	.optional()
	.describe("Shorthand for links of type 'blocked_by' — task ids that must finish before this one can start. Cycle-checked; ids must exist.");

/** One new list item — shared by kanban_capture, kanban_capture_bulk items, kanban_create_subtasks. */
const CAPTURE_ITEM_SHAPE = {
	title: z.string().describe('One line is enough (1–200 characters). The only required field.'),
	description: z.string().optional(),
	assignee: z.string().optional().describe("BIMS username of the owner. Given → the item goes on that person's list. Omitted → holding."),
	assignedTo: z.string().optional().describe('Same as assignee, by user _id.'),
	project: z.string().optional(),
	workMode: z.enum(['agent', 'hands_on', 'either']).optional().describe('Who does it: an agent session, a person at the bench, or either. Omit to let BIMS suggest.'),
	workArea: z.enum(['none', 'bims', 'firmware', 'analysis', 'docs']).optional(),
	origin: z.enum(['planned', 'discovered']).optional().describe("'discovered' when it emerged while working another item."),
	spawnedFrom: z.string().optional().describe('Task id that was being worked when this was discovered.'),
	itemType: z
		.enum(['deliverable', 'spike', 'chore', 'milestone'])
		.optional()
		.describe("Default deliverable. 'spike' = a timeboxed investigation; 'chore' = upkeep; 'milestone' = a dated anchor other items are blocked by."),
	spike: z
		.object({
			question: z.string().describe('The question the investigation answers.'),
			timebox: z.object({ amount: z.number(), unit: z.enum(['hours', 'days']) })
		})
		.optional()
		.describe('For itemType spike.'),
	dueDate: z.string().optional().describe('ISO date string.'),
	tags: z.array(z.string()).optional().describe('Trimmed and case-folded onto the existing vocabulary server-side. At most 12.'),
	parentTaskId: z.string().optional().describe('Create as a subtask of this task.'),
	sourceRef: z.string().optional().describe('External reference (e.g. pr:123, branch:name, plan:<planId>, or a ticket id).'),
	goalId: z.string().optional().describe('Put the item under this goal (an id from goals_list). Allowed for a manager, the goal\'s owner, or a person adding their own task to a goal they already have tasks under. Omit for work with no goal.'),
	goalPosition: z.enum(['front', 'end']).optional().describe("With goalId: 'front' puts the item first in the goal's queue, so it is the next one pulled (use it when a meeting or a note names this as the next step for the goal). Default 'end'."),
	dor: DOR_FIELD,
	links: LINKS_FIELD,
	blockedBy: BLOCKED_BY_FIELD,
	...RETIRED_ARGS
};

async function callAgentApi(
	fetcher: Fetcher,
	path: string,
	opts?: {
		method?: 'GET' | 'POST' | 'PATCH';
		query?: Record<string, string | number | boolean | undefined>;
		body?: unknown;
	}
): Promise<ToolResult> {
	// PRD 01 R11: the MCP server has its own key for the agent API, accepted there only
	// together with `x-bims-internal: mcp` on a same-deployment call. No fallback.
	const internalKey = configuredKey('MCP_INTERNAL_KEY');
	if (!internalKey) {
		return toolError('MCP_INTERNAL_KEY is not configured on the server — MCP tools cannot authenticate to the agent API.');
	}

	let url = path;
	if (opts?.query) {
		const params = new URLSearchParams();
		for (const [k, v] of Object.entries(opts.query)) {
			if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
		}
		const qs = params.toString();
		if (qs) url += `?${qs}`;
	}

	let res: Response;
	try {
		res = await fetcher(url, {
			method: opts?.method ?? 'GET',
			headers: {
				'x-api-key': internalKey,
				[INTERNAL_HEADER]: INTERNAL_MCP,
				accept: 'application/json',
				...(opts?.body !== undefined ? { 'content-type': 'application/json' } : {})
			},
			body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined
		});
	} catch (e) {
		return toolError(`Could not reach BIMS agent API at ${path}: ${(e as Error)?.message ?? e}`);
	}

	const text = await res.text();
	if (!res.ok) {
		let msg = text;
		try {
			const parsed = JSON.parse(text);
			msg = parsed?.error?.message || parsed?.error || parsed?.message || text;
		} catch {
			/* keep raw text */
		}
		return toolError(`BIMS ${res.status}: ${msg}`);
	}

	// Pretty-print JSON when possible so results are readable in the client.
	try {
		return { content: [{ type: 'text', text: JSON.stringify(JSON.parse(text), null, 2) }] };
	} catch {
		return { content: [{ type: 'text', text }] };
	}
}

export function buildBimsMcpServer(fetcher: Fetcher): McpServer {
	// Version bump signals clients (claude.ai caches connector tool lists) that
	// the toolset changed — bump on every tool add/remove/rename.
	const server = new McpServer({ name: 'bims-operations', version: '3.17.0' });

	// ---------------------------------------------------------------- meta

	server.registerTool(
		'list_collections',
		{ annotations: READ_ONLY,
			description:
				'List every queryable BIMS collection with its business metadata (what each collection holds, key fields). ' +
				'Call this first when you are unsure where a piece of data lives.'
		},
		async () => callAgentApi(fetcher, '/api/agent/schema')
	);

	server.registerTool(
		'system_dependencies',
		{ annotations: READ_ONLY,
			description: 'List the BIMS system dependency map (which subsystems depend on which services/integrations).'
		},
		async () => callAgentApi(fetcher, '/api/agent/dependencies')
	);

	// ------------------------------------------------------------- queries

	server.registerTool(
		'list_saved_queries',
		{ annotations: READ_ONLY,
			description:
				'List the saved, parameterized read queries available to agents (id, name, parameters schema, target collection). ' +
				'Call this before run_saved_query to discover valid queryId values.'
		},
		async () => callAgentApi(fetcher, '/api/agent/query')
	);

	server.registerTool(
		'run_saved_query',
		{ annotations: READ_ONLY,
			description:
				'Execute a saved read-only query against an allowlisted BIMS collection. ' +
				'Use list_saved_queries first to find the queryId and its parameter schema. Returns up to the query\'s maxRows (default 100). ' +
				'Supports range filters via key suffixes __gte/__lte/__gt/__lt — e.g. {"createdAt__gte": "2026-07-01", ' +
				'"createdAt__lte": "2026-07-31T17:00:00Z"} for date/time windows. ' +
				'If the user wants the results as a file (PDF/CSV/JSON), pass the rows to export_data_file ' +
				'(inventory files: use generate_inventory_report instead).',
			inputSchema: z.object({
				queryId: z.string().describe('The saved query _id from list_saved_queries.'),
				parameters: z
					.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
					.optional()
					.describe(
						'Optional filters merged into the query. Plain keys match equality; keys with __gte/__lte/__gt/__lt ' +
						'suffixes build ranges (ISO date strings are coerced to dates), e.g. {"testRanAt__gte": "2026-07-01"}.'
					)
			})
		},
		async ({ queryId, parameters }) =>
			callAgentApi(fetcher, '/api/agent/query', { method: 'POST', body: { queryId, parameters } })
	);

	// ---------------------------------------------------------- operations

	server.registerTool(
		'operations_summary',
		{ annotations: READ_ONLY,
			description:
				'High-level operational counts. Call this for questions like "how is manufacturing doing" or "what is our shipping volume".',
			inputSchema: z.object({
				metric: z
					.enum(['summary', 'manufacturing', 'inventory', 'quality', 'shipping'])
					.describe('Which slice of operations to summarize.')
			})
		},
		async ({ metric }) => callAgentApi(fetcher, '/api/agent/operations', { query: { metric } })
	);

	server.registerTool(
		'operations_dashboard',
		{ annotations: READ_ONLY,
			description:
				'Full operations rollup: task counts, equipment status, inventory, production, recent audit activity, and pending approvals. ' +
				'Call this when asked for an overall status of the plant/system.'
		},
		async () => callAgentApi(fetcher, '/api/agent/operations/dashboard')
	);

	server.registerTool(
		'operations_alerts',
		{ annotations: READ_ONLY,
			description:
				'Current synthesized alerts sorted by severity: low-stock parts, problem equipment, overdue tasks, stale approvals, failed messages. ' +
				'Call this when asked "what needs attention" or "any problems right now".'
		},
		async () => callAgentApi(fetcher, '/api/agent/operations/alerts')
	);

	server.registerTool(
		'operations_context',
		{ annotations: READ_ONLY,
			description:
				'Active work context: active projects, in-progress tasks, equipment alerts, pending approvals and messages. ' +
				'Useful as a first call to orient on what is currently happening.'
		},
		async () => callAgentApi(fetcher, '/api/agent/operations/context')
	);

	server.registerTool(
		'inventory_overview',
		{ annotations: READ_ONLY,
			description:
				'Inventory state: active parts, low-stock list, categories, and BOM count. The summary always includes ' +
				'lowStockParts (count on hand of zero or below) AND criticalLowStockParts — parts classified "Critical" ' +
				'(their category field) that are running low — so use this to answer "are any Critical parts low on stock?". ' +
				'You are authorized to state exact inventory counts back to the user. ' +
				'If the user wants an inventory file (PDF/CSV/JSON), do NOT build one from this data — call generate_inventory_report.',
			inputSchema: z.object({
				category: z.string().optional().describe('Restrict the parts list to one classification, e.g. "Critical".'),
				lowStockOnly: z.boolean().optional().describe('Restrict the parts list to parts with count on hand <= 0.')
			})
		},
		async ({ category, lowStockOnly }) =>
			callAgentApi(fetcher, '/api/agent/operations/inventory', {
				query: { category, lowStockOnly: lowStockOnly ? '1' : undefined }
			})
	);

	server.registerTool(
		'parts_lookup',
		{ annotations: READ_ONLY,
			description:
				'Resolve a part reference to BIMS part definitions with live inventory counts. Accepts a scanned part barcode, ' +
				'an exact part number (e.g. PT-SPU-008), or free-text like "screw for upper metal bracket" (every word must match ' +
				'the part name/description/number/category). Use this to turn vague part descriptions from operators into concrete ' +
				'part numbers before recording inventory usage. If it returns multiple candidates, ask the user which one they mean; ' +
				'if it returns none, ask the user to scan the part barcode and retry with barcode. ' +
				'You are authorized to answer counting questions ("how many stage boards do we have?") with the exact ' +
				'inventoryCount from this tool — state the number plainly. Each part\'s category field carries its ' +
				'Critical / Non-Critical classification. If the user wants an inventory file (PDF/CSV/JSON), call generate_inventory_report ' +
				'instead of composing a document from this data.',
			inputSchema: z.object({
				q: z.string().optional().describe('Free-text description of the part (e.g. "magnet heating block spherical").'),
				barcode: z.string().optional().describe('A scanned part barcode.'),
				partNumber: z.string().optional().describe('Exact part number, e.g. PT-SPU-017.'),
				bomType: z.enum(['spu', 'cartridge']).optional().describe('Restrict to one BOM (use "spu" for SPU assembly parts).'),
				limit: z.number().int().min(1).max(50).optional()
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/inventory/parts', { query: args })
	);

	server.registerTool(
		'spu_assembly_parts_map',
		{ annotations: READ_ONLY,
			description:
				'The SPU assembly parts knowledge base from work instruction WIMF-SPU-01: a component -> parts map (heater/heating ' +
				'block, upper magnet bracket, enclosure, drive, linear rail, stage board, antennas, labels, ...) with per-SPU part ' +
				'quantities, operator-language aliases, and live inventory status per part. Use this FIRST to resolve ' +
				'assembly-context language that parts_lookup cannot — e.g. "all magnets in the heating block" (3x spherical + 6x ' +
				'cylindrical), "one well of magnets" (ask how many of each), or "one screw for the upper metal bracket" ' +
				'(M3 x 10 mm SHCS, PT-SPU-029). Parts flagged inInventory:false exist in the build but are not in the inventory ' +
				'system yet — report their usage to the user but they cannot be deducted. Also includes the active BIMS work ' +
				'instruction step map when one exists.'
		},
		async () => callAgentApi(fetcher, '/api/agent/inventory/spu-assembly-map')
	);

	server.registerTool(
		'record_reassembly_parts_usage',
		{ annotations: WRITE_TOOL,
			description:
				'Deduct parts from inventory after SPU assembly/reassembly work, grouped per SPU. Each deduction is recorded as an ' +
				'immutable inventory transaction linked to the SPU, and audit-logged. You HAVE live write access to inventory ' +
				'through this tool — never tell the operator you are read-only or cannot change counts.\n\n' +
				'WORKFLOW (follow exactly):\n' +
				'1. From the operator\'s message, identify each SPU (barcode, UDI, or short number like "SPU 203") and the parts used. ' +
				'Resolve component/area language ("magnets in the heater block") with spu_assembly_parts_map and vague part ' +
				'descriptions with parts_lookup; ask a clarifying question only if a part is genuinely ambiguous. If the operator ' +
				'says what area they worked on but not which parts at all, ask them to scan the SPU barcode and each part barcode.\n' +
				'2. Before calling this tool, send the confirmation message. It must contain ONLY the per-SPU list and a one-line ' +
				'reply instruction — nothing else. Format: one group per SPU, headed by the SPU barcode and its last 5 characters, ' +
				'one row per part, every row numbered sequentially ACROSS the whole message (1., 2., 3., ...). If the operator NAMED ' +
				'parts in words (e.g. "replaced the magnets in the heater block"), each row is "<n>. <partNumber> <name> — qty: ' +
				'<stated qty or __>". If the operator provided the parts as SCANNED BARCODES, do NOT restate or describe the parts — ' +
				'each row is just "<n>. <partNumber> — qty: __". The same part used on different SPUs gets its own numbered row ' +
				'under each SPU. Then the final line: if any quantities are blank, exactly: \'Reply with the quantities in order ' +
				'(e.g. "2, 6, 1") or confirm.\' — the operator answers with bare numbers, comma or space separated, mapped to the ' +
				'blank rows in order (they may also write "3=2" to target row 3). If all quantities are already stated, the final ' +
				'line is exactly: "Confirm?". Accept "yes"/"confirm"/a bare number list as approval; never require them to retype ' +
				'part numbers.\n' +
				'3. NEVER add commentary to the confirmation or result messages: no notes about critical parts, retesting, ' +
				'revalidation, QC, or process implications of the replacement — only mention such things if the operator explicitly ' +
				'asks.\n' +
				'4. Only after the operator confirms the complete list (all quantities filled) call this tool with confirmed: true. ' +
				'Never call it with unconfirmed or guessed quantities.\n\n' +
				'The request is atomic: if any SPU or part fails to resolve, nothing is deducted and per-entry errors come back — ' +
				'fix them with the user and retry. On success, report ONLY each SPU\'s deducted parts with previous → new counts.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				confirmed: z
					.boolean()
					.describe('Must be true, and only after the user explicitly approved the full per-SPU part+quantity list.'),
				performedBy: z.string().optional().describe('Name/username of the operator who did the reassembly, if known.'),
				spus: z
					.array(
						z.object({
							spu: z.string().describe('SPU barcode, UDI, _id, or unique suffix (e.g. "203" or "71dbc").'),
							parts: z
								.array(
									z.object({
										part: z.string().describe('Part barcode, part number (PT-SPU-xxx), or exact part name.'),
										quantity: z.number().int().min(1).describe('Units used on this SPU, as confirmed by the user.'),
										note: z.string().optional().describe('Optional context, e.g. "all magnets in heating block".')
									})
								)
								.min(1)
						})
					)
					.min(1)
					.describe('One entry per SPU worked on; the same part on two SPUs appears under both.')
			})
		},
		async (args) =>
			machineWrite('record_reassembly_parts_usage', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/inventory/reassembly', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'generate_inventory_report',
		{ annotations: WRITE_TOOL,
			description:
				'Render an inventory report as a file (PDF, Excel .xlsx, CSV, or JSON — whichever the user asks for, default PDF), upload it, ' +
				'and return a public download URL. Every format carries identical content mirroring the BIMS parts page: summary ' +
				'stats (Total Parts, Classifications, Total Inventory Value, Low Stock), the Low Inventory section, and the full ' +
				'parts table with the same columns as the UI (Name, Part #, Classification, Manufacturer, Qty/Unit, Inventory, ' +
				'Unit Cost, Total Value, Lead Time). ALWAYS use this tool for inventory files — never compose your own document ' +
				'from raw query data, so reports always match what the BIMS software shows. ' +
				'ONLY call this when the user explicitly asks for a file (e.g. "give me a pdf/csv of the total inventory count") — ' +
				'for ordinary counting questions answer inline from parts_lookup / inventory_overview instead. ' +
				'Default scope is "spu-bom" (the SPU Parts Bill of Materials); the user may condition the request on another ' +
				'scope ("general" = General Inventory / non-BOM, "cartridge", or "all") and/or a classification filter such as ' +
				'category "Critical", or lowStockOnly. Report the returned url to the user as a link.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				format: z
					.enum(['pdf', 'xlsx', 'csv', 'json'])
					.optional()
					.describe('File type the user asked for (default pdf; use xlsx when they say Excel/spreadsheet). Same BIMS-page content in every format; xlsx has native numeric cells for costs.'),
				scope: z
					.enum(['spu-bom', 'general', 'cartridge', 'all'])
					.optional()
					.describe('Which inventory to report (default spu-bom = SPU Parts Bill of Materials).'),
				category: z.string().optional().describe('Restrict to one classification, e.g. "Critical".'),
				lowStockOnly: z.boolean().optional().describe('Only parts with count on hand <= 0.')
			})
		},
		async ({ format, ...rest }) =>
			machineWrite('generate_inventory_report', (rest as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/inventory/report', {
					method: 'POST',
					body: { ...rest, actor, format: format ?? 'pdf' }
				})
			)
	);

	server.registerTool(
		'export_data_file',
		{ annotations: WRITE_TOOL,
			description:
				'Universal file export: turn ANY information the user asks for into a downloadable file (PDF, Excel .xlsx, CSV, or JSON), ' +
				'uploaded and returned as a public URL. Use whenever the user asks for data "as a file/PDF/CSV/report/download" — ' +
				'e.g. "give me the magnetometer history for SPU 203 as a PDF". WORKFLOW: (1) gather the data with the read tools ' +
				'(run_saved_query, get_spu_status, list_spus, quality_trends, kanban tools, ...), applying every filter the user ' +
				'stated (specific SPUs/devices, date/time windows — saved queries accept __gte/__lte range parameters); ' +
				'(2) assemble the rows and call this tool; (3) give the user the returned url. Pick the format the user asked for ' +
				'(default pdf). NEVER compose a document yourself from query data — always produce files through this tool so they ' +
				'are stored, audited, and consistently formatted. Exception: inventory/parts reports have a dedicated tool ' +
				'(generate_inventory_report) that matches the BIMS parts page — use that instead for inventory. ' +
				'Include every relevant column the data has unless the user narrows it; put filters you applied in subtitleLines ' +
				'so the file is self-describing.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				title: z.string().describe('Document title, e.g. "Magnetometer History - SPU 203".'),
				format: z.enum(['pdf', 'xlsx', 'csv', 'json']).optional().describe('File type the user asked for (default pdf; use xlsx when they say Excel/spreadsheet).'),
				filename: z.string().optional().describe('Optional filename hint (no extension).'),
				subtitleLines: z
					.array(z.string())
					.optional()
					.describe('Context lines under the title — state the filters applied (SPU, device, date range).'),
				stats: z
					.array(z.object({ label: z.string(), value: z.string() }))
					.optional()
					.describe('Up to 6 summary tiles, e.g. {label: "Total Runs", value: "14"}.'),
				sections: z
					.array(
						z.object({
							heading: z.string().optional().describe('Section heading, e.g. "Failed Runs".'),
							columns: z
								.array(z.object({ key: z.string(), label: z.string() }))
								.min(1)
								.describe('Column order + labels; key selects the field from each row object.'),
							rows: z
								.array(z.record(z.string(), z.unknown()))
								.describe('Row objects keyed by column key. Set "_highlight": true on a row to shade it red in the PDF (e.g. failed runs).')
						})
					)
					.min(1)
					.describe('One or more tables. 5000 rows max across all sections.'),
				footerLines: z.array(z.string()).optional().describe('Closing notes (totals, caveats).'),
				orientation: z.enum(['landscape', 'portrait']).optional().describe('PDF page orientation (default landscape).')
			})
		},
		async (args) =>
			machineWrite('export_data_file', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/export', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'record_physical_count',
		{ annotations: WRITE_TOOL,
			description:
				'Reconcile BIMS inventory to a PHYSICAL count — sets ABSOLUTE counts ("it is supposed to be 129 not 100"), ' +
				'never deltas. You HAVE live write access through this tool. Use it when an operator reports a discrepancy ' +
				'between an actual count and BIMS, e.g. "a physical count was done on <part> and it is supposed to be 129 ' +
				'not 100", or with per-bin barcodes: "<part number> is 100 on BIMS but barcode X has 100 and barcode Y has ' +
				'100". Per-barcode quantities are UPSERTED (a partial recount amends only the bins stated; other recorded ' +
				'bins are kept) and the part total becomes the stated newCount, or the sum of all recorded barcode counts ' +
				'when no total is stated. Unknown barcodes are auto-registered to the part so future scans resolve.\n\n' +
				'WORKFLOW (follow exactly):\n' +
				'1. Resolve each part with parts_lookup (part number, name, or barcode); ask only if genuinely ambiguous.\n' +
				'2. Before calling this tool, send a confirmation message: one numbered row per part — ' +
				'"<n>. <partNumber> <name> — BIMS: <current> → new total: <newCount>" and, when bins were stated, indented ' +
				'"<barcode> = <qty>" lines. Final line exactly: "Confirm?". No commentary.\n' +
				'3. Only after the user confirms, call with confirmed: true. Never call with unconfirmed numbers.\n' +
				'The request is atomic: any unresolvable entry rejects the whole request with per-entry errors. ' +
				'On success report each part\'s previous → new count (and per-barcode breakdown).',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				confirmed: z
					.boolean()
					.describe('Must be true, and only after the user explicitly approved the count list.'),
				performedBy: z.string().optional().describe('Name/username of the person who did the physical count.'),
				counts: z
					.array(
						z.object({
							part: z.string().describe('Part number (PT-SPU-xxx), part name, or any of its barcodes.'),
							newCount: z
								.number()
								.int()
								.min(0)
								.optional()
								.describe('Absolute counted total. Omit to use the sum of the barcode quantities.'),
							barcodes: z
								.array(
									z.object({
										barcode: z.string().describe('The physical bin/label barcode.'),
										quantity: z.number().int().min(0).describe('Counted quantity in that bin.')
									})
								)
								.optional()
								.describe('Per-bin counted quantities, when the operator stated them per barcode.'),
							note: z.string().optional().describe('Optional context, e.g. "monthly cycle count".')
						})
					)
					.min(1)
			})
		},
		async (args) =>
			machineWrite('record_physical_count', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/inventory/physical-count', {
					method: 'POST',
					body: { ...args, actor }
				})
			)
	);

	server.registerTool(
		'equipment_overview',
		{ annotations: READ_ONLY, description: 'Equipment list with locations and a status summary (operational / maintenance / problem).' },
		async () => callAgentApi(fetcher, '/api/agent/operations/equipment')
	);

	server.registerTool(
		'documents_overview',
		{ annotations: READ_ONLY, description: 'Controlled documents and work instructions with status breakdown (draft / review / approved).' },
		async () => callAgentApi(fetcher, '/api/agent/operations/documents')
	);

	server.registerTool(
		'find_test_results',
		{ annotations: READ_ONLY,
			description:
				'THE tool for test/validation outcomes — ANY outcome, passing or failing, not just failures. Use it for every ' +
				'question about test results, and match the user\'s wording to a modality: "optics"/"optical" → optical, ' +
				'"mag"/"magnetometer" → magnetometer, "thermo"/"thermocouple" → thermocouple, "spectro" → spectrophotometer. ' +
				'IMPORTANT: test results in BIMS are NOT all on the Test Results page (that legacy collection is EMPTY) — ' +
				'they live in the tab matching the feature: magnetometer/thermocouple/spectrophotometer runs are validation ' +
				'sessions; optics results are the Optical Test Cartridge Log (per-cartridge F7/F3 ratios per channel A/B/C, ' +
				'computed on read). This tool fans out to the right stores for you. Filters combine freely: an SPU ' +
				'(UDI/barcode/suffix like "203"), a cartridge barcode, a cartridge GROUP NAME (optics cohorts), passed ' +
				'true/false, a device (Particle id or SPU UDI/device name), and a from/to date window. Optical runs are linked ' +
				'to the SPU that ran them (device.name = SPU UDI), so optics-for-an-SPU works directly. Examples: ' +
				'"magnetometer results for SPU 203 no matter passing or failing" → {modality:"magnetometer", spu:"203"}; ' +
				'"optics results for all cartridges in group a3" → {modality:"optical", group:"a3"}; "optics results for ' +
				'SPU 212 on July 30" → {modality:"optical", spu:"212", from:"2026-07-30", to:"2026-07-31"}; "optics run on ' +
				'a particular device" → {modality:"optical", device:"<particle id or UDI>"}. If the user wants the results as a file, pass the rows to ' +
				'export_data_file. PRESENTATION — magnetometer: show each session exactly as the BIMS page does: a line ' +
				'"Criteria: Z range <minZ> - <maxZ>" followed by a table "Well | Ch A (Z) | Ch B (Z) | Ch C (Z)" built from ' +
				'the returned wells[] array, marking each Z value with a check/cross from its chX_pass flag. NEVER present ' +
				'raw axis columns (AT/AX/AY/BT/...) unless the user explicitly asks for raw device output.',
			inputSchema: z.object({
				modality: z
					.enum(['magnetometer', 'thermocouple', 'spectrophotometer', 'optical', 'all'])
					.optional()
					.describe('Which test kind (default all). Map user wording: optics→optical, mag→magnetometer, thermo→thermocouple.'),
				spu: z.string().optional().describe('SPU UDI, barcode, _id, or unique suffix (e.g. "203").'),
				cartridge: z.string().optional().describe('Cartridge barcode or serial number (optical).'),
				group: z.string().optional().describe('Cartridge group name, e.g. "a3" (optical cohorts).'),
				device: z
					.string()
					.optional()
					.describe('Particle device id or device name / SPU UDI — filters to results run on that device.'),
				passed: z.boolean().optional().describe('Filter by outcome; OMIT to get results regardless of outcome.'),
				from: z.string().optional().describe('ISO date — only results recorded on/after this.'),
				to: z.string().optional().describe('ISO date — only results recorded on/before this.'),
				limit: z.number().int().min(1).max(200).optional().describe('Max rows per store (default 50).')
			})
		},
		async ({ passed, ...rest }) =>
			callAgentApi(fetcher, '/api/agent/test-results', {
				query: { ...rest, passed: passed === undefined ? undefined : String(passed) }
			})
	);

	server.registerTool(
		'validation_tab',
		{ annotations: READ_ONLY,
			description:
				'The BIMS Validation section, tab by tab — use this when asked for a REPORT of validation data so the answer ' +
				'mirrors exactly what the corresponding BIMS tab shows. Tabs: "runs" (the per-SPU step board: magnetometer / ' +
				'thermocouple / optical_confirmation status, uploaded results, evaluations); "magnetometer" (sessions with the ' +
				'per-well Z table and criteria — present as "Well | Ch A (Z) | Ch B (Z) | Ch C (Z)" with check/cross per cell); ' +
				'"thermocouple" (sessions with temperature stats: min/max/average/stdDev/range/readingCount); ' +
				'"optical-confirmation" (the Optical Test Cartridge Log: per-cartridge F7/F3 ratios, warnings, group ' +
				'memberships, plus the group list). A report of OPTICAL data → tab "optical-confirmation"; add group=<name> ' +
				'to get the group workspace report (robust group stats, per-cartridge rows, outlier flags — what the ' +
				'group-vs-group page computes). All tabs filter by spu (UDI/barcode/suffix) and from/to dates; runs also by ' +
				'runId. For pass/fail-focused queries across modalities find_test_results also works; for files pass rows to ' +
				'export_data_file.',
			inputSchema: z.object({
				tab: z
					.enum(['runs', 'magnetometer', 'thermocouple', 'optical-confirmation'])
					.describe('Which Validation sub-tab to read.'),
				spu: z.string().optional().describe('SPU UDI, barcode, _id, or unique suffix (e.g. "212").'),
				group: z
					.string()
					.optional()
					.describe('optical-confirmation only: cartridge group name → full group workspace report.'),
				runId: z.string().optional().describe('runs only: a validation run _id or runNumber (e.g. VALRUN-000002).'),
				from: z.string().optional().describe('ISO date — only records on/after this.'),
				to: z.string().optional().describe('ISO date — only records on/before this.'),
				limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 50).')
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/validation/tab', { query: args })
	);

	server.registerTool(
		'sonic_recordings',
		{ annotations: READ_ONLY,
			description:
				'Everything BIMS computed about Sonic Fingerprint recordings, for your own analysis (e.g. "I just recorded ' +
				'SPU 0217, check it against the rest"). Read-only: nothing is written or re-analysed. Each recording is one ' +
				'SPU running the SONIC motion-only assay (48 BCODE steps), recorded with a calibrated Dayton iMM-6C ' +
				'measurement microphone. Levels are dB (0.1 dB), frequencies Hz, times seconds from recording start. BIMS ' +
				'gives no pass/fail and flags no anomalies: the judgement is yours. Per record: identity (id, spuUdi, ' +
				'recordedAt, fileName, codec, lossless, sourceRate, durationS, microphone, notes, unusable + reason); overall ' +
				'(fingerprint summary: rms/peak/noise floor, spectral centroid/rolloff/flatness, 5 broad band levels, tones); ' +
				'events (loud stretches). Motion analysis: window (first to last detected motion); check (facts about the ' +
				'RECORDING, never the SPU: peak, clipped samples, room vs motion level, problems); matched ' +
				'(groups found of groups expected); groups[] (steps that sound as one stretch of motion, separated by waits: ' +
				't0/t1, durationS vs expectedS, gapBeforeS vs expectedGapS, matched); holdHum[] (the hum, harmonics of 150 Hz, ' +
				'while the motor holds still between groups: levelDb, relDb = level minus this recording\'s mean, ' +
				'harmonicsDb); steps[] (each BCODE step placed in the recording with level mean/max/p10/p90/std, median ' +
				'dominant Hz, mean 1/3-octave band levels labelled by bandCentersHz; measured true = both edges sit on ' +
				'detected motion edges, false = estimated inside its group, so trust timing only on measured steps). ' +
				'Motion timing (durations, gaps) repeats to about 0.1 s, and the holdHum relDb pattern repeats per SPU: ' +
				'both are good for comparing SPUs. Loudness and tone colour depend on where the SPU sat relative to the ' +
				'microphone, so never compare absolute levels between recordings, only relative measures (step-to-step ' +
				'differences, band shape, relDb). Recordings analysed before 2026-12-16 have no motion analysis: window, ' +
				'check, matched, groups, holdHum and steps are null until they are re-analysed. Use only lossless ' +
				'recordings (the default); compressed ones are excluded unless includeCompressed is true. detail "full" ' +
				'adds the raw per-0.5 s series (levelDb, domHz, bands) and the spectrum (psdDb, psdHzStep), allowed only ' +
				'when at most 5 recordings match. Newest first.',
			inputSchema: z.object({
				spuUdi: z
					.union([z.string(), z.array(z.string())])
					.optional()
					.describe('SPU UDI, or its unique ending (e.g. "0217"), or a list of them.'),
				sessionIds: z.array(z.string()).optional().describe('Specific Sonic recording (validation session) ids.'),
				since: z.string().optional().describe('ISO date — only recordings made on/after this.'),
				until: z.string().optional().describe('ISO date — only recordings made on/before this.'),
				limit: z.number().int().min(1).max(100).optional().describe('Max recordings (default 20).'),
				includeCompressed: z
					.boolean()
					.optional()
					.describe('Also return compressed (non-lossless) recordings. Default false: lossless only.'),
				includeUnusable: z
					.boolean()
					.optional()
					.describe('Also return recordings reviewed as unusable. Default false.'),
				detail: z
					.enum(['summary', 'full'])
					.optional()
					.describe('"summary" (default) or "full" (adds raw series; only when ≤ 5 recordings are returned).')
			})
		},
		async ({ spuUdi, sessionIds, since, until, limit, includeCompressed, includeUnusable, detail }) => {
			const max = limit ?? 20;
			const full = detail === 'full';
			const filter: Record<string, unknown> = { type: 'sonic' };
			const udis = spuUdi === undefined ? [] : (Array.isArray(spuUdi) ? spuUdi : [spuUdi]).map((s) => s.trim()).filter(Boolean);
			if (udis.length) {
				filter.spuUdi = {
					$in: udis.map((u) => new RegExp(`${u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'))
				};
			}
			if (sessionIds?.length) filter._id = { $in: sessionIds };
			const created: Record<string, Date> = {};
			for (const [key, val] of [['$gte', since], ['$lte', until]] as const) {
				if (!val) continue;
				const d = new Date(val);
				if (Number.isNaN(d.getTime())) return toolError(`Not a valid ISO date: ${val}`);
				created[key] = d;
			}
			if (Object.keys(created).length) filter.createdAt = created;
			const baseFilter = { ...filter };
			if (!includeCompressed) filter['results.0.processedData.analysis.lossless'] = true;
			if (!includeUnusable) filter['results.0.rawData.review.status'] = { $ne: 'unusable' };

			// Only the fields the export reads; envDb and the spectrogram never load, psdDb only for detail full.
			const fields = [
				'type spuUdi spuId createdAt',
				'results.rawData.fileName results.rawData.notes results.rawData.via results.rawData.microphone',
				'results.rawData.review.status results.rawData.review.reason',
				'results.processedData.analysis',
				'results.processedData.fingerprint.durationS results.processedData.fingerprint.maxHz',
				'results.processedData.fingerprint.binS results.processedData.fingerprint.levelDb',
				'results.processedData.fingerprint.domHz results.processedData.fingerprint.bands',
				'results.processedData.fingerprint.summary results.processedData.fingerprint.events',
				'results.processedData.motion.version results.processedData.motion.window results.processedData.motion.check',
				'results.processedData.motion.matched results.processedData.motion.groups results.processedData.motion.steps',
				'results.processedData.motion.holdHum'
			];
			if (full) fields.push('results.processedData.fingerprint.psdDb results.processedData.fingerprint.psdHzStep');

			try {
				await connectDB();
				const docs = await ValidationSession.find(filter)
					.select(fields.join(' '))
					.sort({ createdAt: -1 })
					.limit(full ? Math.min(max, 6) : max)
					.lean();
				if (full && docs.length > 5) {
					return toolError(
						'detail "full" is allowed only when at most 5 recordings are returned — narrow with sessionIds, spuUdi, since/until, or limit ≤ 5.'
					);
				}
				const excluded =
					includeCompressed && includeUnusable ? 0 : (await ValidationSession.countDocuments(baseFilter)) - (await ValidationSession.countDocuments(filter));
				const recordings = docs.map((d) => exportRecording(d, { detail: full ? 'full' : 'summary' }));
				const out = {
					count: recordings.length,
					excluded: excluded > 0
						? { count: excluded, why: 'compressed and/or unusable recordings; pass includeCompressed / includeUnusable to see them' }
						: undefined,
					units: { level: 'dB (fingerprint dBFS; motion relative scale)', frequency: 'Hz', time: 'seconds from recording start' },
					recordings
				};
				// Compact JSON: series are long number arrays.
				return { content: [{ type: 'text' as const, text: JSON.stringify(out) }] };
			} catch (e) {
				return toolError(`Could not read Sonic recordings: ${(e as Error)?.message ?? e}`);
			}
		}
	);

	server.registerTool(
		'sync_optics_to_spu',
		{ annotations: WRITE_TOOL,
			description:
				'Mirror the latest optics (optical-confirmation) run outcome into the SPU record\'s ' +
				'validation.spectrophotometer block. Optics runs land in cartridge_records without touching the SPU, so an ' +
				'SPU can show spectrophotometer "pending" despite completed optics runs — call this when you see that ' +
				'mismatch (find_test_results shows optics runs but get_spu_status shows pending), or after new optics runs. ' +
				'Latest analyzable run wins: no warnings → passed, warnings → failed (reasons recorded). Idempotent; ' +
				'finalized SPUs are skipped; every change is audit-logged. Also runs automatically once a day.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				spu: z
					.string()
					.optional()
					.describe('SPU UDI/barcode/_id/suffix to sync; omit to sync every SPU with optics runs.')
			})
		},
		async (args) =>
			machineWrite('sync_optics_to_spu', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/validation/sync-optics', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'quality_trends',
		{ annotations: READ_ONLY, description: 'Quality metrics: test pass rate, cartridge pipeline by phase, recent wax-run completion.' },
		async () => callAgentApi(fetcher, '/api/agent/operations/quality/trends')
	);

	// ---------------------------------------------------------------- SPUs

	server.registerTool(
		'get_spu_status',
		{ annotations: READ_ONLY,
			description:
				'Look up a single SPU by exactly one identifier and return its current status: lifecycle status, assembly/QC status, ' +
				'batch, assigned customer, linked Particle device, and per-modality validation results ' +
				'(magnetometer, thermocouple, lux, spectrophotometer).',
			inputSchema: z.object({
				spuId: z.string().optional().describe('The SPU _id (nanoid).'),
				udi: z.string().optional().describe('The SPU UDI.'),
				barcode: z.string().optional().describe('The SPU barcode.')
			})
		},
		async ({ spuId, udi, barcode }) => {
			if (!spuId && !udi && !barcode) return toolError('Provide one of: spuId, udi, or barcode.');
			return callAgentApi(fetcher, '/api/agent/operations/spus', { query: { spuId, udi, barcode } });
		}
	);

	server.registerTool(
		'list_spus',
		{ annotations: READ_ONLY,
			description:
				'List SPUs with optional filters and a status breakdown. Filter by lifecycle status (draft, assembling, ' +
				'validating, released, servicing, retired), batch (id or batchNumber), ' +
				'or customer name. Newest first.',
			inputSchema: z.object({
				status: z.string().optional().describe('Lifecycle status to filter by.'),
				batch: z.string().optional().describe('Batch _id or human batchNumber.'),
				customer: z.string().optional().describe('Assigned customer name.'),
				limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 25).')
			})
		},
		async ({ status, batch, customer, limit }) =>
			callAgentApi(fetcher, '/api/agent/operations/spus', { query: { status, batch, customer, limit } })
	);

	// ---------------------------------------------------- the daily list
	// Hub PRD 05 §6.3 (2026-12-29). The board is retired: each person has a daily
	// list and there is one shared holding list. These tools keep their kanban_*
	// names so existing prompts and skills still work; every status, owner and
	// order change they make goes through the list service
	// (src/lib/server/list/service.ts) by way of src/lib/server/kanban/list-tools.ts.
	// Removed with the board: kanban_process, kanban_replenish,
	// kanban_replenishment_status, kanban_demote, kanban_set_estimates,
	// kanban_roadmap, kanban_velocity_report, kanban_flow_metrics,
	// kanban_get_policy, kanban_set_policy, kanban_set_template,
	// kanban_propose_changes, kanban_decide_proposal, kanban_list_violations,
	// kanban_report_violation.

	server.registerTool(
		'kanban_board_snapshot',
		{ annotations: READ_ONLY,
			description:
				`The team view of the daily list. people[]: one entry per person with counts (open, doing, waiting, oldestDays) and their open items grouped by list status (doing, on_list, waiting), in list order. holding: items that are nobody's yet (count + up to 100, newest first). summary.byListStatus counts every unarchived item by the six list statuses (${LIST_STATUS_NAMES.join(', ')}). ` +
				'Call this before creating or updating items so you have current ids. ' +
				'DEPRECATED, returned for one more release: columns[] — the same tasks keyed by the old board status, each with tags, parentTaskId, links (declared + derived) and blockedBy / blocks; do not build on it. ' +
				'Narrow with tag; statuses filters columns[] only; includeActivity:true adds the last five activity entries per column task.',
			inputSchema: z.object({
				statuses: z.array(z.string()).optional().describe(`Only these statuses in columns[]. List statuses (${LIST_STATUS_NAMES.join(', ')}) or old board names.`),
				tag: z.string().optional().describe('Only items carrying this tag (case-insensitive exact match).'),
				includeActivity: z.boolean().optional().describe('Default false. true adds recentActivity per column task.')
			})
		},
		async ({ statuses, tag, includeActivity }) =>
			callAgentApi(fetcher, '/api/agent/operations/kanban/board-snapshot', {
				query: {
					statuses: statuses?.length ? statuses.join(',') : undefined,
					tag,
					includeActivity: includeActivity === true ? 'true' : undefined
				}
			})
	);

	server.registerTool(
		'goals_list',
		{ annotations: READ_ONLY,
			description:
				'The goals: the streams of work tasks sit under. Each goal has id, number (GOAL-001), title, output (what exists when it is done), owner, horizon (now, next or later), rank inside its horizon, status, plan, cycle, counts (queued, onLists, doing, waiting, done, dropped), needsCheck (in Now with nothing left to do: management must say whether the output is there) and flagged (in Later and untouched for a long time). Ordered by horizon, then rank. ' +
				'READ ONLY. No tool creates, changes, ranks, checks or closes a goal: only management does, in BIMS on the Goals screen. You may suggest a goal in words. To put a task under a goal, pass its id as goalId to kanban_capture or kanban_update_task.',
			inputSchema: z.object({
				horizon: z.enum(['now', 'next', 'later']).optional().describe('Only goals at this distance.'),
				status: z.enum(['open', 'closed', 'dropped', 'all']).optional().describe('Default open.')
			})
		},
		async ({ horizon, status }) => callAgentApi(fetcher, '/api/agent/operations/kanban/goals', { query: { horizon, status } })
	);

	const CAPTURE_DOCTRINE =
		'Only a title is required. WHERE IT LANDS: name an owner (assignee = BIMS username) and it goes to the bottom of that person\'s list as on_list; name nobody and it goes to holding, where anyone can take it. Clear owner → their list; unclear → holding. ' +
		'WORK FOR SOMEONE ELSE WAITS: when the owner is not the actor and the actor is not a manager, the item is NOT put on that person\'s list now. It is stored in holding, marked for them, and the night\'s plan places it; the result says placed:"tonight" (otherwise placed:"now"). Tell the person that. An item for the actor themselves, or one a manager gives, lands at once. ' +
		'GOALS: goalId puts the item under a goal (see goals_list). No tool creates, ranks, checks or closes a goal: management does that in BIMS on the Goals screen. ' +
		'There are no gates: no sizing, no Definition of Ready, no limits. ' +
		'DISCOVERED-WORK TEST — when the idea came up while working another item, ask: "If work stopped right now, is that ' +
		"item's stated outcome achieved?\" YES → create it here with origin:'discovered' and spawnedFrom set. NO → it was always " +
		'inside that item — append it there with kanban_update_task appendContext instead. ' +
		'For a timeboxed investigation set itemType:spike with a question and timebox; close it later with kanban_close_spike. ' +
		'dor.deliverable is the "done when" sentence ("what exists when this is done", checkable by a second person); optional. ' +
		'WRITE EVERY ITEM TO THE TASK STANDARD — title is the short line, description and dor.deliverable as below. An item that falls short is still created; the list flags what it needs and it cannot be handed to an agent until that is filled in. TASK STANDARD: ' + TASK_STANDARD_TEXT + ' ' +
		'Gating: pass blockedBy (task ids) or typed links; ids must exist and blocking edges are cycle-checked. ' +
		'The result echoes the stored item (id, trackingNumber, listStatus, assignee, links) and ignored[] — the arguments from the old board that were accepted and not used.';

	server.registerTool(
		'kanban_capture',
		{ annotations: WRITE_TOOL,
			description:
				'Create ONE list item. ' + CAPTURE_DOCTRINE + ' ' +
				'templateId (see kanban_list_templates) fills title, tags and final output from a workflow template. ' +
				'For 2+ items use kanban_capture_bulk.',
			inputSchema: z.object({
				...CAPTURE_ITEM_SHAPE,
				title: z.string().optional().describe('One line is enough (1–200 characters). Optional when templateId is given (the template supplies it).'),
				templateId: z.string().optional().describe('Create from a workflow template.'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('kanban_capture', args.actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/tasks', {
					method: 'POST',
					body: { ...args, actor, source: 'mcp' }
				})
			)
	);

	server.registerTool(
		'kanban_my_tasks',
		{ annotations: READ_ONLY,
			description:
				'STEP 1 WHENEVER A PERSON TALKS ABOUT THEIR WORK. The moment someone says anything about a task (what they did, finished, are starting, are stuck on, need next), call this, then call kanban_memo in the same turn. Do not ask permission and do not ask which task they mean first — read the list and work it out. ' +
				'Returns list: the person\'s daily list as list items, in their order — open items (listStatus doing, on_list, waiting) first, then what they finished today — each with id, trackingNumber, title, listStatus, daysOnList, project, tags, dueDate, workMode, waitingOn, deliverables (steps with id and status) and activeSession; holdingCount; ' +
				'and what kanban_memo needs: today\'s date, the team (usernames and real names), the tags and projects already in use, myTasks (the same items with mainDeliverable and steps with their deliverableId), and every other open task trimmed. ' +
				'Call it again later in a long conversation before another kanban_memo: step ids and statuses change after each update.',
			inputSchema: z.object({
				person: z
					.string()
					.optional()
					.describe('BIMS username of the person speaking (the same name you pass as actor). Their list comes back in full. Omit to get every open task trimmed and no list.')
			})
		},
		async ({ person }) => callAgentApi(fetcher, '/api/agent/operations/kanban/memo', { query: { person } })
	);

	server.registerTool(
		'kanban_memo',
		{ annotations: WRITE_TOOL,
			description:
				'STEP 2 WHENEVER A PERSON TALKS ABOUT THEIR WORK: write what they said onto their list, straight away. You decide the changes; BIMS applies them immediately through the list service. This is how people keep their items up to date. ' +
				'Do not ask for confirmation, do not read the plan back first, and do not ask the person for details you can reasonably work out. Call kanban_my_tasks first for the task ids and step ids, then call this once with everything the person said. Afterwards tell them in one or two sentences what changed, and read back any problems or unresolved items. ' +
				'HOW TO DECIDE. (1) For each piece of work mentioned, look for an existing open task it belongs to — the speaker\'s own tasks first, matching on meaning, not exact words. Progress on existing work is an UPDATE, never a new task. ' +
				'(2) For an update, map what was said onto that task\'s steps: mark a step done when they say it is finished, in_progress when it is underway, and put the specifics (numbers, results, what is left) in the step note. Leave untouched steps out. If the progress is a real step the task does not list, add it with addDeliverables. Write a one or two sentence note recording what was reported. ' +
				'Every title, description and step you write follows the task standard: ' + TASK_STANDARD_TEXT + ' ' +
				'If a task in myTasks lists needs (description, done_when) and the person clearly supplies that part, send it as description or doneWhen on the update; it fills the gap and never replaces what is there. ' +
				'(3) Create a NEW task only for work no open task covers. Every new task has three parts and you fill in all three yourself: finalOutput = the main deliverable, stated as a finished thing ("Ordered part from Xometry", not "Order a part"); deliverables = the steps along the way in working order, three to six, using the steps they named and adding only the obvious ones the main deliverable requires; tags = one to three, taken from tagsInUse whenever one fits, spelled exactly as listed. ' +
				'(4) Set a task status only when what was said supports it: in_progress (list status doing) when they are working on it, blocked (list status waiting, with blockedReason in their words) when something is stopping them, review (list status waiting) when it is waiting on someone to check it, done only when the main deliverable itself exists — not when one step is. ' +
				'(5) The work belongs to the speaker unless they name someone else; match spoken names to the team list and use usernames exactly as listed. Set memoDate only when they say when the work happened ("yesterday", "on Friday"), resolved against today from kanban_my_tasks. ' +
				'(6) Anything you cannot place with reasonable confidence — a name that matches nobody, work that could belong to two tasks — goes in unresolved and stays out of the changes; ask about it after the rest is saved. ' +
				'The response lists per-task results. A change to someone else\'s item may come back as pending: it waits for that person or the speaker to confirm it in BIMS.',
			inputSchema: z.object({
				memo: z.string().describe("What the person said, verbatim and complete (up to ~20,000 characters). Stored as the work-log entry behind every change."),
				changes: z
					.object({
						summary: z.string().describe('One sentence: what this memo covered.'),
						speaker: z.string().optional().describe('Username the work belongs to, when it is not the actor.'),
						memoDate: z.string().optional().describe('YYYY-MM-DD, only when the person said when the work happened.'),
						updates: z
							.array(
								z.object({
									taskId: z.string().describe('taskId from kanban_my_tasks (a tracking number such as TASK-290 also works).'),
									note: z.string().optional().describe('One or two plain sentences recording what was reported, readable on the item later.'),
									status: z.enum(['in_progress', 'blocked', 'review', 'done']).optional().describe('Only when what was said supports it. done = the main deliverable exists.'),
									blockedReason: z.string().optional().describe('Required with status blocked: what is stopping them, in their words.'),
									dueDate: z.string().optional().describe('YYYY-MM-DD.'),
									deliverableUpdates: z
										.array(
											z.object({
												deliverableId: z.string().describe("A step's deliverableId from kanban_my_tasks."),
												status: z.enum(['pending', 'in_progress', 'done']),
												note: z.string().optional().describe('Specifics for this step: numbers, results, what is left.')
											})
										)
										.optional()
										.describe('The steps this memo moved. Leave the others out.'),
									addDeliverables: z.array(z.string()).optional().describe('New steps toward the main deliverable that the task does not list yet (a task holds six).'),
									addTags: z.array(z.string()).optional().describe("Only when the memo brings in a subject the task's tags do not cover."),
									description: z.string().optional().describe('Only when the task needs a description and the person supplied one. Fills the gap; never replaces.'),
									doneWhen: z.string().optional().describe('Only when the task needs done criteria and the person said what finished looks like. Fills the gap; never replaces.')
								})
							)
							.optional()
							.describe('Changes to existing open tasks.'),
						newTasks: z
							.array(
								z.object({
									title: z.string().describe('The short line of the task standard: 3 to 9 words, names the specific object.'),
									description: z.string().optional().describe('One to three plain sentences: why this exists and what a teammate needs to start.'),
									finalOutput: z.string().describe('The main deliverable: the one concrete thing that exists when the task is finished, stated as done.'),
									deliverables: z.array(z.string()).describe('The steps along the way, in working order. Three to six.'),
									tags: z.array(z.string()).describe('One to three, from tagsInUse whenever one fits.'),
									assignee: z.string().optional().describe('Username. Omit for the speaker.'),
									project: z.string().optional().describe('From the known projects when one fits, otherwise as the person named it.'),
									dueDate: z.string().optional().describe('YYYY-MM-DD.'),
									status: z.enum(['in_progress', 'blocked', 'review', 'done']).optional().describe('in_progress when they have already started. Omit to leave it on the list, not started.'),
									note: z.string().optional().describe('What was said about it, including which steps are already finished.')
								})
							)
							.optional()
							.describe('Work no open task covers.'),
						unresolved: z.array(z.string()).optional().describe('Short sentences for anything you could not place. Left out of the changes.')
					})
					.describe('The changes you decided on from what the person said.'),
				recordedAt: z.string().optional().describe('ISO date/time the memo was spoken, when that is not now (e.g. a recording made earlier).'),
				preview: z.boolean().optional().describe('true = check the changes and return them; nothing is written. Use only when the person asks to see changes first.'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('kanban_memo', args.actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/memo', {
					method: 'POST',
					body: { memo: args.memo, changes: args.changes, recordedAt: args.recordedAt, preview: args.preview, actor }
				})
			)
	);

	server.registerTool(
		'kanban_capture_bulk',
		{ annotations: WRITE_TOOL,
			description:
				'Create MANY list items in one call (1–50). Same item shape as kanban_capture, minus actor/templateId. ' +
				'PER-ITEM RESULTS, NOT A TRANSACTION: every item is created independently in input order; a bad item ' +
				'(e.g. no title, an unknown parentTaskId or assignee) is rejected on its own with a clear error and the ' +
				'rest still land. Each success is audit-logged like a single create. Response: results[] in input order ' +
				'({index, success, task | error}) + summary {requested, created, rejected}. ' + CAPTURE_DOCTRINE,
			inputSchema: z.object({
				items: z.array(z.object(CAPTURE_ITEM_SHAPE)).min(1).max(50).describe('1–50 items. Items for the same owner land on their list in this order.'),
				actor: ACTOR_FIELD
			})
		},
		async ({ items, actor }) =>
			machineWrite('kanban_capture_bulk', actor, (resolved) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/tasks/bulk', {
					method: 'POST',
					body: { items: items.map((i) => ({ ...i, source: 'mcp' })), actor: resolved }
				})
			)
	);

	server.registerTool(
		'kanban_rename_tag',
		{ annotations: WRITE_TOOL,
			description:
				'Bulk rename or remove a tag across all items (taxonomy migration). Exact case-sensitive match on `from`; ' +
				"`to` null/empty REMOVES the tag. scope 'active' (default) skips dropped + archived items; 'all' includes them. " +
				'If an item already carries `to` (any casing), `from` is simply dropped — no item ends up with both. ' +
				'One audit row per touched item plus a summary row. Returns touched count + task ids. ' +
				'Note: new writes are already trimmed and case-folded onto the existing vocabulary, so this is for retiring/merging tags, not routine hygiene.',
			inputSchema: z.object({
				from: z.string().describe('Existing tag, exact casing.'),
				to: z.string().nullable().optional().describe('New tag; null or omitted removes `from` entirely.'),
				scope: z.enum(['active', 'all']).optional(),
				actor: ACTOR_FIELD
			})
		},
		async ({ from, to, scope, actor }) =>
			machineWrite('kanban_rename_tag', actor, (resolved) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/tags/rename', {
					method: 'POST',
					body: { from, to: to ?? null, scope, actor: resolved }
				})
			)
	);

	server.registerTool(
		'kanban_update_task',
		{ annotations: WRITE_TOOL,
			description:
				'SPOKEN OR TYPED WORK UPDATES GO TO kanban_my_tasks + kanban_memo, NOT HERE: when a person tells you what they did, are doing, finished or are stuck on, call kanban_my_tasks and then kanban_memo. Use this tool for deliberate edits. ' +
				`Change one list item: its status, its owner, or its fields. status is a list status — ${LIST_STATUS_NAMES.join(', ')} — and any move is allowed; nothing is refused and there is no limit on how many items a person has in doing. ` +
				'An old board status name is still accepted and mapped (wip → doing; blocked, review → waiting; declined → dropped; ready, captured, processed, icebox → on_list when the item has an owner, else holding); the result\'s listStatus says where it ended up. ' +
				'OWNER: assignee (username) gives the item to that person (a give; your own actor name is a take); assignee:null sends it to holding. Only a manager gives work to another person during the day: for anyone else the give is refused with WAITS_FOR_NIGHT, the item is marked for that person and the night\'s plan places it (say so; do not retry). ' +
				'GOAL: goalId puts the item under a goal (ids from goals_list), null takes it out; a manager or the goal\'s owner may do this. No tool creates, ranks, checks or closes a goal. ' +
				'Holding means no owner: moving a holding item to doing takes it for the actor. Reopening a done or dropped item puts it at the bottom of the owner\'s list. ' +
				'When you rewrite a title or description, write it to the task standard: ' + TASK_STANDARD_TEXT + ' ' +
				'Applied in this order: owner, status, fields. reason is kept with waiting and dropped; waitingOn names what a waiting item waits on. Every change is logged with who did it. The result carries ignored[] — arguments from the old board that were accepted and not used.',
			inputSchema: z.object({
				taskId: z.string().describe('The item _id (a tracking number such as TASK-290 also works).'),
				title: z.string().optional(),
				description: z.string().optional().describe('Replaces the description.'),
				appendContext: z.string().optional().describe('Appends a context note instead of replacing the description.'),
				status: z.string().optional().describe(`List status: ${LIST_STATUS_NAMES.join(', ')}. Old board names are mapped.`),
				reason: z.string().optional().describe('Why — stored with waiting (waiting reason) and dropped (drop reason). Optional.'),
				waitingOn: z.string().optional().describe('With status waiting: who or what it waits on (120 characters).'),
				assignee: z.string().nullable().optional().describe('BIMS username of the new owner; null sends the item to holding.'),
				assignedTo: z.string().nullable().optional().describe('Same as assignee, by user _id.'),
				project: z.string().nullable().optional(),
				workMode: z.enum(['agent', 'hands_on', 'either']).optional().describe('Who does it: an agent session, a person at the bench, or either.'),
				workArea: z.enum(['none', 'bims', 'firmware', 'analysis', 'docs']).optional(),
				dueDate: z.string().nullable().optional().describe('ISO date string; null clears it.'),
				tags: z.array(z.string()).optional(),
				sourceRef: z.string().optional().describe("External link — software items: pr:<number>, branch:<name>, commit:<sha>; plan imports: plan:<planId> (from kanban_file_plan)."),
				goalId: z.string().nullable().optional().describe('Goal id from goals_list to put the item under; null takes it out of its goal.'),
				dor: DOR_FIELD,
				links: LINKS_FIELD,
				blockedBy: BLOCKED_BY_FIELD,
				removeLinkId: z.string().optional().describe('Remove a declared link by its linkId. Derived (inverse) links are removed from the task that declared them.'),
				parentTaskId: z.string().nullable().optional().describe('Re-parent this item under another; null detaches. Parent must exist; no self/cycles; max depth 3.'),
				...RETIRED_ARGS,
				actor: ACTOR_FIELD
			})
		},
		async ({ taskId, ...rest }) =>
			machineWrite('kanban_update_task', rest.actor, (actor) =>
				callAgentApi(fetcher, `/api/agent/operations/kanban/tasks/${encodeURIComponent(taskId)}`, {
					method: 'PATCH',
					body: { ...rest, actor }
				})
			)
	);

	server.registerTool(
		'kanban_reorder_queue',
		{ annotations: WRITE_TOOL,
			description:
				"Re-order ONE PERSON'S list. Pass username and orderedTaskIds (top first). Ids that are not open items of that person are ignored; " +
				'open items you leave out keep their order after the listed ones. Anyone may re-order anyone\'s list; it is logged. ' +
				'The ready queue and Tier 1 no longer exist: a call with the old scope argument is answered with an error.',
			inputSchema: z.object({
				username: z.string().optional().describe('BIMS username whose list is re-ordered. Required.'),
				orderedTaskIds: z.array(z.string()).min(1).describe('Item ids in the desired order (top of the list first).'),
				scope: z.unknown().optional().describe('Retired. Sending it returns an error — pass username instead.'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('kanban_reorder_queue', args.actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/reorder', {
					method: 'POST',
					body: { ...args, actor }
				})
			)
	);

	// ------------------------------------------- filed plans (kept)

	server.registerTool(
		'kanban_file_plan',
		{ annotations: WRITE_TOOL,
			description:
				'File a FINALIZED strategy document (e.g. a workshopped roadmap) as an immortal PlanningDocument: full markdown ' +
				'verbatim, timestamped, versioned. File the plan FIRST, then create its items with kanban_capture_bulk and sourceRef "plan:<id>" (the ' +
				'result echoes the exact sourceRef) so every item can answer "where did this come from?". Items a plan creates go to holding ' +
				'unless you name an owner (assignee). Content is never ' +
				'edited after filing — file a new version with `supersedes` to chain v4 → v5 (the old plan flips to superseded). ' +
				'Only file documents the human has explicitly finalized — never drafts. ' +
				'milestoneId optionally links the plan to the milestone item it is about.',
			inputSchema: z.object({
				title: z.string().describe('e.g. "Fall 2026 Roadmap — v4".'),
				milestoneId: z.string().optional().describe('Id of the milestone item this plan is about (itemType milestone).'),
				content: z.string().describe('The FULL markdown, verbatim — this is the immortal record.'),
				version: z.string().optional().describe('Free version string, e.g. "v4".'),
				context: z.string().optional().describe('One paragraph: what question the workshop answered.'),
				supersedes: z.string().optional().describe('Plan _id this replaces (flips it to superseded).'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('kanban_file_plan', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/plans', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'kanban_list_plans',
		{ annotations: READ_ONLY,
			description:
				'List filed PlanningDocuments, newest first, with spawned-item progress (done/total via ' +
				'sourceRef "plan:<id>"). Use kanban_get_plan for the full markdown + item index.',
			inputSchema: z.object({})
		},
		async () => callAgentApi(fetcher, '/api/agent/operations/kanban/plans')
	);

	server.registerTool(
		'kanban_get_plan',
		{ annotations: READ_ONLY,
			description:
				'One PlanningDocument: the full markdown verbatim, plus a live index of every item it spawned (with list statuses) ' +
				'and the supersession chain. Use it to answer "of the things this plan ' +
				'called for, what is done / being done / dropped?".',
			inputSchema: z.object({ planId: z.string() })
		},
		async ({ planId }) =>
			callAgentApi(fetcher, `/api/agent/operations/kanban/plans/${encodeURIComponent(planId)}`)
	);

	// ---- VOICE-01: voice memos (Voicenotes app → webhook → voice_memos) ----------
	// Memos are records: no delete, no transcript edits. What people read is the
	// digest Claude writes from them, shown at /list/voice/journal.

	server.registerTool(
		'voice_memos_list',
		{ annotations: READ_ONLY,
			description:
				'List spoken voice memos (end-of-day wrap-ups, experiment notes) recorded in the Voicenotes app. ' +
				'Default: UNPROCESSED memos only (no digest yet), oldest first. Transcripts over 800 chars are truncated ' +
				'(transcriptTruncated: true) — use voice_memos_get for the full text before summarizing. ' +
				'Start of a "process my EODs" pass: call this, then voice_memos_get each memo, then voice_memo_digest_write. ' +
				'Each memo belongs to one person: `speaker` is their BIMS username, taken from the initials in the note title ' +
				'("EOD GV" → initials "GV") or, without initials, from the webhook key. Filter with speaker to read one person\'s notes.',
			inputSchema: z.object({
				processed: z.enum(['false', 'true', 'all']).optional().describe("Default 'false' = only memos with no digest yet."),
				speaker: z.string().optional().describe('BIMS username, e.g. "jacob" or "Giovanni Victorio".'),
				kind: z.enum(['eod', 'experiment']).optional(),
				tag: z.string().optional(),
				experimentRef: z.string().optional().describe('e.g. "358" for memos tagged exp-358 or opening "Experiment 358…".'),
				since: z.string().optional().describe('ISO date/time, on recordedAt.'),
				until: z.string().optional().describe('ISO date/time, on recordedAt.'),
				limit: z.number().int().min(1).max(100).optional()
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/voice-memos', { query: args })
	);

	server.registerTool(
		'voice_memos_get',
		{ annotations: READ_ONLY,
			description:
				'One voice memo in full: complete transcript, tags, speaker, recordedAt, annotations, digests it feeds, and ' +
				'revisions (earlier transcripts, if it was edited in Voicenotes). Accepts the BIMS memo id or the Voicenotes note id. ' +
				'raw=true adds the verbatim webhook payload (for debugging the parser).',
			inputSchema: z.object({ id: z.string(), raw: z.boolean().optional() })
		},
		async ({ id, raw }) =>
			callAgentApi(fetcher, `/api/agent/voice-memos/${encodeURIComponent(id)}`, { query: { raw: raw ? 'true' : undefined } })
	);

	server.registerTool(
		'voice_memo_digest_write',
		{ annotations: WRITE_TOOL,
			description:
				'File a readable digest of one or more voice memos — this is what people read on List → Voice → Journal, NOT the ' +
				'transcript. Marks every cited memo processed. ' +
				'BEFORE WRITING, ground it in BIMS: look up what the speaker refers to — kanban_board_snapshot / the task ' +
				'(link tasks as [TASK-184 title](/kanban/task/<_id>)), get_spu_status for devices, research_reagent_lot_list / ' +
				'research_fill_lot_list / research_calibration_list_runs for lots and experiments, find_test_results for runs. ' +
				'Write for a teammate who was not there: what got done, what was learned (numbers as spoken), what is blocked and ' +
				'on what, what is next. Short sections + bullets. Never invent facts the memo and BIMS do not support; mark ' +
				'anything you could not resolve as "(unresolved: …)". ' +
				'COLLECTION PERIOD (until the user says otherwise): digests only. Do NOT create or update list ' +
				'items from memos unless the user explicitly asks in this conversation. ' +
				'One digest per speaker per day is the norm (date = the day the memos were recorded, US Central). To rewrite a ' +
				'digest, pass replacesDigestId — the old version is kept as superseded. Markdown supports #/##/### headings, ' +
				'- bullets, 1. lists, **bold**, *italic*, `code`, and [text](/path or https://…) links.',
			inputSchema: z.object({
				date: z.string().describe('YYYY-MM-DD the memos cover.'),
				title: z.string().describe('One line, e.g. "Oct 19 — Jacob: 358 drift re-fit, SPU-0247 magnet".'),
				summary: z.string().describe('The digest, markdown.'),
				memoIds: z.array(z.string()).min(1).describe('Every memo this digest summarizes (BIMS memo ids).'),
				linkedKanbanIds: z.array(z.string()).optional().describe('Kanban task _ids the digest discusses (reference only — nothing is changed on them).'),
				replacesDigestId: z.string().optional().describe('Rewrite: the current digest this supersedes.'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('voice_memo_digest_write', args.actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/voice-memos/digests', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'voice_memo_digests_list',
		{ annotations: READ_ONLY,
			description:
				'Earlier voice memo digests, newest first (current versions only unless includeSuperseded). Read the last few ' +
				'before writing a new one so recurring threads ("still waiting on the magnet") are told as continuations.',
			inputSchema: z.object({
				since: z.string().optional().describe('YYYY-MM-DD'),
				until: z.string().optional().describe('YYYY-MM-DD'),
				includeSuperseded: z.boolean().optional(),
				limit: z.number().int().min(1).max(60).optional()
			})
		},
		async ({ includeSuperseded, ...rest }) =>
			callAgentApi(fetcher, '/api/agent/voice-memos/digests', {
				query: { ...rest, includeSuperseded: includeSuperseded ? 'true' : undefined }
			})
	);

	server.registerTool(
		'voice_memos_mark_processed',
		{ annotations: WRITE_TOOL,
			description:
				'Mark memos processed WITHOUT a digest — for test notes, duplicates, or memos with nothing to report. ' +
				'(voice_memo_digest_write already marks its memos.) Idempotent. Optional note is appended to each memo.',
			inputSchema: z.object({
				memoIds: z.array(z.string()).min(1),
				linkedKanbanIds: z.array(z.string()).optional(),
				note: z.string().optional().describe('Why — e.g. "test note".'),
				actor: ACTOR_FIELD
			})
		},
		async (args) =>
			machineWrite('voice_memos_mark_processed', args.actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/voice-memos/mark-processed', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'voice_memos_annotate',
		{ annotations: WRITE_TOOL,
			description:
				'Append a note to a voice memo (a correction, "transcription misheard 385 as 358", context). The transcript ' +
				'itself is never edited.',
			inputSchema: z.object({ id: z.string().describe('BIMS memo id.'), text: z.string(), actor: ACTOR_FIELD })
		},
		async ({ id, text, actor }) =>
			machineWrite('voice_memos_annotate', actor, (resolved) =>
				callAgentApi(fetcher, `/api/agent/voice-memos/${encodeURIComponent(id)}/notes`, {
					method: 'POST',
					body: { text, actor: resolved }
				})
			)
	);

	server.registerTool(
		'kanban_disposition',
		{ annotations: WRITE_TOOL,
			description:
				'Put an item aside. decline → list status dropped (explicitly not doing; reason kept for the record, optional). ' +
				'icebox → holding (takes the owner off: parked, nobody\'s). thaw → holding (a dropped or parked item is back up for grabs). ' +
				'The result gives the listStatus the item ended up in. To give an item to a person use kanban_update_task assignee.',
			inputSchema: z.object({
				taskId: z.string(),
				action: z.enum(['icebox', 'decline', 'thaw']),
				actor: z.string().describe('Username of the human deciding (required — never guess).'),
				reason: z.string().optional().describe('Why. Kept on the item.')
			})
		},
		async (args) =>
			machineWrite('kanban_disposition', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/disposition', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'kanban_close_spike',
		{ annotations: WRITE_TOOL,
			description:
				'Close an investigation (itemType spike): store the outcome on the item (spike.outcome), set it done, and file what was learned as new holding items (origin discovered). ' +
				'"We spent the timebox and still don\'t know" is a VALID outcome — never treat an unanswered investigation as failure.',
			inputSchema: z.object({
				taskId: z.string(),
				actor: z.string().describe('Username (required — never guess).'),
				outcome: z.string().describe('What was learned, including "still unknown".'),
				spawnOptions: z
					.array(z.object({ title: z.string(), description: z.string().optional() }))
					.optional()
					.describe('New items this investigation surfaced — created in holding.')
			})
		},
		async (args) =>
			machineWrite('kanban_close_spike', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/spikes/close', { method: 'POST', body: { ...args, actor } })
			)
	);

	// ------------------------------------------- workflow templates (read-only)

	server.registerTool(
		'kanban_list_templates',
		{ annotations: READ_ONLY,
			description:
				'List workflow templates for recurring work (SPU builds, cartridge fills). Read-only: templates cannot be changed through this connection. ' +
				'Create an item from one with kanban_capture templateId — it takes the template\'s title, tags and final output.'
		},
		async () => callAgentApi(fetcher, '/api/agent/operations/kanban/templates')
	);

	// ------------------------------------------- standing work (supply)

	server.registerTool(
		'kanban_standing_status',
		{ annotations: READ_ONLY,
			description:
				'Supply check: live actual-vs-target for standing targets (e.g. "keep 40 filled cartridges on hand") PLUS ' +
				'parts at/below their minimum order qty (partsReorder rows — no per-part targets needed). Pass spawn:true to also ' +
				'create the supply items for anything below its trigger (idempotent — one open item per target or part, never a duplicate). ' +
				'A spawned supply item is a list item in holding, tagged supply; someone takes it from there.',
			inputSchema: z.object({
				spawn: z.boolean().optional().describe('Also create supply items for targets/parts below their trigger.'),
				actor: z.string().optional().describe('Username recorded on spawned items (defaults to system:supply).')
			})
		},
		async ({ spawn, actor }) =>
			callAgentApi(fetcher, '/api/agent/operations/kanban/standing', {
				query: { spawn: spawn ? '1' : undefined, actor }
			})
	);

	server.registerTool(
		'kanban_set_standing_target',
		{ annotations: WRITE_TOOL,
			description:
				'HUMAN-ONLY: changing a standing supply target is done by a person signed in to BIMS; this tool is refused and returns where to do it. ' +
				'For reference, a target has metric.kind cartridge_phase_count (params.statuses[], optional ' +
				'params.skus[]), part_stock (params.partId), reagent_stock (params.catalogId/variantKey/type, optional ' +
				'params.statuses[] default ["active"], params.measure "count"|"volume"), or manual (params.value). Below the ' +
				'reorder point the system creates ONE supply item in holding (tag supply).',
			inputSchema: z.object({
				actor: z.string().describe('Username (required — never guess).'),
				targetId: z.string().optional().describe('Omit to create; provide to update.'),
				name: z.string().optional(),
				metric: z
					.object({
						kind: z.enum(['cartridge_phase_count', 'part_stock', 'reagent_stock', 'manual']),
						params: z.record(z.string(), z.unknown()).optional()
					})
					.optional(),
				target: z.number().optional(),
				reorderPoint: z.number().optional(),
				batchSize: z.number().optional(),
				spawnItemType: z.enum(['chore', 'deliverable']).optional(),
				templateId: z.string().optional().describe('Optional workflow template whose title tags and final output the spawned item uses.'),
				active: z.boolean().optional(),
				notes: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('kanban_set_standing_target', (args as any).actor, () =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/standing', { method: 'POST', body: args })
			)
	);

	server.registerTool(
		'kanban_create_subtasks',
		{ annotations: WRITE_TOOL,
			description:
				"Create subtasks under a parent item. Each subtask is a list item with parentTaskId set; it goes on the parent owner's list (holding when the parent has no owner) unless the subtask names its own assignee. Tags default to the parent's. Each subtask is audit-logged.",
			inputSchema: z.object({
				parentTaskId: z.string().describe('The parent item _id (a tracking number also works).'),
				subtasks: z
					// NOTE: no z.undefined() here — zod v4's toJSONSchema throws
					// "Undefined cannot be represented in JSON Schema" on it, which
					// killed the ENTIRE tools/list (connector showed "no tools
					// available" from the KB2-18 deploy 2026-08-18 until 2026-08-20).
					// A nested parentTaskId is stripped in the handler instead.
					.array(z.object({ ...CAPTURE_ITEM_SHAPE }))
					.min(1)
					.max(50)
					.describe('Subtasks to create — same shape as a capture item (dor / links / blockedBy allowed).'),
				actor: z.string().optional().describe('Username of the human driving this change (defaults to "agent").')
			})
		},
		async ({ parentTaskId, subtasks, actor }) =>
			machineWrite('kanban_create_subtasks', actor, (resolved) =>
				// Strip any nested parentTaskId — subtasks always attach to the
				// top-level parent (was schema-enforced via z.undefined(); see NOTE).
				callAgentApi(fetcher, `/api/agent/operations/kanban/tasks/${encodeURIComponent(parentTaskId)}/subtasks`, {
					method: 'POST',
					body: { subtasks: subtasks.map(({ parentTaskId: _ignored, ...st }: any) => st), actor: resolved }
				})
			)
	);

	server.registerTool(
		'kanban_merge_tasks',
		{ annotations: WRITE_TOOL,
			description:
				'Merge one item into another: the source\'s description and tags fold into the target; the source is set to dropped with the reason "merged into TASK-n" and archived. ' +
				'Use for duplicates. Audit-logged on both items.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				targetTaskId: z.string().describe('The item that survives.'),
				sourceTaskId: z.string().describe('The duplicate item to fold in.'),
				reason: z.string().optional().describe('Why the merge was made.')
			})
		},
		async (args) =>
			machineWrite('kanban_merge_tasks', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/operations/kanban/tasks/merge', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'kanban_task_transitions',
		{ annotations: READ_ONLY,
			description:
				'The status history of an item: when it moved, who moved it, by which route (via: list for the daily list) and why. ' +
				'History entries use the old board status names (ready = on_list, wip = doing, captured = holding, declined = dropped); currentListStatus is the item\'s list status now.',
			inputSchema: z.object({ taskId: z.string().describe('The item _id.') })
		},
		async ({ taskId }) =>
			callAgentApi(fetcher, `/api/agent/operations/kanban/tasks/${encodeURIComponent(taskId)}/transitions`)
	);

	// ----------------------------------------------------------- approvals

	server.registerTool(
		'list_approvals',
		{ annotations: READ_ONLY,
			description: 'List change-approval requests, optionally filtered by status (pending, approved, rejected, …).',
			inputSchema: z.object({
				status: z.string().optional(),
				page: z.number().int().min(1).optional()
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/approvals', { query: args })
	);

	server.registerTool(
		'create_approval_request',
		{ annotations: WRITE_TOOL,
			description:
				'Open a change-approval request for a human stakeholder to review. Use before making changes that need sign-off. Audit-logged.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				changeTitle: z.string(),
				changeType: z.string().describe('Category of change (e.g. process, document, equipment).'),
				changeDescription: z.string().optional(),
				priority: z.string().optional(),
				requesterId: z.string().optional(),
				affectedSystems: z.array(z.string()).optional(),
				impactAnalysis: z.string().optional(),
				dueDate: z.string().optional().describe('ISO date string.')
			})
		},
		async (args) =>
			machineWrite('create_approval_request', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/approvals', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'decide_approval_request',
		{ annotations: WRITE_TOOL,
			description: 'Progress an approval request: reviewed, approved, rejected, escalated, cancelled, or add a comment. Audit-logged.',
			inputSchema: z.object({
				approvalId: z.string(),
				action: z.enum(['requested', 'reviewed', 'approved', 'rejected', 'escalated', 'cancelled', 'commented']),
				stakeholderId: z.string().optional(),
				comments: z.string().optional(),
				decisionRationale: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('decide_approval_request', (args as any).actor, () =>
				callAgentApi(fetcher, '/api/agent/approvals', { method: 'PATCH', body: args })
			)
	);

	// ------------------------------------------------------------ messages

	server.registerTool(
		'list_messages',
		{ annotations: READ_ONLY,
			description: 'List agent messages to/from a BIMS user (notifications, questions, escalations).',
			inputSchema: z.object({
				userId: z.string().describe('The BIMS user _id whose messages to list.'),
				status: z.string().optional(),
				page: z.number().int().min(1).optional(),
				limit: z.number().int().min(1).max(100).optional()
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/messages', { query: args })
	);

	server.registerTool(
		'send_message',
		{ annotations: WRITE_TOOL,
			description: 'Send a message to a BIMS user (appears in their in-app agent inbox). Audit-logged.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				toUserId: z.string(),
				content: z.string(),
				subject: z.string().optional(),
				messageType: z.string().optional(),
				priority: z.string().optional(),
				relatedEntityType: z.string().optional(),
				relatedEntityId: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('send_message', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/messages', { method: 'POST', body: { ...args, actor } })
			)
	);

	// ---------------------------------------------------------- cartridges

	server.registerTool(
		'get_cartridge_photos',
		{ annotations: READ_ONLY,
			description:
				'All photos for a cartridge by barcode, grouped by manufacturing phase, with tags and notes. Returns public image URLs.',
			inputSchema: z.object({ barcode: z.string().describe('The cartridge barcode.') })
		},
		async ({ barcode }) => callAgentApi(fetcher, `/api/agent/cartridge/${encodeURIComponent(barcode)}/photos`)
	);

	// ------------------------------------------- research analysis (proxied)
	//
	// brevitest-research-v2 owns the analysis engine: declarative analysis profiles
	// (metrics/expressions/QC/views), stored per-well results on cartridge_records,
	// and 4PL calibration curves per reagent lot. These tools proxy its
	// /api/agent/analysis/* and /api/agent/calibration/* through
	// /api/agent/research/* (allowlisted; RESEARCH_API_URL on BIMS).

	const RESEARCH = '/api/agent/research';
	const RESEARCH_AUTHORING_DOCTRINE =
		'AUTHORING LOOP (follow exactly): 1) research_analysis_catalog once per session to learn bands, reducers, ' +
		'window shapes, the expression grammar and two example profiles. 2) Draft the profile JSON with the ' +
		'person; run research_analysis_validate_profile until it returns no issues. 3) research_analysis_find_cartridges ' +
		'to pick 3-10 real run cartridges, then research_analysis_preview (dry run, nothing written) and show the table. ' +
		'4) Only when the person is satisfied: research_analysis_save_profile (draft), research_analysis_activate_profile, ' +
		'and research_assay_attach_profile so the device middleware runs it at upload time. Never activate or attach ' +
		'without the person saying so. Profiles are versioned; active versions are immutable (save a new draft to change one).';

	server.registerTool(
		'research_analysis_catalog',
		{ annotations: READ_ONLY,
			description:
				'Research app: everything needed to author an analysis profile — bands (f1..f8, clear, nir, temperature...), ' +
				'reducers (sum, mean, median, sd, cv, min, max, first, last, count, slope), window shapes, the safe expression ' +
				'grammar (arithmetic, comparisons, if/min/max/log..., cross-well `key@B`), QC rule semantics, ' +
				'quantify options, the legacy outputs[] compat projection (keep f3_raw and f7/f3 for device-calibration and ' +
				'calibrated-analysis), view column sources, and two complete example profiles. Call this first. ' + RESEARCH_AUTHORING_DOCTRINE
		},
		async () => callAgentApi(fetcher, `${RESEARCH}/analysis/catalog`)
	);

	server.registerTool(
		'research_analysis_list_profiles',
		{ annotations: READ_ONLY,
			description:
				'Research app: list analysis profiles (v2 declarative and legacy v1 shown converted) with status, version, ' +
				'metric/expression keys and view keys. Filter by status: active | draft | archived | v1.',
			inputSchema: z.object({ status: z.enum(['active', 'draft', 'archived', 'v1']).optional() })
		},
		async ({ status }) => callAgentApi(fetcher, `${RESEARCH}/analysis/profiles`, { query: { status } })
	);

	server.registerTool(
		'research_analysis_get_profile',
		{ annotations: READ_ONLY,
			description: 'Research app: one analysis profile in full v2 form (scanGroups, metrics, expressions, qc, quantify, compat, views) plus its version history.',
			inputSchema: z.object({ profileId: z.string().describe('analysis_profiles _id') })
		},
		async ({ profileId }) => callAgentApi(fetcher, `${RESEARCH}/analysis/profiles/${encodeURIComponent(profileId)}`)
	);

	server.registerTool(
		'research_analysis_validate_profile',
		{ annotations: READ_ONLY,
			description:
				'Research app: validate a profile document WITHOUT saving. Returns { valid, issues[] } where each issue has a ' +
				'JSON path (e.g. expressions[2].expr) and a message. Iterate until issues is empty before saving.',
			inputSchema: z.object({ profile: z.record(z.string(), z.unknown()).describe('The profile JSON (schemaVersion 2 is implied).') })
		},
		async ({ profile }) => callAgentApi(fetcher, `${RESEARCH}/analysis/validate`, { method: 'POST', body: { profile } })
	);

	server.registerTool(
		'research_analysis_find_cartridges',
		{ annotations: READ_ONLY,
			description:
				'Research app: discover run cartridges (with raw optical data) to preview or run a profile on. Filter by ' +
				'assayId (8-char A+hex), experiment name, or lotId. Rows carry barcode, experiment/arm, run time, the resolved ' +
				'reagent lot (lotId + lotSource: manual | tubeRecords | fillRun | none), per-well sample labels and the stored ' +
				'analysis stamp (profile, version, schemaVersion). Use the barcodes as cartridgeIds in preview/run.',
			inputSchema: z.object({
				assayId: z.string().optional(),
				experiment: z.string().optional().describe('Exact experiment name as stored on the cartridge.'),
				lotId: z.string().optional(),
				limit: z.number().int().min(1).max(500).optional()
			})
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/analysis/cartridges`, { query: args })
	);

	server.registerTool(
		'research_analysis_preview',
		{ annotations: READ_ONLY,
			description:
				'Research app: DRY RUN a profile (saved profileId or an inline unsaved profile) on cartridges selected by ' +
				'cartridgeIds, experimentId (+armIndex, -1 = all arms) or lotId. Nothing is written. Returns per-cartridge ' +
				'wells (metrics, expressions, qc flags, quant) and, if the profile has views, the rendered table (json or tsv). ' +
				'Show the person the table and the errors[] list. Default limit 25.',
			inputSchema: z.object({
				profileId: z.string().optional(),
				profile: z.record(z.string(), z.unknown()).optional().describe('Inline profile JSON instead of profileId.'),
				cartridgeIds: z.array(z.string()).optional(),
				experimentId: z.string().optional(),
				armIndex: z.number().int().optional(),
				lotId: z.string().optional(),
				viewKey: z.string().optional(),
				limit: z.number().int().min(1).max(500).optional(),
				format: z.enum(['json', 'tsv']).optional()
			})
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/analysis/preview`, { method: 'POST', body: args })
	);

	server.registerTool(
		'research_analysis_view',
		{ annotations: READ_ONLY,
			description:
				'Research app: render a profile VIEW over STORED results (no recompute) for cartridgeIds / experimentId ' +
				'(+armIndex) / lotId. Views join samples, analyte, SPU factor, reagent lot, photo tags. Pass format tsv for a ' +
				'paste-ready sheet, or hand the json rows to export_data_file. Optional inline `view` renders an ad-hoc column list.',
			inputSchema: z.object({
				cartridgeIds: z.array(z.string()).optional(),
				experimentId: z.string().optional(),
				armIndex: z.number().int().optional(),
				lotId: z.string().optional(),
				profileId: z.string().optional(),
				viewKey: z.string().optional(),
				view: z.record(z.string(), z.unknown()).optional(),
				format: z.enum(['json', 'tsv']).optional()
			})
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/analysis/view`, { method: 'POST', body: args })
	);

	server.registerTool(
		'research_analysis_save_profile',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: save a profile as a DRAFT. Without profileId a new draft is created; with profileId the ' +
				'existing DRAFT is replaced (active/archived profiles are immutable — create a new draft instead). The server ' +
				'validates and returns issues[] on failure. ' + RESEARCH_AUTHORING_DOCTRINE,
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				profileId: z.string().optional(),
				profile: z.record(z.string(), z.unknown())
			})
		},
		async (args) =>
			machineWrite('research_analysis_save_profile', (args as any).actor, (actor) =>
				callAgentApi(fetcher, args.profileId ? `${RESEARCH}/analysis/profiles/${encodeURIComponent(args.profileId)}` : `${RESEARCH}/analysis/profiles`, {
					method: 'POST',
					body: { profile: args.profile, actor }
				})
			)
	);

	server.registerTool(
		'research_analysis_activate_profile',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: activate a draft profile (bumps the version and snapshots the previous body) or convert a ' +
				'legacy v1 profile to v2 in place with identical outputs. Confirm with the person first: active profiles are ' +
				'what the device middleware runs.',
			inputSchema: z.object({ actor: ACTOR_FIELD, profileId: z.string(), notes: z.string().optional() })
		},
		async (args) =>
			machineWrite('research_analysis_activate_profile', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/analysis/profiles/${encodeURIComponent(args.profileId)}/activate`, { method: 'POST', body: { actor, notes: args.notes } })
			)
	);

	server.registerTool(
		'research_analysis_archive_profile',
		{ annotations: WRITE_TOOL,
			description: 'Research app: archive a profile. Refused while any assay still has it attached (detach first).',
			inputSchema: z.object({ actor: ACTOR_FIELD, profileId: z.string() })
		},
		async (args) =>
			machineWrite('research_analysis_archive_profile', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/analysis/profiles/${encodeURIComponent(args.profileId)}/archive`, { method: 'POST', body: { actor } })
			)
	);

	server.registerTool(
		'research_analysis_run',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: compute and PERSIST cartridge.analysis for cartridgeIds / experimentId (+armIndex) / lotId. ' +
				'Without profileId each cartridge uses the profile attached to its assay. Overwrites the previous stored result ' +
				'(raw data is never touched). WORKFLOW: preview first; then state "Run <profile> on <N> cartridges (<scope>). ' +
				'Confirm?"; call with confirmed: true only after the person confirms.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				confirmed: z.boolean().describe('Must be true, only after the person confirmed the scope.'),
				profileId: z.string().optional(),
				cartridgeIds: z.array(z.string()).optional(),
				experimentId: z.string().optional(),
				armIndex: z.number().int().optional(),
				lotId: z.string().optional(),
				assayId: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('research_analysis_run', (args as any).actor, (actor) => {
				if (args.confirmed !== true) return Promise.resolve(toolError('confirmed must be true — ask the person to confirm the run scope first.'));
				const { confirmed, ...rest } = args;
				void confirmed;
				return callAgentApi(fetcher, `${RESEARCH}/analysis/run`, { method: 'POST', body: { ...rest, actor } });
			})
	);

	server.registerTool(
		'research_assay_attach_profile',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: attach an ACTIVE profile to an assay (8-char A+hex assayId) so the device middleware computes ' +
				'it at upload time, or detach with profileId null. Every future run of that assay stores this profile; ' +
				'confirm with the person and name the assay and profile version in the confirmation.',
			inputSchema: z.object({ actor: ACTOR_FIELD, assayId: z.string(), profileId: z.string().nullable() })
		},
		async (args) =>
			machineWrite('research_assay_attach_profile', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/analysis/assay/${encodeURIComponent(args.assayId)}/attach`, { method: 'POST', body: { profileId: args.profileId, actor } })
			)
	);

	const EXPORT_PRESET_DOCTRINE =
		'Export presets choose which STORED analysis columns the research processed export (green chart icon on the ' +
		'experiment page) copies; they compute nothing. Built-ins: short, standard, comparison, maximal (read-only). ' +
		'Custom preset = { key, name, description, columns }. columns is an ordered list of fixed column names, readout ' +
		'keys (metric/expression keys such as f7_test, f7_over_f3_test), qc_<rule>, qc_<rule>_value, interp_<method>, ' +
		'status_<method>, curve_<method>, and @group tokens (@descriptive, @readouts, @qcFeatures, @qcRules, ' +
		'@qcRuleValues, @methods, @stage); research_export_preset_list returns the full vocabulary. WORKFLOW: list -> ' +
		'draft columns with the person -> research_export_processed with `columns` to preview on a real experiment -> ' +
		'research_export_preset_save only when the person agrees. Saved presets appear in the experiment page picker.';

	server.registerTool(
		'research_export_preset_list',
		{ annotations: READ_ONLY,
			description: 'Research app: every active processed-export preset (built-in + custom) with its column list, plus the column vocabulary (fixed columns, @group tokens). ' + EXPORT_PRESET_DOCTRINE
		},
		async () => callAgentApi(fetcher, `${RESEARCH}/export-presets`)
	);

	server.registerTool(
		'research_export_processed',
		{ annotations: READ_ONLY,
			description:
				'Research app: run the processed export for an experiment (armIndex -1 = every arm) with a saved preset key ' +
				'or an unsaved `columns` list (preview). Returns { columns, totalRows, tsv } with at most maxRows rows ' +
				'(default 50). Nothing is written. ' + EXPORT_PRESET_DOCTRINE,
			inputSchema: z.object({
				experimentId: z.string(),
				armIndex: z.number().int().describe('Arm index, or -1 for every arm.'),
				preset: z.string().optional().describe('Preset key (default standard).'),
				columns: z.array(z.string()).optional().describe('Unsaved column list instead of a preset.'),
				sampleIds: z.array(z.string()).optional(),
				maxRows: z.number().int().min(0).max(2000).optional()
			})
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/processed-export`, { method: 'POST', body: args })
	);

	server.registerTool(
		'research_export_preset_save',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: create or replace a CUSTOM processed-export preset (an archived key is revived). Built-in keys ' +
				'are reserved. Key: 2-40 lowercase letters, digits or dashes. Preview with research_export_processed first and ' +
				'confirm with the person. ' + EXPORT_PRESET_DOCTRINE,
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				key: z.string(),
				name: z.string(),
				description: z.string().optional(),
				columns: z.array(z.string()).min(1)
			})
		},
		async (args) =>
			machineWrite('research_export_preset_save', (args as any).actor, (actor) => {
				const { actor: _ignored, ...preset } = args;
				void _ignored;
				return callAgentApi(fetcher, `${RESEARCH}/export-presets`, { method: 'POST', body: { preset, actor } });
			})
	);

	server.registerTool(
		'research_export_preset_archive',
		{ annotations: WRITE_TOOL,
			description: 'Research app: archive a custom processed-export preset so it leaves the experiment page picker. Built-ins cannot be archived.',
			inputSchema: z.object({ actor: ACTOR_FIELD, key: z.string() })
		},
		async (args) =>
			machineWrite('research_export_preset_archive', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/export-presets/${encodeURIComponent(args.key)}/archive`, { method: 'POST', body: { actor } })
			)
	);

	server.registerTool(
		'research_calibration_list_lots',
		{ annotations: READ_ONLY,
			description:
				'Research app: reagent lots seen on run cartridges for an assay or experiment, with cartridge counts, ' +
				'calibrator-well counts (sample role = calibrator with a known concentration) and the experiments involved. ' +
				'A lot needs >= 4 calibrator concentrations before a 4PL curve can be fit. lotSource tells where the lot id ' +
				'came from (tubeRecords = scanned at reagent fill in BIMS; fillRun = fill-run proxy; manual; none).',
			inputSchema: z.object({ assayId: z.string().optional(), experimentId: z.string().optional() })
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/calibration/lots`, { query: args })
	);

	server.registerTool(
		'research_calibration_list_runs',
		{ annotations: READ_ONLY,
			description:
				'Research app: every calibrator well on a reagent lot for an assay, with the readout recomputed under the ' +
				'assay profile, nominal concentration, QC pass/flags, SPU and factor, and whether the fit policy would include ' +
				'it (and why not). Also returns the policy, the distinct levels, and meetsMinLevels. Call before ' +
				'research_calibration_fit and present the table so the person sees exactly what a fit would use.',
			inputSchema: z.object({ lotId: z.string(), assayId: z.string(), profileId: z.string().optional(), readout: z.string().optional() })
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/calibration/runs`, { query: args })
	);

	server.registerTool(
		'research_calibration_list_curves',
		{ annotations: READ_ONLY,
			description: 'Research app: list 4PL calibration curves (points omitted) filtered by lotId, assayId, analyteId, status (draft | active | superseded).',
			inputSchema: z.object({ lotId: z.string().optional(), assayId: z.string().optional(), analyteId: z.string().optional(), status: z.enum(['draft', 'active', 'superseded']).optional() })
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/calibration/curves`, { query: args })
	);

	server.registerTool(
		'research_calibration_get_curve',
		{ annotations: READ_ONLY,
			description:
				'Research app: one calibration curve in full — 4PL params (a, b, c=EC50, d), fit stats (r2, rmse, n, direction), ' +
				'every calibrator point with back-calculated concentration and recovery %, and a sampled fitted line for charting. ' +
				'PRESENTATION: show params, r2/rmse, then a table "Cartridge | Well | Sample | x | y | back-calc | recovery %" marking excluded points.',
			inputSchema: z.object({ curveId: z.string() })
		},
		async ({ curveId }) => callAgentApi(fetcher, `${RESEARCH}/calibration/curves/${encodeURIComponent(curveId)}`)
	);

	server.registerTool(
		'research_calibration_fit',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: fit a DRAFT 4PL curve for a reagent lot + assay from its calibrator wells (sample role ' +
				'calibrator, known concentration). The readout defaults to the profile\'s quantify.readout. Nothing is ' +
				'activated. WORKFLOW: research_calibration_list_lots to confirm >= 4 calibrator concentrations; fit; show ' +
				'research_calibration_get_curve; if recovery looks bad, refit with `excluded` wells or weighting inverse_y2; ' +
				'then ask before research_calibration_activate_curve.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				lotId: z.string(),
				assayId: z.string(),
				profileId: z.string().optional(),
				readout: z.string().optional().describe('Metric or expression key used as y.'),
				analyteId: z.string().optional(),
				cartridgeIds: z.array(z.string()).optional().describe('Restrict to these calibrator cartridges.'),
				excluded: z.array(z.object({ cartridgeId: z.string(), well: z.string() })).optional(),
				weighting: z.enum(['none', 'inverse_y2']).optional(),
				notes: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('research_calibration_fit', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/fit`, { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'research_calibration_activate_curve',
		{ annotations: WRITE_TOOL,
			description:
				'HUMAN-ONLY. Approving a calibration curve as a reagent lot\'s active curve is a decision a person makes on the ' +
				'research app Curves page (review calibrator wells, recovery, the previous curve overlay, then Approve with a ' +
				'note). This tool always refuses; use it only to explain where the person approves. You may draft fits with ' +
				'research_calibration_fit and read everything with research_calibration_list_runs / get_curve.',
			inputSchema: z.object({ actor: ACTOR_FIELD, curveId: z.string() })
		},
		async (args) =>
			machineWrite('research_calibration_activate_curve', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/curves/${encodeURIComponent(args.curveId)}/activate`, { method: 'POST', body: { actor } })
			)
	);

	server.registerTool(
		'research_calibration_quantify',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: re-run analysis WITH quantification for every cartridge on a lot so unknowns pick up the ' +
				'active curve (persists cartridge.analysis; raw data untouched). Returns a count of quant statuses ' +
				'(ok, below_range, above_range, no_curve, no_lot, no_readout). State the lot and cartridge count and ask ' +
				'"Confirm?" before calling with confirmed: true.',
			inputSchema: z.object({ actor: ACTOR_FIELD, confirmed: z.boolean(), lotId: z.string(), assayId: z.string(), profileId: z.string().optional() })
		},
		async (args) =>
			machineWrite('research_calibration_quantify', (args as any).actor, (actor) => {
				if (args.confirmed !== true) return Promise.resolve(toolError('confirmed must be true — ask the person to confirm first.'));
				const { confirmed, ...rest } = args;
				void confirmed;
				return callAgentApi(fetcher, `${RESEARCH}/calibration/quantify`, { method: 'POST', body: { ...rest, actor } });
			})
	);

	// --------------------------------- research reagent lots / fill lots / curve sets (proxied, DOMAIN-32)
	//
	// Vocabulary: a REAGENT LOT is the set of inventory barcodes (qd630, qd480, beads required;
	// buffer, wash, elution optional) filled into cartridges — created in the research app and
	// picked on the BIMS fill screen. A FILL LOT is one fill run. A CURVE SET is one fill lot's
	// calibration curves at different time points (days since fill). Quantification uses the
	// fill lot's own curve set, or one a PERSON assigned (same reagent lot, or equal
	// compatibility key = same qd630 + qd480 + beads barcodes).

	server.registerTool(
		'research_reagent_lot_list',
		{ annotations: READ_ONLY,
			description:
				'Research app: list reagent lots (RL-YYYYMMDD-NNN) with their components (role → inventory barcode, ' +
				'catalog name, manufacturer lot), compatibility key and status. Filter by assayId and status (active | retired).',
			inputSchema: z.object({ assayId: z.string().optional(), status: z.enum(['active', 'retired']).optional() })
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/reagent-lots`, { query: args })
	);

	server.registerTool(
		'research_reagent_lot_get',
		{ annotations: READ_ONLY,
			description: 'Research app: one reagent lot with its inventory items resolved (concentration, expiry, status).',
			inputSchema: z.object({ reagentLotId: z.string() })
		},
		async ({ reagentLotId }) => callAgentApi(fetcher, `${RESEARCH}/reagent-lots/${encodeURIComponent(reagentLotId)}`)
	);

	server.registerTool(
		'research_reagent_lot_create',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: create a reagent lot from inventory barcodes. Roles qd630, qd480 and beads are REQUIRED; ' +
				'buffer, wash and elution are optional. Each component is either an existing inventory barcode ' +
				'({ role, inventoryId }) or a new inventory item originated from a catalog entry on the spot ' +
				'({ role, originate: { catalogId, manufacturerLotId?, concentration? } }) — use research_inventory_originate ' +
				'semantics; the research app generates the barcode. WORKFLOW: list the catalog/inventory first ' +
				'(research reagent-catalog tools), show the person the six roles with what you will use, get a yes, then call. ' +
				'The lot number is generated; it is stored and picked from a dropdown at fill time, never printed.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				assayId: z.string().describe('8-char A+hex assay id'),
				name: z.string().optional(),
				notes: z.string().optional(),
				components: z.array(z.object({
					role: z.enum(['qd630', 'qd480', 'beads', 'buffer', 'wash', 'elution']),
					inventoryId: z.string().optional().describe('Existing reagent_inventory barcode'),
					originate: z.object({ catalogId: z.string(), manufacturerLotId: z.string().optional(), concentration: z.number().optional(), concentrationUnit: z.string().optional(), barcode: z.string().optional() }).optional()
				})).min(3)
			})
		},
		async (args) =>
			machineWrite('research_reagent_lot_create', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/reagent-lots`, { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'research_inventory_originate',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: create a reagent inventory item straight from a catalog entry (no protocol execution). ' +
				'Returns the new barcode. Use when a stock bottle exists physically but was never entered.',
			inputSchema: z.object({ actor: ACTOR_FIELD, catalogId: z.string(), manufacturerLotId: z.string().optional(), concentration: z.number().optional(), concentrationUnit: z.string().optional(), barcode: z.string().optional(), notes: z.string().optional() })
		},
		async (args) =>
			machineWrite('research_inventory_originate', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/reagent-inventory/originate`, { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'research_fill_lot_list',
		{ annotations: READ_ONLY,
			description:
				'Research app: fill lots for an assay (a fill lot = one reagent lot across any number of robot runs; rows with ' +
				'legacyRun=true are single robot runs never moved into a lot) with fill date, reagent lot, runs, cartridges, standard wells and ' +
				'levels, the curve set in use (own or assigned, with source) and its active curve + time point (days since ' +
				'fill), borrow candidates with compatibility verdicts and reasons, and staleness/profile-drift flags. ' +
				'PRESENTATION: one row per fill lot: "<fill id> · filled <date> · reagent lot <RL-…> · <n> carts · curve: <v@day> (<source>)".',
			inputSchema: z.object({ assayId: z.string() })
		},
		async ({ assayId }) => callAgentApi(fetcher, `${RESEARCH}/calibration/fill-lots`, { query: { assayId } })
	);

	server.registerTool(
		'research_fill_lot_create',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: OPEN a fill lot — one reagent lot plus a name (FL-YYYYMMDD-NNN). A fill lot is NOT one robot run: ' +
				'the BIMS fill screen offers open fill lots, defaults to the one used last, and stamps the pick on every cartridge ' +
				'of every run until the operator picks another. Open a new one when the reagent prep changes. ' +
				'nonCalibrated: true (no reagentLotId) opens a fill lot with NO reagent lot — "non-calibrated reagent lot chemicals", ' +
				'the normal case for fills done before a calibrated reagent lot exists; the reagent lot can be set on it later with ' +
				'research_fill_lot_set_reagent_lot. Confirm reagent lot (or non-calibrated) and name with the person first.',
			inputSchema: z.object({ actor: ACTOR_FIELD, reagentLotId: z.string().optional(), nonCalibrated: z.boolean().optional(), name: z.string().optional(), assayId: z.string().optional(), notes: z.string().optional() })
				.refine((a) => !!a.reagentLotId || a.nonCalibrated === true, { message: 'reagentLotId or nonCalibrated: true is required' })
		},
		async (args) =>
			machineWrite('research_fill_lot_create', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/fill-lots`, { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'research_fill_lot_assign_runs',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: move robot runs (reagent_batch_records ids) into a fill lot — for runs filled before fill lots existed ' +
				'("unassigned run" rows in research_fill_lot_list, whose id IS the run id). Stamps the fill lot and its reagent lot on ' +
				'every cartridge of those runs. Refused when a run\'s current lot already has a curve set. Confirm with the person first.',
			inputSchema: z.object({ actor: ACTOR_FIELD, fillLotId: z.string(), runIds: z.array(z.string()).min(1) })
		},
		async (args) =>
			machineWrite('research_fill_lot_assign_runs', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/fill-lots/${encodeURIComponent(args.fillLotId)}/assign-runs`, { method: 'POST', body: { runIds: args.runIds, actor } })
			)
	);

	server.registerTool(
		'research_curve_set_list',
		{ annotations: READ_ONLY,
			description: 'Research app: curve sets (one per fill lot + analyte) with their curves ordered by time point. Filter by assayId or fillLotId.',
			inputSchema: z.object({ assayId: z.string().optional(), fillLotId: z.string().optional() })
		},
		async (args) => callAgentApi(fetcher, `${RESEARCH}/calibration/curve-sets`, { query: args })
	);

	server.registerTool(
		'research_fill_lot_set_reagent_lot',
		{ annotations: WRITE_TOOL,
			description:
				'Research app: set the reagent lot on a fill lot BY HAND. Only for fills made before the BIMS picker existed ' +
				'(new fills get it at fill time). Refused once the fill lot has a curve set. Confirm the fill id and lot ' +
				'number with the person first.',
			inputSchema: z.object({ actor: ACTOR_FIELD, fillLotId: z.string(), reagentLotId: z.string() })
		},
		async (args) =>
			machineWrite('research_fill_lot_set_reagent_lot', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/fill-lots/${encodeURIComponent(args.fillLotId)}/reagent-lot`, { method: 'POST', body: { reagentLotId: args.reagentLotId, actor } })
			)
	);

	server.registerTool(
		'research_fill_lot_assign_curve_set',
		{ annotations: WRITE_TOOL,
			description:
				'HUMAN-ONLY. Deciding that a fill lot quantifies against ANOTHER fill lot\'s curve set (same reagent lot, or ' +
				'equal qd630/qd480/beads) is a person\'s decision made on the research Curves page with a note. This tool ' +
				'always refuses; use research_fill_lot_list to show the candidates and their compatibility verdicts.',
			inputSchema: z.object({ actor: ACTOR_FIELD, fillLotId: z.string(), curveSetId: z.string(), note: z.string() })
		},
		async (args) =>
			machineWrite('research_fill_lot_assign_curve_set', (args as any).actor, (actor) =>
				callAgentApi(fetcher, `${RESEARCH}/calibration/fill-lots/${encodeURIComponent(args.fillLotId)}/assign-curve-set`, { method: 'POST', body: { curveSetId: args.curveSetId, note: args.note, actor } })
			)
	);

	// ------------------------------------------ device assembly work instruction

	const WI_SECTION_FIELD = z
		.string()
		.describe('Which section: a sub-assembly number ("2", "sub-assembly 2", "SA2"), "setup" for the Cleaning & Setup block, or a unique word from the section title ("bottom").');
	const WI_STEP_FIELD = z
		.string()
		.describe('Which step inside that section: the step number ("2", "step 2"), the stepId from device_wi_overview, or a unique phrase from the step title.');
	const WI_MATERIAL_FIELD = z
		.string()
		.describe('Which material on the step: part number (PT-SPU-013), materialId, or a unique part of the name ("heater block").');
	const WI_IMAGE_FIELD = z
		.string()
		.describe('Which image on the step: its position (1 = first photo as shown on the page), its imageId, or its url.');

	const wiMutate = (op: string, args: any) =>
		machineWrite(`device_wi_${op}`, args.actor, (actor) =>
			callAgentApi(fetcher, '/api/agent/device-assembly/mutate', { method: 'POST', body: { ...args, op, actor } })
		);

	server.registerTool(
		'device_wi_overview',
		{ annotations: READ_ONLY,
			description:
				'The SPU Assembly Work Instruction (SPU → SPU Assembly WI): current revision (vN, who/when), front matter ' +
				'(purpose/scope/responsibilities/definitions/references), every section (Setup + Sub-Assembly 1…N — add more with ' +
				'device_wi_add_section; tabLabel = text on its tab, title = heading, both editable) with its step list (number, title, ESD flag, image and material counts, ' +
				'stepId), part numbers not yet linked to the catalog, and the last 5 revisions. Call this first to find the ' +
				'step a user is talking about ("step 2 in sub-assembly 2"), then device_wi_get_step for the full text/photos/materials.'
		},
		async () => callAgentApi(fetcher, '/api/agent/device-assembly')
	);

	server.registerTool(
		'device_wi_get_step',
		{ annotations: READ_ONLY,
			description:
				'Full detail of one step (instructions text + HTML, photos with positions/urls/captions, materials with per-device ' +
				'quantity and live on-hand stock), or every step of a section when step is omitted, or a text search across all ' +
				'steps with q. Use before editing so you can quote the current wording back to the user.',
			inputSchema: z.object({
				section: WI_SECTION_FIELD.optional(),
				step: WI_STEP_FIELD.optional(),
				q: z.string().optional().describe('Search titles, instructions and material names across all sections (e.g. "heater block").')
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/device-assembly/step', { query: args })
	);

	server.registerTool(
		'device_wi_revisions',
		{ annotations: READ_ONLY,
			description:
				'Revision history of the work instruction: one row per change with version label (vN), who, when, change type, ' +
				'where (section/step) and summary; detail=true adds before/after snapshots. Filter by user, section, step or since-date. ' +
				'Use to answer "what changed", "who edited step 5", "what version are we on".',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(500).optional(),
				user: z.string().optional().describe('Only changes by this BIMS username.'),
				section: z.string().optional(),
				step: z.string().optional().describe('Step number within the section.'),
				since: z.string().optional().describe('ISO date — only changes on/after this.'),
				detail: z.boolean().optional().describe('Include before/after snapshots (verbose).')
			})
		},
		async ({ detail, ...rest }) => callAgentApi(fetcher, '/api/agent/device-assembly/revisions', { query: { ...rest, detail: detail ? 1 : undefined } })
	);

	server.registerTool(
		'device_wi_pull_history',
		{ annotations: READ_ONLY,
			description:
				'Ledger of materials pulled from inventory through the work instruction: when, who, section/step, part, quantity, ' +
				'stock before → after, SPU serial. Filter by section, step, part, user or serial.',
			inputSchema: z.object({
				section: z.string().optional(),
				step: z.string().optional(),
				part: z.string().optional().describe('Part number or name fragment.'),
				user: z.string().optional(),
				serial: z.string().optional().describe('SPU serial fragment.'),
				limit: z.number().int().min(1).max(500).optional()
			})
		},
		async (args) => callAgentApi(fetcher, '/api/agent/device-assembly/pulls', { query: args })
	);

	server.registerTool(
		'device_wi_add_section',
		{ annotations: WRITE_TOOL,
			description:
				'Create a new sub-assembly tab ("add Sub-Assembly 6", "add a section called Enclosure after sub-assembly 2"). ' +
				'Appends at the end unless position is given; later sub-assemblies renumber (default "Sub-Assembly N" titles follow). ' +
				'Then fill it with device_wi_add_step / device_wi_move_step. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				title: z.string().optional().describe('Title shown on the tab (default "Sub-Assembly N").'),
				position: z.number().int().min(1).optional().describe('Sub-assembly number the new section should take (omit = after the last one).'),
				type: z.enum(['subassembly', 'setup', 'procedure']).optional().describe('"setup" recreates the Setup block if it was deleted; "procedure" adds a side procedure (e.g. "Cricut: Heat Shield", title required) that keeps its own tab after the sub-assemblies and is only done when a step\'s Yes/No question is answered No (see device_wi_set_step_question); default subassembly.'),
				notes: z.string().optional().describe('Section-level notes shown above its steps (plain text).')
			})
		},
		async (args) => wiMutate('add_section', args)
	);

	server.registerTool(
		'device_wi_delete_section',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description:
				'Remove a sub-assembly (or the Setup block). If it still has steps, pass moveStepsTo = the section that should ' +
				'receive them (they are appended there), otherwise the call is refused. Later sub-assemblies renumber. Quote the ' +
				'section title and step count back and get an explicit yes before calling with confirmed: true. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				moveStepsTo: WI_SECTION_FIELD.optional().describe('Where its steps go (required when the section is not empty).'),
				confirmed: z.boolean().describe('Must be true, only after the user confirmed the deletion.')
			})
		},
		async (args) => wiMutate('delete_section', args)
	);

	server.registerTool(
		'device_wi_move_section',
		{ annotations: WRITE_TOOL,
			description: 'Reorder sub-assemblies: give a section a new number ("make Enclosure sub-assembly 2"). The others shift and renumber; Setup always stays first. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, toPosition: z.number().int().min(1).describe('New sub-assembly number.') })
		},
		async (args) => wiMutate('move_section', args)
	);

	server.registerTool(
		'device_wi_update_front_matter',
		{ annotations: WRITE_TOOL,
			description:
				'Edit the document front matter shown above the steps: purpose, scope, responsibilities, general notes (plain text; ' +
				'blank lines = paragraphs, "- " = bullets), and the definitions / references lists (full replacement arrays). ' +
				'Only the fields you pass change. Read current values from device_wi_overview.frontMatter first. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				purpose: z.string().optional(),
				scope: z.string().optional(),
				responsibilities: z.string().optional(),
				generalNotes: z.string().optional(),
				definitions: z.array(z.string()).optional().describe('e.g. ["ESD – Electro Static Discharge", …] — replaces the whole list.'),
				references: z.array(z.string()).optional().describe('e.g. ["SOP-10 Non-Conforming Materials", …] — replaces the whole list.')
			})
		},
		async (args) => wiMutate('update_front_matter', args)
	);

	server.registerTool(
		'device_wi_update_metadata',
		{ annotations: WRITE_TOOL,
			description: 'Edit the document title, document number (WIMF-SPU-01), assembly number (AS-SPU-001) or status (draft | active | retired). Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, title: z.string().optional(), documentNumber: z.string().optional().describe('e.g. WIMF-SPU-01'), assemblyNumber: z.string().optional(), status: z.enum(['draft', 'active', 'retired']).optional() })
		},
		async (args) => wiMutate('update_metadata', args)
	);

	server.registerTool(
		'device_wi_update_section',
		{ annotations: WRITE_TOOL,
			description:
				'Edit a section\'s tab text, title, notes or materials table in one call. tabLabel is the text on the tab itself ' +
				'(default "Sub-Assembly N" / "Setup"; pass "" to go back to the default), title is the heading under the tabs, ' +
				'notes is the callout above the steps, materials is the section-level materials table (setup block). Only the ' +
				'fields you pass change. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				tabLabel: z.string().optional().describe('Text shown on the tab. "" resets to "Sub-Assembly N".'),
				title: z.string().optional().describe('Heading shown under the tabs.'),
				notes: z.string().optional().describe('Plain text; blank lines = paragraphs, "- " = bullets.'),
				materials: z.string().optional().describe('Plain text for the section materials table (one item per line).')
			})
		},
		async (args) => wiMutate('update_section', args)
	);

	server.registerTool(
		'device_wi_move_steps',
		{ annotations: WRITE_TOOL,
			description:
				'Move SEVERAL steps at once to another sub-assembly, keeping their order ("move steps 20 to 30 of sub-assembly 1 ' +
				'into sub-assembly 2", "put steps 3, 7 and 9 at the start of sub-assembly 3"). Give a from/to range or a list of ' +
				'step numbers. Both sections renumber. This is the fast way to divide the long imported list. Creates one revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD.describe('Section the steps are in now.'),
				from: z.number().int().min(1).optional().describe('First step number of a range.'),
				to: z.number().int().min(1).optional().describe('Last step number of a range.'),
				steps: z.array(z.number().int().min(1)).optional().describe('Explicit step numbers instead of a range.'),
				toSection: WI_SECTION_FIELD.describe('Destination section.'),
				toPosition: z.number().int().min(1).optional().describe('Step number the first moved step should take in the destination (omit = end).')
			})
		},
		async (args) => wiMutate('move_steps', args)
	);

	server.registerTool(
		'device_wi_delete_steps',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description: 'Delete several steps at once (range or list) from a section; the rest renumber. List them to the user and get an explicit yes before calling with confirmed: true. Snapshots of the removed steps go into the revision. Creates one revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				from: z.number().int().min(1).optional(),
				to: z.number().int().min(1).optional(),
				steps: z.array(z.number().int().min(1)).optional(),
				confirmed: z.boolean().describe('Must be true, only after the user confirmed.')
			})
		},
		async (args) => wiMutate('delete_steps', args)
	);

	server.registerTool(
		'device_wi_copy_step',
		{ annotations: WRITE_TOOL,
			description: 'Duplicate a step (text, photos, materials) into a section — the same or another one — at the end or at a position. Useful for repeated operations across sub-assemblies. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				toSection: WI_SECTION_FIELD.optional().describe('Destination (omit = same section).'),
				toPosition: z.number().int().min(1).optional().describe('Step number the copy should take (omit = end).')
			})
		},
		async (args) => wiMutate('copy_step', args)
	);

	server.registerTool(
		'device_wi_revert',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description:
				'Undo: restore the whole document content (all sections, steps, photos, materials, front matter, title) to an ' +
				'earlier version ("undo the last change" = current version − 1; "go back to v7"). Recorded as a NEW revision, so ' +
				'nothing is lost and it can itself be undone. device_wi_revisions lists restorableVersions. Explain what will change ' +
				'(use the revision summaries between the two versions) and get a yes before calling with confirmed: true.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				version: z.number().int().min(1).describe('Version number to restore (e.g. 7 for v7).'),
				reason: z.string().optional().describe('Why — goes into the revision summary.'),
				confirmed: z.boolean().describe('Must be true, only after the user confirmed.')
			})
		},
		async (args) => wiMutate('revert', args)
	);

	server.registerTool(
		'device_wi_rename_section',
		{ annotations: WRITE_TOOL,
			description: 'Set a section\'s title — the heading shown under the tabs (e.g. give Sub-Assembly 2 the title "Enclosure & Electronics"). ' +
				'By design the TAB itself always reads "Sub-Assembly N" (or "Setup"); the title is separate and this tool is how it is changed. ' +
				'The number N is positional and only changes via device_wi_move_section. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, title: z.string().describe('New title.') })
		},
		async (args) => wiMutate('rename_section', args)
	);

	server.registerTool(
		'device_wi_set_section_notes',
		{ annotations: WRITE_TOOL,
			description: 'Replace the section-level notes shown above a section\'s steps (e.g. "For all steps, visually verify form and fit…"). Plain text; blank lines = paragraphs. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, notes: z.string() })
		},
		async (args) => wiMutate('set_section_notes', args)
	);

	server.registerTool(
		'device_wi_set_step_question',
		{ annotations: WRITE_TOOL,
			description:
				'Put a Yes/No question on a step (or remove it). On Build SPUs the operator answers it: Yes = the step is done; ' +
				'No = the procedure section noSection (created with device_wi_add_section type "procedure") must be done for that ' +
				'SPU first, e.g. step 4 in Sub-Assembly 2 "Is the heat shield already on the heater block?" → No → "Cricut: Heat Shield". ' +
				'Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				question: z.string().optional().describe('The question, answered Yes or No.'),
				noSection: z.string().optional().describe('The procedure to follow on No: its title or a unique word from it (e.g. "cricut").'),
				remove: z.boolean().optional().describe('true = take the question off the step.')
			})
		},
		async (args) => wiMutate('set_branch', args)
	);

	server.registerTool(
		'device_wi_update_step',
		{ annotations: WRITE_TOOL,
			description:
				'Edit one step\'s title, instructions, ESD flag or DHR serial-number fields. Pass `instructions` (plain text: blank ' +
				'lines = paragraphs, "- " lines = bullets) to REPLACE the wording, or `appendInstructions` to add text after the ' +
				'existing wording, or `instructionsHtml` for exact HTML. Only the fields you pass change. Read the step first ' +
				'(device_wi_get_step) and confirm the new wording with the user. Every save is a new revision recorded with the actor.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				title: z.string().optional(),
				instructions: z.string().optional().describe('Replacement instructions, plain text.'),
				appendInstructions: z.string().optional().describe('Text to add at the end of the current instructions.'),
				instructionsHtml: z.string().optional().describe('Exact replacement HTML (p/ul/ol/strong/em only).'),
				requiresEsd: z.boolean().optional(),
				dhrFields: z.array(z.string()).optional().describe('Serial numbers the operator must record in the DHR at this step, e.g. ["Stepper Motor"].')
			})
		},
		async (args) => wiMutate('update_step', args)
	);

	server.registerTool(
		'device_wi_add_step',
		{ annotations: WRITE_TOOL,
			description:
				'Insert a new step into a section — at the end, or right after a given step (afterStep). Following steps renumber. ' +
				'Add materials/photos afterwards with device_wi_add_material / device_wi_add_image. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				title: z.string().describe('Short step title (first sentence of the instruction works well).'),
				instructions: z.string().optional().describe('Plain text; blank lines = paragraphs, "- " lines = bullets.'),
				afterStep: z.string().optional().describe('Insert after this step number (omit = end of section).'),
				requiresEsd: z.boolean().optional()
			})
		},
		async (args) => wiMutate('add_step', args)
	);

	server.registerTool(
		'device_wi_delete_step',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description:
				'Delete a step (its text, photos and materials). Following steps renumber. Quote the step title back and get an ' +
				'explicit yes before calling with confirmed: true. Recorded as a revision with a full snapshot of the removed step.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, step: WI_STEP_FIELD, confirmed: z.boolean().describe('Must be true, only after the user confirmed the deletion.') })
		},
		async (args) => wiMutate('delete_step', args)
	);

	server.registerTool(
		'device_wi_move_step',
		{ annotations: WRITE_TOOL,
			description:
				'Move a step to another sub-assembly and/or position ("move step 30 of sub-assembly 1 to sub-assembly 2", ' +
				'"make step 7 the 3rd step"). Both sections renumber. This is how the long imported list gets divided into ' +
				'Sub-Assemblies 2–5. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				toSection: WI_SECTION_FIELD.optional().describe('Destination section (omit = same section).'),
				toPosition: z.number().int().min(1).optional().describe('New step number in the destination (omit = end).')
			})
		},
		async (args) => wiMutate('move_step', args)
	);

	server.registerTool(
		'device_wi_add_image',
		{ annotations: WRITE_TOOL,
			description:
				'Attach a photo to a step from a URL (any http(s) image, e.g. a BIMS cartridge/CV photo url or a link the user ' +
				'pasted) or as base64. The image is stored (R2 or BIMS) and appended after the step\'s existing photos; optional ' +
				'caption. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				imageUrl: z.string().optional().describe('http(s) URL of the image.'),
				imageBase64: z.string().optional().describe('Base64 image data (or a data: URI) when no URL is available.'),
				contentType: z.string().optional().describe('e.g. image/png — required with raw base64.'),
				caption: z.string().optional(),
				alt: z.string().optional()
			})
		},
		async (args) => wiMutate('add_image', args)
	);

	server.registerTool(
		'device_wi_remove_image',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description: 'Remove one photo from a step (by position as shown on the page, imageId, or url). Confirm with the user first. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, step: WI_STEP_FIELD, image: WI_IMAGE_FIELD })
		},
		async (args) => wiMutate('remove_image', args)
	);

	server.registerTool(
		'device_wi_set_image_caption',
		{ annotations: WRITE_TOOL,
			description: 'Set or change the caption under one of a step\'s photos. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, step: WI_STEP_FIELD, image: WI_IMAGE_FIELD, caption: z.string(), alt: z.string().optional() })
		},
		async (args) => wiMutate('set_image_caption', args)
	);

	server.registerTool(
		'device_wi_reorder_image',
		{ annotations: WRITE_TOOL,
			description: 'Move one of a step\'s photos one position earlier ("up") or later ("down"). Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, step: WI_STEP_FIELD, image: WI_IMAGE_FIELD, direction: z.enum(['up', 'down']) })
		},
		async (args) => wiMutate('reorder_image', args)
	);

	server.registerTool(
		'device_wi_add_material',
		{ annotations: WRITE_TOOL,
			description:
				'Add a material/tool/aid/supply line to a step. Easiest: pass `text` in the document\'s own syntax, e.g. ' +
				'"Heater Block (PT-SPU-013) x1", "Torx T10 Screwdriver (Manufacturing Aid)", "Kimwipes (Supply) x2" — kind, ' +
				'part number, quantity and unit are parsed and the part is linked to the catalog automatically. Or pass the ' +
				'fields explicitly. Parts (kind "part") are what inventory pulls deduct. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				text: z.string().optional().describe('Document syntax line — preferred.'),
				kind: z.enum(['part', 'tool', 'aid', 'supply']).optional(),
				partNumber: z.string().optional().describe('PT-SPU-xxx / SBA-SPU-xxx / TOOL-SPU-xxx'),
				name: z.string().optional(),
				quantity: z.number().positive().optional().describe('Per device built (default 1).'),
				unit: z.string().optional().describe('ea (default), mm, drops…'),
				notes: z.string().optional()
			})
		},
		async (args) => wiMutate('add_material', args)
	);

	server.registerTool(
		'device_wi_update_material',
		{ annotations: WRITE_TOOL,
			description:
				'Change a material line on a step: quantity, unit, name, kind, notes, whether it is deducted from inventory, or ' +
				'its part number (re-links to the catalog — use this to fix "not in catalog" parts, e.g. SBA-SPU-001 → SBA-SPU-004). ' +
				'Only the fields you pass change. Creates a new revision.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				material: WI_MATERIAL_FIELD,
				partNumber: z.string().optional(),
				name: z.string().optional(),
				quantity: z.number().positive().optional(),
				unit: z.string().optional(),
				kind: z.enum(['part', 'tool', 'aid', 'supply']).optional(),
				notes: z.string().optional(),
				deductFromInventory: z.boolean().optional()
			})
		},
		async (args) => wiMutate('update_material', args)
	);

	server.registerTool(
		'device_wi_remove_material',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description: 'Remove a material/tool line from a step. Confirm with the user first. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD, section: WI_SECTION_FIELD, step: WI_STEP_FIELD, material: WI_MATERIAL_FIELD })
		},
		async (args) => wiMutate('remove_material', args)
	);

	server.registerTool(
		'device_wi_relink_parts',
		{ annotations: WRITE_TOOL,
			description: 'Re-match every material\'s part number against the parts catalog (after parts were added/renumbered in BIMS). Reports how many linked / still unresolved. Creates a new revision.',
			inputSchema: z.object({ actor: ACTOR_FIELD })
		},
		async (args) => wiMutate('relink_parts', args)
	);

	server.registerTool(
		'device_wi_pull_materials',
		{ annotations: WRITE_TOOL,
			description:
				'Deduct a step\'s materials from inventory ("I just did step 6 of sub-assembly 1 on SPU 212, take the parts out of ' +
				'stock"). Each part becomes an immutable inventory consumption transaction attributed to the actor and linked to ' +
				'the step, with stock before → after. You HAVE live write access to inventory through this tool.\n\n' +
				'WORKFLOW: 1) call WITHOUT confirmed (or confirmed: false) → you get a preview listing every part, quantity ' +
				'(quantityPerDevice × unitsBuilt) and on-hand count, plus any parts blocked because they are not linked to the ' +
				'catalog. 2) Show the user that list as numbered rows "<n>. <partNumber> <name> — qty: <q>" and ask them to ' +
				'confirm or give corrected quantities. 3) Call again with confirmed: true (and items with corrected quantities if ' +
				'they changed any). Omit items to pull every linked part on the step; pass items to pull a subset or override ' +
				'quantities. Never call with confirmed: true before the user approved. Report the result as part → previous → new stock.',
			inputSchema: z.object({
				actor: ACTOR_FIELD,
				confirmed: z.boolean().optional().describe('false/omitted = preview only; true = deduct (only after user approval).'),
				section: WI_SECTION_FIELD,
				step: WI_STEP_FIELD,
				unitsBuilt: z.number().int().min(1).optional().describe('How many devices this pull covers (default 1); per-device quantities are multiplied.'),
				items: z
					.array(z.object({
						material: WI_MATERIAL_FIELD,
						quantity: z.number().positive().optional().describe('Total to deduct (overrides quantityPerDevice × unitsBuilt).')
					}))
					.optional()
					.describe('Subset / overrides. Omit to pull all catalog-linked parts on the step.'),
				deviceSerial: z.string().optional().describe('SPU serial/barcode the parts went into, if the user mentions it.'),
				notes: z.string().optional()
			})
		},
		async (args) =>
			machineWrite('device_wi_pull_materials', (args as any).actor, (actor) =>
				callAgentApi(fetcher, '/api/agent/device-assembly/pull', { method: 'POST', body: { ...args, actor } })
			)
	);

	server.registerTool(
		'device_wi_import',
		{ annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
			description:
				'Replace the whole work instruction by re-parsing a .docx at a URL (every section/step/material/photo is rebuilt; ' +
				'manual edits since the last import are lost, though the revision history keeps the record). Only when the user ' +
				'explicitly asks to re-import; confirm first. For a file on their computer, point them to the Upload .docx button on ' +
				'the SPU Assembly WI page instead.',
			inputSchema: z.object({ actor: ACTOR_FIELD, confirmed: z.boolean(), fileUrl: z.string().describe('http(s) URL of the .docx'), fileName: z.string().optional() })
		},
		async (args) => wiMutate('import', args)
	);

	return server;
}
