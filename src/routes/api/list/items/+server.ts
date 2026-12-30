/**
 * POST /api/list/items — body = createListItem input → 201 { item, placed }. No assigneeId (or null) = holding; 'me' = my list.
 * Goals (hub PRD 22, 23): `goalId` puts it under a goal, `plannedFor` (a user id, for an item with no owner) says who it goes
 * to later, `horizon` ('next' | 'later') is the distance of a loose item. `placed` is 'now' or, when the item is for someone
 * else and the caller is not a manager, 'tonight': it waits in holding for the night's plan (PRD 23 R9).
 */
import { json } from '@sveltejs/kit';
import { addManagerNote, createListItem, updateItem } from '$lib/server/list/service';
import { PIN_FORBIDDEN, isListManager, listActor, listBody, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
	// PRD 13 R24/R26: "pin" and a one-line "note" on create are manager conveniences.
	const pin = body.pin === true;
	const note = str(body.note)?.trim() ?? '';
	if ((pin || note) && !isListManager(locals.user)) return json({ error: PIN_FORBIDDEN, code: 'FORBIDDEN' }, { status: 403 });
	return listResponse(async () => {
		let item = await createListItem(
			{
				title: str(body.title) ?? '',
				description: str(body.description),
				assigneeId: body.assigneeId === 'me' ? actor._id : (str(body.assigneeId) ?? null),
				project: str(body.project),
				tags: Array.isArray(body.tags) ? body.tags.filter((t: unknown) => typeof t === 'string') : undefined,
				dueDate: str(body.dueDate) ?? null,
				workMode: body.workMode,
				workArea: body.workArea,
				source: str(body.source),
				sourceRef: str(body.sourceRef),
				routine: body.routine && typeof body.routine === 'object' ? body.routine : undefined,
				reviewerId: str(body.reviewerId),
				doneWhen: str(body.doneWhen),
				goalId: str(body.goalId),
				position: body.position === 'front' ? 'front' : undefined, // PRD 22 R21: first in the goal's queue
				plannedForId: body.plannedFor === 'me' ? actor._id : str(body.plannedFor),
				horizon: body.horizon === 'next' || body.horizon === 'later' ? body.horizon : undefined
			},
			actor,
			{ manager: isListManager(locals.user) }
		);
		if (item.assignee) {
			if (pin) item = await updateItem(item.id, { managerPinned: true }, actor, { manager: true });
			if (note) item = await addManagerNote(item.id, note, actor);
		}
		return json({ item, placed: item.placed ?? 'now' }, { status: 201 });
	});
};
