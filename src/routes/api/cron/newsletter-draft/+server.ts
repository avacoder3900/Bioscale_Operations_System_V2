import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { generateNewsletter, NewsletterError } from '$lib/server/newsletter/service';
import type { RequestHandler } from './$types';

/**
 * GET /api/cron/newsletter-draft — Fridays (vercel.json, 21:00 UTC = 3 p.m. CST).
 * Writes the draft of this week's newsletter (hub PRD 14 §7). It only ever
 * leaves a draft: a person publishes. Safe to run again: the draft is rewritten,
 * and a week that is already published is skipped. Auth: CRON_SECRET Bearer or
 * the agent API key, like the other crons.
 */
function authenticate(request: Request): void {
	const auth = request.headers.get('authorization')?.replace('Bearer ', '');
	if (env.CRON_SECRET && auth === env.CRON_SECRET) return;
	requireAgentApiKey(request);
}

async function run(request: Request) {
	authenticate(request);
	try {
		const n = await generateNewsletter({ actor: { _id: 'system', username: 'cron' }, trigger: 'cron' });
		console.log(`[NEWSLETTER] ${n.week} draft written llm=${n.llmUsed} sources=${n.sourceCount}${n.llmError ? ` note=${n.llmError}` : ''}`);
		return json({ id: n.id, week: n.week, status: n.status, llmUsed: n.llmUsed, llmError: n.llmError, counts: n.counts });
	} catch (e) {
		if (e instanceof NewsletterError && e.code === 'PUBLISHED') return json({ skipped: 'published' });
		throw e;
	}
}

export const GET: RequestHandler = ({ request }) => run(request);
export const POST: RequestHandler = ({ request }) => run(request);
