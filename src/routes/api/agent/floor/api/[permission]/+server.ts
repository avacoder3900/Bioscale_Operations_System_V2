/**
 * POST /api/agent/floor/api/<permission> (Floor Write API, 2026-12-11): the only way
 * a floor device writes to the cloud. Signed by the device (x-floor-* headers, key in
 * floor_devices), one named permission per call, one record per request. Body:
 * { requestId, actor: { sessionId, userId?, username?, at? }, target?: { id }, data }.
 * 200 { ok: true, result } or { ok: false, error }. See src/lib/server/floor-api/handle.ts.
 *
 * Cloud only: a floor server answers 404 (it never serves the cloud's writes).
 */
import { json } from '@sveltejs/kit';
import { isFloorServer } from '$lib/server/robot-arm-floor-routes';
import { floorApiHandler } from '$lib/server/floor-api/live';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, params }) => {
	if (isFloorServer()) return json({ ok: false, error: 'Not Found' }, { status: 404 });
	const a = await floorApiHandler()(request, params.permission);
	return json(a.body, { status: a.status, headers: a.headers });
};
