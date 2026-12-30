/**
 * Hub PRD 05 §6.3 — the kanban_* machine tools on the list service.
 *
 * The list service is replaced by a small in-memory stand-in that records every
 * call, so these tests prove what the tools ASK the service to do (which list
 * status, which owner, in which order) and that nothing here writes status
 * itself. The agent routes are called directly, as the MCP server calls them.
 * Run: npm run test:unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	tasks: new Map<string, any>(),
	users: [] as any[],
	templates: new Map<string, any>(),
	targets: [] as any[],
	audit: [] as any[],
	calls: [] as { fn: string; args: any[] }[],
	directWrites: [] as { id: string; update: any }[],
	n: 0
}));

vi.mock('$env/dynamic/private', () => ({ env: h.env }));

const { derive, LEGACY, item } = vi.hoisted(() => {
const derive = (t: any) => {
	if (t.listStatus) return t.listStatus;
	switch (t.status) {
		case 'done':
			return 'done';
		case 'declined':
			return 'dropped';
		case 'wip':
			return 'doing';
		case 'waiting':
		case 'blocked':
		case 'review':
			return 'waiting';
		default:
			return t.assignee?._id ? 'on_list' : 'holding';
	}
};
const LEGACY: Record<string, string> = { holding: 'captured', on_list: 'ready', doing: 'wip', waiting: 'waiting', done: 'done', dropped: 'declined' };
const item = (t: any) => ({
	id: t._id,
	trackingNumber: t.trackingNumber ?? null,
	title: t.title,
	description: t.description ?? null,
	listStatus: derive(t),
	assignee: t.assignee ?? null,
	project: t.project ?? null,
	tags: t.tags ?? [],
	dueDate: t.dueDate ?? null,
	workMode: t.workMode ?? 'either',
	workArea: t.workArea ?? 'none',
	daysOnList: 0,
	waitingOn: t.waitingOn ?? null,
	routine: null,
	activeSession: null,
	deliverables: [],
	updatedAt: 'now'
});
	return { derive, LEGACY, item };
});

vi.mock('$lib/server/list/service', () => {
	class ListError extends Error {
		code: string;
		status: number;
		constructor(code: string, message: string) {
			super(message);
			this.name = 'ListError';
			this.code = code;
			this.status = code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : 400;
		}
	}
	const log = (fn: string, ...args: any[]) => h.calls.push({ fn, args });
	const get = (id: string) => {
		const t = h.tasks.get(id);
		if (!t) throw new ListError('NOT_FOUND', 'Item not found.');
		return t;
	};
	const user = (id: string) => {
		const u = h.users.find((x) => x._id === id);
		if (!u) throw new ListError('ASSIGNEE_INVALID', 'That person is not an active user.');
		return { _id: u._id, username: u.username };
	};
	const setStatus = (t: any, to: string) => {
		t.listStatus = to;
		t.status = LEGACY[to];
	};
	const assignItem = async (id: string, userId: string | null, actor: any) => {
		log('assignItem', id, userId, actor);
		const t = get(id);
		const from = derive(t);
		if (userId) {
			t.assignee = user(userId);
			setStatus(t, from === 'doing' || from === 'waiting' ? from : 'on_list');
		} else {
			delete t.assignee;
			setStatus(t, 'holding');
		}
		return item(t);
	};
	return {
		ListError,
		mapListItem: item,
		createListItem: async (input: any, actor: any) => {
			log('createListItem', input, actor);
			if (!input.title?.trim()) throw new ListError('TITLE_REQUIRED', 'Give the item a title (1–200 characters).');
			const _id = `new${++h.n}`;
			const assignee = input.assigneeId ? user(input.assigneeId) : undefined;
			const t: any = { _id, trackingNumber: `TASK-${900 + h.n}`, title: input.title.trim(), description: input.description, tags: input.tags ?? [], source: input.source, sourceRef: input.sourceRef, assignee, links: [] };
			setStatus(t, assignee ? 'on_list' : 'holding');
			h.tasks.set(_id, t);
			return item(t);
		},
		setItemStatus: async (id: string, to: string, actor: any, opts: any = {}) => {
			log('setItemStatus', id, to, actor, opts);
			if (to === 'holding') return assignItem(id, null, actor);
			const t = get(id);
			if (!t.assignee && ['on_list', 'doing', 'waiting'].includes(to)) {
				if (actor._id === 'system') throw new ListError('ASSIGNEE_REQUIRED', 'Pick a person before moving an item out of holding.');
				t.assignee = user(actor._id);
			}
			setStatus(t, to);
			if (opts.waitingOn) t.waitingOn = opts.waitingOn;
			return item(t);
		},
		assignItem,
		updateItem: async (id: string, patch: any, actor: any) => {
			log('updateItem', id, patch, actor);
			Object.assign(get(id), patch);
			return item(get(id));
		},
		reorderList: async (...args: any[]) => log('reorderList', ...args),
		loadPersonList: async (userId: string, opts: any) => {
			log('loadPersonList', userId, opts);
			return [...h.tasks.values()].filter((t) => t.assignee?._id === userId).map(item);
		},
		loadHoldingPage: async () => ({ items: [...h.tasks.values()].filter((t) => derive(t) === 'holding').map(item), nextBefore: null }),
		countHolding: async () => [...h.tasks.values()].filter((t) => derive(t) === 'holding').length,
		loadTeam: async () =>
			h.users.map((u) => {
				const items = [...h.tasks.values()].filter((t) => t.assignee?._id === u._id && ['on_list', 'doing', 'waiting'].includes(derive(t))).map(item);
				return { user: { _id: u._id, username: u.username }, open: items.length, doing: items.filter((i) => i.listStatus === 'doing').length, waiting: items.filter((i) => i.listStatus === 'waiting').length, oldestDays: 0, items };
			})
	};
});

const dbMock = vi.hoisted(() => () => {
	const q = <T>(v: T): any => {
		const self: any = { lean: async () => v, then: (ok: any, bad: any) => Promise.resolve(v).then(ok, bad) };
		for (const m of ['select', 'sort', 'slice', 'limit']) self[m] = () => self;
		return self;
	};
	const setPath = (doc: any, path: string, v: any) => {
		const parts = path.split('.');
		let o = doc;
		for (const p of parts.slice(0, -1)) o = o[p] ??= {};
		o[parts.at(-1)!] = v;
	};
	const KanbanTask = {
		findById: (id: string) => q(h.tasks.get(id) ?? null),
		findOne: (f: any) => q([...h.tasks.values()].find((t) => (f.trackingNumber ? t.trackingNumber === f.trackingNumber : false)) ?? null),
		find: (f: any) => {
			let rows = [...h.tasks.values()];
			if (f?._id?.$in) rows = rows.filter((t) => f._id.$in.includes(t._id));
			if (f?.archived?.$ne === true) rows = rows.filter((t) => !t.archived);
			return q(rows);
		},
		updateOne: async (f: any, update: any) => {
			h.directWrites.push({ id: f._id, update });
			const t = h.tasks.get(f._id);
			if (t) for (const [k, v] of Object.entries(update.$set ?? {})) setPath(t, k, v);
		},
		updateMany: async (f: any, update: any) => {
			h.directWrites.push({ id: '*', update: { filter: f, ...update } });
			return { modifiedCount: 0 };
		},
		findByIdAndUpdate: async (id: string, update: any) => {
			h.directWrites.push({ id, update });
			const t = h.tasks.get(id);
			if (t) for (const [k, v] of Object.entries(update.$set ?? {})) setPath(t, k, v);
		},
		aggregate: async () => []
	};
	const User = {
		findById: (id: string) => q(h.users.find((u) => u._id === id) ?? null),
		findOne: (f: any) => q(h.users.find((u) => f.username.test(u.username)) ?? null)
	};
	return {
		connectDB: async () => {},
		generateId: () => `gen${++h.n}`,
		AuditLog: { create: async (row: any) => h.audit.push(row) },
		KanbanTask,
		KanbanTemplate: { findById: (id: string) => q(h.templates.get(id) ?? null), find: () => q([...h.templates.values()]) },
		StandingTarget: { find: () => q(h.targets), create: async (d: any) => d, findByIdAndUpdate: () => q(null) },
		User
	};
});
vi.mock('$lib/server/db', dbMock);
vi.mock('$lib/server/db/models', dbMock);
vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));
vi.mock('$lib/server/db/utils', () => ({ generateId: () => 'gen' }));
vi.mock('$lib/server/db/utils.js', () => ({ generateId: () => 'gen' }));

vi.mock('./transition.js', () => {
	class TransitionError extends Error {
		code: string;
		constructor(code: string, message: string) {
			super(message);
			this.code = code;
		}
	}
	return {
		TransitionError,
		addLink: async (id: string, l: any) => {
			h.calls.push({ fn: 'addLink', args: [id, l] });
			return { added: true, linkId: 'L1' };
		},
		removeLink: async (id: string, linkId: string) => {
			h.calls.push({ fn: 'removeLink', args: [id, linkId] });
			return { removed: true };
		},
		setParent: async (id: string, parent: string | null) => {
			h.calls.push({ fn: 'setParent', args: [id, parent] });
			const t = h.tasks.get(id);
			if (t) t.parentTaskId = parent;
			return { changed: true, parentTaskId: parent };
		},
		readLinks: async () => []
	};
});
vi.mock('$lib/server/kanban/standing', () => ({ standingStatus: async () => ({ targets: [], partsReorder: [] }) }));

import {
	toListStatus,
	ignoredArgs,
	captureItem,
	captureBulk,
	createSubtasks,
	updateTask,
	disposeTask,
	closeSpikeItem,
	reorderPersonList,
	personList,
	teamSnapshot,
	legacyColumns,
	tallyListStatus,
	listStatusFilter,
	resolveListActor,
	REORDER_SCOPE_GONE
} from './list-tools';
import * as tasksRoute from '../../../routes/api/agent/operations/kanban/tasks/+server';
import * as taskRoute from '../../../routes/api/agent/operations/kanban/tasks/[id]/+server';
import * as reorderRoute from '../../../routes/api/agent/operations/kanban/reorder/+server';
import * as standingRoute from '../../../routes/api/agent/operations/kanban/standing/+server';
import * as templatesRoute from '../../../routes/api/agent/operations/kanban/templates/+server';
import * as archiveCron from '../../../routes/api/cron/archive-done-tasks/+server';

const AGENT_KEY = 'unit-agent-placeholder-' + 'a1'.repeat(10); // a placeholder, not a key
const jacob = { _id: 'u-jacob', username: 'jacob', isActive: true };
const nick = { _id: 'u-nick', username: 'nick', isActive: true };
const actor = { _id: 'u-jacob', username: 'jacob' };
const calls = (fn: string) => h.calls.filter((c) => c.fn === fn);

async function call(handler: any, opts: { url: string; method?: string; body?: unknown; key?: boolean; params?: any; user?: any }) {
	const url = new URL(opts.url, 'https://bims.test');
	const request = new Request(url, {
		method: opts.method ?? 'POST',
		headers: { 'content-type': 'application/json', ...(opts.key === false ? {} : { 'x-api-key': AGENT_KEY }) },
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

beforeEach(() => {
	for (const k of Object.keys(h.env)) delete h.env[k];
	h.env.AGENT_API_KEY = AGENT_KEY;
	h.tasks.clear();
	h.templates.clear();
	h.users = [jacob, nick];
	h.audit.length = 0;
	h.calls.length = 0;
	h.directWrites.length = 0;
	h.n = 0;
	h.tasks.set('t-hold', { _id: 't-hold', trackingNumber: 'TASK-1', title: 'Nobody has this', status: 'captured', tags: ['optics'] });
	h.tasks.set('t-nick', { _id: 't-nick', trackingNumber: 'TASK-2', title: 'Nick has this', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u-nick', username: 'nick' }, tags: [] });
	h.tasks.set('t-spike', { _id: 't-spike', trackingNumber: 'TASK-3', title: 'Can X work?', itemType: 'spike', status: 'wip', listStatus: 'doing', assignee: { _id: 'u-nick', username: 'nick' }, tags: ['r&d'], spike: { question: 'Can X work?' } });
});

describe('status names (R18): list statuses pass, legacy names map by the contract table', () => {
	it.each([
		['holding', false, 'holding'],
		['on_list', true, 'on_list'],
		['doing', true, 'doing'],
		['dropped', true, 'dropped'],
		['wip', true, 'doing'],
		['in_progress', true, 'doing'],
		['blocked', true, 'waiting'],
		['review', true, 'waiting'],
		['waiting', true, 'waiting'],
		['done', true, 'done'],
		['declined', true, 'dropped'],
		['ready', true, 'on_list'],
		['ready', false, 'holding'],
		['captured', true, 'on_list'],
		['processed', false, 'holding'],
		['icebox', false, 'holding']
	])('%s (owner: %s) → %s', (name, hasOwner, want) => {
		expect(toListStatus(name, hasOwner as boolean)).toBe(want);
	});

	it('an unknown name maps to nothing', () => {
		expect(toListStatus('tier2', true)).toBeNull();
		expect(toListStatus(undefined, true)).toBeNull();
	});

	it('the Mongo filter for a list status also matches untouched legacy documents', () => {
		expect(listStatusFilter('doing')).toEqual({ $or: [{ listStatus: 'doing' }, { listStatus: { $exists: false }, status: { $in: ['wip'] } }] });
		expect(listStatusFilter('waiting').$or).toContainEqual({ listStatus: { $exists: false }, status: { $in: ['waiting', 'blocked', 'review'] } });
	});

	it('counts fold legacy documents into the six list statuses', () => {
		const counts = tallyListStatus([
			{ listStatus: 'doing', status: 'wip', hasAssignee: true, count: 2 },
			{ status: 'wip', hasAssignee: true, count: 1 },
			{ status: 'icebox', hasAssignee: false, count: 4 },
			{ status: 'ready', hasAssignee: true, count: 3 },
			{ status: 'review', hasAssignee: true, count: 1 },
			{ status: 'declined', hasAssignee: false, count: 5 }
		]);
		expect(counts).toEqual({ holding: 4, on_list: 3, doing: 3, waiting: 1, done: 0, dropped: 5 });
	});
});

describe('kanban_capture → createListItem', () => {
	it('with an assignee the item goes on that person\'s list', async () => {
		const out = await captureItem({ title: 'Order magnets', assignee: 'Nick' }, actor);
		expect(calls('createListItem')[0].args[0]).toMatchObject({ title: 'Order magnets', assigneeId: 'u-nick' });
		expect(calls('createListItem')[0].args[1]).toEqual(actor);
		expect(out).toMatchObject({ listStatus: 'on_list', assignee: { username: 'nick' }, status: 'ready', ignored: [] });
	});

	it('without an assignee it goes to holding', async () => {
		const out = await captureItem({ title: 'Someone should look at this' }, actor);
		expect(calls('createListItem')[0].args[0].assigneeId).toBeNull();
		expect(out).toMatchObject({ listStatus: 'holding', assignee: null });
	});

	it('landing, sizing and rank are accepted, not used, and named in ignored (R17)', async () => {
		const out = await captureItem({ title: 'A', landing: 'committed', position: 1, sizeClass: 'short', classOfService: 'standard', rank: 3, commitNote: 'x' }, actor);
		expect(out.ignored).toEqual(['landing', 'position', 'sizeClass', 'classOfService', 'rank', 'commitNote']);
		expect(out.listStatus).toBe('holding'); // 'committed' did not put it anywhere
		const sent = calls('createListItem')[0].args[0];
		for (const k of ['landing', 'position', 'sizeClass', 'classOfService', 'rank']) expect(sent).not.toHaveProperty(k);
		expect(ignoredArgs({ title: 'A' })).toEqual([]);
	});

	it('only a title is required; a missing one is the list service\'s refusal', async () => {
		await expect(captureItem({ description: 'no title' }, actor)).rejects.toMatchObject({ code: 'TITLE_REQUIRED' });
		expect(h.tasks.size).toBe(3);
	});

	it('an unknown assignee, parent or link target is refused before anything is created', async () => {
		await expect(captureItem({ title: 'A', assignee: 'nobody' }, actor)).rejects.toMatchObject({ code: 'ASSIGNEE_INVALID' });
		await expect(captureItem({ title: 'A', parentTaskId: 'missing' }, actor)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(captureItem({ title: 'A', blockedBy: ['missing'] }, actor)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(calls('createListItem')).toHaveLength(0);
	});

	it('final output, item type, origin and links are kept; none of them is a status write', async () => {
		const out = await captureItem(
			{ title: 'Look into drift', itemType: 'spike', spike: { question: 'Why?', timebox: { amount: 2, unit: 'days' } }, origin: 'discovered', spawnedFrom: 't-nick', dor: { deliverable: 'A written answer' }, blockedBy: ['t-hold'], parentTaskId: 't-nick' },
			actor
		);
		expect(out).toMatchObject({ itemType: 'spike', origin: 'discovered', parentTaskId: 't-nick', dor: { deliverable: 'A written answer' } });
		expect(calls('addLink')[0].args).toEqual([out.id, { taskId: 't-hold', type: 'blocked_by', note: undefined }]);
		expect(calls('setParent')[0].args).toEqual([out.id, 't-nick']);
		for (const w of h.directWrites) {
			expect(Object.keys(w.update.$set ?? {})).not.toContain('status');
			expect(Object.keys(w.update.$set ?? {})).not.toContain('listStatus');
			expect(Object.keys(w.update.$set ?? {})).not.toContain('assignee');
		}
	});

	it('a template supplies title, tags and final output', async () => {
		h.templates.set('tpl1', { _id: 'tpl1', name: 'SPU build', titleTemplate: 'Build 5 SPUs', tags: ['spu'], dor: { deliverable: '5 SPUs released' }, active: true });
		const out = await captureItem({ templateId: 'tpl1' }, actor);
		expect(calls('createListItem')[0].args[0]).toMatchObject({ title: 'Build 5 SPUs', tags: ['spu'], source: 'template', sourceRef: 'template:tpl1' });
		expect(out).toMatchObject({ template: 'SPU build', dor: { deliverable: '5 SPUs released' } });
		await expect(captureItem({ templateId: 'nope' }, actor)).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
});

describe('kanban_capture_bulk and kanban_create_subtasks', () => {
	it('bulk: each item on its own, input order kept, a bad one does not stop the rest', async () => {
		const out = await captureBulk([{ title: 'One', assignee: 'nick' }, { description: 'no title' }, { title: 'Three' }], actor);
		expect(out.summary).toEqual({ requested: 3, created: 2, rejected: 1 });
		expect(out.results.map((r) => r.success)).toEqual([true, false, true]);
		expect(out.results[0].task).toMatchObject({ listStatus: 'on_list' });
		expect(out.results[2].task).toMatchObject({ listStatus: 'holding' });
		expect(out.results[1].error).toMatch(/title/i);
	});

	it('bulk: at most 50 per call, and not empty', async () => {
		await expect(captureBulk(Array.from({ length: 51 }, (_, i) => ({ title: `t${i}` })), actor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(captureBulk([], actor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(calls('createListItem')).toHaveLength(0);
	});

	it('subtasks inherit the parent\'s owner and tags, and carry parentTaskId', async () => {
		const out = await createSubtasks('t-spike', [{ title: 'Step A' }, { title: 'Step B', assignee: 'jacob', parentTaskId: 'ignored' }], actor);
		expect(out.parentTaskId).toBe('t-spike');
		expect(calls('createListItem')[0].args[0]).toMatchObject({ title: 'Step A', assigneeId: 'u-nick', tags: ['r&d'] });
		expect(calls('createListItem')[1].args[0]).toMatchObject({ title: 'Step B', assigneeId: 'u-jacob' });
		expect(calls('setParent').map((c) => c.args[1])).toEqual(['t-spike', 't-spike']);
		expect(out.subtasks.map((s) => s.listStatus)).toEqual(['on_list', 'on_list']);
	});

	it('subtasks of an ownerless parent go to holding; an untitled subtask stops the call before any write', async () => {
		const out = await createSubtasks('TASK-1', [{ title: 'Child' }], actor);
		expect(out.subtasks[0].listStatus).toBe('holding');
		h.calls.length = 0;
		await expect(createSubtasks('t-hold', [{ title: 'ok' }, { title: ' ' }], actor)).rejects.toMatchObject({ code: 'TITLE_REQUIRED' });
		expect(calls('createListItem')).toHaveLength(0);
	});
});

describe('kanban_update_task → assignItem, setItemStatus, updateItem', () => {
	it("status 'wip' makes the item doing (acceptance test)", async () => {
		const out = await updateTask('t-nick', { status: 'wip' }, actor);
		expect(calls('setItemStatus')[0].args.slice(0, 3)).toEqual(['t-nick', 'doing', actor]);
		expect(out).toMatchObject({ listStatus: 'doing', status: 'wip', changedFields: ['status'] });
	});

	it('list statuses are taken as they are; reason and waitingOn travel with the move', async () => {
		const out = await updateTask('TASK-2', { status: 'waiting', reason: 'vendor', waitingOn: 'Xometry quote', waitingUntil: '2027-01-05' }, actor);
		expect(calls('setItemStatus')[0].args).toEqual(['t-nick', 'waiting', actor, { reason: 'vendor', waitingOn: 'Xometry quote' }]);
		expect(out.listStatus).toBe('waiting');
		expect(out.ignored).toEqual(['waitingUntil']);
	});

	it('owner first, then status, then fields', async () => {
		await updateTask('t-hold', { assignee: 'nick', status: 'ready', title: 'Renamed', tags: ['a'] }, actor);
		expect(h.calls.map((c) => c.fn).filter((f) => ['assignItem', 'setItemStatus', 'updateItem'].includes(f))).toEqual(['assignItem', 'setItemStatus', 'updateItem']);
		expect(calls('assignItem')[0].args.slice(0, 2)).toEqual(['t-hold', 'u-nick']);
		// 'ready' on an item that now has an owner is on_list, not holding
		expect(calls('setItemStatus')[0].args[1]).toBe('on_list');
		expect(calls('updateItem')[0].args[1]).toEqual({ title: 'Renamed', tags: ['a'] });
	});

	it("legacy 'ready' on an item with no owner is holding; assignee null sends an item to holding", async () => {
		expect((await updateTask('t-hold', { status: 'ready' }, actor)).listStatus).toBe('holding');
		const out = await updateTask('t-nick', { assignee: null }, actor);
		expect(calls('assignItem').at(-1)!.args.slice(0, 2)).toEqual(['t-nick', null]);
		expect(out).toMatchObject({ listStatus: 'holding', assignee: null });
	});

	it('five items can be doing for one person: nothing is refused', async () => {
		for (let i = 0; i < 5; i++) h.tasks.set(`w${i}`, { _id: `w${i}`, title: `w${i}`, status: 'ready', listStatus: 'on_list', assignee: { _id: 'u-nick', username: 'nick' } });
		for (let i = 0; i < 5; i++) expect((await updateTask(`w${i}`, { status: 'doing' }, actor)).listStatus).toBe('doing');
	});

	it('an unknown status is a 400-class error naming the six list statuses', async () => {
		await expect(updateTask('t-nick', { status: 'tier2' }, actor)).rejects.toMatchObject({ code: 'INVALID_STATUS', message: expect.stringContaining('holding, on_list, doing, waiting, done, dropped') });
		expect(calls('setItemStatus')).toHaveLength(0);
	});

	it('sizing arguments are ignored; appendContext appends; the tool never writes status, owner or order itself', async () => {
		h.tasks.get('t-nick').description = 'First.';
		const out = await updateTask('t-nick', { sizeClass: 'long', estimateDays: 3, effortDays: 1, appendContext: 'Second.', dor: { deliverable: 'Done thing' }, sourceRef: 'pr:12' }, actor);
		expect(out.ignored).toEqual(['sizeClass', 'estimateDays', 'effortDays']);
		expect(calls('updateItem')[0].args[1]).toEqual({ description: 'First.\n\n---\nSecond.' });
		expect(h.tasks.get('t-nick')).toMatchObject({ sourceRef: 'pr:12', dor: { deliverable: 'Done thing' } });
		expect(h.tasks.get('t-nick').sizeClass).toBeUndefined();
		for (const w of h.directWrites) {
			for (const k of Object.keys(w.update.$set ?? {})) expect(['status', 'listStatus', 'assignee', 'personRank', 'rank', 'sizeClass']).not.toContain(k);
		}
	});

	it('an unknown task is NOT_FOUND', async () => {
		await expect(updateTask('missing', { title: 'x' }, actor)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
	});
});

describe('kanban_disposition, kanban_close_spike, kanban_reorder_queue', () => {
	it('decline → dropped with the reason; icebox and thaw → holding', async () => {
		expect((await disposeTask('t-nick', 'decline', actor, 'duplicate')).listStatus).toBe('dropped');
		expect(calls('setItemStatus')[0].args).toEqual(['t-nick', 'dropped', actor, { reason: 'duplicate' }]);
		expect((await disposeTask('t-nick', 'thaw', actor)).listStatus).toBe('holding');
		expect((await disposeTask('t-spike', 'icebox', actor)).listStatus).toBe('holding');
		expect(h.tasks.get('t-spike').assignee).toBeUndefined();
		await expect(disposeTask('t-nick', 'promote', actor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
	});

	it('closing a spike stores the outcome, sets done, and files what was learned in holding', async () => {
		const out = await closeSpikeItem('t-spike', 'Still unknown', actor, [{ title: 'Try Y' }, { title: '  ' }]);
		expect(h.tasks.get('t-spike').spike.outcome).toBe('Still unknown');
		expect(calls('setItemStatus')[0].args.slice(0, 2)).toEqual(['t-spike', 'done']);
		expect(out).toMatchObject({ listStatus: 'done', outcome: 'Still unknown' });
		expect(out.spawnedOptions).toHaveLength(1);
		expect(out.spawnedOptions[0]).toMatchObject({ title: 'Try Y', listStatus: 'holding' });
		const made = h.tasks.get(out.spawnedOptions[0].taskId);
		expect(made).toMatchObject({ origin: 'discovered', spawnedFrom: 't-spike', tags: ['r&d'] });
	});

	it('a spike needs an outcome, and only a spike can be closed this way', async () => {
		await expect(closeSpikeItem('t-spike', '  ', actor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(closeSpikeItem('t-nick', 'x', actor)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(calls('setItemStatus')).toHaveLength(0);
	});

	it("re-orders one person's list through reorderList", async () => {
		const out = await reorderPersonList({ username: 'NICK', orderedTaskIds: ['t-spike', 't-nick'] }, actor);
		expect(calls('reorderList')[0].args).toEqual(['u-nick', ['t-spike', 't-nick'], actor]);
		expect(out).toMatchObject({ username: 'nick', userId: 'u-nick' });
	});

	it('the old scope argument is answered with the PRD\'s message, and nothing is re-ordered', async () => {
		for (const body of [{ scope: 'ready', orderedTaskIds: ['a'] }, { scope: 'tier1', orderedTaskIds: ['a'] }, { orderedTaskIds: ['a'] }]) {
			await expect(reorderPersonList(body, actor)).rejects.toMatchObject({ code: 'INVALID_INPUT', message: REORDER_SCOPE_GONE });
		}
		expect(REORDER_SCOPE_GONE).toBe("The ready queue no longer exists. Pass a username to re-order that person's list.");
		expect(calls('reorderList')).toHaveLength(0);
	});
});

describe('kanban_my_tasks and kanban_board_snapshot', () => {
	it("my tasks: the person's list through loadPersonList, as list items", async () => {
		const out = await personList('nick');
		expect(calls('loadPersonList')[0].args).toEqual(['u-nick', { includeDoneToday: true }]);
		expect(out.listOwner).toEqual({ _id: 'u-nick', username: 'nick' });
		expect(out.list.map((i) => i.listStatus).sort()).toEqual(['doing', 'on_list']);
		expect(out.holdingCount).toBe(1);
		expect((await personList(null)).list).toEqual([]);
	});

	it('snapshot: per person open items by list status, plus holding, plus the old columns', async () => {
		const snap = await teamSnapshot();
		const nickRow = snap.people.find((p) => p.user.username === 'nick')!;
		expect(nickRow.items.doing.map((i) => i.id)).toEqual(['t-spike']);
		expect(nickRow.items.on_list.map((i) => i.id)).toEqual(['t-nick']);
		expect(nickRow.items.waiting).toEqual([]);
		expect(snap.holding).toMatchObject({ count: 1 });
		expect(snap.holding.items[0]).toMatchObject({ id: 't-hold', listStatus: 'holding', assignee: null });
		expect(snap.summary.byListStatus).toEqual({ holding: 1, on_list: 1, doing: 1, waiting: 0, done: 0, dropped: 0 });
		// old column keys, for one release
		expect(snap.columns.map((c) => c.status)).toContain('captured');
		expect(snap.columns.find((c) => c.status === 'wip')!.tasks[0]).toMatchObject({ id: 't-spike', listStatus: 'doing' });
	});

	it('snapshot: tag narrows, and an unknown status name is refused', async () => {
		const snap = await teamSnapshot({ tag: 'OPTICS' });
		expect(snap.holding.items.map((i) => i.id)).toEqual(['t-hold']);
		expect(snap.people.every((p) => p.items.doing.length + p.items.on_list.length === 0)).toBe(true);
		await expect(teamSnapshot({ statuses: ['tier2'] })).rejects.toMatchObject({ code: 'INVALID_STATUS' });
	});

	it('legacy columns resolve links both ways and mark a blocker open by its list status', () => {
		const out = legacyColumns([
			{ _id: 'a', title: 'A', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u' }, links: [{ _id: 'l1', taskId: 'b', type: 'blocked_by' }] },
			{ _id: 'b', title: 'B', status: 'declined', links: [] }
		]);
		const a = out.columns.find((c) => c.status === 'ready')!.tasks[0];
		expect(a.blockedBy).toEqual([expect.objectContaining({ taskId: 'b', listStatus: 'dropped', open: false })]);
		const b = out.columns.find((c) => c.status === 'declined')!.tasks[0];
		expect(b.blocks).toEqual([expect.objectContaining({ taskId: 'a' })]);
		expect(out.byListStatus).toMatchObject({ on_list: 1, dropped: 1 });
	});
});

describe('actors', () => {
	it('a named active user is the list actor; anyone else is a labelled system actor that cannot take items', async () => {
		expect(await resolveListActor('Jacob')).toEqual({ _id: 'u-jacob', username: 'jacob' });
		expect(await resolveListActor(undefined)).toEqual({ _id: 'system', username: 'agent' });
		expect(await resolveListActor('system:supply')).toEqual({ _id: 'system', username: 'system:supply' });
		await expect(updateTask('t-hold', { status: 'doing' }, { _id: 'system', username: 'agent' })).rejects.toMatchObject({ code: 'ASSIGNEE_REQUIRED' });
	});
});

describe('agent routes (what the MCP tools call)', () => {
	it('POST tasks: 201 with the list status; no key → 401', async () => {
		const r = await call(tasksRoute.POST, { url: '/api/agent/operations/kanban/tasks', body: { title: 'From Claude', assignee: 'nick', actor: 'jacob', landing: 'committed' } });
		expect(r.status).toBe(201);
		expect(r.body).toMatchObject({ success: true, data: { listStatus: 'on_list', assignee: { username: 'nick' }, ignored: ['landing'] } });
		expect(calls('createListItem')[0].args[1]).toEqual({ _id: 'u-jacob', username: 'jacob' });
		expect((await call(tasksRoute.POST, { url: '/api/agent/operations/kanban/tasks', body: { title: 'x' }, key: false })).status).toBe(401);
	});

	it('POST tasks without a title: 400 with the list message, nothing created', async () => {
		const r = await call(tasksRoute.POST, { url: '/api/agent/operations/kanban/tasks', body: { actor: 'jacob' } });
		expect(r.status).toBe(400);
		expect(r.body).toMatchObject({ success: false, code: 'TITLE_REQUIRED' });
	});

	it("PATCH tasks/[id] { status: 'wip' } → doing; unknown id → 404", async () => {
		const r = await call(taskRoute.PATCH, { url: '/api/agent/operations/kanban/tasks/t-nick', method: 'PATCH', params: { id: 't-nick' }, body: { status: 'wip', actor: 'jacob' } });
		expect(r.status).toBe(200);
		expect(r.body.data).toMatchObject({ id: 't-nick', listStatus: 'doing' });
		const missing = await call(taskRoute.PATCH, { url: '/api/agent/operations/kanban/tasks/nope', method: 'PATCH', params: { id: 'nope' }, body: { status: 'wip' } });
		expect(missing.status).toBe(404);
	});

	it('POST reorder with the old scope → 400 and the message', async () => {
		const r = await call(reorderRoute.POST, { url: '/api/agent/operations/kanban/reorder', body: { scope: 'ready', orderedTaskIds: ['t-nick'], actor: 'jacob' } });
		expect(r.status).toBe(400);
		expect(r.body.error).toBe(REORDER_SCOPE_GONE);
		const ok = await call(reorderRoute.POST, { url: '/api/agent/operations/kanban/reorder', body: { username: 'nick', orderedTaskIds: ['t-nick'], actor: 'jacob' } });
		expect(ok.status).toBe(200);
		expect(calls('reorderList')).toHaveLength(1);
	});

	it('standing targets stay human-only at the route: a key gets 403 HUMAN_ONLY', async () => {
		const r = await call(standingRoute.POST, { url: '/api/agent/operations/kanban/standing', body: { name: 'x', actor: 'jacob' } });
		expect(r.status).toBe(403);
		expect(r.body).toMatchObject({ code: 'HUMAN_ONLY', actionId: 'kanban_set_standing_target' });
		expect(h.audit.filter((a) => a.action === 'MACHINE_REFUSED')).toHaveLength(1);
	});

	it('templates are read-only: there is no write handler', () => {
		expect(typeof templatesRoute.GET).toBe('function');
		expect((templatesRoute as any).POST).toBeUndefined();
	});

	it('archive cron (R22): done and dropped, by list status or untouched legacy status, 24 h old', async () => {
		const r = await call(archiveCron.GET, { url: '/api/cron/archive-done-tasks', method: 'GET' });
		expect(r.status).toBe(200);
		const w = h.directWrites.find((x) => x.id === '*')!.update;
		expect(w.filter.$or).toEqual([
			{ listStatus: { $in: ['done', 'dropped'] } },
			{ listStatus: { $exists: false }, status: { $in: ['done', 'declined'] } }
		]);
		expect(w.filter.archived).toBe(false);
		expect(Date.now() - new Date(w.filter.statusChangedAt.$lte).getTime()).toBeGreaterThanOrEqual(24 * 3600 * 1000 - 5);
		expect(w.$set.archived).toBe(true);
	});
});
