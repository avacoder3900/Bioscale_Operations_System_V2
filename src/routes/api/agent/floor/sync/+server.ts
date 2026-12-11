/**
 * POST /api/agent/floor/sync {floorId, entries[]} (LOCAL-FIRST-1-C Phase 3), floor
 * key (FLOOR_SYNC_KEY, else AGENT_API_KEY). Applies a floor's outbox entries in seq
 * order after the epoch check: 200 {results:[{seq, status:'applied'|'parked', ...}]}.
 * A database error before the first entry landed answers 503; the floor sends again.
 */
import { json } from '@sveltejs/kit';
import { requireFloorSyncKey } from '$lib/server/floor/sync-auth';
import { FLOOR_ID_RE } from '$lib/server/floor/cloud-leases';
import { applyFloorEntries, type WireEntry } from '$lib/server/floor/cloud-sync';
import type { RequestHandler } from './$types';

const MAX_ENTRIES = 200;

export const POST: RequestHandler = async ({ request }) => {
	requireFloorSyncKey(request);
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ error: 'Body Must Be JSON' }, { status: 400 });
	}
	const floorId = String(body?.floorId ?? '');
	if (!FLOOR_ID_RE.test(floorId)) return json({ error: 'Unknown Floor' }, { status: 400 });
	const entries = Array.isArray(body?.entries) ? (body.entries as WireEntry[]) : null;
	if (!entries || !entries.length) return json({ error: 'No Entries' }, { status: 400 });
	if (entries.length > MAX_ENTRIES) return json({ error: `At Most ${MAX_ENTRIES} Entries` }, { status: 400 });
	try {
		const r = await applyFloorEntries(floorId, entries);
		if (r.error && !r.results.length) return json({ error: r.error }, { status: 503 });
		return json(r);
	} catch (e) {
		console.error('[floor sync]', e instanceof Error ? e.message : e);
		return json({ error: 'Sync Not Applied' }, { status: 503 });
	}
};
