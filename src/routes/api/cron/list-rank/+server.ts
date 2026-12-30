import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { todayKey } from '$lib/server/cleaning/recurrence';
import { isLabWorkingDay, rankEveryone } from '$lib/server/list/ranking';
import type { RequestHandler } from './$types';

/**
 * GET /api/cron/list-rank — weekdays (vercel.json, 12:00 UTC = 06:00 CST).
 * The morning ranking pass over everyone's list (hub PRD 13 R18). Safe to run
 * again the same day: it re-scores and leaves a hand order alone. Auth:
 * CRON_SECRET Bearer or the agent API key, like the other crons.
 */
function authenticate(request: Request): void {
	const auth = request.headers.get('authorization')?.replace('Bearer ', '');
	if (env.CRON_SECRET && auth === env.CRON_SECRET) return;
	requireAgentApiKey(request);
}

async function run(request: Request) {
	authenticate(request);
	const day = todayKey(); // the lab's day, not the server's
	if (!isLabWorkingDay(day)) return json({ skipped: 'weekend', day });
	const r = await rankEveryone({ trigger: 'cron', by: 'cron' });
	console.log(`[LIST-RANK] ${day} people=${r.people} items=${r.items} mode=${r.mode} cost=${r.costUsd} skipped=${r.skipped} failed=${r.failed}`);
	return json({ day, ...r });
}

export const GET: RequestHandler = ({ request }) => run(request);
export const POST: RequestHandler = ({ request }) => run(request);
