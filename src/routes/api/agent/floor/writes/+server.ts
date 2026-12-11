/**
 * GET /api/agent/floor/writes?hours=24 (Read-Only Floor, 2026-12-11), AGENT_API_KEY.
 * What the floor's Atlas write guard (FLOOR_ATLAS_WRITES) saw in the last N hours:
 * {enabled, mode, total, refused, unsaved, rows[{collection, op, source, count,
 * refused, lastAt}]}. {enabled: false} anywhere but the floor (Vercel included).
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { floorEnabled } from '$lib/server/floor/config';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	if (!floorEnabled()) return json({ enabled: false, mode: null });
	const { writeSummary } = await import('$lib/server/floor/write-guard');
	return json(await writeSummary(url.searchParams.get('hours')));
};
