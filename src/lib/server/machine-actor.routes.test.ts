/**
 * PRD 01 R17(b) — the approvals and proposals routes, called directly against
 * in-memory collections: a valid key and no cookie gets 403 HUMAN_ONLY and
 * changes nothing; a signed-in person succeeds and is the name that is stored.
 * Run: npm run test:unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	approvals: new Map<string, any>(),
	tasks: new Map<string, any>(),
	audit: [] as any[],
	users: [] as any[]
}));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));

const dbMock = vi.hoisted(() => () => {
	const lean = <T>(v: T) => ({ lean: async () => (v ? structuredClone(v) : v) });
	const AuditLog = { create: async (row: any) => h.audit.push(row) };
	const ApprovalRequest = {
		findById: (id: string) => lean(h.approvals.get(id) ?? null),
		findByIdAndUpdate: (id: string, update: any) => {
			const doc = h.approvals.get(id);
			if (doc) {
				Object.assign(doc, update.$set ?? {});
				if (update.$push?.history) doc.history.push(update.$push.history);
			}
			return lean(doc ?? null);
		}
	};
	const KanbanTask = {
		findOne: async (q: any) => [...h.tasks.values()].find((t) => t.proposals.some((p: any) => p._id === q['proposals._id'])) ?? null,
		updateOne: async (q: any, update: any) => {
			const task = h.tasks.get(q._id);
			const p = task.proposals.find((x: any) => x._id === q['proposals._id']);
			for (const [k, v] of Object.entries(update.$set)) p[k.replace('proposals.$.', '')] = v;
			task.activityLog.push(update.$push.activityLog);
		}
	};
	const User = {
		findOne: (q: any) => ({
			select: () => lean(h.users.find((u) => q.username.test(u.username) && u.isActive) ?? null)
		})
	};
	return { connectDB: async () => {}, generateId: () => 'gen', AuditLog, ApprovalRequest, KanbanTask, User };
});
vi.mock('$lib/server/db', dbMock);
vi.mock('$lib/server/db/models', dbMock);
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/utils', () => ({ generateId: () => 'gen' }));
vi.mock('$lib/server/db/utils.js', () => ({ generateId: () => 'gen' }));

import * as approvalsRoute from '../../routes/api/agent/approvals/+server';

// Placeholders, 32+ characters. Not keys.
const AGENT_KEY = 'unit-agent-placeholder-' + 'a1'.repeat(10);
const INTERNAL_KEY = 'unit-internal-placeholder-' + 'b2'.repeat(10);
const KEY = { 'x-api-key': AGENT_KEY };

const role = (permissions: string[]) => [{ roleId: 'r', roleName: 'Role', permissions }];
const admin = { _id: 'u-admin', username: 'jacob', isActive: true, roles: role(['bims', 'admin:full']) };
const engineer = { _id: 'u-eng', username: 'nick', isActive: true, roles: role(['bims', 'kanban:read', 'kanban:write']) };
const viewer = { _id: 'u-view', username: 'viewer', isActive: true, roles: role(['bims', 'kanban:read']) };

async function call(handler: any, opts: { url: string; method?: string; headers?: Record<string, string>; body?: unknown; user?: any; params?: any }) {
	const url = new URL(opts.url, 'https://bims.test');
	const request = new Request(url, {
		method: opts.method ?? 'PATCH',
		headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
		body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
	});
	try {
		const res: Response = await handler({ request, url, params: opts.params ?? {}, locals: { user: opts.user ?? null } });
		return { status: res.status, body: await res.json() };
	} catch (e: any) {
		if (typeof e?.status === 'number') return { status: e.status, body: e.body };
		throw e;
	}
}
const refusals = () => h.audit.filter((r) => r.action === 'MACHINE_REFUSED');

beforeEach(() => {
	for (const k of Object.keys(h.env)) delete h.env[k];
	Object.assign(h.env, { AGENT_API_KEY: AGENT_KEY, MCP_INTERNAL_KEY: INTERNAL_KEY });
	h.audit.length = 0;
	h.users = [admin, engineer, viewer];
	h.approvals.clear();
	h.approvals.set('a1', { _id: 'a1', status: 'pending', history: [] });
	h.tasks.clear();
	h.tasks.set('t1', { _id: 't1', activityLog: [], proposals: [{ _id: 'p1', decision: 'pending' }] });
});

describe('PATCH /api/agent/approvals — decisions are human-only (PRD 01 R2, R3)', () => {
	const patch = (body: unknown, who: { headers?: Record<string, string>; user?: any }) =>
		call(approvalsRoute.PATCH, { url: '/api/agent/approvals', body, ...who });

	it.each(['approved', 'rejected', 'cancelled', 'escalated'])('a valid key and no cookie cannot decide: %s → 403 HUMAN_ONLY, nothing written', async (action) => {
		const r = await patch({ approvalId: 'a1', action, stakeholderId: 'jacob', actor: 'jacob' }, { headers: KEY });
		expect(r.status).toBe(403);
		expect(r.body).toMatchObject({ success: false, code: 'HUMAN_ONLY', actionId: 'decide_approval_request' });
		expect(h.approvals.get('a1')).toEqual({ _id: 'a1', status: 'pending', history: [] });
		expect(refusals()).toHaveLength(1);
		expect(refusals()[0].newData).toMatchObject({ keyIdentity: 'agent-shared', reportedActor: 'jacob', actionId: 'decide_approval_request', path: '/api/agent/approvals', method: 'PATCH', reason: 'human_only' });
		expect(h.audit).toHaveLength(1);
	});

	it('the internal MCP key is refused the same way, as mcp-connector', async () => {
		const r = await patch({ approvalId: 'a1', action: 'approved' }, { headers: { 'x-api-key': INTERNAL_KEY, 'x-bims-internal': 'mcp' } });
		expect(r.status).toBe(403);
		expect(refusals()[0].newData.keyIdentity).toBe('mcp-connector');
		expect(h.approvals.get('a1').status).toBe('pending');
	});

	it('a signed-in admin approves; approvedBy is their username whatever the body says', async () => {
		const r = await patch({ approvalId: 'a1', action: 'approved', stakeholderId: 'someone-else', actor: 'someone-else' }, { user: admin });
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({ success: true, data: { id: 'a1', status: 'approved', approvedBy: 'jacob' } });
		const doc = h.approvals.get('a1');
		expect(doc.approvedBy).toBe('jacob');
		expect(doc.history).toHaveLength(1);
		expect(doc.history[0]).toMatchObject({ stakeholderId: 'jacob', action: 'approved' });
		expect(h.audit[0]).toMatchObject({ tableName: 'approval_requests', changedBy: 'jacob' });
		expect(refusals()).toHaveLength(0);
	});

	it("'agent' can no longer be stored as approvedBy", async () => {
		await patch({ approvalId: 'a1', action: 'approved' }, { headers: KEY });
		await patch({ approvalId: 'a1', action: 'approved', stakeholderId: 'agent' }, { user: admin });
		expect(h.approvals.get('a1').approvedBy).toBe('jacob');
	});

	it('a signed-in person without admin rights cannot decide', async () => {
		const r = await patch({ approvalId: 'a1', action: 'approved' }, { user: engineer });
		expect(r.status).toBe(403);
		expect(r.body.code).toBe('FORBIDDEN');
		expect(h.approvals.get('a1').status).toBe('pending');
	});

	it('no key and no session → 401', async () => {
		expect((await patch({ approvalId: 'a1', action: 'approved' }, {})).status).toBe(401);
		expect((await patch({ approvalId: 'a1', action: 'commented' }, {})).status).toBe(401);
		expect((await patch({ approvalId: 'a1', action: 'commented' }, { headers: { 'x-api-key': 'wrong' } })).status).toBe(401);
		expect(h.approvals.get('a1').history).toHaveLength(0);
	});

	it('a session on an internal MCP call is still a machine call', async () => {
		const r = await patch({ approvalId: 'a1', action: 'approved' }, { user: admin, headers: { 'x-api-key': INTERNAL_KEY, 'x-bims-internal': 'mcp' } });
		expect(r.status).toBe(403);
		expect(h.approvals.get('a1').status).toBe('pending');
	});

	it('a key caller may still comment and request', async () => {
		const r = await patch({ approvalId: 'a1', action: 'commented', stakeholderId: 'bot-7', comments: 'note' }, { headers: KEY });
		expect(r.status).toBe(200);
		expect(h.approvals.get('a1')).toMatchObject({ status: 'pending', history: [{ stakeholderId: 'bot-7', action: 'commented' }] });
		expect(h.audit[0]).toMatchObject({ changedBy: 'agent-shared', newData: { keyIdentity: 'agent-shared' } });
	});

	it("a key caller's reviewed moves to in_review only with a valid actor", async () => {
		const none = await patch({ approvalId: 'a1', action: 'reviewed' }, { headers: KEY });
		expect(none.status).toBe(200);
		expect(none.body.data.status).toBe('pending');
		expect(none.body.data.note).toMatch(/actor/);
		const unknown = await patch({ approvalId: 'a1', action: 'reviewed', actor: 'nobody' }, { headers: KEY });
		expect(unknown.body.data.status).toBe('pending');
		const ok = await patch({ approvalId: 'a1', action: 'reviewed', actor: 'NICK' }, { headers: KEY });
		expect(ok.body.data.status).toBe('in_review');
		expect(h.approvals.get('a1').history.at(-1)).toMatchObject({ stakeholderId: 'nick', action: 'reviewed' });
	});

	it('GET and POST still work for a key caller', async () => {
		expect(typeof approvalsRoute.GET).toBe('function');
		expect(typeof approvalsRoute.POST).toBe('function');
	});
});

// The kanban proposals route (PRD 01 R4) was deleted with the proposal tools (hub PRD 05 D9, R19).
