/** What accepting each goal-aware proposal type does (hub PRD 25 R7). */
import { describe, it, expect } from 'vitest';
import { ApplyError, pairNote, planApply, proposalLink, spliceGoalOrder, splitReason } from './apply';
import type { Proposal } from './check';

const ids: Record<string, string> = { jacob: 'u1', alejandro: 'u2' };
const ctx = { synthesisId: 'syn1', day: '2026-12-29', userIdOf: (u: string) => ids[u] ?? null };
const p = (over: Partial<Proposal>): Proposal => ({ id: 'p1', type: 'mark_done', taskId: null, username: null, goalId: null, payload: {}, reason: 'The plan says so.', sources: [], decision: 'accepted', ...over });

describe('planApply, goal-aware types', () => {
	it('add_task with a goal → createListItem with goalId; with none it is loose (no goal, nobody: Later)', () => {
		expect(planApply(p({ id: 'p2', type: 'add_task', goalId: 'g1', payload: { title: 'Order pump tubing' } }), ctx)).toEqual({
			fn: 'createListItem',
			input: { title: 'Order pump tubing', assigneeId: null, source: 'synthesis', sourceRef: 'synthesis:syn1:p2', goalId: 'g1' }
		});
		const loose = planApply(p({ type: 'add_task', payload: { title: 'Tidy the cable drawer' } }), ctx) as any;
		expect(loose.input.assigneeId).toBeNull();
		expect('goalId' in loose.input).toBe(false);
		expect('horizon' in loose.input).toBe(false); // unset reads as Later (PRD 22 R3)
	});
	it('follow_up → finishWithFollowUp, as before (the service keeps the goal)', () => {
		expect(planApply(p({ type: 'follow_up', taskId: 't5', payload: { title: 'Mount the second heater' } }), ctx)).toEqual({ fn: 'finishWithFollowUp', taskId: 't5', next: { title: 'Mount the second heater' } });
	});
	it('attach_to_goal → attachTasks', () => {
		expect(planApply(p({ type: 'attach_to_goal', taskId: 'l1', goalId: 'g1' }), ctx)).toEqual({ fn: 'attachTasks', goalId: 'g1', taskIds: ['l1'] });
		expect(() => planApply(p({ type: 'attach_to_goal', taskId: 'l1' }), ctx)).toThrow(ApplyError);
	});
	it('pull_to_now → assignItem(task, person); the reviewer’s edit of the person wins', () => {
		expect(planApply(p({ type: 'pull_to_now', taskId: 'q1', username: 'alejandro', goalId: 'g1', payload: { fromPlan: true } }), ctx)).toEqual({ fn: 'assignItem', taskId: 'q1', userId: 'u2' });
		expect(planApply(p({ type: 'pull_to_now', taskId: 'q1', username: 'alejandro', editedPayload: { username: 'jacob' } }), ctx)).toEqual({ fn: 'assignItem', taskId: 'q1', userId: 'u1' });
		expect(() => planApply(p({ type: 'pull_to_now', taskId: 'q1', username: 'ghost' }), ctx)).toThrow('ghost is not an active person.');
	});
	it('hold_back, goal_check and suggest_goal change nothing', () => {
		expect(planApply(p({ type: 'hold_back', taskId: 'q2', username: 'alejandro' }), ctx)).toEqual({ fn: 'none', why: 'hold_back' });
		expect(planApply(p({ type: 'goal_check', goalId: 'g2', payload: { outcome: 'met' } }), ctx)).toEqual({ fn: 'none', why: 'goal_check' });
		expect(planApply(p({ type: 'suggest_goal', payload: { title: 'Tidy storage' } }), ctx)).toEqual({ fn: 'none', why: 'suggest_goal' });
	});
	it('assign → setPlannedFor for a queued task; assignItem for any other', () => {
		expect(planApply(p({ type: 'assign', taskId: 'q3', username: 'jacob', payload: { queued: true } }), ctx)).toEqual({ fn: 'setPlannedFor', taskId: 'q3', userId: 'u1' });
		expect(planApply(p({ type: 'assign', taskId: 't3', username: 'jacob' }), ctx)).toEqual({ fn: 'assignItem', taskId: 't3', userId: 'u1' });
	});
	it('size → updateItem({ estimateDays })', () => {
		expect(planApply(p({ type: 'size', taskId: 'q2', payload: { estimateDays: 1.5 } }), ctx)).toEqual({ fn: 'updateItem', taskId: 'q2', patch: { estimateDays: 1.5 } });
		expect(planApply(p({ type: 'size', taskId: 'q2', payload: { estimateDays: 1.5 }, editedPayload: { estimateDays: 3 } }), ctx)).toMatchObject({ patch: { estimateDays: 3 } });
		expect(() => planApply(p({ type: 'size', taskId: 'q2' }), ctx)).toThrow(ApplyError);
	});
	it('split → one call carrying the parts and the ref that marks what it made', () => {
		const parts = [{ title: 'Wire the pump power' }, { title: 'Wire the pump signal', doneWhen: 'Pump turns' }];
		expect(planApply(p({ id: 'p7', type: 'split', taskId: 'q1', payload: { parts } }), ctx)).toEqual({ fn: 'split', taskId: 'q1', parts, source: 'synthesis', sourceRef: 'synthesis:syn1:p7' });
		expect(() => planApply(p({ type: 'split', taskId: 'q1', payload: { parts: [parts[0]] } }), ctx)).toThrow('A split needs at least two tasks.');
	});
	it('pair → a manager note on both tasks, each naming the other', () => {
		expect(planApply(p({ type: 'pair', taskId: 'q2', username: 'alejandro', payload: { otherTaskId: 'q1' } }), ctx)).toEqual({
			fn: 'pairNotes',
			notes: [
				{ taskId: 'q2', otherTaskId: 'q1', kind: 'agent' },
				{ taskId: 'q1', otherTaskId: 'q2', kind: 'hands_on' }
			]
		});
		expect(pairNote('agent', { trackingNumber: 'TASK-11', title: 'Wire the pump' })).toBe('Pair: start this agent, then do TASK-11 Wire the pump by hand while it runs.');
		expect(pairNote('hands_on', { trackingNumber: 'TASK-12', title: 'Write the dosing test' })).toBe('Pair: do this while the agent on TASK-12 Write the dosing test runs.');
	});
});

describe('split helpers', () => {
	it('spliceGoalOrder puts the new tasks in the old task’s place', () => {
		expect(spliceGoalOrder(['a', 'old', 'b', 'c'], 'old', ['n1', 'n2'])).toEqual(['a', 'n1', 'n2', 'b', 'c']);
		expect(spliceGoalOrder(['old', 'b'], 'old', ['n1', 'n2', 'n3'])).toEqual(['n1', 'n2', 'n3', 'b']);
		// The service put the new tasks last when it made them: they move up, nothing is listed twice.
		expect(spliceGoalOrder(['a', 'old', 'b', 'n1', 'n2'], 'old', ['n1', 'n2'])).toEqual(['a', 'n1', 'n2', 'b']);
		expect(spliceGoalOrder(['a', 'b'], 'old', ['n1'])).toEqual(['a', 'b', 'n1']);
	});
	it('splitReason names what replaced the task', () => {
		expect(splitReason([{ trackingNumber: 'TASK-40', title: 'x' }, { trackingNumber: null, title: 'Wire the pump signal' }])).toBe('Split into TASK-40, "Wire the pump signal"');
	});
});

describe('proposalLink', () => {
	it('goal_check → the goal page’s check panel; suggest_goal → New Goal filled in; the rest → null', () => {
		expect(proposalLink(p({ type: 'goal_check', goalId: 'g2', payload: { outcome: 'met' } }))).toBe('/list/goals/g2?check=1&outcome=met');
		expect(proposalLink(p({ type: 'goal_check', goalId: 'g2' }))).toBe('/list/goals/g2?check=1');
		expect(proposalLink(p({ type: 'suggest_goal', payload: { title: 'Tidy lab storage', output: 'Every drawer labelled.', taskIds: ['l1', 'l2'] }, editedPayload: { title: 'Tidy storage' } }))).toBe(
			'/list/goals?new=1&title=Tidy+storage&output=Every+drawer+labelled.&tasks=l1%2Cl2'
		);
		expect(proposalLink(p({ type: 'pull_to_now', taskId: 'q1' }))).toBeNull();
	});
});

describe('add_task front (PRD 25 R21)', () => {
	it("passes position: 'front' under a goal, and nothing otherwise", () => {
		const call = (over: Partial<Proposal>) => planApply(p({ type: 'add_task', payload: { title: 'Order pump tubing', front: true }, ...over }), ctx) as any;
		expect(call({ goalId: 'g1' }).input).toMatchObject({ goalId: 'g1', position: 'front' });
		expect('position' in call({}).input).toBe(false);
		expect('position' in call({ goalId: 'g1', payload: { title: 'Order pump tubing' } }).input).toBe(false);
	});
});
