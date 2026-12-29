/**
 * POST /api/list/items/[id]/links  { taskId, type?, note? } → 201 { links }
 * `taskId` is the other item's id or its number (TASK-184). `type`: blocks | blocked_by | relates_to (default).
 */
import { json } from '@sveltejs/kit';
import { addLink } from '$lib/server/list/detail';
import { listActor, listBody, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return listResponse(async () =>
		json({ links: await addLink(params.id, { taskId: body.taskId, type: body.type, note: body.note }, actor) }, { status: 201 })
	);
};
