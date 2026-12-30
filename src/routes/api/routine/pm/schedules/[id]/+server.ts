import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION } from '$lib/server/routine/roster';
import { retirePmSchedule, savePmSchedule } from '$lib/server/routine/pm';
import type { RequestHandler } from './$types';

/** PUT /api/routine/pm/schedules/[id] — same body as POST → { id } */
export const PUT: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		return json({ id: await savePmSchedule(params.id, await readBody(request), actor) });
	});

/** DELETE /api/routine/pm/schedules/[id] — retires the schedule (history stays) → { ok } */
export const DELETE: RequestHandler = ({ params, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		await retirePmSchedule(params.id, actor);
		return json({ ok: true });
	});
