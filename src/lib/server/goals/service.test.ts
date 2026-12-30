import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real goals and list services run against an in-memory database (test-db.ts).
vi.mock('$lib/server/db', async () => (await import('./test-db')).mockDb());
vi.mock('$lib/server/hub/sessions', () => ({ attachActiveSessions: async () => {} }));
const told = vi.hoisted(() => [] as { userId: string; items: string[] }[]);
vi.mock('$lib/server/push/notify', () => ({
	notifyAssigned: vi.fn(async (userId: string, items: any[], actorId: string) => {
		if (userId !== actorId && items.length) told.push({ userId, items: items.map((i) => i.id) });
		return { sent: 0, removed: 0, skipped: 0 };
	})
}));

import { mem, resetMem } from './test-db';
import {
	applyNowPlan,
	attachTasks,
	closeGoal,
	createGoal,
	detachTask,
	getGoal,
	goalCaps,
	goalOutputHistory,
	goalPlanHistory,
	openGoalCounts,
	sizeAccuracy,
	goalRefsFor,
	listGoals,
	looseCounts,
	markLaterReviewed,
	nowPlan,
	peopleLoad,
	readNowPlan,
	recordGoalCheck,
	reorderGoalTasks,
	reorderGoals,
	setGoalCaps,
	setPlannedFor,
	setPlannedForMany,
	setTaskHorizon,
	updateGoal
} from './service';
import { assignItem, createListItem, finishWithFollowUp, giveItems, loadHolding, loadPersonList, setItemStatus } from '$lib/server/list/service';

const jacob = { _id: 'u1', username: 'jacob', isActive: true, roles: [{ permissions: ['list:manage'] }] };
const ale = { _id: 'u2', username: 'alejandro', isActive: true, roles: [{ permissions: ['kanban:write'] }] };
const andres = { _id: 'u3', username: 'andres', isActive: true, roles: [{ permissions: ['kanban:write'] }] };
const gone = { _id: 'u9', username: 'former', isActive: false };
const ref = (u: any) => ({ _id: u._id, username: u.username });
const SYSTEM = { _id: 'system', username: 'agent' };

const GOOD = { description: 'The shim sets the rail height.', dor: { deliverable: 'Three shims cut and measured.' } };
const task = (over: any = {}) => {
	const t = {
		_id: `t${mem.tasks.length + 1}`,
		trackingNumber: `TASK-${300 + mem.tasks.length}`,
		title: 'Cut aluminum shim on the Cricut',
		status: 'captured',
		listStatus: 'holding',
		archived: false,
		personRank: 0,
		tags: [],
		links: [],
		activityLog: [],
		transitions: [],
		createdAt: new Date('2026-12-28T15:00:00Z'),
		updatedAt: new Date('2026-12-28T15:00:00Z'),
		...GOOD,
		...over
	};
	mem.tasks.push(t);
	return t;
};
const onList = (u: any, over: any = {}) => task({ assignee: ref(u), status: 'ready', listStatus: 'on_list', personRank: mem.tasks.length + 1, ...over });
const stored = (id: string) => mem.tasks.find((t) => t._id === id);
const goalRow = (id: string) => mem.goals.find((g) => g._id === id);
const newGoal = (over: any = {}) => createGoal({ title: 'Build wax filling system', output: 'Forty cartridges filled in one run.', ownerId: 'u2', ...over }, ref(jacob));

beforeEach(() => {
	resetMem({ users: [jacob, ale, andres, gone], plans: [{ _id: 'p1', title: 'Wax filling plan', version: 'v1' }, { _id: 'p2', title: 'Wax filling plan', version: 'v2' }] });
	told.length = 0;
});

describe('permissions at the service (PRD 22 D3, D9, A3)', () => {
	it('only a manager creates, changes, ranks, checks and closes; everyone reads', async () => {
		const g = await newGoal();
		for (const who of [ref(ale), ref(andres), SYSTEM]) {
			await expect(createGoal({ title: 'Ship the reader', ownerId: 'u2' }, who)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
			await expect(updateGoal(g.id, { title: 'Other words' }, who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(reorderGoals('next', [g.id], who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(recordGoalCheck(g.id, { outcome: 'more_tasks' }, who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(closeGoal(g.id, { outcome: 'dropped' }, who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(setGoalCaps({ now: 9 }, who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(readNowPlan(who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(applyNowPlan(who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		expect(mem.goals).toHaveLength(1);
		expect((await listGoals()).map((x) => x.title)).toEqual(['Build wax filling system']);
		expect((await getGoal(g.id)).goal.id).toBe(g.id);
	});
	it("the goal's owner arranges its tasks; anyone else, and a caller with no person behind it, does not", async () => {
		const g = await newGoal(); // owner: alejandro
		const a = task();
		const b = task();
		await expect(attachTasks(g.id, [a._id], ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(attachTasks(g.id, [a._id], SYSTEM)).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await attachTasks(g.id, [a._id, b._id], ref(ale));
		await reorderGoalTasks(g.id, [b._id, a._id], ref(ale));
		await setPlannedFor(a._id, 'u3', ref(ale));
		await expect(setPlannedFor(a._id, 'u1', ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(detachTask(a._id, ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await detachTask(a._id, ref(ale));
		expect(stored(a._id).goalId).toBeUndefined();
		expect(stored(b._id).goalId).toBe(g.id);
	});
});

describe('goals: create, change, rank (PRD 22 R8–R10)', () => {
	it('a new goal is numbered, Next, and last in rank', async () => {
		const a = await newGoal();
		const b = await newGoal({ title: 'Ship the reader' });
		expect(a).toMatchObject({ number: 'GOAL-001', horizon: 'next', rank: 1, status: 'open', cycle: 1, owner: ref(ale), needsCheck: false });
		expect(b).toMatchObject({ number: 'GOAL-002', rank: 2 });
		expect(mem.audits.filter((x) => x.tableName === 'goals' && x.newData.event === 'goal.create')).toHaveLength(2);
	});
	it('needs a title and an active owner', async () => {
		await expect(newGoal({ title: ' ' })).rejects.toMatchObject({ code: 'TITLE_REQUIRED' });
		await expect(newGoal({ ownerId: 'u9' })).rejects.toMatchObject({ code: 'OWNER_INVALID' });
		await expect(newGoal({ ownerId: '' })).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
	});
	it('cannot move to Now without an output; with one it moves and goes last there', async () => {
		const first = await newGoal({ horizon: 'now' });
		const g = await newGoal({ title: 'Ship the reader', output: null });
		await expect(updateGoal(g.id, { horizon: 'now' }, ref(jacob))).rejects.toMatchObject({ code: 'OUTPUT_REQUIRED', status: 400 });
		expect(goalRow(g.id).horizon).toBe('next');
		const moved = await updateGoal(g.id, { horizon: 'now', output: 'Ten readers boxed.' }, ref(jacob));
		expect(moved).toMatchObject({ horizon: 'now', rank: first.rank + 1, output: 'Ten readers boxed.' });
		await expect(updateGoal(g.id, { output: '', outputReason: 'Not sure yet.' }, ref(jacob))).rejects.toMatchObject({ code: 'OUTPUT_REQUIRED' });
		await expect(createGoal({ title: 'No output yet', ownerId: 'u2', horizon: 'now' }, ref(jacob))).rejects.toMatchObject({ code: 'OUTPUT_REQUIRED' });
	});
	it('moving a goal moves no task (PRD 23 R12)', async () => {
		const g = await newGoal();
		const q = task({ goalId: g.id, goalOrder: 1 });
		await updateGoal(g.id, { horizon: 'now' }, ref(jacob));
		expect(stored(q._id)).toMatchObject({ listStatus: 'holding' });
		expect(stored(q._id).assignee).toBeUndefined();
	});
	it('reorder rewrites rank 1..n inside one horizon', async () => {
		const a = await newGoal();
		const b = await newGoal({ title: 'Ship the reader' });
		const c = await newGoal({ title: 'Qualify the wax supplier' });
		const other = await newGoal({ title: 'Somewhere else', horizon: 'later' });
		const out = await reorderGoals('next', [c.id, a.id], ref(jacob));
		expect(out.map((g) => [g.id, g.rank])).toEqual([[c.id, 1], [a.id, 2], [b.id, 3]]);
		expect(goalRow(other.id).rank).toBe(1);
	});
	it('listGoals orders by horizon then rank and filters', async () => {
		const next = await newGoal();
		const now = await newGoal({ title: 'Ship the reader', horizon: 'now', ownerId: 'u1' });
		const later = await newGoal({ title: 'Qualify the wax supplier', horizon: 'later' });
		expect((await listGoals()).map((g) => g.id)).toEqual([now.id, next.id, later.id]);
		expect((await listGoals({ horizon: 'later' })).map((g) => g.id)).toEqual([later.id]);
		expect((await listGoals({ ownerId: 'u1' })).map((g) => g.id)).toEqual([now.id]);
		onList(andres, { goalId: next.id });
		expect((await listGoals({ personId: 'u3' })).map((g) => g.id)).toEqual([next.id]);
	});
});

describe('tasks under a goal (PRD 22 R7, R11, R16)', () => {
	it('attach keeps each task where it is, orders them after the ones already there, and counts follow', async () => {
		const g = await newGoal();
		const q = task();
		const mine = onList(ale, { status: 'wip', listStatus: 'doing' });
		const out = await attachTasks(g.id, [q._id, mine._id], ref(jacob));
		expect(out.goal.counts).toEqual({ queued: 1, onLists: 1, doing: 1, waiting: 0, done: 0, dropped: 0 });
		expect(out.tasks.map((t) => [t.id, t.listStatus, t.goalOrder])).toEqual([[mine._id, 'doing', 2], [q._id, 'holding', 1]]);
		expect(stored(mine._id).assignee).toEqual(ref(ale));
		expect(stored(q._id).activityLog.at(-1)).toMatchObject({ action: 'goal.attach', createdBy: 'jacob' });
		expect(mem.audits.filter((x) => x.newData.event === 'goal.attach')).toHaveLength(2);
		// Asking twice changes nothing.
		await attachTasks(g.id, [q._id], ref(jacob));
		expect(stored(q._id).goalOrder).toBe(1);
		await expect(attachTasks(g.id, ['nope'], ref(jacob))).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
	it('reorder writes goalOrder 1..n over the open tasks and logs once', async () => {
		const g = await newGoal();
		const [a, b, c] = [task(), task(), task()];
		await attachTasks(g.id, [a._id, b._id, c._id], ref(jacob));
		const out = await reorderGoalTasks(g.id, [c._id, a._id], ref(jacob));
		expect(out.tasks.map((t) => t.id)).toEqual([c._id, a._id, b._id]);
		expect(mem.tasks.flatMap((t) => t.activityLog).filter((e: any) => e.action === 'goal.reorder')).toHaveLength(1);
	});
	it('planned for: a person, or nobody (= the goal owner)', async () => {
		const g = await newGoal();
		const q = task();
		await attachTasks(g.id, [q._id], ref(jacob));
		expect((await setPlannedFor(q._id, 'u3', ref(jacob))).plannedFor).toEqual(ref(andres));
		expect((await getGoal(g.id)).tasks[0].plannedFor).toEqual(ref(andres));
		expect((await setPlannedFor(q._id, null, ref(jacob))).plannedFor).toBeNull();
		await expect(setPlannedFor(q._id, 'u9', ref(jacob))).rejects.toMatchObject({ code: 'OWNER_INVALID' });
	});
	it('list items carry the goal, and a queued task takes the goal’s distance', async () => {
		const g = await newGoal({ horizon: 'now' });
		const q = task();
		const mine = onList(ale);
		const loose = task({ horizon: 'next' });
		await attachTasks(g.id, [q._id, mine._id], ref(jacob));
		const holding = await loadHolding();
		expect(holding.find((i) => i.id === q._id)).toMatchObject({ goal: { id: g.id, number: 'GOAL-001', title: g.title, horizon: 'now' }, horizon: 'now' });
		expect(holding.find((i) => i.id === loose._id)).toMatchObject({ goal: null, horizon: 'next' });
		expect((await loadPersonList('u2'))[0]).toMatchObject({ id: mine._id, goal: { id: g.id }, horizon: 'now' });
		expect([...(await goalRefsFor([q._id, loose._id, mine._id])).keys()].sort()).toEqual([mine._id, q._id].sort());
	});
});

describe('closing and checking (PRD 22 R13, R14, R15)', () => {
	it('close is refused while tasks are on lists, then forced: those become loose Next, queued ones loose Later', async () => {
		const g = await newGoal({ horizon: 'now' });
		const q = task();
		const mine = onList(ale);
		const done = onList(ale, { status: 'done', listStatus: 'done' });
		await attachTasks(g.id, [q._id, mine._id, done._id], ref(jacob));

		const refusal = await closeGoal(g.id, { outcome: 'dropped', note: 'Out of budget.' }, ref(jacob)).catch((e) => e);
		expect(refusal).toMatchObject({ code: 'TASKS_OPEN', status: 409 });
		expect(refusal.tasks).toEqual([{ id: mine._id, trackingNumber: mine.trackingNumber, title: mine.title, assignee: 'alejandro' }]);
		expect(goalRow(g.id).status).toBe('open');
		expect(stored(mine._id).goalId).toBe(g.id);

		const closed = await closeGoal(g.id, { outcome: 'dropped', note: 'Out of budget.', force: true }, ref(jacob));
		expect(closed).toMatchObject({ status: 'dropped', closeNote: 'Out of budget.', counts: { queued: 0, onLists: 0, done: 1 } });
		expect(closed.closedAt).not.toBeNull();
		expect(stored(mine._id)).toMatchObject({ listStatus: 'holding', horizon: 'next' });
		expect(stored(mine._id).assignee).toBeUndefined();
		expect(stored(mine._id).goalId).toBeUndefined();
		expect(stored(q._id)).toMatchObject({ listStatus: 'holding', horizon: 'later' });
		expect(stored(q._id).goalId).toBeUndefined();
		expect(stored(done._id).goalId).toBe(g.id); // history stays
		await expect(updateGoal(g.id, { title: 'Again' }, ref(jacob))).rejects.toMatchObject({ code: 'GOAL_CLOSED' });
	});
	it('met with nothing on a list closes without force and records the check', async () => {
		const g = await newGoal({ horizon: 'now' });
		const closed = await closeGoal(g.id, { outcome: 'met', note: 'Forty filled.' }, ref(jacob));
		expect(closed.status).toBe('closed');
		expect(closed.checks.at(-1)).toMatchObject({ outcome: 'met', by: 'jacob', note: 'Forty filled.' });
		expect((await listGoals()).length).toBe(0);
		expect((await listGoals({ status: 'closed' })).map((x) => x.id)).toEqual([g.id]);
	});
	it('needs a check when its tasks ran out; "more tasks" answers it until the next task closes', async () => {
		const g = await newGoal({ horizon: 'now' });
		const t = onList(ale, { status: 'done', listStatus: 'done', statusChangedAt: new Date(Date.now() - 60_000) });
		await attachTasks(g.id, [t._id], ref(jacob));
		expect((await getGoal(g.id)).goal.needsCheck).toBe(true);
		const checked = await recordGoalCheck(g.id, { outcome: 'more_tasks', note: 'Two more fixtures.' }, ref(jacob));
		expect(checked).toMatchObject({ needsCheck: false, cycle: 1 });
		const later = onList(ale, { goalId: g.id, status: 'done', listStatus: 'done', statusChangedAt: new Date(Date.now() + 60_000) });
		expect(later.goalId).toBe(g.id);
		expect((await getGoal(g.id)).goal.needsCheck).toBe(true);
		await expect(recordGoalCheck(g.id, { outcome: 'met' as any }, ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
	});
	it('a new plan starts the next cycle, and attaching it pushes the old plan to history', async () => {
		const g = await newGoal({ planId: 'p1' });
		expect(g.plan).toEqual({ id: 'p1', title: 'Wax filling plan', version: 'v1' });
		const checked = await recordGoalCheck(g.id, { outcome: 'new_plan', note: 'The fixture idea did not work.' }, ref(jacob));
		expect(checked.cycle).toBe(2);
		expect(checked.checks.at(-1)).toMatchObject({ outcome: 'new_plan', note: 'The fixture idea did not work.' });
		const next = await updateGoal(g.id, { planId: 'p2' }, ref(jacob));
		expect(next.plan).toEqual({ id: 'p2', title: 'Wax filling plan', version: 'v2' });
		expect(goalRow(g.id).planHistory).toHaveLength(1);
		expect(goalRow(g.id).planHistory[0]).toMatchObject({ planId: 'p1' });
		expect(await goalPlanHistory(g.id)).toEqual([expect.objectContaining({ planId: 'p1', version: 'v1' })]);
		await expect(updateGoal(g.id, { planId: 'nope' }, ref(jacob))).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
});

describe('your own work continues at once (PRD 23 R7)', () => {
	it('a follow-up stands right where the finished task stood, under the same goal', async () => {
		const g = await newGoal({ horizon: 'now' });
		const a = onList(ale, { personRank: 1, title: 'Measure 3 structure bottoms at the rail seat' });
		const b = onList(ale, { personRank: 2, goalId: g.id, goalOrder: 4 });
		const c = onList(ale, { personRank: 3, title: 'Label finished-goods area for boxed SPUs' });
		const out = await finishWithFollowUp(b._id, { title: 'Try one shim layer on three devices' }, ref(ale));
		expect(out.next).toMatchObject({ listStatus: 'on_list', assignee: ref(ale), personRank: 2, goal: { id: g.id }, horizon: 'now' });
		expect(stored(out.next.id)).toMatchObject({ goalId: g.id, goalOrder: 4 });
		expect(out.next.placed).toBeUndefined();
		expect((await loadPersonList('u2')).map((i) => i.id)).toEqual([a._id, out.next.id, c._id]);
	});
	it('keeps the place in a ranked list too, and lands at once even when someone else finishes it', async () => {
		const a = onList(ale, { personRank: 1, listPriority: 90 });
		const b = onList(ale, { personRank: 2, listPriority: 60 });
		const c = onList(ale, { personRank: 3, listPriority: 30 });
		const out = await finishWithFollowUp(b._id, { title: 'Try one shim layer on three devices' }, ref(andres));
		expect(out.next.assignee).toEqual(ref(ale));
		expect(stored(out.next.id).pendingPlacement).toBeUndefined();
		expect((await loadPersonList('u2')).map((i) => i.id)).toEqual([a._id, out.next.id, c._id]);
	});
	it('does not carry a closed goal forward; a task with no goal behaves as before', async () => {
		const g = await newGoal();
		const t = onList(ale, { goalId: g.id });
		await closeGoal(g.id, { outcome: 'dropped', force: true }, ref(jacob));
		await assignItem(t._id, 'u2', ref(ale));
		mem.tasks.find((x) => x._id === t._id).goalId = g.id; // an old reference to a closed goal
		const out = await finishWithFollowUp(t._id, { title: 'Try one shim layer on three devices' }, ref(ale));
		expect(stored(out.next.id).goalId).toBeUndefined();
		const plain = onList(ale);
		const next = await finishWithFollowUp(plain._id, { title: 'Write the shim cutting steps' }, ref(ale));
		expect(next.next).toMatchObject({ goal: null, goalId: null, plannedFor: null, pendingPlacement: null });
	});
});

describe('work for someone else waits (PRD 23 R9, R10)', () => {
	const make = (assigneeId: string | null, actor: any, extra: any = {}) => createListItem({ title: 'Order 200 uL tips', assigneeId, ...extra }, actor);
	it('a non-manager creating for another person: holding, marked for them, placed tonight', async () => {
		const item = await make('u3', ref(ale));
		expect(item).toMatchObject({ listStatus: 'holding', assignee: null, plannedFor: ref(andres), placed: 'tonight' });
		expect(item.pendingPlacement).toMatchObject({ by: 'alejandro' });
		expect(await loadPersonList('u3')).toEqual([]);
		expect(told).toEqual([]);
	});
	it('for yourself: on your list at once, at the bottom, as before', async () => {
		onList(ale, { personRank: 4 });
		const item = await make('u2', ref(ale));
		expect(item).toMatchObject({ listStatus: 'on_list', assignee: ref(ale), personRank: 5, pendingPlacement: null, plannedFor: null });
		expect(item.placed).toBeUndefined();
	});
	it('a manager is not held', async () => {
		const item = await make('u3', ref(jacob));
		expect(item).toMatchObject({ listStatus: 'on_list', assignee: ref(andres), pendingPlacement: null });
	});
	it('the caller can say who is a manager, and a caller with no person behind it never is', async () => {
		expect((await createListItem({ title: 'Order 200 uL tips', assigneeId: 'u3' }, ref(ale), { manager: true })).listStatus).toBe('on_list');
		expect((await createListItem({ title: 'Order 200 uL tips', assigneeId: 'u3' }, ref(jacob), { manager: false })).placed).toBe('tonight');
		expect((await make('u3', SYSTEM)).placed).toBe('tonight');
	});
	it('the list’s own items are not held: routine work, review items, system items', async () => {
		const routine = await make('u3', SYSTEM, { routine: { kind: 'cleaning', scheduleId: 's1', occurrenceDate: '2026-12-30' } });
		const review = await make('u3', SYSTEM, { source: 'system:review', sourceRef: 'sess1', review: { ofTaskId: 't0', sessionId: 'sess1', reviewerId: 'u3' } });
		const triage = await make('u3', SYSTEM, { source: 'system:triage' });
		for (const i of [routine, review, triage]) expect(i).toMatchObject({ listStatus: 'on_list', assignee: ref(andres), pendingPlacement: null });
	});
	it('nobody named: holding with no placement, as before', async () => {
		expect(await make(null, ref(ale))).toMatchObject({ listStatus: 'holding', plannedFor: null, pendingPlacement: null, horizon: 'later' });
	});
});

describe('giving work to someone else waits (PRD 23 R11)', () => {
	it('a non-manager is refused with WAITS_FOR_NIGHT and the placement is recorded instead', async () => {
		const t = task();
		await expect(assignItem(t._id, 'u3', ref(ale))).rejects.toMatchObject({ code: 'WAITS_FOR_NIGHT', status: 409 });
		expect(stored(t._id)).toMatchObject({ listStatus: 'holding', plannedFor: ref(andres), pendingPlacement: { by: 'alejandro' } });
		expect(stored(t._id).assignee).toBeUndefined();
		expect(stored(t._id).activityLog.at(-1)).toMatchObject({ action: 'list.waits' });
		expect(told).toEqual([]);
	});
	it('handing over your own item waits too, and it stays on your list meanwhile', async () => {
		const mine = onList(ale);
		await expect(assignItem(mine._id, 'u3', ref(ale))).rejects.toMatchObject({ code: 'WAITS_FOR_NIGHT' });
		expect(stored(mine._id)).toMatchObject({ assignee: ref(ale), listStatus: 'on_list', plannedFor: ref(andres) });
	});
	it('taking an item for yourself and sending one to holding are always allowed', async () => {
		const t = task();
		expect((await assignItem(t._id, 'u2', ref(ale))).assignee).toEqual(ref(ale));
		expect((await assignItem(t._id, null, ref(ale))).listStatus).toBe('holding');
		const theirs = onList(andres);
		expect((await assignItem(theirs._id, 'u2', ref(ale))).assignee).toEqual(ref(ale));
	});
	it('a manager gives as before, the person is told, and a pending placement is cleared', async () => {
		const t = task();
		await assignItem(t._id, 'u3', ref(ale)).catch(() => {});
		const item = await assignItem(t._id, 'u3', ref(jacob));
		expect(item).toMatchObject({ listStatus: 'on_list', assignee: ref(andres), pendingPlacement: null });
		expect(told).toEqual([{ userId: 'u3', items: [t._id] }]);
	});
	it('a bulk give by a non-manager reports each item as waiting', async () => {
		const [a, b] = [task(), task()];
		const out = await giveItems([a._id, b._id], 'u3', ref(ale));
		expect(out.items).toEqual([]);
		expect(out.failed.map((f) => f.id)).toEqual([a._id, b._id]);
		expect(out.failed[0].error).toMatch(/tonight/);
		expect(stored(b._id).pendingPlacement).toMatchObject({ by: 'alejandro' });
	});
});

describe('a new task under a goal (PRD 22 R12)', () => {
	it('a manager or the goal owner may; someone else only their own task under a goal they already work on', async () => {
		const g = await newGoal(); // owner: alejandro
		const byOwner = await createListItem({ title: 'Order 200 uL tips', goalId: g.id }, ref(ale));
		expect(byOwner).toMatchObject({ listStatus: 'holding', goal: { id: g.id }, horizon: 'next' });
		expect(stored(byOwner.id).goalOrder).toBe(1);
		const byManager = await createListItem({ title: 'Order 200 uL tips', goalId: g.id, plannedForId: 'u3' }, ref(jacob));
		expect(byManager).toMatchObject({ plannedFor: ref(andres), pendingPlacement: null });
		expect(stored(byManager.id).goalOrder).toBe(2);

		await expect(createListItem({ title: 'Order 200 uL tips', assigneeId: 'u3', goalId: g.id }, ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		onList(andres, { goalId: g.id });
		const own = await createListItem({ title: 'Order 200 uL tips', assigneeId: 'u3', goalId: g.id }, ref(andres));
		expect(own).toMatchObject({ listStatus: 'on_list', goal: { id: g.id }, horizon: 'now' });
		await expect(createListItem({ title: 'Order 200 uL tips', goalId: g.id }, ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(createListItem({ title: 'Order 200 uL tips', goalId: g.id }, SYSTEM)).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(createListItem({ title: 'Order 200 uL tips', goalId: 'nope' }, ref(jacob))).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});
});

describe('loose work, caps and loads (PRD 23 R1–R3, R13, R14)', () => {
	it('counts loose work by distance and flags old Later items; "Keep" clears the flag', async () => {
		const g = await newGoal();
		task({ horizon: 'next' });
		const old = task({ updatedAt: new Date('2026-06-01T00:00:00Z') });
		task({ tags: ['on-ice'] });
		task({ goalId: g.id });
		onList(ale);
		expect(await looseCounts()).toEqual({ next: 1, later: 2, flagged: 1 });
		expect((await loadHolding()).find((i) => i.id === old._id)).toMatchObject({ horizon: 'later', flagged: true });
		await markLaterReviewed(old._id, ref(ale));
		expect(await looseCounts()).toEqual({ next: 1, later: 2, flagged: 0 });
		expect((await loadHolding()).find((i) => i.id === old._id)!.flagged).toBe(false);
	});
	it('a manager moves loose work between Next and Later; not a task under a goal', async () => {
		const g = await newGoal();
		const loose = task();
		const under = task({ goalId: g.id });
		await expect(setTaskHorizon(loose._id, 'next', ref(ale))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect((await setTaskHorizon(loose._id, 'next', ref(jacob))).horizon).toBe('next');
		await expect(setTaskHorizon(under._id, 'next', ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
	});
	it('caps default to 6, 3 and 60 and are changed by a manager', async () => {
		expect(await goalCaps()).toEqual({ now: 6, activeGoals: 3, laterFlagDays: 60, goalCountAdvice: 10 });
		expect(await setGoalCaps({ now: 5, laterFlagDays: 30 }, ref(jacob))).toEqual({ now: 5, activeGoals: 3, laterFlagDays: 30, goalCountAdvice: 10 });
		expect((await setGoalCaps({ goalCountAdvice: 8 }, ref(jacob))).goalCountAdvice).toBe(8);
		await setGoalCaps({ goalCountAdvice: 10 }, ref(jacob));
		await expect(setGoalCaps({ now: 0 }, ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(await goalCaps()).toEqual({ now: 5, activeGoals: 3, laterFlagDays: 30, goalCountAdvice: 10 });
	});
	it('each person’s Now load, the goals they work on and the goals they own (PRD 23 R22)', async () => {
		const mine = await newGoal({ horizon: 'now' }); // owner: alejandro
		const other = await newGoal({ title: 'Ship the reader', horizon: 'now', ownerId: 'u1' });
		await newGoal({ title: 'Not yet', ownerId: 'u2' });
		onList(ale, { goalId: other.id });
		onList(ale, { status: 'waiting', listStatus: 'waiting' });
		onList(ale, { routine: { kind: 'cleaning', scheduleId: 's', occurrenceDate: '2026-12-30' } });
		const load = await peopleLoad();
		// Alejandro owns two open goals (one in Now, one in Next) and works on one: the goal he owns with none of his tasks does not count.
		expect(load.find((p) => p._id === 'u2')).toMatchObject({ nowLoad: 1, activeGoals: 1, ownedGoals: 2 });
		// Jacob owns a Now goal and has no task from it: owning is not working on it.
		expect(load.find((p) => p._id === 'u1')).toMatchObject({ nowLoad: 0, activeGoals: 0, ownedGoals: 1 });
		expect(load.find((p) => p._id === 'u3')).toMatchObject({ nowLoad: 0, activeGoals: 0, ownedGoals: 0 });
		// A waiting task from a goal counts as working on it.
		onList(andres, { goalId: mine.id, status: 'waiting', listStatus: 'waiting' });
		expect((await peopleLoad()).find((p) => p._id === 'u3')).toMatchObject({ nowLoad: 0, activeGoals: 1, ownedGoals: 0 });
		expect(mine.horizon).toBe('now');
	});
});

describe('the Now plan end to end (PRD 23 R4, R6c, R6d)', () => {
	it('proposes queued goal work and pending placements, and applying it places them', async () => {
		const g = await newGoal({ horizon: 'now' }); // owner: alejandro
		const q1 = task({ title: 'Cut aluminum shim on the Cricut' });
		const q2 = task({ title: 'Measure 3 structure bottoms at the rail seat' });
		const thin = task({ title: 'Tips', description: undefined, dor: undefined });
		const blocker = onList(jacob);
		const blocked = task({ title: 'Label finished-goods area for boxed SPUs', links: [{ taskId: blocker._id, type: 'blocked_by' }] });
		await attachTasks(g.id, [q1._id, q2._id, thin._id, blocked._id], ref(jacob));
		// PRD 23 R21: every task is planned for a named person; one with nobody named waits.
		for (const t of [q1, thin, blocked]) await setPlannedFor(t._id, 'u2', ref(jacob));
		await setPlannedFor(q2._id, 'u3', ref(jacob));
		const nobody = task({ title: 'Print the tray labels on the Zebra' });
		await attachTasks(g.id, [nobody._id], ref(jacob));
		const asked = await createListItem({ title: 'Order 200 uL tips', assigneeId: 'u3' }, ref(ale));

		const plan = await nowPlan('2026-12-31');
		expect(plan.day).toBe('2026-12-31');
		expect(plan.pulls.map((p) => [p.taskId, p.userId])).toEqual([[q1._id, 'u2'], [asked.id, 'u3'], [q2._id, 'u3']]);
		expect(plan.skipped.map((s) => [s.taskId, s.reason])).toEqual([
			[thin._id, 'Needs a clearer title, a description and done criteria first.'],
			[blocked._id, `Blocked by ${blocker.trackingNumber}.`]
		]);
		expect(plan.needsCheck).toEqual([]);
		expect(plan.unassigned).toEqual([{ taskId: nobody._id, goalId: g.id, trackingNumber: nobody.trackingNumber, title: nobody.title }]);
		// Reading the plan changes nothing.
		expect(stored(q1._id).assignee).toBeUndefined();

		const out = await applyNowPlan(ref(jacob));
		expect(out.failed).toEqual([]);
		expect(out.applied).toHaveLength(3);
		expect(stored(q1._id)).toMatchObject({ assignee: ref(ale), listStatus: 'on_list', goalId: g.id });
		expect(stored(asked.id)).toMatchObject({ assignee: ref(andres), listStatus: 'on_list' });
		expect(stored(asked.id).pendingPlacement).toBeUndefined();
		expect(told.map((t) => t.userId).sort()).toEqual(['u2', 'u3']);
		expect(told.find((t) => t.userId === 'u3')!.items.sort()).toEqual([asked.id, q2._id].sort());
		// Nothing left to pull: a second run places nothing.
		expect((await applyNowPlan(ref(jacob))).applied).toEqual([]);
		expect((await getGoal(g.id)).goal.counts).toMatchObject({ queued: 3, onLists: 2 });
	});
});

describe('amendment 1: the output does not evolve (PRD 22 R20)', () => {
	it('before a goal has been in Now its output changes freely and leaves no history', async () => {
		const g = await newGoal();
		expect((await updateGoal(g.id, { output: 'Fifty cartridges filled in one run.' }, ref(jacob))).output).toBe('Fifty cartridges filled in one run.');
		expect(await goalOutputHistory(g.id)).toEqual([]);
	});
	it('once it has been in Now a change needs a reason and is kept, even after it moves back', async () => {
		const g = await newGoal({ horizon: 'now' });
		await expect(updateGoal(g.id, { output: 'Something else.' }, ref(jacob))).rejects.toMatchObject({ code: 'OUTPUT_REASON_REQUIRED', status: 400 });
		expect(goalRow(g.id).output).toBe('Forty cartridges filled in one run.');
		await updateGoal(g.id, { horizon: 'next' }, ref(jacob));
		await expect(updateGoal(g.id, { output: 'Something else.', outputReason: '  ' }, ref(jacob))).rejects.toMatchObject({ code: 'OUTPUT_REASON_REQUIRED' });
		const changed = await updateGoal(g.id, { output: 'Eighty cartridges filled in one run.', outputReason: 'The run size doubled.' }, ref(jacob));
		expect(changed.output).toBe('Eighty cartridges filled in one run.');
		expect(await goalOutputHistory(g.id)).toEqual([
			expect.objectContaining({ output: 'Eighty cartridges filled in one run.', previous: 'Forty cartridges filled in one run.', changedBy: 'jacob', reason: 'The run size doubled.' })
		]);
		// The same words again are no change; a new plan never needs a reason; and it stays management-only.
		await updateGoal(g.id, { output: 'Eighty cartridges filled in one run.' }, ref(jacob));
		await updateGoal(g.id, { planId: 'p1' }, ref(jacob));
		expect(await goalOutputHistory(g.id)).toHaveLength(1);
		await expect(updateGoal(g.id, { output: 'Mine.', outputReason: 'Because.' }, ref(ale))).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});
	it('moving to Now with the first output in one step needs no reason', async () => {
		const g = await newGoal({ output: null });
		expect((await updateGoal(g.id, { horizon: 'now', output: 'Ten readers boxed.' }, ref(jacob))).horizon).toBe('now');
		expect(goalRow(g.id).everNow).toBe(true);
	});
});

describe('amendment 1: front of the queue (PRD 22 R21, PRD 23 R18)', () => {
	it('attach to the front puts tasks first, in the order given; the end is the default', async () => {
		const g = await newGoal({ horizon: 'now' });
		const [a, b, c, d] = [task(), task(), task(), task()];
		await attachTasks(g.id, [a._id, b._id], ref(jacob));
		const out = await attachTasks(g.id, [c._id, d._id], ref(jacob), { position: 'front' });
		expect(out.tasks.map((t) => t.id)).toEqual([c._id, d._id, a._id, b._id]);
		// A task already under the goal can be moved up the same way.
		expect((await attachTasks(g.id, [b._id], ref(jacob), { position: 'front' })).tasks.map((t) => t.id)).toEqual([b._id, c._id, d._id, a._id]);
		await expect(attachTasks(g.id, [a._id], ref(jacob), { position: 'middle' as any })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
	});
	it('a new task created at the front is the next one the plan pulls for that goal', async () => {
		const g = await newGoal({ horizon: 'now' }); // owner: alejandro
		for (let i = 0; i < 5; i++) onList(ale, { workMode: i ? 'hands_on' : 'agent' });
		const old = await createListItem({ title: 'Cut aluminum shim on the Cricut', ...{ description: GOOD.description, doneWhen: GOOD.dor.deliverable }, goalId: g.id, plannedForId: 'u2' }, ref(jacob));
		const urgent = await createListItem({ title: 'Order the controller board today', description: 'Agreed in the meeting.', doneWhen: 'The order is placed.', goalId: g.id, position: 'front', plannedForId: 'u2' }, ref(jacob));
		expect((await getGoal(g.id)).tasks.map((t) => t.id)).toEqual([urgent.id, old.id]);
		// Under the goal at once; on the list with the night's plan.
		expect(urgent).toMatchObject({ listStatus: 'holding', goal: { id: g.id } });
		expect((await nowPlan()).pulls.map((p) => p.taskId)).toEqual([urgent.id]);
	});
	it('counts open goals by distance', async () => {
		await newGoal({ horizon: 'now' });
		await newGoal({ title: 'Ship the reader' });
		const gone2 = await newGoal({ title: 'Dropped one' });
		await closeGoal(gone2.id, { outcome: 'dropped' }, ref(jacob));
		expect(await openGoalCounts()).toEqual({ now: 1, next: 1, later: 0 });
	});
});

describe('amendment 1: actual size (PRD 23 R20)', () => {
	it('marking a task done stores the working days it spent in doing; never started stores nothing', async () => {
		const worked = onList(ale, {
			status: 'wip',
			listStatus: 'doing',
			estimateDays: 0.5,
			transitions: [
				{ toStatus: 'ready', timestamp: new Date('2026-12-21T15:00:00Z') },
				{ toStatus: 'wip', timestamp: new Date('2026-12-21T15:00:00Z') } // Monday 09:00 lab time
			]
		});
		vi.useFakeTimers({ now: new Date('2026-12-22T19:00:00Z') }); // Tuesday 13:00 lab time
		try {
			expect((await setItemStatus(worked._id, 'done', ref(ale))).actualDays).toBe(1.75); // Monday 09:00–17:00 plus Tuesday 08:00–13:00
			const direct = onList(ale);
			expect((await setItemStatus(direct._id, 'done', ref(ale))).actualDays).toBeNull();
			expect(stored(direct._id).actualDays).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
		expect(await sizeAccuracy('u2')).toEqual({ ratio: 3.5, count: 1 });
		expect(await sizeAccuracy('u3')).toEqual({ ratio: null, count: 0 });
		expect(await sizeAccuracy()).toEqual({ ratio: 3.5, count: 1 });
	});
});

describe('amendment 2: owning a goal is not doing its tasks (PRD 23 R21–R24, R26)', () => {
	const three = async (g: { id: string }) => {
		const ts = [task(), task({ title: 'Measure 3 structure bottoms at the rail seat' }), task({ title: 'Label finished-goods area for boxed SPUs' })];
		await attachTasks(g.id, ts.map((t) => t._id), ref(jacob));
		return ts;
	};
	it('R26: a goal owned by one person with three unassigned queued tasks pulls nothing and lists three unassigned; naming a person on one pulls it for them', async () => {
		const g = await newGoal({ horizon: 'now' }); // owner: alejandro
		const [a, b, c] = await three(g);
		const before = await nowPlan('2026-12-31');
		expect(before.pulls).toEqual([]);
		expect(before.unassigned.map((u) => [u.taskId, u.goalId])).toEqual([a, b, c].map((t) => [t._id, g.id]));
		expect(before.skipped).toEqual([]);
		expect(before.room.map((r) => [r.username, r.open, r.cap])).toEqual([
			['alejandro', 0, 6],
			['andres', 0, 6],
			['jacob', 0, 6]
		]);
		expect((await getGoal(g.id)).goal).toMatchObject({ ownerDoesWork: false, unassigned: 3 });

		await setPlannedFor(b._id, 'u3', ref(jacob));
		const after = await nowPlan('2026-12-31');
		expect(after.pulls.map((p) => [p.taskId, p.username])).toEqual([[b._id, 'andres']]);
		expect(after.unassigned.map((u) => u.taskId)).toEqual([a._id, c._id]);
		expect(after.room.find((r) => r.username === 'andres')).toMatchObject({ open: 1, cap: 6 });
		expect((await getGoal(g.id)).goal.unassigned).toBe(2);

		// Applying places the named one and leaves the other two queued, on nobody's list.
		const out = await applyNowPlan(ref(jacob));
		expect(out.applied.map((p) => p.taskId)).toEqual([b._id]);
		expect(stored(b._id)).toMatchObject({ assignee: ref(andres), listStatus: 'on_list' });
		expect(stored(a._id).assignee).toBeUndefined();
		expect(stored(a._id).listStatus).toBe('holding');
	});
	it('R21 exception: ownerDoesWork is off by default, set by a manager only, and brings the fallback to the owner back', async () => {
		const g = await newGoal({ horizon: 'now' });
		const [a, b, c] = await three(g);
		await expect(updateGoal(g.id, { ownerDoesWork: true }, ref(ale))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(updateGoal(g.id, { ownerDoesWork: 'yes' as any }, ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		expect(await updateGoal(g.id, { ownerDoesWork: true }, ref(jacob))).toMatchObject({ ownerDoesWork: true, unassigned: 0 });
		expect(mem.audits.at(-1)).toMatchObject({ newData: { event: 'goal.update', ownerDoesWork: true }, oldData: { ownerDoesWork: false } });
		const plan = await nowPlan();
		expect(plan.pulls.map((p) => [p.taskId, p.username])).toEqual([a, b, c].map((t) => [t._id, 'alejandro']));
		expect(plan.unassigned).toEqual([]);
		expect(await updateGoal(g.id, { ownerDoesWork: false }, ref(jacob))).toMatchObject({ ownerDoesWork: false, unassigned: 3 });
		expect((await nowPlan()).pulls).toEqual([]);
		expect(await createGoal({ title: 'Run the wax line', ownerId: 'u2', ownerDoesWork: true }, ref(jacob))).toMatchObject({ ownerDoesWork: true });
	});
	it('R24: Planned For on several tasks at once, by a manager or the goal owner; all under this goal or nothing is written', async () => {
		const g = await newGoal({ horizon: 'now' }); // owner: alejandro
		const [a, b, c] = await three(g);
		const elsewhere = task();
		await expect(setPlannedForMany(g.id, [a._id, b._id], 'u3', ref(andres))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(setPlannedForMany(g.id, [a._id, elsewhere._id], 'u3', ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(setPlannedForMany(g.id, [], 'u3', ref(jacob))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
		await expect(setPlannedForMany(g.id, [a._id], 'u9', ref(jacob))).rejects.toMatchObject({ code: 'OWNER_INVALID' });
		await expect(setPlannedForMany(g.id, [a._id], 'u3', SYSTEM)).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(stored(a._id).plannedFor).toBeUndefined();

		const out = await setPlannedForMany(g.id, [a._id, b._id, a._id], 'u3', ref(ale));
		expect(out.goal.unassigned).toBe(1);
		expect(out.tasks.filter((t) => t.plannedFor?._id === 'u3').map((t) => t.id)).toEqual([a._id, b._id]);
		expect(stored(c._id).plannedFor).toBeUndefined();
		expect((await nowPlan()).pulls.map((p) => [p.taskId, p.username])).toEqual([
			[a._id, 'andres'],
			[b._id, 'andres']
		]);
		// null clears it again.
		expect((await setPlannedForMany(g.id, [a._id], null, ref(jacob))).goal.unassigned).toBe(2);
	});
});
