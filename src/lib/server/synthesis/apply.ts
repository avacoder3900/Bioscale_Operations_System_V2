/**
 * Nightly synthesis (hub PRD 18 R20): what accepting a proposal does, as one
 * call to a list service function. Pure: the service runs the call. An edit
 * the reviewer made replaces the same field of the model's payload.
 *
 * Hub PRD 25 R7 adds the goal-aware types. Three of them change nothing when
 * accepted (`hold_back`, `goal_check`, `suggest_goal`: fn 'none'); `split` and
 * `pair` are more than one write and are carried out by the service in the
 * order `spliceGoalOrder` and the pair notes give.
 */
import type { Proposal, ProposalPayload, SplitPart } from './check.js';

export type ApplyCall =
	| { fn: 'setItemStatus'; taskId: string; to: 'done' | 'waiting'; opts: { reason?: string; waitingOn?: string } }
	| { fn: 'finishWithFollowUp'; taskId: string; next: { title: string; description?: string } }
	| { fn: 'createListItem'; input: { title: string; description?: string; doneWhen?: string; assigneeId: string | null; source: string; sourceRef: string; goalId?: string } }
	| { fn: 'assignItem'; taskId: string; userId: string | null }
	| { fn: 'reorderList'; userId: string; order: string[] }
	| { fn: 'updateItem'; taskId: string; patch: { title?: string; description?: string; estimateDays?: number } }
	| { fn: 'addManagerNote'; taskId: string; note: string }
	// PRD 25 R7.
	| { fn: 'attachTasks'; goalId: string; taskIds: string[] }
	| { fn: 'setPlannedFor'; taskId: string; userId: string }
	| { fn: 'split'; taskId: string; parts: SplitPart[]; source: string; sourceRef: string }
	| { fn: 'pairNotes'; notes: { taskId: string; otherTaskId: string; kind: 'agent' | 'hands_on' }[] }
	| { fn: 'none'; why: 'hold_back' | 'goal_check' | 'suggest_goal' };

/** Marks on an item a proposal created. Not `system:`, so the task standard still checks it. */
export const SYNTHESIS_SOURCE = 'synthesis';
export const proposalRef = (synthesisId: string, proposalId: string) => `synthesis:${synthesisId}:${proposalId}`;

export class ApplyError extends Error {}

/** The payload as it will be applied: the model's, with the reviewer's edits on top. */
export function effectivePayload(p: Pick<Proposal, 'payload' | 'editedPayload' | 'username'>): ProposalPayload & { username: string | null } {
	const e = p.editedPayload ?? {};
	return { ...(p.payload ?? {}), ...e, username: e.username !== undefined ? e.username : (p.username ?? null) };
}

const reason = (day: string, r: string) => `Morning review ${day}${r ? `: ${r}` : ''}`.slice(0, 500);

/**
 * The list service call for one accepted proposal. `userIdOf` turns a username
 * into an active person's id (null when there is none). Throws ApplyError when
 * the proposal cannot be applied as it stands; the service records that on it.
 */
export function planApply(
	p: Proposal,
	ctx: { synthesisId: string; day: string; userIdOf: (username: string) => string | null }
): ApplyCall {
	const f = effectivePayload(p);
	const needTask = () => {
		if (!p.taskId) throw new ApplyError('This proposal names no task.');
		return p.taskId;
	};
	const needUser = () => {
		const id = f.username ? ctx.userIdOf(f.username) : null;
		if (!id) throw new ApplyError(f.username ? `${f.username} is not an active person.` : 'This proposal names no person.');
		return id;
	};
	switch (p.type) {
		case 'mark_done':
			return { fn: 'setItemStatus', taskId: needTask(), to: 'done', opts: { reason: reason(ctx.day, p.reason) } };
		case 'follow_up':
			if (!f.title) throw new ApplyError('The follow-up has no short line.');
			return { fn: 'finishWithFollowUp', taskId: needTask(), next: { title: f.title, ...(f.description ? { description: f.description } : {}) } };
		case 'add_task':
			if (!f.title) throw new ApplyError('The task has no short line.');
			return {
				fn: 'createListItem',
				input: {
					title: f.title,
					...(f.description ? { description: f.description } : {}),
					...(f.doneWhen ? { doneWhen: f.doneWhen } : {}),
					assigneeId: f.username ? needUser() : null,
					source: SYNTHESIS_SOURCE,
					sourceRef: proposalRef(ctx.synthesisId, p.id),
					// No person: it waits, under its goal when one is given, otherwise as loose work (Later).
					...(p.goalId ? { goalId: p.goalId } : {}),
					// PRD 25 R21 / PRD 22 R21: the goal's next task.
					...(p.goalId && f.front ? { position: 'front' as const } : {})
				}
			};
		case 'assign':
			// A task queued under a goal is planned for the person and stays queued; any other task is given to them (PRD 18).
			return f.queued ? { fn: 'setPlannedFor', taskId: needTask(), userId: needUser() } : { fn: 'assignItem', taskId: needTask(), userId: needUser() };
		case 'attach_to_goal':
			if (!p.goalId) throw new ApplyError('This proposal names no goal.');
			return { fn: 'attachTasks', goalId: p.goalId, taskIds: [needTask()] };
		case 'pull_to_now':
			// The task keeps its goal; the reviewer is the actor, so "waits for night" does not apply (R9).
			return { fn: 'assignItem', taskId: needTask(), userId: needUser() };
		case 'size':
			if (!(Number(f.estimateDays) > 0)) throw new ApplyError('The estimate has no days.');
			return { fn: 'updateItem', taskId: needTask(), patch: { estimateDays: Number(f.estimateDays) } };
		case 'split':
			if ((f.parts?.length ?? 0) < 2) throw new ApplyError('A split needs at least two tasks.');
			return { fn: 'split', taskId: needTask(), parts: f.parts!.slice(0, 5), source: SYNTHESIS_SOURCE, sourceRef: proposalRef(ctx.synthesisId, p.id) };
		case 'pair':
			if (!f.otherTaskId) throw new ApplyError('The pair names one task only.');
			return {
				fn: 'pairNotes',
				notes: [
					{ taskId: needTask(), otherTaskId: f.otherTaskId, kind: 'agent' },
					{ taskId: f.otherTaskId, otherTaskId: needTask(), kind: 'hands_on' }
				]
			};
		case 'hold_back':
		case 'goal_check':
		case 'suggest_goal':
			return { fn: 'none', why: p.type };
		case 'move_to_holding':
			return { fn: 'assignItem', taskId: needTask(), userId: null };
		case 'set_waiting':
			if (!f.waitingOn) throw new ApplyError('It does not say what the task is waiting on.');
			return { fn: 'setItemStatus', taskId: needTask(), to: 'waiting', opts: { waitingOn: f.waitingOn, reason: reason(ctx.day, p.reason) } };
		case 'reorder':
			if (!f.order?.length) throw new ApplyError('The order is empty.');
			return { fn: 'reorderList', userId: needUser(), order: f.order };
		case 'needs_detail': {
			// The reviewer wrote the missing detail in: save it. Otherwise leave a note on the item saying what is missing.
			const e = p.editedPayload ?? {};
			const patch = { ...(e.title ? { title: e.title } : {}), ...(e.description ? { description: e.description } : {}) };
			if (Object.keys(patch).length) return { fn: 'updateItem', taskId: needTask(), patch };
			if (!f.missing) throw new ApplyError('It does not say what is missing.');
			return { fn: 'addManagerNote', taskId: needTask(), note: `Needs detail: ${f.missing}` };
		}
		default:
			throw new ApplyError(`Unknown proposal type ${(p as any).type}.`);
	}
}

/** The reason an old task is dropped with after a split: "Split into TASK-12, TASK-13". */
export function splitReason(made: { trackingNumber?: string | null; title: string }[]): string {
	return `Split into ${made.map((t) => t.trackingNumber || `"${t.title}"`).join(', ')}`.slice(0, 500);
}

/** A goal's task order with `oldId` replaced, in place, by the tasks made from it. Not in the order → they go last. */
export function spliceGoalOrder(order: string[], oldId: string, newIds: string[]): string[] {
	const clean = order.filter((id) => !newIds.includes(id));
	const at = clean.indexOf(oldId);
	if (at < 0) return [...clean, ...newIds];
	return [...clean.slice(0, at), ...newIds, ...clean.slice(at + 1)];
}

/** The manager note each task of a pair gets, naming the other. */
export function pairNote(kind: 'agent' | 'hands_on', other: { trackingNumber?: string | null; title: string }): string {
	const name = `${other.trackingNumber ? `${other.trackingNumber} ` : ''}${other.title}`.trim();
	return (kind === 'agent' ? `Pair: start this agent, then do ${name} by hand while it runs.` : `Pair: do this while the agent on ${name} runs.`).slice(0, 300);
}

/** Where accepting a goal-level proposal sends the reviewer (R7): the goal's check panel, or New Goal filled in. */
export function proposalLink(p: Pick<Proposal, 'type' | 'goalId' | 'payload' | 'editedPayload' | 'username'>): string | null {
	if (p.type === 'goal_check') return p.goalId ? `/list/goals/${encodeURIComponent(p.goalId)}?check=1${p.payload?.outcome ? `&outcome=${p.payload.outcome}` : ''}` : null;
	if (p.type === 'suggest_goal') {
		const f = effectivePayload(p);
		const q = new URLSearchParams({ new: '1', title: f.title ?? '' });
		if (f.output) q.set('output', f.output);
		if (f.taskIds?.length) q.set('tasks', f.taskIds.join(','));
		return `/list/goals?${q.toString()}`;
	}
	return null;
}
