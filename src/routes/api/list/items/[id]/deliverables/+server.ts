/**
 * POST /api/list/items/[id]/deliverables → { item }
 *   { op: 'add', titles: string[] }  (or `title`)
 *   { op: 'set', deliverableId, status?, note?, title? }   status: pending | in_progress | done
 *   { op: 'remove', deliverableId }
 */
import { json } from '@sveltejs/kit';
import { addDeliverables, removeDeliverable, setDeliverable } from '$lib/server/list/detail';
import { listActor, listBody, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	const id = typeof body.deliverableId === 'string' ? body.deliverableId : '';
	return listResponse(async () => {
		if (body.op === 'add') return json({ item: await addDeliverables(params.id, body.titles ?? body.title, actor) });
		if (body.op === 'set' && id) {
			return json({ item: await setDeliverable(params.id, id, { status: body.status, note: body.note, title: body.title }, actor) });
		}
		if (body.op === 'remove' && id) return json({ item: await removeDeliverable(params.id, id, actor) });
		return json({ error: "Send op 'add' with titles, or 'set' / 'remove' with a deliverableId." }, { status: 400 });
	});
};
