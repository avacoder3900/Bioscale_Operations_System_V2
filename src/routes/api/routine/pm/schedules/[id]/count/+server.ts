import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { setManualCount } from '$lib/server/routine/pm';
import type { RequestHandler } from './$types';

/** POST /api/routine/pm/schedules/[id]/count { count } — the reading of a manual usage counter → { ok } */
export const POST: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:write');
		if (actor instanceof Response) return actor;
		await setManualCount(params.id, (await readBody(request)).count, actor);
		return json({ ok: true });
	});
