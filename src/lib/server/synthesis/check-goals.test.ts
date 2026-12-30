/** checkSynthesis for the goal-aware types (hub PRD 25 R6), the draft with no model (R8), and the reviewer's edits. */
import { describe, it, expect } from 'vitest';
import { CHECK_LIMITS, checkEdit, checkSynthesis, EDITABLE, planProposals } from './check';
import { buildInput } from './gather';
import { goalDay } from './goals-fixture';
import { PROPOSAL_TYPES_V2 } from './prompt';

const { known } = buildInput(goalDay());
const blank = {
	taskId: '', username: '', title: '', description: '', doneWhen: '', waitingOn: '', order: [], missing: '', reason: 'Because the note says so.', sources: [],
	goalId: '', days: 0, parts: [], otherTaskId: '', outcome: '', output: '', taskIds: []
};
const answer = (proposals: any[], more: Record<string, unknown> = {}) => ({ headline: 'Heater is mounted.', byPerson: [], byGoal: [], decisions: [], risks: [], proposals, ...more });
const check = (proposals: any[], k = known) => checkSynthesis(answer(proposals), k);
const one = (p: Record<string, unknown>, k = known) => check([{ ...blank, ...p }], k);

describe('checkSynthesis, goal-aware types', () => {
	it('every v2 type has an entry in EDITABLE', () => {
		expect(Object.keys(EDITABLE).sort()).toEqual([...PROPOSAL_TYPES_V2].sort());
	});

	it('add_task: keeps the goal it serves (by id or GOAL number); with no goal it is loose', () => {
		const r = check([
			{ ...blank, type: 'add_task', title: 'Order pump tubing', goalId: 'g1' },
			{ ...blank, type: 'add_task', title: 'Print nozzle jig', goalId: 'goal-003' },
			{ ...blank, type: 'add_task', title: 'Tidy the cable drawer' }
		]);
		expect(r.proposals.map((p) => [p.type, p.goalId, p.payload.title])).toEqual([
			['add_task', 'g1', 'Order pump tubing'],
			['add_task', 'g3', 'Print nozzle jig'],
			['add_task', null, 'Tidy the cable drawer']
		]);
		expect(r.dropped).toBe(0);
	});

	it('a proposal naming an unknown goal is dropped and counted, whatever its type', () => {
		const r = check([
			{ ...blank, type: 'add_task', title: 'Order pump tubing', goalId: 'g99' },
			{ ...blank, type: 'attach_to_goal', taskId: 'l1', goalId: 'GOAL-999' },
			{ ...blank, type: 'goal_check', goalId: 'made-up', outcome: 'met' },
			{ ...blank, type: 'mark_done', taskId: 't5', goalId: 'nope' }
		]);
		expect(r.proposals).toEqual([]);
		expect(r.dropped).toBe(4);
	});

	it('attach_to_goal: a loose task and an open goal; a task that already has a goal is dropped', () => {
		expect(one({ type: 'attach_to_goal', taskId: 'TASK-21', goalId: 'g1' }).proposals[0]).toMatchObject({ type: 'attach_to_goal', taskId: 'l1', goalId: 'g1', username: null, payload: {} });
		expect(one({ type: 'attach_to_goal', taskId: 'q1', goalId: 'g3' }).dropped).toBe(1);
		expect(one({ type: 'attach_to_goal', taskId: 'l1' }).dropped).toBe(1);
	});

	it('pull_to_now: a queued task for a person; marked when it is the plan’s own pull; the goal is the task’s', () => {
		const r = check([
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'alejandro', goalId: 'g1' },
			{ ...blank, type: 'pull_to_now', taskId: 'q2', username: 'andres' }
		]);
		expect(r.proposals.map((p) => [p.taskId, p.username, p.goalId, p.payload])).toEqual([
			['q1', 'alejandro', 'g1', { fromPlan: true }],
			['q2', 'andres', 'g1', {}] // the plan gave q2 to alejandro: this one was changed
		]);
	});

	it('pull_to_now: dropped for a task already on a list, for no person, and when pulled twice', () => {
		expect(one({ type: 'pull_to_now', taskId: 't5', username: 'jacob' }).dropped).toBe(1);
		expect(one({ type: 'pull_to_now', taskId: 'q1' }).dropped).toBe(1);
		const twice = check([
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'alejandro' },
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'andres' }
		]);
		expect(twice.proposals).toHaveLength(1);
		expect(twice.dropped).toBe(1);
	});

	it('pull_to_now over a person’s cap is dropped: the cap is 3, alejandro holds 1, so two pulls fit and the third does not', () => {
		const r = check([
			{ ...blank, type: 'pull_to_now', taskId: 'q1', username: 'alejandro' },
			{ ...blank, type: 'pull_to_now', taskId: 'q2', username: 'alejandro' },
			{ ...blank, type: 'pull_to_now', taskId: 'q3', username: 'alejandro' },
			{ ...blank, type: 'pull_to_now', taskId: 'q9', username: 'andres' }
		]);
		expect(r.proposals.map((p) => [p.taskId, p.username])).toEqual([
			['q1', 'alejandro'],
			['q2', 'alejandro'],
			['q9', 'andres']
		]);
		expect(r.dropped).toBe(1);
		// Someone already at the cap gets nothing.
		const full = { ...known, loadOf: { ...known.loadOf, jacob: { load: 3, cap: 3 } } };
		expect(one({ type: 'pull_to_now', taskId: 'q1', username: 'jacob' }, full).dropped).toBe(1);
	});

	it('hold_back: only a pull the plan holds; the person is the plan’s', () => {
		expect(one({ type: 'hold_back', taskId: 'q2', reason: 'He is out tomorrow.' }).proposals[0]).toMatchObject({ type: 'hold_back', taskId: 'q2', username: 'alejandro', goalId: 'g1', reason: 'He is out tomorrow.' });
		expect(one({ type: 'hold_back', taskId: 'q3' }).dropped).toBe(1);
	});

	it('assign: a queued task is marked so, so that accepting plans it and does not move it', () => {
		expect(one({ type: 'assign', taskId: 'q3', username: 'jacob' }).proposals[0]).toMatchObject({ type: 'assign', taskId: 'q3', username: 'jacob', payload: { queued: true } });
		expect(one({ type: 'assign', taskId: 'l1', username: 'jacob' }).proposals[0].payload).toEqual({});
		expect(one({ type: 'assign', taskId: 't5', username: 'jacob' }).proposals[0].payload).toEqual({});
	});

	it('size: working days from 0.25 to 10, to the quarter; not for a task that has an estimate', () => {
		expect(one({ type: 'size', taskId: 'q2', days: 1.6 }).proposals[0]).toMatchObject({ type: 'size', taskId: 'q2', payload: { estimateDays: 1.5 } });
		for (const days of [0, 0.1, 11, -1, 'two', null]) expect(one({ type: 'size', taskId: 'q2', days }).dropped).toBe(1);
		expect(one({ type: 'size', taskId: 'q1', days: 1 }).dropped).toBe(1); // q1 already has 0.5
	});

	it('split: two to five tasks with a short line each', () => {
		const parts = Array.from({ length: 7 }, (_, i) => ({ title: `Part ${i + 1} of the pump wiring`, description: i === 0 ? 'First.' : '', doneWhen: i === 1 ? 'Pump turns' : '' }));
		const r = one({ type: 'split', taskId: 'q1', parts });
		expect(r.proposals[0].payload.parts).toHaveLength(CHECK_LIMITS.parts);
		expect(r.proposals[0].payload.parts!.slice(0, 2)).toEqual([
			{ title: 'Part 1 of the pump wiring', description: 'First.' },
			{ title: 'Part 2 of the pump wiring', doneWhen: 'Pump turns' }
		]);
		expect(one({ type: 'split', taskId: 'q1', parts: [parts[0]] }).dropped).toBe(1);
		expect(one({ type: 'split', taskId: 'q1', parts: [parts[0], { title: '' }] }).dropped).toBe(1);
		expect(one({ type: 'split', parts }).dropped).toBe(1);
	});

	it('pair: an agent task and one that is not, both known, for a person', () => {
		expect(one({ type: 'pair', taskId: 'q2', otherTaskId: 'TASK-11', username: 'alejandro' }).proposals[0]).toMatchObject({ type: 'pair', taskId: 'q2', username: 'alejandro', payload: { otherTaskId: 'q1' } });
		expect(one({ type: 'pair', taskId: 'q1', otherTaskId: 'q2', username: 'alejandro' }).dropped).toBe(1); // q1 is not agent work
		expect(one({ type: 'pair', taskId: 'q2', otherTaskId: 'q2', username: 'alejandro' }).dropped).toBe(1);
		expect(one({ type: 'pair', taskId: 'q2', otherTaskId: 'gone', username: 'alejandro' }).dropped).toBe(1);
		expect(one({ type: 'pair', taskId: 'q2', otherTaskId: 'q1' }).dropped).toBe(1); // nobody named and the agent task is on no list
	});

	it('goal_check: a goal in Now and one of the three answers', () => {
		expect(one({ type: 'goal_check', goalId: 'GOAL-002', outcome: 'met' }).proposals[0]).toMatchObject({ type: 'goal_check', goalId: 'g2', taskId: null, username: null, payload: { outcome: 'met' } });
		expect(one({ type: 'goal_check', goalId: 'g3', outcome: 'met' }).dropped).toBe(1); // Next, not Now
		expect(one({ type: 'goal_check', goalId: 'g2', outcome: 'close it' }).dropped).toBe(1);
		expect(one({ type: 'goal_check', outcome: 'met' }).dropped).toBe(1);
	});

	it('suggest_goal: a title, the output, and the loose tasks among the ones named; never a goal id', () => {
		const r = one({ type: 'suggest_goal', title: 'Tidy the lab storage', output: 'Every drawer is labelled.', taskIds: ['l1', 'TASK-22', 'q1', 'nope', 'l1'] });
		expect(r.proposals[0]).toMatchObject({ type: 'suggest_goal', goalId: null, taskId: null, payload: { title: 'Tidy the lab storage', output: 'Every drawer is labelled.', taskIds: ['l1', 'l2'] } });
		expect(one({ type: 'suggest_goal', output: 'x', taskIds: ['l1'] }).dropped).toBe(1);
	});

	it('byGoal: goals in Now only, once each, with the input’s number and title', () => {
		const r = checkSynthesis(
			answer([], {
				byGoal: [
					{ goalId: 'g1', moved: ['Heater mounted'], next: ['Wire the pump'], blocked: [] },
					{ goalId: 'GOAL-001', moved: ['again'], next: [], blocked: [] },
					{ goalId: 'g3', moved: ['Next goal'], next: [], blocked: [] },
					{ goalId: 'made-up', moved: ['x'], next: [], blocked: [] }
				]
			}),
			known
		);
		expect(r.summary.byGoal).toEqual([{ goalId: 'g1', number: 'GOAL-001', title: 'Build wax filling system', moved: ['Heater mounted'], next: ['Wire the pump'], blocked: [] }]);
	});

	it('the limit stays 60', () => {
		expect(CHECK_LIMITS.proposals).toBe(60);
		const r = check(Array.from({ length: 70 }, (_, i) => ({ ...blank, type: 'add_task', title: `Task number ${i}`, goalId: 'g1' })));
		expect(r.proposals).toHaveLength(60);
		expect(r.dropped).toBe(10);
	});

	it('a v1 answer (no byGoal, no new fields) still checks', () => {
		const r = checkSynthesis({ headline: 'x', byPerson: [], decisions: [], risks: [], proposals: [{ type: 'mark_done', taskId: 't5', username: '', reason: 'done', sources: [] }] }, known);
		expect(r.proposals).toHaveLength(1);
		expect(r.summary.byGoal).toEqual([]);
	});
});

describe('planProposals (R8)', () => {
	it('is exactly the plan’s pulls, then one goal_check per goal that needs one', () => {
		expect(planProposals(known, ['g2', 'g2', 'gone'])).toEqual([
			{ id: 'p1', type: 'pull_to_now', taskId: 'q1', username: 'alejandro', goalId: 'g1', payload: { fromPlan: true }, reason: 'Next under GOAL-001.', sources: [], decision: 'pending' },
			{ id: 'p2', type: 'pull_to_now', taskId: 'q2', username: 'alejandro', goalId: 'g1', payload: { fromPlan: true }, reason: 'Gives you agent work to run beside the hands-on tasks.', sources: [], decision: 'pending' },
			{ id: 'p3', type: 'goal_check', taskId: null, username: null, goalId: 'g2', payload: {}, reason: 'Nothing is queued under this goal and nothing from it is on a list.', sources: [], decision: 'pending' }
		]);
		expect(planProposals({ planPulls: [], goalLabel: {} })).toEqual([]);
	});
});

describe('checkEdit, new types', () => {
	const k = { usernames: ['jacob', 'alejandro'], taskIds: [] };
	it('pull_to_now: the person; size: the days; suggest_goal: title and output', () => {
		expect(checkEdit('pull_to_now', { username: 'Jacob' }, k)).toEqual({ payload: { username: 'jacob' } });
		expect(checkEdit('pull_to_now', { username: '' }, k)).toEqual({ error: 'Pick a person.' });
		expect(checkEdit('size', { estimateDays: '2.3' }, k)).toEqual({ payload: { estimateDays: 2.25 } });
		expect(checkEdit('size', { estimateDays: 40 }, k)).toEqual({ error: 'Days must be between 0.25 and 10.' });
		expect(checkEdit('suggest_goal', { title: 'Tidy storage', output: 'Labelled drawers.', taskIds: ['x'] }, k)).toEqual({ payload: { title: 'Tidy storage', output: 'Labelled drawers.' } });
	});
	it('the rest have nothing to edit', () => {
		for (const t of ['attach_to_goal', 'hold_back', 'split', 'pair', 'goal_check'] as const) expect(checkEdit(t, { username: 'jacob', title: 'x', goalId: 'g1' }, k)).toEqual({ payload: null });
	});
});

describe('add_task front (PRD 25 R21)', () => {
	it('keeps front only when it is true and the task has a goal', () => {
		const r = check([
			{ ...blank, type: 'add_task', title: 'Order pump tubing', goalId: 'g1', front: true },
			{ ...blank, type: 'add_task', title: 'Print nozzle jig', goalId: 'g1', front: false },
			{ ...blank, type: 'add_task', title: 'Tidy the cable drawer', front: true },
			{ ...blank, type: 'add_task', title: 'Label the reagent shelf', goalId: 'g1', front: 'yes' }
		]);
		expect(r.proposals.map((p) => p.payload.front ?? null)).toEqual([true, null, null, null]);
	});
});
