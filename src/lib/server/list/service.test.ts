import { beforeEach, describe, expect, it, vi } from 'vitest';

// finishWithFollowUp against an in-memory kanban_tasks: the real service code runs, only the database is a stand-in.
const state = vi.hoisted(() => ({ tasks: [] as any[], users: [] as any[], audits: [] as any[], n: 0, num: 400 }));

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

import { finishWithFollowUp, loadPersonList, loadHolding, ListError } from './service';
import { LINK_INVERSE, LINK_LABEL } from './detail-logic';

const jacob = { _id: 'u1', username: 'jacob', isActive: true };
const ale = { _id: 'u2', username: 'alejandro', isActive: true };
const gone = { _id: 'u9', username: 'former', isActive: false };
const owner = (u: any) => ({ _id: u._id, username: u.username });
const task = (over: any = {}) => {
	const t = {
		_id: `t${state.tasks.length + 1}`,
		trackingNumber: `TASK-${300 + state.tasks.length}`,
		title: 'Cut aluminum shim on the Cricut',
		status: 'ready',
		listStatus: 'on_list',
		archived: false,
		personRank: state.tasks.length + 1,
		tags: [],
		links: [],
		activityLog: [],
		transitions: [],
		createdAt: new Date('2026-12-28T15:00:00Z'),
		...over
	};
	state.tasks.push(t);
	return t;
};
const stored = (id: string) => state.tasks.find((t) => t._id === id);

beforeEach(() => Object.assign(state, { tasks: [], users: [jacob, ale, gone], audits: [], n: 0, num: 400 }));

describe('finishWithFollowUp (hub PRD 14 B)', () => {
	it('assigned: the old item is done and the follow-up is the last open item on the same list', async () => {
		const first = task({ assignee: owner(jacob), project: 'shims', tags: ['spu', 'shim'], source: 'voice:spike', sourceRef: 'memo7' });
		task({ assignee: owner(jacob), title: 'Measure 3 structure bottoms at the rail seat' });
		task({ assignee: owner(jacob), title: 'Label finished-goods area for boxed SPUs', status: 'wip', listStatus: 'doing' });
		task({ assignee: owner(ale), title: 'Order 200 uL tips', personRank: 40 });

		const out = await finishWithFollowUp(first._id, { title: '  Try one shim layer on three devices ', description: 'One layer first, then compare.' }, jacob);

		expect(out.done.id).toBe(first._id);
		expect(out.done.listStatus).toBe('done');
		expect(stored(first._id)).toMatchObject({ listStatus: 'done', status: 'done' });

		expect(out.next).toMatchObject({
			title: 'Try one shim layer on three devices',
			description: 'One layer first, then compare.',
			listStatus: 'on_list',
			assignee: owner(jacob),
			project: 'shims',
			tags: ['spu', 'shim'],
			source: 'voice:spike',
			sourceRef: 'memo7'
		});
		expect(out.next.trackingNumber).toBe('TASK-401');
		// The check of Package A runs on it like on any item: nothing says what done looks like yet.
		expect(out.next.needs).toContain('done_when');

		const open = (await loadPersonList(jacob._id)).map((i) => i.id);
		expect(open).toHaveLength(3);
		expect(open.at(-1)).toBe(out.next.id);
		expect(open).not.toContain(first._id);
		expect(out.next.personRank).toBeGreaterThan(Math.max(...state.tasks.filter((t) => t.assignee?._id === 'u1' && t._id !== out.next.id).map((t) => t.personRank)));
		// Nobody else's list moved.
		expect((await loadPersonList(ale._id)).map((i) => i.title)).toEqual(['Order 200 uL tips']);
	});

	it('links the two: the new item stores `follows`, and the old one reads it back as Followed By', async () => {
		const first = task({ assignee: owner(jacob) });
		const out = await finishWithFollowUp(first._id, { title: 'Try one shim layer on three devices' }, jacob);

		const links = stored(out.next.id).links;
		expect(links).toHaveLength(1);
		expect(links[0]).toMatchObject({ taskId: first._id, type: 'follows', createdBy: 'jacob' });
		// Nothing is written on the old item's links: the reverse is derived when it is read.
		expect(stored(first._id).links).toEqual([]);
		expect(LINK_LABEL[LINK_INVERSE.follows]).toBe('Followed By');
		expect(LINK_LABEL.follows).toBe('Follows');

		// Who did what stays on record on the old item.
		const log = stored(first._id).activityLog.map((a: any) => a.details);
		expect(log.find((d: any) => d.to === 'done')).toMatchObject({ from: 'on_list', reason: 'Next: Try one shim layer on three devices' });
		expect(log.find((d: any) => d.followedBy)?.followedBy).toEqual({ taskId: out.next.id, trackingNumber: 'TASK-401', title: 'Try one shim layer on three devices' });
		expect(state.audits.some((a) => a.recordId === first._id && a.newData.event === 'list.follow_up')).toBe(true);
	});

	it('unassigned: the old item is done and the follow-up goes to holding', async () => {
		const first = task({ status: 'captured', listStatus: 'holding', personRank: 0, sourceRef: 'plan:p1', source: 'plan' });
		const out = await finishWithFollowUp(first._id, { title: 'Write the shim cutting steps' }, jacob);
		expect(stored(first._id).listStatus).toBe('done');
		expect(stored(first._id).assignee).toBeUndefined();
		expect(out.next).toMatchObject({ listStatus: 'holding', assignee: null, sourceRef: 'plan:p1', personRank: 0 });
		expect((await loadHolding()).map((i) => i.id)).toEqual([out.next.id]);
	});

	it('an owner who is no longer active: the follow-up goes to holding instead of failing', async () => {
		const first = task({ assignee: owner(gone) });
		const out = await finishWithFollowUp(first._id, { title: 'Write the shim cutting steps' }, jacob);
		expect(out.done.listStatus).toBe('done');
		expect(out.next.assignee).toBeNull();
		expect(out.next.listStatus).toBe('holding');
	});

	it('asking twice makes one follow-up, and an item that is already done still gets one', async () => {
		const first = task({ assignee: owner(jacob) });
		const a = await finishWithFollowUp(first._id, { title: 'Try one shim layer on three devices' }, jacob);
		const b = await finishWithFollowUp(first._id, { title: 'Try one shim layer on three devices' }, jacob);
		expect(b.next.id).toBe(a.next.id);
		expect(state.tasks).toHaveLength(2);

		const closed = task({ assignee: owner(ale), status: 'done', listStatus: 'done', title: 'Order 200 uL tips' });
		const c = await finishWithFollowUp(closed._id, { title: 'Check the tip delivery against the order' }, ale);
		expect(c.next.assignee).toEqual(owner(ale));
		expect(stored(closed._id).activityLog.some((x: any) => x.action === 'list.status')).toBe(false);
	});

	it('a system item passes its place on, not its exemption from the task standard', async () => {
		const first = task({ assignee: owner(jacob), source: 'system:triage', title: 'Sort holding' });
		const out = await finishWithFollowUp(first._id, { title: 'Sort the rest of holding' }, jacob);
		expect(out.next.source).toBe('list');
		expect(out.next.needs.length).toBeGreaterThan(0);
	});

	it('changes nothing when the next step has no title, or the item is dropped, archived or missing', async () => {
		const first = task({ assignee: owner(jacob) });
		await expect(finishWithFollowUp(first._id, { title: '   ' }, jacob)).rejects.toMatchObject({ code: 'TITLE_REQUIRED' });
		expect(stored(first._id).listStatus).toBe('on_list');

		const dropped = task({ assignee: owner(jacob), status: 'declined', listStatus: 'dropped' });
		await expect(finishWithFollowUp(dropped._id, { title: 'Try one shim layer' }, jacob)).rejects.toBeInstanceOf(ListError);
		const archived = task({ assignee: owner(jacob), status: 'done', listStatus: 'done', archived: true });
		await expect(finishWithFollowUp(archived._id, { title: 'Try one shim layer' }, jacob)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(finishWithFollowUp('nope', { title: 'Try one shim layer' }, jacob)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(state.tasks).toHaveLength(3);
	});
});
