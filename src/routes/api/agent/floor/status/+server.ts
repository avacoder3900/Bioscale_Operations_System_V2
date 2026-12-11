/**
 * The floor server's sync status (LOCAL-FIRST-1-C), read only. AGENT_API_KEY.
 * GET → {enabled, localConnected, mirror {ready, collections[{name, ready, docs,
 * lastEventLagMs, ...}]}, outbox {depth, oldestUnsentAt, uploadedThrough,
 * lastForwardError, ...}, heartbeats}. {enabled: false} anywhere the floor's
 * local database is off (Vercel included).
 */
import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { floorStatus } from '$lib/server/floor/route-gate';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	return json(await floorStatus());
};
