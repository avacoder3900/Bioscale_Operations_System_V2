import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION } from '$lib/server/routine/roster';
import { loadSupplyView, saveSupplyTarget } from '$lib/server/routine/supply';
import type { RequestHandler } from './$types';

/** GET /api/routine/supply/targets → { targets } with live actuals */
export const GET: RequestHandler = ({ locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:read');
		if (actor instanceof Response) return actor;
		return json(await loadSupplyView());
	});

/** POST /api/routine/supply/targets { name, metric: { kind, params }, target, reorderPoint, batchSize, notes? } → { id } */
export const POST: RequestHandler = ({ request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		return json({ id: await saveSupplyTarget(null, await readBody(request), actor) });
	});
