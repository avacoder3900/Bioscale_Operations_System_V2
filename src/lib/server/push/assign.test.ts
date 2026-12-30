import { beforeEach, describe, expect, it, vi } from 'vitest';

// Hub PRD 19 A3 / R16: the real list service against an in-memory kanban_tasks (the stand-in from
// list/service.test.ts); only the push sender is replaced, so the test sees exactly who is told.
const state = vi.hoisted(() => ({ tasks: [] as any[], users: [] as any[], audits: [] as any[], n: 0, num: 400, told: [] as { userId: string; items: any[]; actorId: string }[] }));
const get = (doc: any, path: string) => path.split('.').reduce((o: any, p) => (o == null ? undefined : o[p]), doc);
function test(value: any, cond: any): boolean {
	if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
		return Object.entries(cond).every(([op, arg]: [string, any]) => {
			if (op === '$ne') return value !== arg;
			if (op === '$in') return arg.includes(value);
			if (op === '$nin') return !arg.includes(value);
			if (op === '$exists') return (value !== undefined) === arg;
			if (op === '$gte') return value != null && value >= arg;
			if (op === '$elemMatch') return Array.isArray(value) && value.some((v) => matches(v, arg));
			throw new Error(`operator ${op} is not in the stand-in`);
		});
	}
	return (value ?? null) === (cond ?? null);
}
function matches(doc: any, q: any): boolean {
	return Object.entries(q).every(([k, cond]: [string, any]) => (k === '$or' ? cond.some((c: any) => matches(doc, c)) : test(get(doc, k), cond)));
}
function chain(rows: any[], one: boolean): any {
	let out = rows;
	const api: any = {
		select: () => api,
		slice: () => api,
		limit: () => api,
		sort: (s: Record<string, 1 | -1>) => {
			const [[k, dir]] = Object.entries(s);
			out = [...out].sort((a, b) => ((get(a, k) ?? 0) < (get(b, k) ?? 0) ? -dir : (get(a, k) ?? 0) > (get(b, k) ?? 0) ? dir : 0));
			return api;
		},
		lean: async () => structuredClone(one ? (out[0] ?? null) : out)
	};
	return api;
}
function setPath(doc: any, path: string, v: any) {
	const parts = path.split('.');
	let o = doc;
	for (const p of parts.slice(0, -1)) o = o[p] ??= {};
	o[parts.at(-1)!] = v;
}

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `id${++state.n}`,
	nextTrackingNumber: async () => `TASK-${++state.num}`,
	AuditLog: { create: async (row: any) => state.audits.push(row) },
	KanbanPeopleBoard: { findById: () => chain([], true) },
	User: { findById: (id: string) => chain(state.users.filter((u) => u._id === id), true) },
	KanbanTask: {
		findById: (id: string) => chain(state.tasks.filter((t) => t._id === id), true),
		findOne: (q: any) => chain(state.tasks.filter((t) => matches(t, q)), true),
		find: (q: any) => chain(state.tasks.filter((t) => matches(t, q)), false),
		create: async (doc: any) => {
			const row = { archived: false, createdAt: new Date(Date.now() + state.tasks.length), ...structuredClone(doc) };
			state.tasks.push(row);
			return row;
		},
		updateOne: async (q: any, u: any) => {
			const t = state.tasks.find((x) => x._id === q._id);
			if (!t) return;
			for (const [k, v] of Object.entries(u.$set ?? {})) setPath(t, k, v);
			for (const k of Object.keys(u.$unset ?? {})) setPath(t, k, undefined);
			for (const [k, v] of Object.entries(u.$push ?? {})) (t[k] ??= []).push(v);
		}
	}
}));
vi.mock('$lib/server/hub/sessions', () => ({ attachActiveSessions: async () => {} }));

vi.mock('$lib/server/push/notify', () => ({
	notifyAssigned: vi.fn(async (userId: string, items: any[], actorId: string) => {
		if (userId !== actorId && items.length) state.told.push({ userId, items: items.map((i) => i.id), actorId });
		return { sent: 0, removed: 0, skipped: 0 };
	})
}));

import { assignItem, giveItems } from '$lib/server/list/service';

// PRD 23 R10, R11: only a manager puts work on someone else's list during the day, so the giver here is one.
const jacob = { _id: 'u1', username: 'jacob', isActive: true, roles: [{ permissions: ['list:manage'] }] };
const ale = { _id: 'u2', username: 'alejandro', isActive: true };
const task = (over: any = {}) => ({ _id: `t${++state.n}`, trackingNumber: `TASK-${state.n}`, title: 'Fix the pump', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u1', username: 'jacob' }, tags: [], activityLog: [], transitions: [], personRank: 1, updatedAt: new Date(), ...over });

beforeEach(() => {
	state.tasks = [];
	state.users = [jacob, ale];
	state.audits = [];
	state.told = [];
});

describe('assigning tells the new owner once (PRD 19 A3)', () => {
	it('assignItem to someone else: one notify for them, none for the actor', async () => {
		const t = task();
		state.tasks.push(t);
		await assignItem(t._id, 'u2', jacob);
		expect(state.told).toEqual([{ userId: 'u2', items: [t._id], actorId: 'u1' }]);
	});
	it('taking an item yourself, sending it to holding, or assigning it to its owner again tells nobody', async () => {
		const mine = task({ assignee: { _id: 'u2', username: 'alejandro' } });
		const held = task({ assignee: undefined, listStatus: 'holding', status: 'captured' });
		state.tasks.push(mine, held);
		await assignItem(mine._id, 'u1', jacob); // take from someone
		await assignItem(held._id, 'u1', jacob); // take from holding
		await assignItem(mine._id, null, jacob); // to holding
		await assignItem(held._id, 'u1', jacob); // same owner again
		expect(state.told).toEqual([]);
	});
	it('giveItems: one notify for the whole give, and none for items already theirs', async () => {
		const a = task();
		const b = task();
		const theirs = task({ assignee: { _id: 'u2', username: 'alejandro' } });
		state.tasks.push(a, b, theirs);
		const out = await giveItems([a._id, b._id, theirs._id], 'u2', jacob);
		expect(out.failed).toEqual([]);
		expect(state.told).toEqual([{ userId: 'u2', items: [a._id, b._id], actorId: 'u1' }]);
	});
	it('giveItems to yourself tells nobody', async () => {
		const a = task({ assignee: { _id: 'u2', username: 'alejandro' } });
		state.tasks.push(a);
		await giveItems([a._id], 'u1', jacob);
		expect(state.told).toEqual([]);
	});
});
