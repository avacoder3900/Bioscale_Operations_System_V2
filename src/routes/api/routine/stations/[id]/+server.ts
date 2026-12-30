import { json } from '@sveltejs/kit';
import { routineActor, routineResponse } from '$lib/server/routine/http';
import { loadStation } from '$lib/server/routine/stations';
import type { RequestHandler } from './$types';

/** GET /api/routine/stations/<scheduleId> → { station } — the checklist and photo behind a routine item. */
export const GET: RequestHandler = ({ params, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:read');
		if (actor instanceof Response) return actor;
		const station = await loadStation(params.id);
		if (!station) return json({ station: null }, { status: 404 });
		const { id, title, label, checklist, photoUrl, instructions } = station;
		return json({ station: { id, title, label, checklist, photoUrl, instructions } });
	});
