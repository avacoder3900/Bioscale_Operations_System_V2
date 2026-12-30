import { describe, expect, it } from 'vitest';
import { BALANCE_AGENT, BALANCE_HANDS_ON, TOO_BIG, buildNowPlan, type NowPlanInputs, type PlanGoal, type PlanListItem, type PlanPerson, type PlanTask } from './now-plan';

const caps = { now: 6 };
const DAY = '2026-12-31';
const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
const gone = { _id: 'u9', username: 'former' };

const item = (over: Partial<PlanListItem> = {}): PlanListItem => ({ id: `i${Math.random()}`, listStatus: 'on_list', workMode: 'either', routine: false, review: false, goalId: null, ...over });
const person = (p: { _id: string; username: string }, items: PlanListItem[] = []): PlanPerson => ({ ...p, items });
/** A list that already holds one agent and one hands-on task, so the balance rule stays out of the way. */
const balanced = (n = 2): PlanListItem[] => [item({ workMode: 'agent' }), item({ workMode: 'hands_on' }), ...Array.from({ length: Math.max(0, n - 2) }, () => item())];
const goal = (id: string, rank: number, owner: typeof jacob | null = jacob, over: Partial<PlanGoal> = {}): PlanGoal => ({
	id,
	number: `GOAL-00${rank}`,
	title: `Goal ${id}`,
	rank,
	owner,
	counts: { queued: 1, onLists: 0, doing: 0, waiting: 0, done: 0, dropped: 0 },
	checks: [],
	lastTaskClosedAt: null,
	...over
});
let n = 0;
/** Planned for jacob unless said otherwise: a task with no planned person is pulled for nobody (PRD 23 R21). */
const task = (id: string, goalId: string | null, goalOrder: number, over: Partial<PlanTask> = {}): PlanTask => ({
	id,
	trackingNumber: `TASK-${++n}`,
	title: 'Cut aluminum shim on the Cricut',
	goalId,
	goalOrder,
	plannedFor: jacob,
	workMode: 'either',
	check: { title: 'Cut aluminum shim on the Cricut', description: 'The shim sets the rail height.', dor: { deliverable: 'Three shims cut and measured.' } },
	blockedBy: [],
	pending: null,
	...over
});
const plan = (inputs: Partial<NowPlanInputs>, cap = caps) => buildNowPlan({ people: [], goals: [], queued: [], pending: [], ...inputs }, cap, DAY);
const ids = (p: ReturnType<typeof plan>, userId?: string) => p.pulls.filter((x) => !userId || x.userId === userId).map((x) => x.taskId);

describe('buildNowPlan: filling slots (PRD 23 R5)', () => {
	it('fills free slots from the goals in rank order, one task per goal in turn, each goal in goal order', () => {
		const p = plan({
			people: [person(jacob, balanced(2))],
			goals: [goal('g2', 2), goal('g1', 1)],
			queued: [task('b2', 'g2', 2), task('a2', 'g1', 2), task('a1', 'g1', 1), task('b1', 'g2', 1), task('a3', 'g1', 3)]
		});
		expect(p.day).toBe(DAY);
		expect(ids(p)).toEqual(['a1', 'b1', 'a2', 'b2']);
		expect(p.pulls[0]).toMatchObject({ userId: 'u1', username: 'jacob', goalId: 'g1' });
		expect(p.pulls[0].reason).toBe('Next under GOAL-001 Goal g1.');
	});
	it('stops at the cap: free slots = cap − load, never below zero', () => {
		const queued = [task('a1', 'g1', 1), task('a2', 'g1', 2), task('a3', 'g1', 3)];
		expect(ids(plan({ people: [person(jacob, balanced(5))], goals: [goal('g1', 1)], queued }))).toEqual(['a1']);
		expect(ids(plan({ people: [person(jacob, balanced(6))], goals: [goal('g1', 1)], queued }))).toEqual([]);
		expect(ids(plan({ people: [person(jacob, balanced(9))], goals: [goal('g1', 1)], queued }))).toEqual([]);
	});
	it('waiting, routine and review items do not take a slot', () => {
		const items = [...balanced(4), item({ listStatus: 'waiting' }), item({ routine: true }), item({ review: true })];
		const p = plan({ people: [person(jacob, items)], goals: [goal('g1', 1)], queued: [task('a1', 'g1', 1), task('a2', 'g1', 2), task('a3', 'g1', 3)] });
		expect(ids(p)).toEqual(['a1', 'a2']);
	});
	it('a queued task goes to its planned person, whoever owns the goal', () => {
		const p = plan({
			people: [person(jacob, balanced()), person(ale, balanced())],
			goals: [goal('g1', 1, jacob)],
			queued: [task('mine', 'g1', 1), task('theirs', 'g1', 2, { plannedFor: ale })]
		});
		expect(ids(p, 'u1')).toEqual(['mine']);
		expect(ids(p, 'u2')).toEqual(['theirs']);
		expect(p.unassigned).toEqual([]);
	});
	it('ignores queued tasks whose goal is not in Now', () => {
		expect(ids(plan({ people: [person(jacob, balanced())], goals: [goal('g1', 1)], queued: [task('x', 'g-next', 1)] }))).toEqual([]);
	});
	it('proposes nothing to remove and changes no input', () => {
		const inputs = { people: [person(jacob, balanced(8))], goals: [goal('g1', 1)], queued: [task('a1', 'g1', 1)], pending: [] };
		const before = JSON.stringify(inputs);
		const p = buildNowPlan(inputs, caps, DAY);
		expect(Object.keys(p).sort()).toEqual(['day', 'days', 'needsCheck', 'overCap', 'pulls', 'room', 'skipped', 'unassigned']);
		expect(JSON.stringify(inputs)).toBe(before);
	});
});

describe('buildNowPlan: skips, each with its reason (R6, R16)', () => {
	const run = (t: PlanTask, people = [person(jacob, balanced())], goals = [goal('g1', 1)]) => plan({ people, goals, queued: [t, task('ok', 'g1', 9)] });
	it('fails the task standard', () => {
		const p = run(task('bad', 'g1', 1, { check: { title: 'Cut aluminum shim on the Cricut', description: '' } }));
		expect(ids(p)).toEqual(['ok']);
		expect(p.skipped).toEqual([expect.objectContaining({ taskId: 'bad', goalId: 'g1', reason: 'Needs a description and done criteria first.' })]);
	});
	it('blocked by an open task', () => {
		const p = run(task('blocked', 'g1', 1, { blockedBy: ['TASK-77'] }));
		expect(ids(p)).toEqual(['ok']);
		expect(p.skipped[0]).toMatchObject({ taskId: 'blocked', reason: 'Blocked by TASK-77.' });
	});
	it('its person is inactive', () => {
		const p = run(task('lost', 'g1', 1, { plannedFor: gone }));
		expect(ids(p)).toEqual(['ok']);
		expect(p.skipped[0]).toMatchObject({ taskId: 'lost', reason: 'former is not active.' });
	});
	it('an inactive goal owner who does the work, with no planned person', () => {
		const p = plan({ people: [person(jacob, balanced())], goals: [goal('g1', 1, gone, { ownerDoesWork: true })], queued: [task('a1', 'g1', 1, { plannedFor: null })] });
		expect(ids(p)).toEqual([]);
		expect(p.skipped[0].reason).toBe('former is not active.');
	});
	it('nobody to give it to', () => {
		const p = plan({ people: [person(jacob, balanced())], goals: [goal('g1', 1, null, { ownerDoesWork: true })], queued: [task('a1', 'g1', 1, { plannedFor: null })] });
		expect(p.skipped[0].reason).toMatch(/^Nobody to give it to/);
	});
	it('over a day with no steps: too big', () => {
		const big = task('big', 'g1', 1);
		big.check = { ...big.check, estimateDays: 3 };
		const p = run(big);
		expect(ids(p)).toEqual(['ok']);
		expect(p.skipped[0]).toMatchObject({ taskId: 'big', reason: TOO_BIG });
		expect(TOO_BIG).toBe('Too big for one day; needs steps.');
	});
	it('over a day with steps is pulled', () => {
		const big = task('big', 'g1', 1);
		big.check = { ...big.check, estimateDays: 3, deliverables: [{ _id: 'd1' }] };
		expect(ids(run(big))).toEqual(['big', 'ok']);
	});
	it('a skipped task is reported even when the person has no free slot', () => {
		const p = run(task('blocked', 'g1', 1, { blockedBy: ['TASK-77'] }), [person(jacob, balanced(6))]);
		expect(ids(p)).toEqual([]);
		expect(p.skipped.map((s) => s.taskId)).toEqual(['blocked']);
	});
});

describe('buildNowPlan: balance (R6a)', () => {
	it('a list with no agent work gets a queued agent task ahead of turn, and the reason says so', () => {
		const p = plan({
			people: [person(jacob, [item({ workMode: 'hands_on' }), item({ workMode: 'hands_on' })])],
			goals: [goal('g1', 1), goal('g2', 2)],
			queued: [task('a1', 'g1', 1), task('a2', 'g1', 2), task('b1', 'g2', 1), task('agent', 'g2', 2, { workMode: 'agent' })]
		});
		expect(ids(p)).toEqual(['agent', 'a1', 'b1', 'a2']);
		expect(p.pulls[0].reason).toBe(BALANCE_AGENT);
		expect(BALANCE_AGENT).toBe('Gives you agent work to run beside the hands-on tasks.');
	});
	it('the same for hands-on work', () => {
		const p = plan({
			people: [person(jacob, [item({ workMode: 'agent' })])],
			goals: [goal('g1', 1)],
			queued: [task('a1', 'g1', 1), task('hands', 'g1', 2, { workMode: 'hands_on' })]
		});
		expect(ids(p)).toEqual(['hands', 'a1']);
		expect(p.pulls[0].reason).toBe(BALANCE_HANDS_ON);
	});
	it('an empty list gets one of each first', () => {
		const p = plan({
			people: [person(jacob)],
			goals: [goal('g1', 1)],
			queued: [task('a1', 'g1', 1), task('agent', 'g1', 2, { workMode: 'agent' }), task('hands', 'g1', 3, { workMode: 'hands_on' })]
		});
		expect(ids(p)).toEqual(['agent', 'hands', 'a1']);
	});
	it('a skipped agent task is not used for balance, and a list that has agent work is left in turn', () => {
		const skippedAgent = plan({
			people: [person(jacob, [item({ workMode: 'hands_on' })])],
			goals: [goal('g1', 1)],
			queued: [task('a1', 'g1', 1), task('agent', 'g1', 2, { workMode: 'agent', blockedBy: ['TASK-1'] })]
		});
		expect(ids(skippedAgent)).toEqual(['a1']);
		const hasAgent = plan({ people: [person(jacob, balanced())], goals: [goal('g1', 1)], queued: [task('a1', 'g1', 1), task('agent', 'g1', 2, { workMode: 'agent' })] });
		expect(ids(hasAgent)).toEqual(['a1', 'agent']);
	});
	it('no balance pull without a free slot', () => {
		const p = plan({ people: [person(jacob, Array.from({ length: 6 }, () => item({ workMode: 'hands_on' })))], goals: [goal('g1', 1)], queued: [task('agent', 'g1', 1, { workMode: 'agent' })] });
		expect(ids(p)).toEqual([]);
	});
});

describe('buildNowPlan: pending placements come first (R6c)', () => {
	const pend = (id: string, at: string, over: Partial<PlanTask> = {}) => task(id, null, 0, { plannedFor: ale, pending: { by: 'jacob', at }, ...over });
	it('take the person’s first slots, oldest ask first, before any goal work', () => {
		const p = plan({
			people: [person(ale, balanced(4))],
			goals: [goal('g1', 1, ale)],
			queued: [task('a1', 'g1', 1, { plannedFor: ale })],
			pending: [pend('p2', '2026-12-30T15:00:00Z'), pend('p1', '2026-12-30T09:00:00Z')]
		});
		expect(ids(p)).toEqual(['p1', 'p2']);
		expect(p.pulls[0]).toMatchObject({ userId: 'u2', goalId: null, reason: 'jacob asked for this during the day.' });
	});
	it('wait for a person, not for the task standard; a blocked or ownerless one is skipped', () => {
		const p = plan({
			people: [person(ale, balanced())],
			pending: [pend('thin', '1', { check: { title: 'Tips' } }), pend('blocked', '2', { blockedBy: ['TASK-5'] }), pend('lost', '3', { plannedFor: gone })]
		});
		expect(ids(p)).toEqual(['thin']);
		expect(p.skipped.map((s) => [s.taskId, s.reason])).toEqual([
			['blocked', 'Blocked by TASK-5.'],
			['lost', 'former is not active.']
		]);
	});
	it('a pending task that is also queued under a goal is pulled once, for its planned person', () => {
		const both = pend('x', '1', { goalId: 'g1' });
		const p = plan({ people: [person(jacob, balanced()), person(ale, balanced())], goals: [goal('g1', 1, jacob)], queued: [both], pending: [both] });
		expect(p.pulls.map((x) => [x.taskId, x.userId])).toEqual([['x', 'u2']]);
	});
	it('zero free slots: nothing is pulled, pending or not', () => {
		const p = plan({ people: [person(ale, balanced(6))], goals: [goal('g1', 1, ale)], queued: [task('a1', 'g1', 1, { plannedFor: ale })], pending: [pend('p1', '1')] });
		expect(p.pulls).toEqual([]);
	});
});

describe('buildNowPlan: amendment 1 (R18, R19)', () => {
	it('R18: a task put at the front of a goal’s queue is the next one pulled for that goal', () => {
		const p = plan({
			people: [person(jacob, balanced(5))],
			goals: [goal('g1', 1)],
			queued: [task('a1', 'g1', 1), task('a2', 'g1', 2), task('front', 'g1', 0)]
		});
		expect(ids(p)).toEqual(['front']);
	});
	it('R19: a task with no estimate is not skipped and counts as one day', () => {
		const sized = task('sized', 'g1', 2);
		sized.check = { ...sized.check, estimateDays: 0.5 };
		const p = plan({ people: [person(jacob, balanced()), person(ale, balanced())], goals: [goal('g1', 1)], queued: [task('plain', 'g1', 1), sized, task('more', 'g1', 3)] });
		expect(ids(p)).toEqual(['plain', 'sized', 'more']);
		expect(p.skipped).toEqual([]);
		expect(p.days).toEqual([{ userId: 'u1', username: 'jacob', tasks: 3, days: 2.5, unestimated: 2 }]);
	});
});

describe('buildNowPlan: over the cap and goals to check (R6b)', () => {
	it('lists people whose load is above the cap, and takes nothing off their list', () => {
		const p = plan({ people: [person(jacob, balanced(8)), person(ale, balanced(6))], goals: [goal('g1', 1)], queued: [task('a1', 'g1', 1)] });
		expect(p.overCap).toEqual([{ username: 'jacob', open: 8, cap: 6 }]);
		expect(p.pulls).toEqual([]);
	});
	it('follows the cap setting', () => {
		const p = plan({ people: [person(jacob, balanced(4))], goals: [goal('g1', 1)], queued: [task('a1', 'g1', 1)] }, { now: 3 });
		expect(p.overCap).toEqual([{ username: 'jacob', open: 4, cap: 3 }]);
	});
	it('names Now goals whose tasks ran out; a new goal with no task ever closed is not named', () => {
		const none = { queued: 0, onLists: 0, doing: 0, waiting: 0, done: 2, dropped: 0 };
		const p = plan({
			people: [person(jacob)],
			goals: [
				goal('empty', 1, jacob, { counts: none, lastTaskClosedAt: '2026-12-29T10:00:00Z' }),
				goal('brand-new', 4, jacob, { counts: { ...none, done: 0 } }),
				goal('busy', 2),
				goal('answered', 3, jacob, { counts: none, checks: [{ at: '2026-12-30T10:00:00Z' }], lastTaskClosedAt: '2026-12-29T10:00:00Z' })
			]
		});
		expect(p.needsCheck).toEqual(['empty']);
	});
});

describe('buildNowPlan: amendment 2, owning a goal is not doing its tasks (R21, R23)', () => {
	const rachel = { _id: 'u4', username: 'rachel' };
	const bare = (id: string, goalId: string, order: number, over: Partial<PlanTask> = {}) => task(id, goalId, order, { plannedFor: null, ...over });

	it('R21: a queued task with no planned person is not pulled for the goal’s owner; it is listed as unassigned and not as skipped', () => {
		const p = plan({ people: [person(jacob, balanced())], goals: [goal('g1', 1, jacob)], queued: [bare('a1', 'g1', 1), bare('a2', 'g1', 2), bare('a3', 'g1', 3)] });
		expect(p.pulls).toEqual([]);
		expect(p.unassigned.map((u) => [u.taskId, u.goalId])).toEqual([
			['a1', 'g1'],
			['a2', 'g1'],
			['a3', 'g1']
		]);
		expect(p.unassigned[0]).toMatchObject({ title: 'Cut aluminum shim on the Cricut' });
		expect(p.skipped).toEqual([]);
	});
	it('R21: naming a person on one pulls that one for them and leaves the rest unassigned', () => {
		const p = plan({
			people: [person(jacob, balanced()), person(rachel)],
			goals: [goal('g1', 1, jacob)],
			queued: [bare('a1', 'g1', 1), bare('a2', 'g1', 2, { plannedFor: rachel }), bare('a3', 'g1', 3)]
		});
		expect(p.pulls.map((x) => [x.taskId, x.username])).toEqual([['a2', 'rachel']]);
		expect(p.unassigned.map((u) => u.taskId)).toEqual(['a1', 'a3']);
	});
	it('R21: unassigned tasks come in goal rank order, each goal’s queue in order; a blocked or thin one is still unassigned first', () => {
		const p = plan({
			people: [person(jacob, balanced())],
			goals: [goal('g2', 2), goal('g1', 1)],
			queued: [bare('b1', 'g2', 1), bare('a2', 'g1', 2, { blockedBy: ['TASK-9'] }), bare('a1', 'g1', 1, { check: { title: 'Tips' } }), bare('x', 'g-next', 1)]
		});
		expect(p.unassigned.map((u) => u.taskId)).toEqual(['a1', 'a2', 'b1']);
		expect(p.skipped).toEqual([]);
	});
	it('R21 exception: a goal whose owner does the work keeps the fallback to the owner', () => {
		const p = plan({
			people: [person(jacob, balanced()), person(ale, balanced())],
			goals: [goal('g1', 1, ale, { ownerDoesWork: true }), goal('g2', 2, ale)],
			queued: [bare('a1', 'g1', 1), bare('a2', 'g1', 2, { plannedFor: jacob }), bare('b1', 'g2', 1)]
		});
		expect(ids(p, 'u2')).toEqual(['a1']);
		expect(ids(p, 'u1')).toEqual(['a2']);
		expect(p.unassigned.map((u) => u.taskId)).toEqual(['b1']);
	});
	it('R21: a pending placement is for its planned person and is never unassigned', () => {
		const asked = task('p1', 'g1', 1, { plannedFor: ale, pending: { by: 'jacob', at: '2026-12-30T09:00:00Z' } });
		const p = plan({ people: [person(ale, balanced())], goals: [goal('g1', 1, jacob)], queued: [asked], pending: [asked] });
		expect(ids(p)).toEqual(['p1']);
		expect(p.unassigned).toEqual([]);
	});
	it('R23: room lists every active person below the cap, with their load once the pulls are placed; people with nothing planned are included', () => {
		const p = plan({
			people: [person(jacob, balanced(4)), person(ale, balanced(6)), person(rachel), person(gone, balanced(8))],
			goals: [goal('g1', 1, jacob)],
			queued: [task('a1', 'g1', 1), bare('a2', 'g1', 2)]
		});
		expect(p.room).toEqual([
			{ userId: 'u1', username: 'jacob', open: 5, cap: 6 },
			{ userId: 'u4', username: 'rachel', open: 0, cap: 6 }
		]);
		expect(p.overCap).toEqual([{ username: 'former', open: 8, cap: 6 }]);
	});
	it('R23: a person the plan fills to the cap has no room; waiting, routine and review items leave room', () => {
		const queued = [task('a1', 'g1', 1), task('a2', 'g1', 2), task('a3', 'g1', 3)];
		expect(plan({ people: [person(jacob, balanced(4))], goals: [goal('g1', 1)], queued }).room).toEqual([]);
		const idle = [item({ listStatus: 'waiting' }), item({ routine: true }), item({ review: true })];
		expect(plan({ people: [person(jacob, idle)] }, { now: 3 }).room).toEqual([{ userId: 'u1', username: 'jacob', open: 0, cap: 3 }]);
	});
});
