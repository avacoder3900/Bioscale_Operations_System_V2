import { describe, expect, it } from 'vitest';
import {
	GOAL_ACTIONS,
	GoalError,
	activeGoalIds,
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
	toGoalView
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
	it('an open Now goal with nothing queued and nothing on a list needs a check', () => {
		expect(goalNeedsCheck(now, empty)).toBe(true);
	});
	it('not while work is queued or on a list', () => {
		expect(goalNeedsCheck(now, { queued: 1, onLists: 0 })).toBe(false);
		expect(goalNeedsCheck(now, { queued: 0, onLists: 2 })).toBe(false);
	});
	it('not for Next, Later or closed goals', () => {
		expect(goalNeedsCheck({ ...now, horizon: 'next' }, empty)).toBe(false);
		expect(goalNeedsCheck({ ...now, horizon: 'later' }, empty)).toBe(false);
		expect(goalNeedsCheck({ ...now, status: 'closed' }, empty)).toBe(false);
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
	it('active goals: Now goals the person owns or has a task from on their list', () => {
		const goals = [
			{ id: 'g1', ownerId: 'u1' },
			{ id: 'g2', ownerId: 'u2' },
			{ id: 'g3', ownerId: 'u2' }
		];
		expect(activeGoalIds('u1', goals, ['g2', null, 'g9'])).toEqual(['g1', 'g2']);
		expect(activeGoalIds('u3', goals, [])).toEqual([]);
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
		expect(v).toMatchObject({ id: 'g1', number: 'GOAL-001', output: null, owner: { _id: 'u1', username: 'jacob' }, horizon: 'now', rank: 2, status: 'open', plan: null, cycle: 2, needsCheck: true, flagged: false, closedAt: null, closeNote: null });
	});
});
