import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION, addAway, checkKind } from '$lib/server/routine/roster';
import type { RequestHandler } from './$types';

/** POST /api/routine/roster/away { kind, userId, from, to, note? } → { roster } */
export const POST: RequestHandler = ({ request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		const body = await readBody(request);
		return json({ roster: await addAway(checkKind(body.kind ?? 'cleaning'), body, actor) });
	});
