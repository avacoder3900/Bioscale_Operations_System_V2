/**
 * The goal-aware night (hub PRD 25) with the database, the list service, the goals service and the
 * model replaced: the draft with no model is the Now plan (R8); Accept All Pulls (R12); what
 * applying each new type calls, in order (R7), with the reviewer as the actor (R9).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
	doc: null as any,
	tasks: {} as Record<string, any>,
	made: [] as any[], // tasks a split already made (found by sourceRef)
	calls: [] as any[],
	goalTasks: [] as any[],
	night: null as any,
	write: null as any,
	notified: [] as any[],
	told: [] as any[],
	n: 0
}));

vi.mock('$lib/server/db', () => {
	const chain = (rows: any) => {
		const q: any = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(rows) };
		return q;
	};
	const hit = (p: any, filter: any) => (filter?.['p.id']?.$in ? filter['p.id'].$in.includes(p.id) : p.id === filter?.['p.id']);
	const applySet = (doc: any, $set: Record<string, any>, arrayFilters?: any[]) => {
		for (const [k, v] of Object.entries($set)) {
			const m = /^proposals\.\$\[p\]\.(\w+)$/.exec(k);
			if (m) for (const p of doc.proposals) if (hit(p, arrayFilters?.[0])) p[m[1]] = v;
			if (!m) doc[k] = v;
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
		return true;
	};
	return {
		connectDB: async () => {},
		mongoose: { connection: { db: { listCollections: () => ({ toArray: async () => [] }) } } },
		generateId: () => 'syn1',
		AuditLog: { create: async () => {}, find: () => chain([]) },
		User: { find: () => chain([{ _id: 'u1', username: 'jacob' }, { _id: 'u2', username: 'alejandro' }, { _id: 'u3', username: 'andres' }]) },
		VoiceMemo: { find: () => chain([{ _id: 'e1', kind: 'eod', speaker: { username: 'alejandro' }, transcript: 'Heater is mounted.', recordedAt: new Date('2026-12-29T23:00:00Z') }]) },
		AgentSession: { find: () => chain([]) },
		PlanningDocument: { find: () => chain([]) },
		KanbanTask: {
			find: (f: any) => chain(f?.sourceRef ? state.made : f?._id?.$in ? f._id.$in.map((id: string) => state.tasks[id]).filter(Boolean) : []),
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
		state.calls.push([fn, ...args]);
		if (fn === 'createListItem') {
			const n = ++state.n;
			return { id: `made-${n}`, trackingNumber: `TASK-${100 + n}`, title: args[0].title };
		}
		return {};
	};
	return {
		SYSTEM_ACTOR: { _id: 'system', username: 'system' },
		loadHolding: async () => state.night?.holding ?? [],
		loadPersonList: async (uid: string) => state.night?.lists?.find((l: any) => l.userId === uid)?.items ?? [],
		createListItem: rec('createListItem'),
		setItemStatus: rec('setItemStatus'),
		finishWithFollowUp: rec('finishWithFollowUp'),
		assignItem: rec('assignItem'),
		reorderList: rec('reorderList'),
		updateItem: rec('updateItem'),
		addManagerNote: rec('addManagerNote')
	};
});
vi.mock('./goals-adapter', () => {
	const rec = (fn: string) => async (...args: any[]) => void state.calls.push([fn, ...args]);
	return {
		nightGoals: async (planDay: string) => ({ goals: state.night.goals, nowPlan: { ...state.night.nowPlan, day: planDay }, caps: state.night.caps, error: null }),
		openGoals: async () => state.night.goals.map((g: any) => g.goal),
		goalWithTasks: async (id: string) => ({ goal: { id }, tasks: state.goalTasks }),
		caps: async () => state.night.caps,
		attachTasks: rec('attachTasks'),
		setPlannedFor: rec('setPlannedFor'),
		reorderGoalTasks: rec('reorderGoalTasks'),
		sizeAccuracy: async (userId?: string | null) => (userId === 'u2' ? { ratio: 2.1, count: 9 } : userId ? { ratio: null, count: 0 } : { ratio: 1.8, count: 14 })
	};
});
// Hub PRD 30 R14: the review item goes to a reviewer (hub_settings.reviewers).
vi.mock('./reviewers', () => ({ reviewerPeople: async () => [{ _id: 'u1', username: 'jacob' }] }));
vi.mock('./review-notes', () => ({ attachReviewNotes: async () => null }));
vi.mock('$lib/server/push/notify', () => ({ notifyReviewReady: async (item: any) => void state.notified.push(item), notifyNewTasks: async (userId: string, items: any[]) => void state.told.push({ userId, count: items.length }) }));
vi.mock('./llm', async (orig) => ({ ...(await orig<typeof import('./llm')>()), writeSynthesis: (...a: any[]) => state.write(...a) }));

import { acceptPlanPulls, applyAccepted, dayAfter, decideProposal, getMorning, HELD_BACK, reviewContext, runNightly } from './service';
import { checkSynthesis } from './check';
import { goalDay } from './goals-fixture';

const DAY = '2026-12-29';
const jacob = { _id: 'u1', username: 'jacob' };
const KEY = process.env.ANTHROPIC_API_KEY;
const blank = { taskId: '', username: '', title: '', description: '', doneWhen: '', waitingOn: '', order: [], missing: '', reason: 'The notes say so.', sources: [], goalId: '', days: 0, parts: [], otherTaskId: '', outcome: '', output: '', taskIds: [] };
/** The mocked model: its answer goes through the real checkSynthesis. */
const model = (proposals: any[]) =>
	vi.fn(async (_input: any, known: any) => ({ ...checkSynthesis({ headline: 'Heater is mounted.', byPerson: [], byGoal: [{ goalId: 'g1', moved: ['Heater mounted'], next: ['Wire the pump'], blocked: [] }], decisions: [], risks: [], proposals }, known), model: 'test-model', tokens: { input: 1, output: 1 } }));

beforeEach(() => {
	const day = goalDay();
	const ids: Record<string, string> = { jacob: 'u1', alejandro: 'u2', andres: 'u3' };
	Object.assign(state, {
		doc: null,
		tasks: { 'made-1': { _id: 'made-1', status: 'ready', listStatus: 'on_list', assignee: { _id: 'u1' } } },
		made: [],
		calls: [],
		goalTasks: [],
		night: { goals: day.goals, nowPlan: day.nowPlan, caps: day.caps, holding: day.holding, lists: day.lists.map((l) => ({ ...l, userId: ids[l.username] })) },
		write: null,
		notified: [],
		told: [],
		n: 0
	});
	delete process.env.ANTHROPIC_API_KEY;
});
afterEach(() => {
	if (KEY === undefined) delete process.env.ANTHROPIC_API_KEY;
	else process.env.ANTHROPIC_API_KEY = KEY;
});

describe('the draft with no model (R8)', () => {
	it('holds exactly the Now plan’s pulls and one goal_check per goal that needs one, mode fallback', async () => {
		const r = await runNightly({ day: DAY, trigger: 'cron', now: new Date('2026-12-30T05:30:00Z') });
		expect(r).toMatchObject({ outcome: 'draft', mode: 'fallback', proposals: 3 });
		expect(state.doc.promptVersion).toBeNull();
		expect(state.doc.proposals.map((p: any) => [p.id, p.type, p.taskId, p.username, p.goalId, p.payload])).toEqual([
			['p1', 'pull_to_now', 'q1', 'alejandro', 'g1', { fromPlan: true }],
			['p2', 'pull_to_now', 'q2', 'alejandro', 'g1', { fromPlan: true }],
			['p3', 'goal_check', null, null, 'g2', {}]
		]);
		expect(state.doc.summary.byGoal.map((g: any) => [g.number, g.next.length, g.blocked])).toEqual([
			['GOAL-001', 2, []],
			['GOAL-002', 0, ['No work left under this goal.']]
		]);
		// The review item is made and its owner told, once.
		expect(state.notified).toHaveLength(1);
	});

	it('the plan is asked for the day after the lab day', () => {
		expect(dayAfter('2026-12-29')).toBe('2026-12-30');
		expect(dayAfter('2026-12-31')).toBe('2027-01-01');
	});

	it('the same when the model call fails', async () => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		state.write = vi.fn(async () => {
			throw new Error('overloaded');
		});
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const r = await runNightly({ day: DAY, trigger: 'cron' });
		spy.mockRestore();
		expect(r).toMatchObject({ mode: 'fallback', proposals: 3, llmError: 'overloaded' });
	});
});

describe('the morning page’s view', () => {
	it('serialize gives byGoal, each proposal’s goal and the link of a goal-level one; the context gives goals and loads', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		const s = (await getMorning(DAY))!;
		expect(s.summary.byGoal).toHaveLength(2);
		expect(s.proposals.map((p) => [p.type, p.goalId, p.link])).toEqual([
			['pull_to_now', 'g1', null],
			['pull_to_now', 'g1', null],
			['goal_check', 'g2', '/list/goals/g2?check=1']
		]);
		const ctx = await reviewContext(s);
		expect(ctx.goals.g1).toEqual({ id: 'g1', number: 'GOAL-001', title: 'Build wax filling system', horizon: 'now', owner: 'alejandro' });
		expect(ctx.goals.g2.number).toBe('GOAL-002');
		// R11: alejandro has one item that counts (one waiting, one routine do not); the cap is 3.
		expect(ctx.loads).toEqual({ alejandro: { now: 1, cap: 3 } });
	});
});

describe('Accept All Pulls (R12)', () => {
	it('accepts every pull that came unchanged from the plan, and nothing else', async () => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		state.write = model([
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'alejandro' }, // the plan's own
			{ ...blank, type: 'pull_to_now', taskId: 'q2', username: 'andres' }, // changed by the model
			{ ...blank, type: 'pull_to_now', taskId: 'q9', username: 'alejandro' }, // added by the model
			{ ...blank, type: 'mark_done', taskId: 't5' }
		]);
		await runNightly({ day: DAY, trigger: 'cron' });
		expect(state.doc).toMatchObject({ mode: 'ai', promptVersion: 'nightly-v2' });
		const r = await acceptPlanPulls(state.doc._id, jacob);
		expect(r.accepted).toBe(1);
		expect(r.synthesis.proposals.map((p) => p.decision)).toEqual(['accepted', 'pending', 'pending', 'pending']);
		expect(state.calls.filter((c) => c[0] !== 'createListItem')).toEqual([]); // nothing on any list changed
		expect((await acceptPlanPulls(state.doc._id, jacob)).accepted).toBe(0);
	});

	it('leaves out a plan pull the reviewer edited', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		await decideProposal(state.doc._id, 'p2', { editedPayload: { username: 'jacob' } }, jacob);
		const r = await acceptPlanPulls(state.doc._id, jacob);
		expect(r.synthesis.proposals.map((p) => p.decision)).toEqual(['accepted', 'pending', 'pending']);
	});
});

describe('Apply Accepted, goal-aware types (R7, R9)', () => {
	const draft = async (proposals: any[]) => {
		process.env.ANTHROPIC_API_KEY = 'test-key';
		state.write = model(proposals);
		await runNightly({ day: DAY, trigger: 'cron' });
		state.calls = [];
		state.n = 10;
		for (const p of state.doc.proposals) p.decision = 'accepted';
	};
	// Without closing the review item. assignItem and createListItem also get the reviewer's options (hub PRD 30 R12), checked on their own below.
	const work = () => state.calls.filter((c) => !(c[0] === 'setItemStatus' && c[1] === 'made-1')).map((c) => (['assignItem', 'createListItem'].includes(c[0]) && c.at(-1)?.manager === true ? c.slice(0, -1) : c));

	it('the reviewer is not held by "waits for night", and each person is told once for the whole Apply (hub PRD 30 R12)', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		state.calls = [];
		await acceptPlanPulls(state.doc._id, jacob);
		const r = await applyAccepted(state.doc._id, jacob);
		const gives = state.calls.filter((c) => c[0] === 'assignItem');
		expect(gives.length).toBeGreaterThan(0);
		for (const c of gives) expect(c.at(-1)).toMatchObject({ manager: true, given: expect.any(Array) });
		expect(r.notified.every((n: any) => n.count > 0)).toBe(true);
		expect(state.told.length).toBe(r.notified.length);
	});

	it('the plan’s pulls put those tasks on the right lists, as the reviewer; the tasks keep their goal', async () => {
		await runNightly({ day: DAY, trigger: 'cron' });
		state.calls = [];
		await acceptPlanPulls(state.doc._id, jacob);
		const r = await applyAccepted(state.doc._id, jacob);
		expect(r).toMatchObject({ applied: 2, failed: 0 });
		expect(work()).toEqual([
			['assignItem', 'q1', 'u2', jacob],
			['assignItem', 'q2', 'u2', jacob]
		]);
		expect(state.doc.status).toBe('reviewed');
		expect(state.doc.proposals[2].appliedAt).toBeFalsy(); // the goal check was not accepted
	});

	it('an accepted hold_back leaves that pull out; goal_check and suggest_goal change nothing', async () => {
		await draft([
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'alejandro' },
			{ ...blank, type: 'pull_to_now', taskId: 'q2', username: 'alejandro' },
			{ ...blank, type: 'hold_back', taskId: 'q2', reason: 'He is out tomorrow.' },
			{ ...blank, type: 'goal_check', goalId: 'g2', outcome: 'met' },
			{ ...blank, type: 'suggest_goal', title: 'Tidy the lab storage', taskIds: ['l1', 'l2'] }
		]);
		const r = await applyAccepted(state.doc._id, jacob);
		expect(work()).toEqual([['assignItem', 'q1', 'u2', jacob]]);
		expect(r).toMatchObject({ applied: 4, failed: 1 });
		expect(state.doc.proposals[1]).toMatchObject({ applyError: HELD_BACK });
		expect(state.doc.proposals[1].appliedAt).toBeFalsy();
	});

	it('attach_to_goal, assign of a queued task, size and add_task under a goal', async () => {
		await draft([
			{ ...blank, type: 'attach_to_goal', taskId: 'l1', goalId: 'g1' },
			{ ...blank, type: 'assign', taskId: 'q3', username: 'jacob' },
			{ ...blank, type: 'size', taskId: 'q2', days: 2 },
			{ ...blank, type: 'add_task', title: 'Order pump tubing', goalId: 'g1' },
			{ ...blank, type: 'add_task', title: 'Tidy the cable drawer' }
		]);
		await applyAccepted(state.doc._id, jacob);
		expect(work()).toEqual([
			['attachTasks', 'g1', ['l1'], jacob],
			['setPlannedFor', 'q3', 'u1', jacob],
			['updateItem', 'q2', { estimateDays: 2 }, jacob],
			['createListItem', { title: 'Order pump tubing', assigneeId: null, source: 'synthesis', sourceRef: 'synthesis:syn1:p4', goalId: 'g1' }, jacob],
			['createListItem', { title: 'Tidy the cable drawer', assigneeId: null, source: 'synthesis', sourceRef: 'synthesis:syn1:p5' }, jacob]
		]);
	});

	it('split: the new tasks are made under the same goal with a follows link, take the old task’s place in the goal order, and the old task is dropped', async () => {
		await draft([{ ...blank, type: 'split', taskId: 'q2', parts: [{ title: 'Write the dosing test rig', description: '', doneWhen: 'Rig runs' }, { title: 'Write the dosing test cases', description: 'Ten doses.', doneWhen: '' }] }]);
		state.tasks.q2 = { _id: 'q2', goalId: 'g1', assignee: null, plannedFor: { _id: 'u3', username: 'andres' }, project: 'Wax', tags: ['filler'], status: 'backlog', listStatus: 'holding' };
		// The goal's tasks as the goals service has them once the two new ones exist (it puts new work last).
		state.goalTasks = [
			{ id: 'q1', goalOrder: 1, listStatus: 'holding' },
			{ id: 'q2', goalOrder: 2, listStatus: 'holding' },
			{ id: 'q3', goalOrder: 3, listStatus: 'holding' },
			{ id: 'made-11', goalOrder: 4, listStatus: 'holding' },
			{ id: 'made-12', goalOrder: 5, listStatus: 'holding' },
			{ id: 'old-done', goalOrder: 0, listStatus: 'done' }
		];
		const r = await applyAccepted(state.doc._id, jacob);
		expect(r).toMatchObject({ applied: 1, failed: 0 });
		const link = [{ taskId: 'q2', type: 'follows' }];
		const base = { assigneeId: null, project: 'Wax', tags: ['filler'], source: 'synthesis', sourceRef: 'synthesis:syn1:p1', links: link, goalId: 'g1', plannedForId: 'u3' };
		expect(work()).toEqual([
			['createListItem', { title: 'Write the dosing test rig', doneWhen: 'Rig runs', ...base }, jacob],
			['createListItem', { title: 'Write the dosing test cases', description: 'Ten doses.', ...base }, jacob],
			['reorderGoalTasks', 'g1', ['q1', 'made-11', 'made-12', 'q3'], jacob],
			['setItemStatus', 'q2', 'dropped', jacob, { reason: 'Split into TASK-111, TASK-112' }]
		]);
	});

	it('split of a task on someone’s list keeps it with that person; asking again makes no second copy', async () => {
		await draft([{ ...blank, type: 'split', taskId: 't6', parts: [{ title: 'Order the steel shims' }, { title: 'Order the brass shims' }] }]);
		state.tasks.t6 = { _id: 't6', goalId: null, assignee: { _id: 'u2', username: 'alejandro' }, status: 'ready', listStatus: 'waiting' };
		state.made = [{ _id: 'made-90', trackingNumber: 'TASK-190', title: 'Order the steel shims' }]; // an interrupted run made the first one
		await applyAccepted(state.doc._id, jacob);
		expect(work()).toEqual([
			['createListItem', { title: 'Order the brass shims', assigneeId: 'u2', source: 'synthesis', sourceRef: 'synthesis:syn1:p1', links: [{ taskId: 't6', type: 'follows' }] }, jacob],
			['setItemStatus', 't6', 'dropped', jacob, { reason: 'Split into TASK-190, TASK-111' }]
		]);
	});

	it('add_task with front goes in as the goal’s next task (R21)', async () => {
		await draft([{ ...blank, type: 'add_task', title: 'Order pump tubing', goalId: 'g1', front: true }]);
		await applyAccepted(state.doc._id, jacob);
		expect(work()).toEqual([['createListItem', { title: 'Order pump tubing', assigneeId: null, source: 'synthesis', sourceRef: 'synthesis:syn1:p1', goalId: 'g1', position: 'front' }, jacob]]);
	});

	it('a size proposal’s context has the old estimate and the owner’s accuracy (R22)', async () => {
		await draft([{ ...blank, type: 'size', taskId: 'q2', days: 2 }]);
		state.tasks.q2 = { _id: 'q2', trackingNumber: 'TASK-12', title: 'Write the dosing test', assignee: { _id: 'u2', username: 'alejandro' }, status: 'ready', listStatus: 'on_list', estimateDays: 0.5 };
		const ctx = await reviewContext((await getMorning(DAY))!);
		expect(ctx.tasks.q2.estimateDays).toBe(0.5);
		expect(ctx.accuracy).toEqual({ alejandro: { ratio: 2.1, count: 9 } });
	});

	it('pair: a manager note on both tasks naming the other', async () => {
		await draft([{ ...blank, type: 'pair', taskId: 'q2', otherTaskId: 'q1', username: 'alejandro' }]);
		state.tasks.q1 = { _id: 'q1', trackingNumber: 'TASK-11', title: 'Wire the pump' };
		state.tasks.q2 = { _id: 'q2', trackingNumber: 'TASK-12', title: 'Write the dosing test' };
		await applyAccepted(state.doc._id, jacob);
		expect(work()).toEqual([
			['addManagerNote', 'q2', 'Pair: start this agent, then do TASK-11 Wire the pump by hand while it runs.', jacob],
			['addManagerNote', 'q1', 'Pair: do this while the agent on TASK-12 Write the dosing test runs.', jacob]
		]);
	});
});
