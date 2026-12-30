/** Test fixtures for the goal-aware night (hub PRD 25). Not imported by any runtime code. */
import type { GoalTask, GoalView } from '$lib/shared/goals';
import type { GoalInput, RawDay } from './gather';

export const DAY = '2026-12-29';
export const people = [
	{ _id: 'u1', username: 'jacob' },
	{ _id: 'u2', username: 'alejandro' },
	{ _id: 'u3', username: 'andres' }
];

export const goalView = (id: string, n: number, title: string, over: Partial<GoalView> = {}): GoalView => ({
	id,
	number: `GOAL-00${n}`,
	title,
	output: `${title} exists.`,
	owner: { _id: 'u2', username: 'alejandro' },
	horizon: 'now',
	rank: n,
	status: 'open',
	plan: null,
	cycle: 1,
	counts: { queued: 0, onLists: 0, doing: 0, waiting: 0, done: 0, dropped: 0 },
	needsCheck: false,
	flagged: false,
	checks: [],
	createdAt: '2026-12-01T00:00:00.000Z',
	updatedAt: '2026-12-01T00:00:00.000Z',
	closedAt: null,
	closeNote: null,
	...over
});

export const goalTask = (id: string, n: number, title: string, over: Partial<GoalTask> = {}): GoalTask => ({
	id,
	trackingNumber: `TASK-${n}`,
	title,
	listStatus: 'holding',
	assignee: null,
	plannedFor: null,
	goalOrder: n,
	workMode: 'hands_on',
	estimateDays: null,
	needs: [],
	...over
});

export const listItem = (id: string, n: number, title: string, extra: Record<string, unknown> = {}) => ({
	id,
	trackingNumber: `TASK-${n}`,
	title,
	listStatus: 'on_list',
	doneWhen: null,
	waitingOn: null,
	waitingReason: null,
	routine: null,
	review: null,
	source: 'list',
	workMode: 'hands_on',
	estimateDays: null,
	goalId: null,
	...extra
});

/**
 * A day with two goals in Now (wax filler: three queued tasks; validation lot: nothing left),
 * one in Next and one in Later, alejandro with two items on his list, and a plan that pulls
 * two of the wax tasks for him.
 */
export function goalDay(over: Partial<RawDay> = {}): RawDay {
	const wax: GoalInput = {
		goal: goalView('g1', 1, 'Build wax filling system', { counts: { queued: 3, onLists: 1, doing: 1, waiting: 0, done: 2, dropped: 0 } }),
		tasks: [
			goalTask('q2', 12, 'Write the dosing test', { goalOrder: 2, workMode: 'agent' }),
			goalTask('q1', 11, 'Wire the pump', { goalOrder: 1, estimateDays: 0.5 }),
			goalTask('q3', 13, 'Calibrate the nozzle', { goalOrder: 3, plannedFor: { _id: 'u3', username: 'andres' }, needs: ['done_when'] }),
			goalTask('t5', 5, 'Mount the heater', { listStatus: 'doing', assignee: { _id: 'u2', username: 'alejandro' }, goalOrder: 0 })
		]
	};
	const lot: GoalInput = { goal: goalView('g2', 2, 'Ship validation lot', { owner: { _id: 'u1', username: 'jacob' } }), tasks: [] };
	const next: GoalInput = { goal: goalView('g3', 3, 'Automate label printing', { horizon: 'next' }), tasks: [goalTask('q9', 19, 'Pick a label printer')] };
	const later: GoalInput = { goal: goalView('g4', 4, 'Second filling line', { horizon: 'later' }), tasks: [goalTask('q8', 18, 'Sketch the second line')] };
	return {
		day: DAY,
		people,
		memos: [{ _id: 'e1', kind: 'eod', speaker: { username: 'alejandro' }, transcript: 'Heater is mounted. Pump next.', recordedAt: new Date(`${DAY}T17:30:00-06:00`) }],
		plans: [],
		sessions: [],
		sessionNotes: [],
		audits: [],
		lists: [
			{
				username: 'alejandro',
				items: [
					listItem('t5', 5, 'Mount the heater', { listStatus: 'doing', goalId: 'g1', goal: { id: 'g1', number: 'GOAL-001', title: 'Build wax filling system', horizon: 'now' } }),
					listItem('t6', 6, 'Order shims', { listStatus: 'waiting', waitingOn: 'supplier' }),
					listItem('r1', 50, 'Clean bench', { routine: { kind: 'cleaning' } })
				]
			},
			{ username: 'jacob', items: [listItem('t7', 7, 'Review the pump drawing')] }
		],
		holding: [
			listItem('q1', 11, 'Wire the pump', { listStatus: 'holding', goalId: 'g1' }),
			listItem('l1', 21, 'Buy small Wi-Fi scanner', { listStatus: 'holding', horizon: 'later', updatedAt: '2026-12-20T00:00:00.000Z', createdAt: '2026-12-19T12:00:00.000Z' }),
			listItem('l2', 22, 'Sort the screw drawer', { listStatus: 'holding', horizon: 'later', updatedAt: '2026-09-01T00:00:00.000Z', createdAt: '2026-08-01T00:00:00.000Z' }),
			listItem('l3', 23, 'Quote the second pump', { listStatus: 'holding', horizon: 'next', updatedAt: '2026-12-28T00:00:00.000Z', plannedFor: { _id: 'u1', username: 'jacob' }, pendingPlacement: { by: 'andres', at: '2026-12-29T15:00:00.000Z' } })
		],
		otherTasks: [],
		goals: [later, next, lot, wax],
		nowPlan: {
			day: '2026-12-30',
			pulls: [
				{ taskId: 'q1', userId: 'u2', username: 'alejandro', goalId: 'g1', reason: 'Next under GOAL-001.' },
				{ taskId: 'q2', userId: 'u2', username: 'alejandro', goalId: 'g1', reason: 'Gives you agent work to run beside the hands-on tasks.' }
			],
			skipped: [{ taskId: 'q3', reason: 'Needs done criteria first.' }],
			overCap: [],
			needsCheck: ['g2']
		},
		caps: { now: 3, activeGoals: 3, laterFlagDays: 60 },
		now: '2026-12-30T05:30:00.000Z',
		...over
	};
}
