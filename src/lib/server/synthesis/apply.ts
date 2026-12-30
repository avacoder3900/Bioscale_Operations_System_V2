/**
 * Nightly synthesis (hub PRD 18 R20): what accepting a proposal does, as one
 * call to a list service function. Pure: the service runs the call. An edit
 * the reviewer made replaces the same field of the model's payload.
 */
import type { Proposal, ProposalPayload } from './check.js';

export type ApplyCall =
	| { fn: 'setItemStatus'; taskId: string; to: 'done' | 'waiting'; opts: { reason?: string; waitingOn?: string } }
	| { fn: 'finishWithFollowUp'; taskId: string; next: { title: string; description?: string } }
	| { fn: 'createListItem'; input: { title: string; description?: string; doneWhen?: string; assigneeId: string | null; source: string; sourceRef: string } }
	| { fn: 'assignItem'; taskId: string; userId: string | null }
	| { fn: 'reorderList'; userId: string; order: string[] }
	| { fn: 'updateItem'; taskId: string; patch: { title?: string; description?: string } }
	| { fn: 'addManagerNote'; taskId: string; note: string };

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
					sourceRef: proposalRef(ctx.synthesisId, p.id)
				}
			};
		case 'assign':
			return { fn: 'assignItem', taskId: needTask(), userId: needUser() };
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
