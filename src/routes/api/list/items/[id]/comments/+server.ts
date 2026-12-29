/** POST /api/list/items/[id]/comments  { content } (1–4000 characters) → 201 { comment } */
import { json } from '@sveltejs/kit';
import { addComment } from '$lib/server/list/detail';
import { listActor, listBody, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	return listResponse(async () => json({ comment: await addComment(params.id, body.content, actor) }, { status: 201 }));
};
