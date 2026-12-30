import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION } from '$lib/server/routine/roster';
import { saveSupplyTarget, setSupplyActive, setSupplyCount } from '$lib/server/routine/supply';
import type { RequestHandler } from './$types';

/** PUT /api/routine/supply/targets/[id] — same body as POST → { id } */
export const PUT: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		return json({ id: await saveSupplyTarget(params.id, await readBody(request), actor) });
	});

/**
 * PATCH /api/routine/supply/targets/[id] { count } (kanban:write: the count on hand of a
 * hand-counted target) or { active } (roster editors: switch the target on or off) → { ok }
 */
export const PATCH: RequestHandler = ({ params, request, locals }) =>
	routineResponse(async () => {
		const body = await readBody(request);
		const actor = routineActor(locals, body.active !== undefined ? ROSTER_EDIT_PERMISSION : 'kanban:write');
		if (actor instanceof Response) return actor;
		if (body.active !== undefined) await setSupplyActive(params.id, !!body.active, actor);
		if (body.count !== undefined) await setSupplyCount(params.id, body.count, actor);
		return json({ ok: true });
	});
