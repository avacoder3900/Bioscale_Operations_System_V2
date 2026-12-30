/** Hub PRD 25 §2: what the night is told about goals: the goals, the Now plan, loose work, the caps, and the goal on each list line. */
import { describe, it, expect } from 'vitest';
import { buildInput, byteLength, capInput, fallbackSummary, LIMITS, nowLoadOf, renderInput } from './gather';
import { goalDay, goalTask, listItem } from './goals-fixture';

describe('buildInput with goals', () => {
	const { input, known } = buildInput(goalDay());

	it('R1: open goals in Now and Next, by distance then rank, each with its queued tasks in goal order', () => {
		expect(input.goals.map((g) => [g.number, g.horizon, g.queued.map((t) => t.number)])).toEqual([
			['GOAL-001', 'now', ['TASK-11', 'TASK-12', 'TASK-13']],
			['GOAL-002', 'now', []],
			['GOAL-003', 'next', ['TASK-19']]
		]);
		expect(input.goals[0]).toMatchObject({ goalId: 'g1', title: 'Build wax filling system', output: 'Build wax filling system exists.', owner: 'alejandro', rank: 1, cycle: 1, counts: { queued: 3, onLists: 1, doing: 1, done: 2 } });
		expect(input.goals[0].queued[0]).toEqual({ taskId: 'q1', number: 'TASK-11', title: 'Wire the pump', plannedFor: null, workMode: 'hands_on', estimateDays: 0.5, missing: [] });
		expect(input.goals[0].queued[2]).toMatchObject({ taskId: 'q3', plannedFor: 'andres', missing: ['done_when'] });
	});

	it('R2: the plan for tomorrow: pulls with reasons, skipped tasks with reasons, goals needing a check', () => {
		expect(input.nowPlan).toEqual({
			day: '2026-12-30',
			pulls: [
				{ taskId: 'q1', task: 'TASK-11 Wire the pump', username: 'alejandro', goalId: 'g1', reason: 'Next under GOAL-001.' },
				{ taskId: 'q2', task: 'TASK-12 Write the dosing test', username: 'alejandro', goalId: 'g1', reason: 'Gives you agent work to run beside the hands-on tasks.' }
			],
			skipped: [{ taskId: 'q3', task: 'TASK-13 Calibrate the nozzle', reason: 'Needs done criteria first.' }],
			overCap: [],
			needsCheck: ['g2']
		});
		expect(known.planPulls).toEqual([
			{ taskId: 'q1', username: 'alejandro', goalId: 'g1', reason: 'Next under GOAL-001.' },
			{ taskId: 'q2', username: 'alejandro', goalId: 'g1', reason: 'Gives you agent work to run beside the hands-on tasks.' }
		]);
	});

	it('R3: loose = holding with no goal: distance, age, flag, pending placement; a queued task is never loose', () => {
		expect(input.loose).toEqual([
			{ taskId: 'l3', number: 'TASK-23', title: 'Quote the second pump', distance: 'next', ageDays: 2, flagged: false, pendingFor: 'jacob' },
			{ taskId: 'l2', number: 'TASK-22', title: 'Sort the screw drawer', distance: 'later', ageDays: 151, flagged: true, pendingFor: null },
			{ taskId: 'l1', number: 'TASK-21', title: 'Buy small Wi-Fi scanner', distance: 'later', ageDays: 10, flagged: false, pendingFor: null }
		]);
	});

	it('R3: capped at 80, flagged first', () => {
		const old = { horizon: 'later', updatedAt: '2026-01-01T00:00:00.000Z' };
		const fresh = { horizon: 'later', updatedAt: '2026-12-29T00:00:00.000Z' };
		const holding = [...Array.from({ length: 100 }, (_, i) => listItem(`f${i}`, 500 + i, `Fresh ${i}`, { listStatus: 'holding', ...fresh })), ...Array.from({ length: 30 }, (_, i) => listItem(`o${i}`, 700 + i, `Old ${i}`, { listStatus: 'holding', ...old }))];
		const { input: many } = buildInput(goalDay({ holding }));
		expect(many.loose).toHaveLength(LIMITS.holding);
		expect(many.loose.slice(0, 30).every((l) => l.flagged)).toBe(true);
		expect(many.loose.slice(30).some((l) => l.flagged)).toBe(false);
	});

	it('R4: the three settings, and each person’s load and active-goal count', () => {
		expect(input.caps).toEqual({
			nowCap: 3,
			activeGoalCap: 3,
			laterFlagDays: 60,
			people: [
				// jacob: one item; owns GOAL-002. alejandro: one counted item (waiting and routine do not count); owns GOAL-001 and has a task of it.
				{ username: 'jacob', load: 1, activeGoals: 1, overCap: false },
				{ username: 'alejandro', load: 1, activeGoals: 1, overCap: false }
			]
		});
		expect(known.loadOf).toMatchObject({ jacob: { load: 1, cap: 3 }, alejandro: { load: 1, cap: 3 }, andres: { load: 0, cap: 3 } });
	});

	it('nowLoadOf: on the list or being done; not waiting, not routine, not a review item', () => {
		expect(nowLoadOf([{ listStatus: 'on_list' }, { listStatus: 'doing' }, { listStatus: 'waiting' }, { listStatus: 'on_list', routine: { kind: 'pm' } }, { listStatus: 'doing', review: { sessionId: 's' } }])).toBe(2);
	});

	it('R5: each list line carries its goal number', () => {
		expect(input.lists.find((l) => l.username === 'alejandro')!.items.map((t) => [t.number, t.goal])).toEqual([
			['TASK-5', 'GOAL-001'],
			['TASK-6', null]
		]);
	});

	it('known: the open goals of every distance, which are in Now, each task’s goal, work modes and sized tasks', () => {
		expect(known.goalIds!.sort()).toEqual(['g1', 'g2', 'g3', 'g4']);
		expect(known.nowGoalIds!.sort()).toEqual(['g1', 'g2']);
		expect(known.goalByNumber).toMatchObject({ 'GOAL-001': 'g1', 'GOAL-004': 'g4' });
		expect(known.goalLabel!.g1).toEqual({ number: 'GOAL-001', title: 'Build wax filling system' });
		expect(known.goalOf).toMatchObject({ t5: 'g1', t6: null, q1: 'g1', q9: 'g3', l1: null });
		expect(known.ownerOf).toMatchObject({ q1: null, q2: null, t5: 'alejandro' });
		expect(known.workModeOf).toMatchObject({ q2: 'agent', q1: 'hands_on' });
		expect(known.sized).toEqual(['q1']);
		// A Later goal's queued task was not sent, so a proposal cannot name it.
		expect(known.taskIds).not.toContain('q8');
	});

	it('renders the four new blocks', () => {
		const text = renderInput(input);
		for (const b of ['goals', 'now_plan', 'loose', 'caps']) expect(text).toContain(`<${b}>\n`);
		expect(text).not.toContain('<holding>');
		expect(text).toContain('"needsCheck":["g2"]');
	});

	it('a closed goal, or a plan pull for an unknown person or task, is left out', () => {
		const day = goalDay();
		day.goals![3].goal.status = 'closed';
		day.nowPlan!.pulls.push({ taskId: 'q1', userId: 'x', username: 'ghost', goalId: 'g1', reason: '' }, { taskId: 'nope', userId: 'u1', username: 'jacob', goalId: null, reason: '' });
		const out = buildInput(day);
		expect(out.input.goals.map((g) => g.goalId)).toEqual(['g2', 'g3']);
		expect(out.known.goalIds).not.toContain('g1');
		expect(out.input.nowPlan.pulls.map((p) => p.taskId)).toEqual(['q1', 'q2']); // the two real ones stay (their tasks are still known through the plan)
	});

	it('with no goal data the blocks are there and empty, and holding is all loose', () => {
		const { input: plain, known: k } = buildInput(goalDay({ goals: undefined, nowPlan: undefined, caps: undefined }));
		expect(plain.goals).toEqual([]);
		expect(plain.nowPlan).toEqual({ day: '2026-12-29', pulls: [], skipped: [], overCap: [], needsCheck: [] });
		expect(plain.loose.map((l) => l.taskId).sort()).toEqual(['l1', 'l2', 'l3', 'q1']);
		expect(plain.caps).toMatchObject({ nowCap: 6, activeGoalCap: 3, laterFlagDays: 60 });
		expect(k.goalIds).toEqual([]);
		expect(k.planPulls).toEqual([]);
	});

	it('the size cap cuts skipped tasks and the far end of a queue, never a pull', () => {
		const day = goalDay();
		day.goals![3].tasks = Array.from({ length: 30 }, (_, i) => goalTask(`z${i}`, 100 + i, `Queued task number ${i} with a long enough title to take room`, { goalOrder: i }));
		const { input: big } = buildInput(day);
		const out = capInput(big, 2500);
		expect(out.inputCut).toBe(true);
		expect(out.goals[0].queued.length).toBeLessThan(30);
		expect(out.goals[0].queued.length).toBeGreaterThanOrEqual(3);
		expect(out.nowPlan.pulls).toEqual(big.nowPlan.pulls);
		expect(byteLength(renderInput(out))).toBeLessThan(byteLength(renderInput(big)));
	});
});

describe('fallbackSummary with goals', () => {
	it('byGoal says what the plan pulls and which goal has nothing left; over-cap people are risks', () => {
		const day = goalDay();
		day.nowPlan!.overCap = [{ username: 'jacob', open: 8, cap: 3 }];
		const s = fallbackSummary(buildInput(day).input);
		expect(s.byGoal).toEqual([
			{ goalId: 'g1', number: 'GOAL-001', title: 'Build wax filling system', moved: [], next: ['TASK-11 Wire the pump → alejandro', 'TASK-12 Write the dosing test → alejandro'], blocked: [] },
			{ goalId: 'g2', number: 'GOAL-002', title: 'Ship validation lot', moved: [], next: [], blocked: ['No work left under this goal.'] }
		]);
		expect(s.risks).toEqual(['jacob has 8 on their list; the cap is 3.']);
	});
});

describe('<size_history> (PRD 25 R19)', () => {
	const history = {
		team: { ratio: 2.137, count: 12 },
		people: [
			{ username: 'Alejandro', ratio: 2.5, count: 7 },
			{ username: 'jacob', ratio: null, count: 0 },
			{ username: 'ghost', ratio: 1, count: 3 }
		],
		recent: [
			{ trackingNumber: 'TASK-50', title: 'Cut the  rig plate', owner: 'alejandro', estimateDays: 0.5, actualDays: 1.25 },
			{ trackingNumber: 'TASK-51', title: 'No actual', owner: 'jacob', estimateDays: 1, actualDays: null },
			...Array.from({ length: 30 }, (_, i) => ({ trackingNumber: `TASK-${60 + i}`, title: `Finished ${i}`, owner: 'jacob', estimateDays: 1, actualDays: 2 }))
		]
	};
	it('carries the team’s and each known person’s accuracy and at most 20 finished tasks that had both numbers', () => {
		const { input } = buildInput({ ...goalDay(), sizeHistory: history });
		expect(input.sizeHistory.team).toEqual({ ratio: 2.14, count: 12 });
		expect(input.sizeHistory.people).toEqual([{ username: 'alejandro', ratio: 2.5, count: 7 }]);
		expect(input.sizeHistory.recent).toHaveLength(20);
		expect(input.sizeHistory.recent[0]).toEqual({ number: 'TASK-50', title: 'Cut the rig plate', owner: 'alejandro', estimateDays: 0.5, actualDays: 1.25 });
		expect(input.sizeHistory.recent.some((t) => t.title === 'No actual')).toBe(false);
	});
	it('renders as a block after <caps>: one line of accuracy, then one line per task', () => {
		const text = renderInput(buildInput({ ...goalDay(), sizeHistory: history }).input);
		const block = text.split('<size_history>\n')[1].split('\n</size_history>')[0].split('\n').map((l) => JSON.parse(l));
		expect(block[0]).toEqual({ team: { ratio: 2.14, count: 12 }, people: [{ username: 'alejandro', ratio: 2.5, count: 7 }] });
		expect(block).toHaveLength(21);
		expect(text.indexOf('<size_history>')).toBeGreaterThan(text.indexOf('<caps>'));
	});
	it('with no history the block says so and nothing else changes', () => {
		const { input } = buildInput(goalDay());
		expect(input.sizeHistory).toEqual({ team: { ratio: null, count: 0 }, people: [], recent: [] });
		expect(renderInput(input)).toContain('<size_history>\n{"team":{"ratio":null,"count":0},"people":[]}\n</size_history>');
	});
});
