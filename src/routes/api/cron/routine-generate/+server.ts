import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { todayKey } from '$lib/server/cleaning/recurrence';
import { generateRoutineItems } from '$lib/server/routine/generate';
import type { RequestHandler } from './$types';

/**
 * GET /api/cron/routine-generate — daily (vercel.json, 10:00 UTC).
 * Puts today's due cleaning, maintenance and supply work on people's lists
 * (hub PRD 12 R30, §6.8); the counts are the sums and `byKind` has each kind's own. Safe to call
 * any number of times a day. Auth: CRON_SECRET Bearer or the agent API key,
 * like the other crons.
 */
function authenticate(request: Request): void {
	const auth = request.headers.get('authorization')?.replace('Bearer ', '');
	if (env.CRON_SECRET && auth === env.CRON_SECRET) return;
	requireAgentApiKey(request);
}

async function run(request: Request) {
	authenticate(request);
	const dateKey = todayKey(); // the lab's day, not the server's
	const r = await generateRoutineItems(dateKey, { _id: 'system', username: 'system' });
	console.log(`[ROUTINE] ${dateKey} created=${r.created} skipped=${r.skipped} redated=${r.redated} toHolding=${r.toHolding} errors=${r.errors.length}`);
	return json({ ok: r.errors.length === 0, dateKey, ...r });
}

export const GET: RequestHandler = ({ request }) => run(request);
export const POST: RequestHandler = ({ request }) => run(request);
