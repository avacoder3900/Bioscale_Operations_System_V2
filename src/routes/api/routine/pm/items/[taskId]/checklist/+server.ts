import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { saveChecklist } from '$lib/server/routine/pm';
import type { RequestHandler } from './$types';

/** PUT /api/routine/pm/items/[taskId]/checklist { results: [{ itemId, done, value? }] } → { results } */
export const PUT: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:write');
		if (actor instanceof Response) return actor;
		return json({ results: await saveChecklist(params.taskId, (await readBody(request)).results, actor) });
	});
