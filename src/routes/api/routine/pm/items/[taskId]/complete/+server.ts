import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { completePmItem } from '$lib/server/routine/pm';
import type { RequestHandler } from './$types';

/**
 * POST /api/routine/pm/items/[taskId]/complete { results?, notes? } → { item }
 * Saves the checklist, then marks the item done. 400 "Fill in the checklist first."
 */
export const POST: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:write');
		if (actor instanceof Response) return actor;
		return json({ item: await completePmItem(params.taskId, await readBody(request), actor) });
	});
