/**
 * runNightly, applyAccepted and skipDay with the database, the list service and
 * the model replaced (hub PRD 18 R12, R14, R16, R20, R21): the draft is written
 * whether the model answers, fails or is not configured; a reviewed day is
 * never rewritten; a second Apply does nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
	doc: null as any, // the day's stored synthesis
	memos: [] as any[],
	audits: [] as any[],
	auditRows: [] as any[],
	queried: [] as string[],
	tasks: {} as Record<string, any>,
	listCalls: [] as any[],
	write: null as any,
	failOn: null as string | null,
	notified: [] as any[],
	told: [] as any[]
}));

vi.mock('$lib/server/db', () => {
	const chain = (rows: any) => {
		const q: any = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(rows) };
		return q;
	};
	const applySet = (doc: any, $set: Record<string, any>, arrayFilters?: any[]) => {
		for (const [k, v] of Object.entries($set)) {
			const m = /^proposals\.\$\[p\]\.(\w+)$/.exec(k);
			if (m) {
				const p = doc.proposals.find((x: any) => x.id === arrayFilters?.[0]?.['p.id']);
				if (p) p[m[1]] = v;
			} else doc[k] = v;
		}
	};
	const matches = (f: any) => {
		const d = state.doc;
		if (!d) return false;
		if (f._id && f._id !== d._id) return false;
		if (f.day && f.day !== d.day) return false;
		if (typeof f.status === 'string' && f.status !== d.status) return false;
		if (f.status?.$ne && f.status.$ne === d.status) return false;
		if (f.applyingAt === null && d.applyingAt) return false;
		if (f.$or && d.applyingAt && !(d.applyingAt < f.$or[1].applyingAt.$lt)) return false;
		return true;
	};
	return {
		connectDB: async () => {},
		mongoose: { connection: { db: { listCollections: () => ({ toArray: async () => [] }) } } },
		generateId: () => 'new-id',
		AuditLog: {
			create: async (d: any) => void state.auditRows.push(d),
			find: () => (state.queried.push('audit_log'), chain(state.audits))
		},
		User: { find: () => (state.queried.push('users'), chain([{ _id: 'u1', username: 'jacob' }, { _id: 'u2', username: 'alejandro' }, { _id: 'svc', username: 'voicenotes' }])) },
		VoiceMemo: { find: () => (state.queried.push('voice_memos'), chain(state.memos)) },
		AgentSession: { find: () => (state.queried.push('agent_sessions'), chain([])) },
		PlanningDocument: { find: () => (state.queried.push('planning_documents'), chain([])) },
		KanbanTask: {
			find: () => (state.queried.push('kanban_tasks'), chain([])),
			findOne: () => chain(null),
			findById: (id: string) => chain(state.tasks[id] ?? null)
		},
		DailySynthesis: {
			findOne: (f: any) => chain(matches(f) ? state.doc : null),
			findById: (id: string) => chain(state.doc?._id === id ? state.doc : null),
			findOneAndUpdate: (f: any, u: any, opts: any) => {
				if (!matches(f)) {
					if (!opts?.upsert || state.doc) return chain(null);
					state.doc = { ...u.$setOnInsert };
				}
				applySet(state.doc, u.$set ?? {}, opts?.arrayFilters);
				return chain(state.doc);
			},
			updateOne: async (_f: any, u: any, opts: any) => void applySet(state.doc, u.$set ?? {}, opts?.arrayFilters)
		}
	};
});
vi.mock('$lib/server/list/service', () => {
	const rec = (fn: string) => async (...args: any[]) => {
		state.listCalls.push([fn, ...args]);
		if (state.failOn === fn) throw Object.assign(new Error('That item is archived.'), { name: 'ListError' });
		if (fn === 'createListItem') return { id: `made-${state.listCalls.length}` };
		if (fn === 'finishWithFollowUp') return { done: {}, next: { id: 'next-1' } };
		return {};
	};
	return {
		SYSTEM_ACTOR: { _id: 'system', username: 'system' },
		loadHolding: async () => [{ id: 't3', trackingNumber: 'TASK-3', title: 'Buy small Wi-Fi scanner', listStatus: 'holding' }],
		loadPersonList: async (uid: string) => (uid === 'u1' ? [{ id: 't1', trackingNumber: 'TASK-1', title: 'Cut aluminum shim on the Cricut', listStatus: 'doing' }] : []),
		createListItem: rec('createListItem'),
		setItemStatus: rec('setItemStatus'),
		finishWithFollowUp: rec('finishWithFollowUp'),
		assignItem: rec('assignItem'),
		reorderList: rec('reorderList'),
		updateItem: rec('updateItem'),
		addManagerNote: rec('addManagerNote')
	};
});
// Hub PRD 30 R14: the review item goes to a reviewer (hub_settings.reviewers).
vi.mock('./reviewers', () => ({ reviewerPeople: async () => [{ _id: 'u1', username: 'jacob' }] }));
vi.mock('./review-notes', () => ({ attachReviewNotes: async () => null }));
// Hub PRD 25: no goals here (service-goals.test.ts has them). PRD 19: the phone notification is counted, not sent.
vi.mock('./goals-adapter', () => ({
	nightGoals: async () => ({ goals: [], nowPlan: null, caps: { now: 6, activeGoals: 3, laterFlagDays: 60 }, error: null }),
	openGoals: async () => [],
	caps: async () => ({ now: 6, activeGoals: 3, laterFlagDays: 60 }),
	sizeAccuracy: async () => ({ ratio: null, count: 0 })
}));
vi.mock('$lib/server/push/notify', () => ({ notifyReviewReady: async (item: any) => void state.notified.push(item), notifyNewTasks: async (userId: string, items: any[]) => void state.told.push({ userId, count: items.length }) }));
vi.mock('./llm', async (orig) => ({ ...(await orig<typeof import('./llm')>()), writeSynthesis: (...a: any[]) => state.write(...a) }));

import { applyAccepted, decideProposal, loadDay, runNightly, skipDay, SynthesisError } from './service';

const DAY = '2026-12-29';
const jacob = { _id: 'u1', username: 'jacob' };
const KEY = process.env.ANTHROPIC_API_KEY;
const eod = (id: string, who: string) => ({ _id: id, kind: 'eod', speaker: { username: who }, transcript: `${who} finished the shim.`, recordedAt: new Date(`${DAY}T23:00:00Z`) });
const proposal = (id: string, type: string, more: Record<string, unknown> = {}) => ({ id, type, taskId: null, username: null, payload: {}, reason: 'Said so.', sources: ['n1'], decision: 'pending', ...more });
const written = () => ({
	summary: { headline: 'The shim is cut.', byPerson: [], decisions: [], risks: [] },
	proposals: [proposal('p1', 'mark_done', { taskId: 't1' }), proposal('p2', 'add_task', { username: 'alejandro', payload: { title: 'Find second waste supplier' } }), proposal('p3', 'move_to_holding', { taskId: 't1' })],
	dropped: 2,
	model: 'test-model',
	tokens: { input: 900, output: 90 }
});
const reviewItems = () => state.listCalls.filter((c) => c[0] === 'createListItem' && c[1].source === 'system:morning-review');

beforeEach(() => {
	Object.assign(state, { doc: null, memos: [eod('e1', 'jacob'), eod('e2', 'alejandro')], audits: [], auditRows: [], queried: [], tasks: {}, listCalls: [], write: vi.fn(async () => written()), failOn: null, notified: [], told: [] });
	process.env.ANTHROPIC_API_KEY = 'test-key';
});
afterEach(() => {
	if (KEY === undefined) delete process.env.ANTHROPIC_API_KEY;
	else process.env.ANTHROPIC_API_KEY = KEY;
});

describe('loadDay', () => {
	it('reads only the collections the PRD names (R7), and never the service account', async () => {
		const raw = await loadDay(DAY);
		expect([...new Set(state.queried)].sort()).toEqual(['agent_sessions', 'audit_log', 'kanban_tasks', 'users', 'voice_memos']); // kanban_tasks: the day a loose task was made (PRD 25 R3)
		expect(raw.people.map((p) => p.username)).toEqual(['jacob', 'alejandro']);
		expect(raw.sessionNotes).toEqual([]); // the collection does not exist yet
	});
});

describe('runNightly', () => {
	it('writes a draft with the model’s proposals and puts one review item on the reviewer’s list', async () => {
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		expect(r).toMatchObject({ outcome: 'draft', day: DAY, mode: 'ai', proposals: 3, dropped: 2, llmError: null });
		expect(state.doc).toMatchObject({ day: DAY, status: 'draft', mode: 'ai', promptVersion: 'nightly-v2', model: 'test-model', tokens: { input: 900, output: 90 }, costUsd: null, dropped: 2, trigger: 'cron' });
		expect(state.doc.sourceLines.map((s: any) => s.id)).toEqual(['n1']); // only the lines the answer cites
		expect(reviewItems()).toHaveLength(1);
		expect(reviewItems()[0][1]).toMatchObject({ title: `Review the morning draft for ${DAY}`, assigneeId: 'u1', sourceRef: `synthesis:${state.doc._id}` });
		expect(state.doc.reviewTaskId).toBe('made-1');
		// Nothing else on any list changed.
		expect(state.listCalls).toHaveLength(1);
		expect(state.auditRows.at(-1)).toMatchObject({ tableName: 'daily_syntheses', action: 'INSERT', changedBy: 'cron' });
	});

	it('with no key: the plain summary, no proposals, no model call (R12)', async () => {
		delete process.env.ANTHROPIC_API_KEY;
		state.audits = [{ recordId: 't9', changedBy: 'jacob', changedAt: new Date(`${DAY}T20:00:00Z`), newData: { event: 'list.status', to: 'done', via: 'list' } }];
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		expect(state.write).not.toHaveBeenCalled();
		expect(r).toMatchObject({ outcome: 'draft', mode: 'fallback', proposals: 0 });
		expect(state.doc).toMatchObject({ status: 'draft', mode: 'fallback', promptVersion: null, model: null, proposals: [] });
		expect(state.doc.llmError).toMatch(/No model key/);
		expect(state.doc.summary.headline).toBe('2 end-of-day notes, 1 task marked done, 1 list change. No summary was written.');
		expect(state.doc.summary.byPerson.find((p: any) => p.username === 'jacob')).toMatchObject({ did: ['1 task marked done'], reported: true });
		expect(reviewItems()).toHaveLength(1);
	});

	it('when the call fails: the plain summary, with the reason kept', async () => {
		state.write = vi.fn(async () => {
			throw new Error('overloaded');
		});
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		expect(r).toMatchObject({ outcome: 'draft', mode: 'fallback', llmError: 'overloaded' });
		expect(state.doc.proposals).toEqual([]);
	});

	it('a quiet day is skipped: no model call, no review item (D7)', async () => {
		state.memos = [];
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		expect(r).toMatchObject({ outcome: 'skipped', reason: 'quiet' });
		expect(state.doc.status).toBe('skipped');
		expect(state.write).not.toHaveBeenCalled();
		expect(state.listCalls).toEqual([]);
	});

	it('running again replaces a draft and makes no second review item (R14, R16)', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		const id = state.doc._id;
		state.doc.proposals[0].decision = 'accepted';
		state.tasks['made-1'] = { _id: 'made-1', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u1' } };
		state.write = vi.fn(async () => ({ ...written(), proposals: [proposal('p1', 'mark_done', { taskId: 't1' })] }));
		const r = await runNightly({ day: DAY, trigger: 'manual', actor: jacob });
		expect(r).toMatchObject({ outcome: 'draft', id, proposals: 1 });
		expect(state.doc.proposals).toHaveLength(1);
		expect(state.doc.proposals[0].decision).toBe('pending');
		expect(reviewItems()).toHaveLength(1);
		expect(state.doc.reviewTaskId).toBe('made-1');
		// PRD 19 R15 `review_ready`: the reviewer is told once, when the item is made, not again on the re-run.
		expect(state.notified).toHaveLength(1);
		expect(state.notified[0]).toMatchObject({ id: 'made-1' });
	});

	it('never touches a reviewed day (R14)', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		state.doc.status = 'reviewed';
		const before = JSON.stringify(state.doc);
		state.write = vi.fn();
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		expect(r).toMatchObject({ outcome: 'kept', reason: 'reviewed' });
		expect(state.write).not.toHaveBeenCalled();
		expect(JSON.stringify(state.doc)).toBe(before);
	});

	it('refuses a day that is not a date', async () => {
		await expect(runNightly({ day: 'tomorrow', trigger: 'manual' })).rejects.toBeInstanceOf(SynthesisError);
	});
});

describe('morning review', () => {
	beforeEach(async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		state.tasks['made-1'] = { _id: 'made-1', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u1' } };
		state.listCalls = [];
	});

	it('deciding and editing change the draft only', async () => {
		const s = await decideProposal(state.doc._id, 'p2', { decision: 'accepted', editedPayload: { title: 'Find second medical waste supplier', username: 'jacob', order: ['x'] } }, jacob);
		expect(s.proposals[1]).toMatchObject({ decision: 'accepted', editedPayload: { title: 'Find second medical waste supplier', username: 'jacob' } });
		expect(state.listCalls).toEqual([]);
		await expect(decideProposal(state.doc._id, 'p2', { decision: 'maybe' }, jacob)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(decideProposal(state.doc._id, 'p2', { editedPayload: { username: 'nicholas' } }, jacob)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(decideProposal(state.doc._id, 'p9', { decision: 'accepted' }, jacob)).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});

	it('Apply Accepted applies exactly the accepted proposals as the reviewer, marks the day reviewed and closes the review item', async () => {
		await decideProposal(state.doc._id, 'p1', { decision: 'accepted' }, jacob);
		await decideProposal(state.doc._id, 'p2', { decision: 'accepted' }, jacob);
		await decideProposal(state.doc._id, 'p3', { decision: 'rejected' }, jacob);
		const r = await applyAccepted(state.doc._id, jacob);
		expect(r).toMatchObject({ applied: 2, failed: 0, alreadyReviewed: false });
		expect(state.listCalls.map((c) => c[0])).toEqual(['setItemStatus', 'createListItem', 'setItemStatus']);
		expect(state.listCalls[0]).toEqual(['setItemStatus', 't1', 'done', jacob, { reason: `Morning review ${DAY}: Said so.` }]);
		expect(state.listCalls[1][1]).toMatchObject({ title: 'Find second waste supplier', assigneeId: 'u2', source: 'synthesis', sourceRef: `synthesis:${state.doc._id}:p2` });
		expect(state.listCalls[1][2]).toEqual(jacob);
		expect(state.listCalls[2]).toEqual(['setItemStatus', 'made-1', 'done', jacob, { reason: 'Morning draft reviewed' }]); // the review item
		expect(state.doc).toMatchObject({ status: 'reviewed', reviewedBy: 'jacob', applyingAt: null });
		expect(state.doc.proposals.map((p: any) => !!p.appliedAt)).toEqual([true, true, false]);
	});

	it('a second Apply does nothing', async () => {
		await decideProposal(state.doc._id, 'p1', { decision: 'accepted' }, jacob);
		await applyAccepted(state.doc._id, jacob);
		state.listCalls = [];
		const again = await applyAccepted(state.doc._id, jacob);
		expect(again).toMatchObject({ applied: 0, failed: 0, alreadyReviewed: true });
		expect(state.listCalls).toEqual([]);
		await expect(decideProposal(state.doc._id, 'p2', { decision: 'accepted' }, jacob)).rejects.toMatchObject({ code: 'REVIEWED' });
		await expect(skipDay(state.doc._id, jacob)).rejects.toMatchObject({ code: 'REVIEWED' });
	});

	it('a proposal that cannot be applied records why; the rest still apply', async () => {
		await decideProposal(state.doc._id, 'p1', { decision: 'accepted' }, jacob);
		await decideProposal(state.doc._id, 'p2', { decision: 'accepted' }, jacob);
		state.failOn = 'createListItem';
		const r = await applyAccepted(state.doc._id, jacob);
		expect(r).toMatchObject({ applied: 1, failed: 1 });
		expect(state.doc.proposals[1].applyError).toBe('That item is archived.');
		expect(state.doc.proposals[1].appliedAt).toBeFalsy();
		expect(state.doc.status).toBe('reviewed');
	});

	it('a draft being applied by someone else is not applied twice', async () => {
		state.doc.applyingAt = new Date();
		await expect(applyAccepted(state.doc._id, jacob)).rejects.toMatchObject({ code: 'BUSY' });
		expect(state.listCalls).toEqual([]);
	});

	it('Skip This Day marks it reviewed with nothing applied and closes the review item (R21)', async () => {
		await decideProposal(state.doc._id, 'p1', { decision: 'accepted' }, jacob);
		const s = await skipDay(state.doc._id, jacob);
		expect(s).toMatchObject({ status: 'reviewed', reviewedBy: 'jacob' });
		expect(state.listCalls).toEqual([['setItemStatus', 'made-1', 'done', jacob, { reason: 'Morning draft skipped' }]]);
		expect(state.doc.proposals.every((p: any) => !p.appliedAt)).toBe(true);
	});
});
