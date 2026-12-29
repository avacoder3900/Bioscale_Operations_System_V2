import { json } from '@sveltejs/kit';
import { routineActor, routineResponse, readBody } from '$lib/server/routine/http';
import { ROSTER_EDIT_PERMISSION, checkKind, loadFairness, loadRoster, loadRun, saveRoster } from '$lib/server/routine/roster';
import type { RequestHandler } from './$types';

/** GET /api/routine/roster?kind=cleaning → { roster, fairness, run } */
export const GET: RequestHandler = ({ url, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, 'kanban:read');
		if (actor instanceof Response) return actor;
		const kind = checkKind(url.searchParams.get('kind') ?? 'cleaning');
		const roster = await loadRoster(kind);
		const [fairness, run] = await Promise.all([loadFairness(kind, roster), loadRun(kind)]);
		return json({ roster, fairness, run });
	});

/** PUT /api/routine/roster { kind, memberIds } → { roster } */
export const PUT: RequestHandler = ({ request, locals }) =>
	routineResponse(async () => {
		const actor = routineActor(locals, ROSTER_EDIT_PERMISSION);
		if (actor instanceof Response) return actor;
		const body = await readBody(request);
		return json({ roster: await saveRoster(checkKind(body.kind ?? 'cleaning'), body.memberIds, actor) });
	});
