/**
 * POST /api/list/give  { taskIds: string[] (≤ 50), assigneeId, pin?, note? } → { items, failed: [{ id, error }] }
 * Bulk give (hub PRD 13 R24). kanban:write; `pin` or `note` need list:manage.
 * PRD 23 R11: when the caller is not a manager and the items are for someone else, each one answers in `failed` with
 * the WAITS_FOR_NIGHT message and is marked for that person; the night's plan places it.
 */
import { json } from '@sveltejs/kit';
import { PIN_FORBIDDEN, isListManager, listActor, listBody, listResponse } from '$lib/server/list/http';
import { GIVE_MAX, giveItems } from '$lib/server/list/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	if (!Array.isArray(body.taskIds) || typeof body.assigneeId !== 'string' || !body.assigneeId) {
		return json({ error: 'taskIds and assigneeId are required.' }, { status: 400 });
	}
	if (body.taskIds.length > GIVE_MAX) return json({ error: `Give at most ${GIVE_MAX} items at a time.` }, { status: 400 });
	const pin = body.pin === true;
	const note = typeof body.note === 'string' ? body.note.trim() : '';
	const manager = isListManager(locals.user);
	if ((pin || note) && !manager) return json({ error: PIN_FORBIDDEN, code: 'FORBIDDEN' }, { status: 403 });
	const assigneeId = body.assigneeId === 'me' ? actor._id : body.assigneeId;
	return listResponse(async () => json(await giveItems(body.taskIds, assigneeId, actor, { pin, note, manager })));
};
