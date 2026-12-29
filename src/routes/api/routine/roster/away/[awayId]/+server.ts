import { json } from '@sveltejs/kit';
import { routineActor, routineResponse } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION, checkKind, removeAway } from '$lib/server/routine/roster';
import type { RequestHandler } from './$types';

/** DELETE /api/routine/roster/away/[awayId]?kind=cleaning → { roster } */
export const DELETE: RequestHandler = ({ params, url, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		return json({ roster: await removeAway(checkKind(url.searchParams.get('kind') ?? 'cleaning'), params.awayId, actor) });
	});
