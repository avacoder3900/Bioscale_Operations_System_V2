/**
 * POST /api/agent/floor/lease {floorId, scope} (LOCAL-FIRST-1-C Phase 3), floor key
 * (FLOOR_SYNC_KEY, else AGENT_API_KEY). The floor asks for a run it is making:
 * 200 {owner, epoch} when granted (asking again gets the same answer), 4xx {error,
 * lease} when refused. Nothing changes until a floor calls it.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { acquireLease } from '$lib/server/floor/cloud-leases';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireFloorSyncKey(request);
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ error: 'Body Must Be JSON' }, { status: 400 });
	}
	try {
		const r = await acquireLease(String(body?.floorId ?? ''), String(body?.scope ?? ''));
		if (r.ok) return json({ owner: r.owner, epoch: r.epoch });
		return json({ error: r.error, lease: r.lease ?? null }, { status: r.status });
	} catch (e) {
		console.error('[floor lease]', e instanceof Error ? e.message : e);
		return json({ error: 'Lease Not Recorded' }, { status: 503 });
	}
};
