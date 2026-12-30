import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION } from '$lib/server/routine/roster';
import { loadPmOptions, loadPmView, savePmSchedule } from '$lib/server/routine/pm';
import type { RequestHandler } from './$types';

/** GET /api/routine/pm/schedules → { schedules, openItems, history, options } */
export const GET: RequestHandler = ({ locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:read');
		if (actor instanceof Response) return actor;
		const [view, options] = await Promise.all([loadPmView(), loadPmOptions()]);
		return json({ ...view, options });
	});

/** POST /api/routine/pm/schedules { title, instructions?, target, trigger, assignedToId?, checklist? } → { id } */
export const POST: RequestHandler = ({ request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		return json({ id: await savePmSchedule(null, await readBody(request), actor) });
	});
