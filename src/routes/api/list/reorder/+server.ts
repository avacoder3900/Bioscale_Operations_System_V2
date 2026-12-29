/** POST /api/list/reorder — body { userId, orderedTaskIds } → { ok: true }. userId 'me' = the signed-in user. */
import { json } from '@sveltejs/kit';
import { reorderList } from '$lib/server/list/service';
import { listActor, listBody, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await listBody(request);
	if (body instanceof Response) return body;
	if (typeof body.userId !== 'string' || !Array.isArray(body.orderedTaskIds)) {
		return json({ error: 'userId and orderedTaskIds are required.' }, { status: 400 });
	}
	const userId = body.userId === 'me' ? actor._id : body.userId;
	return listResponse(async () => {
		await reorderList(userId, body.orderedTaskIds.filter((x: unknown) => typeof x === 'string'), actor);
		return json({ ok: true });
	});
};
