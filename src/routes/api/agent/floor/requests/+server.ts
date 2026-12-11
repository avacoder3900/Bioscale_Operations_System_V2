/**
 * GET /api/agent/floor/requests?floorId= (LOCAL-FIRST-1-C Phase 3), floor key
 * (FLOOR_SYNC_KEY, else AGENT_API_KEY). What the office sent down to this floor
 * (Stop on a run it holds) and the scopes taken back from it by Reclaim From
 * Floor: {requests[], reclaimed[]}. The floor polls it every few seconds.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { requestsFor } from '$lib/server/floor/cloud-leases';
import { FLOOR_ID_RE } from '$lib/server/floor/scope';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, url }) => {
	requireFloorSyncKey(request);
	const floorId = url.searchParams.get('floorId') ?? '';
	if (!FLOOR_ID_RE.test(floorId)) return json({ error: 'Unknown Floor' }, { status: 400 });
	try {
		return json(await requestsFor(floorId));
	} catch (e) {
		console.error('[floor requests]', e instanceof Error ? e.message : e);
		return json({ error: 'Requests Not Read' }, { status: 503 });
	}
};
