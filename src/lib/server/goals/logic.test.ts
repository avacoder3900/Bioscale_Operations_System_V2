import { describe, expect, it } from 'vitest';
import {
	GOAL_ACTIONS,
	GoalError,
	activeGoalIds,
	needsPerson,
	ownedGoalIds,
	canAttachOwnTask,
	canGoal,
	cleanGoalTitle,
	cleanOutput,
	closeEffects,
	countByStatus,
	goalNeedsCheck,
	isFlagged,
	nowLoad,
	orderGoalTasks,
	planChange,
	rerank,
	taskDistance,
	toGoalView,
	actualDaysOf,
	doingIntervals,
	hasBeenNow,
	ordersFor,
	planDays,
	sizeAccuracyOf
} from './logic';

describe('distance (PRD 22 R3)', () => {
	it.each([
		['on_list', 'later', 'later', 'now'],
		['doing', null, undefined, 'now'],
		['waiting', 'next', undefined, 'now'],
		['holding', 'now', 'later', 'now'],
		['holding', 'next', undefined, 'next'],
		['holding', 'later', 'next', 'later'],
		['holding', null, 'next', 'next'],
		['holding', null, 'later', 'later'],
		['holding', null, undefined, 'later'],
		['done', 'now', 'next', null],
		['dropped', null, undefined, null]
	] as const)('%s, goal %s, own %s → %s', (status, goal, own, want) => {
		expect(taskDistance(status, goal, own)).toBe(want);
	});
});

describe('counts', () => {
	it('queued is holding; on lists is on_list, doing and waiting', () => {
		expect(countByStatus(['holding', 'holding', 'on_list', 'doing', 'waiting', 'done', 'dropped', 'done'])).toEqual({ queued: 2, onLists: 3, doing: 1, waiting: 1, done: 2, dropped: 1 });
	});
});

describe('goalNeedsCheck (PRD 22 R15)', () => {
	const empty = { queued: 0, onLists: 0 };
	const now = { status: 'open', horizon: 'now', checks: [] as any[] };
	it('an open Now goal whose tasks ran out (nothing queued, nothing on a list, a task has closed) needs a check', () => {
		expect(goalNeedsCheck(now, empty, '2026-12-30T09:00:00Z')).toBe(true);
		expect(goalNeedsCheck({ ...now, lastTaskClosedAt: new Date('2026-12-30T09:00:00Z') }, empty)).toBe(true);
	});
	it('a new goal that never had a task closed is new, not finished: nothing to check yet', () => {
		expect(goalNeedsCheck(now, empty)).toBe(false);
		expect(goalNeedsCheck(now, empty, null)).toBe(false);
		expect(goalNeedsCheck({ ...now, checks: null }, empty, undefined)).toBe(false);
	});
	it('not while work is queued or on a list', () => {
		expect(goalNeedsCheck(now, { queued: 1, onLists: 0 }, '2026-12-30T09:00:00Z')).toBe(false);
		expect(goalNeedsCheck(now, { queued: 0, onLists: 2 }, '2026-12-30T09:00:00Z')).toBe(false);
	});
	it('not for Next, Later or closed goals', () => {
		const closedAt = '2026-12-30T09:00:00Z';
		expect(goalNeedsCheck({ ...now, horizon: 'next' }, empty, closedAt)).toBe(false);
		expect(goalNeedsCheck({ ...now, horizon: 'later' }, empty, closedAt)).toBe(false);
		expect(goalNeedsCheck({ ...now, status: 'closed' }, empty, closedAt)).toBe(false);
	});
	it('a check recorded after the last task closed answers it; a task closing later asks again', () => {
		const checked = { ...now, checks: [{ at: '2026-12-30T10:00:00Z' }] };
		expect(goalNeedsCheck(checked, empty, '2026-12-30T09:00:00Z')).toBe(false);
		expect(goalNeedsCheck(checked, empty, '2026-12-30T11:00:00Z')).toBe(true);
		expect(goalNeedsCheck(checked, empty)).toBe(false);
	});
});

describe('rank rewrite (PRD 22 R10)', () => {
	const current = [
		{ id: 'a', rank: 1 },
		{ id: 'b', rank: 2 },
		{ id: 'c', rank: 3 }
	];
	it('writes 1..n in the order asked for and returns only the rows that change', () => {
		expect(rerank(current, ['c', 'a', 'b'])).toEqual([
			{ id: 'c', rank: 1 },
			{ id: 'a', rank: 2 },
			{ id: 'b', rank: 3 }
		]);
		expect(rerank(current, ['a', 'b', 'c'])).toEqual([]);
	});
	it('ignores unknown and repeated ids; goals left out keep their order after the listed ones', () => {
		expect(rerank(current, ['b', 'zz', 'b'])).toEqual([
			{ id: 'b', rank: 1 },
			{ id: 'a', rank: 2 }
		]);
	});
	it('repairs gaps and ties', () => {
		expect(
			rerank(
				[
					{ id: 'a', rank: 5 },
					{ id: 'b', rank: 5 },
					{ id: 'c', rank: 9 }
				],
				[]
			)
		).toEqual([
			{ id: 'a', rank: 1 },
			{ id: 'b', rank: 2 },
			{ id: 'c', rank: 3 }
		]);
	});
});

describe('permission matrix (PRD 22 D3, D9, R11)', () => {
	const manageOnly = ['create', 'update', 'rank', 'close', 'check', 'caps', 'now_plan'] as const;
	const ownerToo = ['attach', 'detach', 'reorder_tasks', 'planned_for'] as const;
	it('covers every action', () => {
		expect([...manageOnly, ...ownerToo, 'read'].sort()).toEqual([...GOAL_ACTIONS].sort());
	});
	it('everyone reads', () => {
		for (const who of [{}, { manager: true }, { goalOwner: true }, { machine: true }]) expect(canGoal('read', who)).toBe(true);
	});
	it('a manager does everything', () => {
		for (const a of GOAL_ACTIONS) expect(canGoal(a, { manager: true })).toBe(true);
	});
	it("the goal's owner arranges its tasks and nothing else", () => {
		for (const a of ownerToo) expect(canGoal(a, { goalOwner: true })).toBe(true);
		for (const a of manageOnly) expect(canGoal(a, { goalOwner: true })).toBe(false);
	});
	it('anyone else only reads', () => {
		for (const a of [...manageOnly, ...ownerToo]) expect(canGoal(a, {})).toBe(false);
	});
	it('a key caller or the system never writes, whatever it claims to be', () => {
		for (const a of [...manageOnly, ...ownerToo]) expect(canGoal(a, { machine: true, manager: true, goalOwner: true })).toBe(false);
	});
	it('R12: your own new task goes under a goal you own or already have tasks under', () => {
		expect(canAttachOwnTask({ manager: true })).toBe(true);
		expect(canAttachOwnTask({ goalOwner: true })).toBe(true);
		expect(canAttachOwnTask({ taskIsOwn: true, hasTasksUnder: true })).toBe(true);
		expect(canAttachOwnTask({ taskIsOwn: true, hasTasksUnder: false })).toBe(false);
		expect(canAttachOwnTask({ taskIsOwn: false, hasTasksUnder: true })).toBe(false);
	});
});

describe('closing (PRD 22 R13)', () => {
	const tasks = [
		{ id: 'q1', listStatus: 'holding' },
		{ id: 'l1', listStatus: 'on_list' },
		{ id: 'l2', listStatus: 'doing' },
		{ id: 'l3', listStatus: 'waiting' },
		{ id: 'd1', listStatus: 'done' },
		{ id: 'x1', listStatus: 'dropped' }
	];
	it('is blocked while tasks are on lists, and changes nothing', () => {
		expect(closeEffects(tasks, false)).toEqual({ blocked: ['l1', 'l2', 'l3'], effects: [] });
	});
	it('forced: tasks on lists become loose Next, queued tasks loose Later, closed tasks are left alone', () => {
		expect(closeEffects(tasks, true)).toEqual({
			blocked: [],
			effects: [
				{ taskId: 'l1', effect: 'loose_next' },
				{ taskId: 'l2', effect: 'loose_next' },
				{ taskId: 'l3', effect: 'loose_next' },
				{ taskId: 'q1', effect: 'loose_later' }
			]
		});
	});
	it('with nothing on a list no force is needed: queued tasks become loose Later', () => {
		expect(closeEffects([tasks[0], tasks[4]], false)).toEqual({ blocked: [], effects: [{ taskId: 'q1', effect: 'loose_later' }] });
	});
});

describe('plan history (PRD 22 R14)', () => {
	const now = new Date('2026-12-30T12:00:00Z');
	it('the first plan has nothing to push', () => {
		expect(planChange({ createdAt: '2026-12-01T00:00:00Z' }, 'p1', now)).toEqual({ planId: 'p1', planSince: now, push: null });
	});
	it('a new plan pushes the old one with the time it was in use', () => {
		const since = new Date('2026-12-10T00:00:00Z');
		expect(planChange({ planId: 'p1', planSince: since }, 'p2', now)).toEqual({ planId: 'p2', planSince: now, push: { planId: 'p1', from: since, to: now } });
	});
	it('the same plan again changes nothing; null takes the plan off and keeps it in history', () => {
		expect(planChange({ planId: 'p1' }, 'p1', now)).toBeNull();
		expect(planChange({ planId: 'p1' }, null, now)).toMatchObject({ planId: null, planSince: null, push: { planId: 'p1', to: now } });
	});
});

describe('the Now load and active goals (PRD 23 R2, R3)', () => {
	it('counts on_list and doing; not waiting, routine or review items', () => {
		expect(
			nowLoad([
				{ listStatus: 'on_list' },
				{ listStatus: 'doing' },
				{ listStatus: 'waiting' },
				{ listStatus: 'on_list', routine: { kind: 'cleaning' } },
				{ listStatus: 'doing', review: { sessionId: 's1' } },
				{ listStatus: 'done' },
				{ listStatus: 'holding' }
			])
		).toBe(2);
	});
	it('active goals (PRD 23 R22): Now goals the person has a task from on their list; a goal they only own does not count', () => {
		const goals = [
			{ id: 'g1', ownerId: 'u1' },
			{ id: 'g2', ownerId: 'u2' },
			{ id: 'g3', ownerId: 'u2' }
		];
		expect(activeGoalIds('u1', goals, ['g2', null, 'g9'])).toEqual(['g2']);
		expect(activeGoalIds('u1', goals, ['g1', 'g1', 'g2'])).toEqual(['g1', 'g2']);
		// Owns two, works on none.
		expect(activeGoalIds('u2', goals, [])).toEqual([]);
		expect(ownedGoalIds('u2', goals)).toEqual(['g2', 'g3']);
		expect(ownedGoalIds('u3', goals)).toEqual([]);
		expect(ownedGoalIds('', [{ id: 'g4', ownerId: null }])).toEqual([]);
	});
	it('needs a person (PRD 23 R21, R24): queued, nobody planned, and the goal’s owner does not do the work', () => {
		expect(needsPerson({ listStatus: 'holding', plannedFor: null }, { ownerDoesWork: false })).toBe(true);
		expect(needsPerson({ listStatus: 'holding' }, null)).toBe(true);
		expect(needsPerson({ listStatus: 'holding', plannedFor: { _id: 'u1' } }, {})).toBe(false);
		expect(needsPerson({ listStatus: 'holding', plannedFor: null }, { ownerDoesWork: true })).toBe(false);
		expect(needsPerson({ listStatus: 'on_list', plannedFor: null }, {})).toBe(false);
	});
	it('a goal view carries ownerDoesWork and the count of queued tasks needing a person', () => {
		const g = { _id: 'g1', title: 'Build wax filling system', status: 'open', horizon: 'now' };
		const counts = countByStatus(['holding', 'holding', 'holding']);
		expect(toGoalView(g, counts, { unassigned: 2 })).toMatchObject({ ownerDoesWork: false, unassigned: 2 });
		expect(toGoalView({ ...g, ownerDoesWork: true }, counts, { unassigned: 2 })).toMatchObject({ ownerDoesWork: true, unassigned: 0 });
		expect(toGoalView({ ...g, status: 'closed' }, counts, { unassigned: 2 })).toMatchObject({ unassigned: 0 });
		expect(toGoalView(g, counts)).toMatchObject({ unassigned: 0 });
	});
});

describe('isFlagged (PRD 23 R13)', () => {
	const now = new Date('2026-12-30T12:00:00Z');
	const old = '2026-09-01T00:00:00Z';
	it('Later, open and untouched for longer than the limit', () => {
		expect(isFlagged({ horizon: 'later', updatedAt: old }, now, 60)).toBe(true);
		expect(isFlagged({ horizon: 'later', updatedAt: '2026-12-01T00:00:00Z' }, now, 60)).toBe(false);
	});
	it('"Keep" restarts the clock', () => {
		expect(isFlagged({ horizon: 'later', updatedAt: old, laterReviewedAt: '2026-12-20T00:00:00Z' }, now, 60)).toBe(false);
	});
	it('never for Now or Next, nor for closed things', () => {
		expect(isFlagged({ horizon: 'next', updatedAt: old }, now, 60)).toBe(false);
		expect(isFlagged({ horizon: 'now', updatedAt: old }, now, 60)).toBe(false);
		expect(isFlagged({ horizon: 'later', open: false, updatedAt: old }, now, 60)).toBe(false);
	});
	it('follows the setting', () => {
		expect(isFlagged({ horizon: 'later', updatedAt: '2026-12-01T00:00:00Z' }, now, 14)).toBe(true);
	});
});

describe('task order under a goal (PRD 22 R7)', () => {
	it('on lists first (doing, on_list, waiting), then queued by goal order, then done newest first', () => {
		const t = (id: string, listStatus: string, goalOrder: number, closedAt = 0) => ({ id, listStatus, goalOrder, closedAt });
		const out = orderGoalTasks([t('q2', 'holding', 5), t('d1', 'done', 1, 100), t('w', 'waiting', 2), t('q1', 'holding', 3), t('o', 'on_list', 9), t('d2', 'done', 2, 200), t('g', 'doing', 8), t('x', 'dropped', 1)]);
		expect(out.map((r) => r.id)).toEqual(['g', 'o', 'w', 'q1', 'q2', 'd2', 'd1']);
	});
	it('keeps at most 50 done tasks', () => {
		const many = Array.from({ length: 70 }, (_, i) => ({ id: `d${i}`, listStatus: 'done', goalOrder: i, closedAt: i }));
		expect(orderGoalTasks(many)).toHaveLength(50);
	});
});

describe('input and views', () => {
	it('a goal title is 1 to 80 characters, whitespace collapsed', () => {
		expect(cleanGoalTitle('  Build   wax filling system ')).toBe('Build wax filling system');
		expect(() => cleanGoalTitle('')).toThrow(GoalError);
		expect(() => cleanGoalTitle('x'.repeat(81))).toThrow(GoalError);
	});
	it('an output over 600 characters is refused, not cut', () => {
		expect(cleanOutput('  ')).toBeNull();
		expect(() => cleanOutput('x'.repeat(601))).toThrow(GoalError);
	});
	it('a goal view carries the contract fields', () => {
		const v = toGoalView(
			{ _id: 'g1', number: 'GOAL-001', title: 'Build wax filling system', owner: { _id: 'u1', username: 'jacob' }, horizon: 'now', rank: 2, status: 'open', cycle: 2, checks: [], createdAt: new Date(0), updatedAt: new Date(0) },
			countByStatus([])
		);
		// A new Now goal with no task ever closed does not ask for a check.
		expect(v).toMatchObject({ id: 'g1', number: 'GOAL-001', output: null, owner: { _id: 'u1', username: 'jacob' }, horizon: 'now', rank: 2, status: 'open', plan: null, cycle: 2, needsCheck: false, flagged: false, closedAt: null, closeNote: null });
		expect(toGoalView({ _id: 'g1', title: 'x', horizon: 'now', status: 'open' }, countByStatus(['done']), { lastTaskClosedAt: new Date() }).needsCheck).toBe(true);
	});
});

describe('amendment 1 (PRD 22 R20, R21; PRD 23 R19, R20)', () => {
	it('a goal has been in Now when it is there or was stamped', () => {
		expect(hasBeenNow({ horizon: 'now' })).toBe(true);
		expect(hasBeenNow({ horizon: 'next', everNow: true })).toBe(true);
		expect(hasBeenNow({ horizon: 'next' })).toBe(false);
	});
	it('front goes before every open task in the order given; end follows the last task', () => {
		expect(ordersFor('end', [2, 3], [1, 2, 3], 2)).toEqual([4, 5]);
		expect(ordersFor('front', [2, 3], [1, 2, 3], 2)).toEqual([0, 1]);
		expect(ordersFor('front', [1], [1], 1)).toEqual([0]);
		expect(ordersFor('front', [], [], 2)).toEqual([1, 2]);
		expect(ordersFor('end', [], [], 1)).toEqual([1]);
		// Nothing open, only finished tasks: still after them, so history keeps its order.
		expect(ordersFor('front', [], [1, 2], 1)[0]).toBeGreaterThan(2);
	});
	it('a task with no estimate counts as one day', () => {
		expect(planDays(undefined)).toBe(1);
		expect(planDays(null)).toBe(1);
		expect(planDays(0)).toBe(1);
		expect(planDays(0.25)).toBe(0.25);
		expect(planDays(3)).toBe(3);
	});

	const at = (s: string) => new Date(s);
	const span = (from: string, to: string): [number, number] => [at(from).getTime(), at(to).getTime()];
	// America/Chicago is UTC−6 in December: 15:00Z = 09:00 lab time.
	it('doing stretches come from the transitions; an open one ends at the given time', () => {
		const t = [
			{ toStatus: 'ready', timestamp: at('2026-12-21T14:00:00Z') },
			{ toStatus: 'wip', timestamp: at('2026-12-21T15:00:00Z') },
			{ toStatus: 'waiting', timestamp: at('2026-12-21T17:00:00Z') },
			{ toStatus: 'wip', timestamp: at('2026-12-22T15:00:00Z') }
		];
		expect(doingIntervals(t, at('2026-12-22T16:00:00Z'))).toEqual([span('2026-12-21T15:00:00Z', '2026-12-21T17:00:00Z'), span('2026-12-22T15:00:00Z', '2026-12-22T16:00:00Z')]);
		expect(doingIntervals([], at('2026-12-22T16:00:00Z'))).toEqual([]);
		expect(doingIntervals(null, at('2026-12-22T16:00:00Z'))).toEqual([]);
	});
	it('actual days: working hours only, quarter-day steps, at least a quarter', () => {
		expect(actualDaysOf([])).toBeNull();
		expect(actualDaysOf([span('2026-12-21T15:00:00Z', '2026-12-21T15:05:00Z')])).toBe(0.25); // five minutes
		expect(actualDaysOf([span('2026-12-21T15:00:00Z', '2026-12-21T19:00:00Z')])).toBe(0.5); // 09:00–13:00
		expect(actualDaysOf([span('2026-12-21T14:00:00Z', '2026-12-21T23:00:00Z')])).toBe(1); // a whole day is one day
		expect(actualDaysOf([span('2026-12-21T22:00:00Z', '2026-12-22T16:00:00Z')])).toBe(0.5); // 16:00 Monday to 10:00 Tuesday: the night is not work
		expect(actualDaysOf([span('2026-12-18T15:00:00Z', '2026-12-21T19:00:00Z')])).toBe(1.75); // Friday 09:00–17:00 plus Monday 08:00–13:00: the weekend is not work
		expect(actualDaysOf([span('2026-12-19T15:00:00Z', '2026-12-19T19:00:00Z')])).toBe(0.25); // Saturday only: the minimum
		expect(actualDaysOf([span('2026-12-21T15:00:00Z', '2026-12-21T17:00:00Z'), span('2026-12-22T15:00:00Z', '2026-12-22T17:00:00Z')])).toBe(0.5); // two stretches add up
	});
	it('size accuracy: the median of actual over estimate for the last 30 with both', () => {
		expect(sizeAccuracyOf([])).toEqual({ ratio: null, count: 0 });
		expect(sizeAccuracyOf([{ estimateDays: 1, actualDays: 2 }, { estimateDays: 1 }, { actualDays: 3 }, { estimateDays: 0, actualDays: 1 }])).toEqual({ ratio: 2, count: 1 });
		expect(sizeAccuracyOf([{ estimateDays: 1, actualDays: 1 }, { estimateDays: 1, actualDays: 2 }, { estimateDays: 0.5, actualDays: 2 }])).toEqual({ ratio: 2, count: 3 });
		expect(sizeAccuracyOf([{ estimateDays: 1, actualDays: 1 }, { estimateDays: 1, actualDays: 2 }])).toEqual({ ratio: 1.5, count: 2 });
		const many = Array.from({ length: 40 }, (_, i) => ({ estimateDays: 1, actualDays: i < 30 ? 1 : 9, doneAt: new Date(2026, 11, 30, 0, 40 - i) }));
		expect(sizeAccuracyOf(many)).toEqual({ ratio: 1, count: 30 }); // the ten oldest are left out
	});
});
