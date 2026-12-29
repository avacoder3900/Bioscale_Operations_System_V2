/** DELETE /api/list/items/[id]/links/[linkId] → { links }. Removes a link this item declares. */
import { json } from '@sveltejs/kit';
import { removeLink } from '$lib/server/list/detail';
import { listActor, listResponse } from '$lib/server/list/http';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ params, locals }) => {
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	return listResponse(async () => json({ links: await removeLink(params.id, params.linkId, actor) }));
};
