/**
 * Hub PRD 05 §6.3 — which kanban_* tools the Claude connector is offered, and
 * what the rewritten ones send to the agent API. Run: npm run test:unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const h = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, audit: [] as any[] }));
vi.mock('$env/dynamic/private', () => ({ env: h.env }));
const dbMock = vi.hoisted(() => () => {
	const users = [{ _id: 'u-jacob', username: 'jacob', isActive: true, roles: [{ roleId: 'r', roleName: 'R', permissions: ['bims', 'kanban:write'] }] }];
	const lean = <T>(v: T) => ({ lean: async () => v, select: () => lean(v) });
	return {
		connectDB: async () => {},
		generateId: () => 'gen',
		AuditLog: { create: async (row: any) => h.audit.push(row) },
		User: { findOne: (q: any) => lean(users.find((u) => q.username.test(u.username)) ?? null) },
		ValidationSession: {}
	};
});
vi.mock('$lib/server/db', dbMock);
vi.mock('$lib/server/db/models', dbMock);
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/utils', () => ({ generateId: () => 'gen' }));
vi.mock('$lib/server/sonic/data-export', () => ({ exportRecording: async () => ({}) }));

import { buildBimsMcpServer } from './bims-mcp';
import { HUMAN_ONLY_ACTIONS } from '$lib/server/machine-actor';

const REMOVED = [
	'kanban_set_estimates',
	'kanban_process',
	'kanban_replenish',
	'kanban_replenishment_status',
	'kanban_demote',
	'kanban_roadmap',
	'kanban_velocity_report',
	'kanban_flow_metrics',
	'kanban_get_policy',
	'kanban_set_policy',
	'kanban_set_template',
	'kanban_propose_changes',
	'kanban_decide_proposal',
	'kanban_report_violation',
	'kanban_list_violations'
];
const REWRITTEN = [
	'kanban_board_snapshot',
	'kanban_capture',
	'kanban_capture_bulk',
	'kanban_my_tasks',
	'kanban_update_task',
	'kanban_disposition',
	'kanban_close_spike',
	'kanban_create_subtasks',
	'kanban_reorder_queue'
];
const KEPT = [
	'kanban_memo',
	'kanban_rename_tag',
	'kanban_merge_tasks',
	'kanban_task_transitions',
	'kanban_file_plan',
	'kanban_list_plans',
	'kanban_get_plan',
	'kanban_list_templates',
	'kanban_standing_status',
	'kanban_set_standing_target'
];

const INTERNAL_KEY = 'unit-internal-placeholder-' + 'b2'.repeat(10); // a placeholder, not a key
const sent: { url: string; method: string; body: any }[] = [];
const fetcher = (async (url: any, init: any) => {
	sent.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
	return new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

const tools = () => (buildBimsMcpServer(fetcher) as any)._registeredTools as Record<string, any>;
const run = (name: string, args: any) => {
	const t = tools()[name];
	return (t.handler ?? t.callback)(args, {});
};

beforeEach(() => {
	for (const k of Object.keys(h.env)) delete h.env[k];
	h.env.MCP_INTERNAL_KEY = INTERNAL_KEY;
	sent.length = 0;
	h.audit.length = 0;
});

describe('the kanban_* tool list after the board was retired (R16)', () => {
	it('34 tools became 19: 15 removed, 9 rewritten, 10 kept — none left as a stub', () => {
		const names = Object.keys(tools()).filter((n) => n.startsWith('kanban_')).sort();
		expect(names).toEqual([...REWRITTEN, ...KEPT].sort());
		expect(REMOVED).toHaveLength(15);
		for (const gone of REMOVED) expect(names).not.toContain(gone);
	});

	it('no tool description sends the model to a removed tool', () => {
		for (const [name, t] of Object.entries(tools())) {
			for (const gone of REMOVED) expect(String(t.description ?? ''), `${name} mentions ${gone}`).not.toContain(gone);
		}
	});

	it('no kept tool describes tiers, the ready queue as a place, WIP limits or the Definition of Ready as a gate', () => {
		for (const name of [...REWRITTEN, ...KEPT]) {
			const d = String(tools()[name].description ?? '');
			expect(d, name).not.toMatch(/Tier-1|Tier 2|WIP limit|kanban:replenish|ready cap|commitment point/i);
		}
	});

	it('every kanban tool schema converts to JSON Schema (a throw here empties the whole tool list)', () => {
		for (const name of [...REWRITTEN, ...KEPT]) {
			const schema = tools()[name].inputSchema;
			if (schema) expect(() => z.toJSONSchema(schema), name).not.toThrow();
		}
	});

	it('a removed tool has no human-only entry left; the standing target keeps its own', () => {
		for (const gone of REMOVED) expect(HUMAN_ONLY_ACTIONS[gone], gone).toBeUndefined();
		expect(HUMAN_ONLY_ACTIONS.kanban_reorder_ready).toBeUndefined();
		expect(HUMAN_ONLY_ACTIONS.kanban_set_standing_target).toBeTruthy();
	});

	it('the docs name every removed tool and no longer document it as available', () => {
		const doc = readFileSync(resolve(__dirname, '../../../../docs/MCP-SERVER.md'), 'utf8');
		const start = doc.indexOf('## Daily list tools');
		expect(start, 'docs/MCP-SERVER.md has a "Daily list tools" section').toBeGreaterThan(-1);
		const section = doc.slice(start, doc.indexOf('\n## ', start + 5) === -1 ? undefined : doc.indexOf('\n## ', start + 5));
		for (const name of [...REWRITTEN, ...KEPT, ...REMOVED]) expect(section, name).toContain(`\`${name}\``);
	});
});

describe('what the rewritten tools send', () => {
	it('kanban_update_task passes status, owner and retired arguments through to the route, as the resolved actor', async () => {
		const out = await run('kanban_update_task', { taskId: 'TASK-7', status: 'wip', assignee: 'nick', sizeClass: 'short', actor: 'Jacob' });
		expect(out.isError).toBeFalsy();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ url: '/api/agent/operations/kanban/tasks/TASK-7', method: 'PATCH' });
		expect(sent[0].body).toEqual({ status: 'wip', assignee: 'nick', sizeClass: 'short', actor: 'jacob' });
		expect(h.audit.at(-1)).toMatchObject({ action: 'MACHINE_WRITE', changedBy: 'mcp-connector', newData: { tool: 'kanban_update_task', reportedActor: 'jacob' } });
	});

	it('kanban_reorder_queue posts { username, orderedTaskIds } under its own action id', async () => {
		await run('kanban_reorder_queue', { username: 'nick', orderedTaskIds: ['a', 'b'], actor: 'jacob' });
		expect(sent[0]).toMatchObject({ url: '/api/agent/operations/kanban/reorder', method: 'POST', body: { username: 'nick', orderedTaskIds: ['a', 'b'], actor: 'jacob' } });
		expect(h.audit.at(-1).newData.tool).toBe('kanban_reorder_queue');
	});

	it('a write with no actor is refused before the agent API is called', async () => {
		const out = await run('kanban_capture', { title: 'x' });
		expect(out.isError).toBe(true);
		expect(sent).toHaveLength(0);
	});

	it('kanban_set_standing_target is still refused in the wrapper (human-only)', async () => {
		const out = await run('kanban_set_standing_target', { actor: 'jacob', name: 'x' });
		expect(out.isError).toBe(true);
		expect(out.content[0].text).toMatch(/human-only/i);
		expect(sent).toHaveLength(0);
	});

	it('kanban_board_snapshot asks for activity only when told to', async () => {
		await run('kanban_board_snapshot', { tag: 'optics' });
		expect(sent[0].url).toBe('/api/agent/operations/kanban/board-snapshot?tag=optics');
		await run('kanban_board_snapshot', { includeActivity: true, statuses: ['doing', 'waiting'] });
		expect(sent[1].url).toContain('statuses=doing%2Cwaiting');
		expect(sent[1].url).toContain('includeActivity=true');
	});
});
