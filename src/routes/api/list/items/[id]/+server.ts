/**
 * GET   /api/list/items/[id] → { item, detail } (comments, links, activity, sessions, final output)
 * PATCH /api/list/items/[id] — body { status?, reason?, waitingOn?, assigneeId?, patch? } → { item }
 * Applied in order: assigneeId ('me', a user id, or null = holding), status, patch (field edits).
 * Also: `finalOutput` (string, '' clears) and `archive: true` (Done or Dropped items only) → { item }.
 * `followUp: { title, description? }` ("Done, next…", PRD 14 B) marks the item done and adds a linked follow-up at the
 * bottom of the same person's list → { item, next }. It is sent on its own.
 * Goals (hub PRD 22 §4, PRD 23 R14), at the top level or inside `patch`: `goalId` (a goal id, or null = out of its goal),
 * `plannedFor` (a user id, 'me' or null), `horizon` ('next' | 'later', a loose item's distance; managers) and
 * `laterReviewed: true` ("Keep" on a flagged Later item).
 * Giving an item to someone else when you are not a manager answers 409 WAITS_FOR_NIGHT: it is marked for them and the
 * night's plan places it (PRD 23 R11).
 * patch.managerPinned needs list:manage (PRD 13 R23). `closeOriginal: true` with status 'done' on a review item also closes the reviewed item (R42).
 */
import { json } from '@sveltejs/kit';
import { addManagerNote, assignItem, finishWithFollowUp, setItemStatus, updateItem, type ListItem } from '$lib/server/list/service';
import { isListManager, listActor, listBody, listResponse } from '$lib/server/list/http';
import { archiveItem, loadItemDetail, setFinalOutput } from '$lib/server/list/detail';
import { getListItem } from '$lib/server/list/service';
import { markLaterReviewed, setPlannedFor, setTaskGoal, setTaskHorizon } from '$lib/server/goals/service';
import { goalResponse } from '$lib/server/goals/http';
import { isListStatus } from '$lib/shared/list-status';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	const actor = listActor(locals, 'kanban:read');
	if (actor instanceof Response) return actor;
	return listResponse(async () => {
		const { item, ...detail } = await loadItemDetail(params.id);
		return json({ item, detail });
	});
};

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	if (body.status !== undefined && !isListStatus(body.status)) {
		return json({ error: `'${String(body.status)}' is not a list status.`, code: 'INVALID_STATUS' }, { status: 400 });
	}
	if (body.assigneeId !== undefined && body.assigneeId !== null && typeof body.assigneeId !== 'string') {
		return json({ error: 'assigneeId must be a user id, "me" or null.' }, { status: 400 });
	}
	if (body.followUp !== undefined) {
		const f = body.followUp;
		if (!f || typeof f !== 'object' || typeof f.title !== 'string') {
			return json({ error: 'Say what comes next.', code: 'INVALID_INPUT' }, { status: 400 });
		}
		if (body.status !== undefined || body.assigneeId !== undefined || body.patch !== undefined) {
			return json({ error: 'Send the follow-up on its own.', code: 'INVALID_INPUT' }, { status: 400 });
		}
		return listResponse(async () => {
			const out = await finishWithFollowUp(params.id, { title: f.title, description: typeof f.description === 'string' ? f.description : undefined }, actor);
			return json({ item: out.done, next: out.next });
		});
	}
	const hasPatch = !!body.patch && typeof body.patch === 'object';
	// PRD 13 R26: a manager's one-line note with a give.
	const note = typeof body.note === 'string' ? body.note.trim() : '';
	if (note && !isListManager(locals.user)) return json({ error: 'Only a manager can add a note.', code: 'FORBIDDEN' }, { status: 403 });
	const hasFinal = typeof body.finalOutput === 'string';
	const archive = body.archive === true;
	// Goal fields may come at the top level or inside `patch`.
	const g = (key: 'goalId' | 'plannedFor' | 'horizon' | 'laterReviewed') => (body[key] !== undefined ? body[key] : hasPatch ? body.patch[key] : undefined);
	const goalId = g('goalId');
	const plannedFor = g('plannedFor');
	const horizon = g('horizon');
	const laterReviewed = g('laterReviewed') === true;
	const hasGoalFields = goalId !== undefined || plannedFor !== undefined || horizon !== undefined || laterReviewed;
	for (const [name, v] of [['goalId', goalId], ['plannedFor', plannedFor]] as const) {
		if (v !== undefined && v !== null && typeof v !== 'string') return json({ error: `${name} must be an id or null.`, code: 'INVALID_INPUT' }, { status: 400 });
	}
	if (horizon !== undefined && horizon !== 'next' && horizon !== 'later') {
		return json({ error: "horizon must be 'next' or 'later'.", code: 'INVALID_INPUT' }, { status: 400 });
	}
	if (!hasPatch && body.assigneeId === undefined && body.status === undefined && !hasFinal && !archive && !hasGoalFields) {
		return json({ error: 'Nothing to change.' }, { status: 400 });
	}
	return goalResponse(async () => {
		let item: ListItem | null = null;
		if (goalId !== undefined) item = await setTaskGoal(params.id, goalId || null, actor);
		if (plannedFor !== undefined) item = await setPlannedFor(params.id, plannedFor === 'me' ? actor._id : plannedFor || null, actor);
		if (horizon !== undefined) item = await setTaskHorizon(params.id, horizon, actor);
		if (laterReviewed) item = await markLaterReviewed(params.id, actor);
		if (body.assigneeId !== undefined) {
			const to = body.assigneeId === 'me' ? actor._id : body.assigneeId || null;
			item = await assignItem(params.id, to, actor, { manager: isListManager(locals.user) });
		}
		if (body.status !== undefined) {
			item = await setItemStatus(params.id, body.status, actor, {
				reason: typeof body.reason === 'string' ? body.reason : undefined,
				waitingOn: typeof body.waitingOn === 'string' ? body.waitingOn : undefined
			});
			// PRD 13 R42: closing a review item may close the item it reviews, when asked.
			if (body.status === 'done' && body.closeOriginal === true && item.review?.ofTaskId && !item.review.ofArchived) {
				await setItemStatus(item.review.ofTaskId, 'done', actor, { reason: 'Reviewed.' });
			}
		}
		if (hasPatch) {
			const p = body.patch;
			// Only the contract's keys; anything else in `patch` is ignored.
			item = await updateItem(
				params.id,
				{
					title: p.title,
					description: p.description,
					project: p.project,
					tags: p.tags,
					dueDate: p.dueDate,
					workMode: p.workMode,
					estimateDays: p.estimateDays === null || typeof p.estimateDays === 'number' || typeof p.estimateDays === 'string' ? p.estimateDays : undefined,
					workArea: p.workArea,
					managerPinned: typeof p.managerPinned === 'boolean' ? p.managerPinned : undefined,
					reviewerId: p.reviewerId === null || typeof p.reviewerId === 'string' ? p.reviewerId || null : undefined
				},
				actor,
				{ manager: isListManager(locals.user) }
			);
		}
		if (note && item) item = await addManagerNote(params.id, note, actor);
		if (hasFinal) await setFinalOutput(params.id, body.finalOutput, actor);
		if (archive) await archiveItem(params.id, actor);
		item ??= await getListItem(params.id);
		return json({ item });
	});
};
