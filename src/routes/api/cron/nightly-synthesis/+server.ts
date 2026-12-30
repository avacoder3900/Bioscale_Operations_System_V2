import { json } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { runNightly, SynthesisError } from '$lib/server/synthesis/service';
import type { RequestHandler } from './$types';

/**
 * GET /api/cron/nightly-synthesis — every night (vercel.json, 05:30 UTC =
 * 11:30 p.m. Central), for the lab day that is ending (hub PRD 18). One model
 * call; the result is a draft for a manager to review on /list/morning, and
 * nothing on anyone's list changes here. `?day=YYYY-MM-DD` runs it again for
 * another day: a draft is replaced, a reviewed day is left alone, and a day
 * with no notes, handoffs or list changes is skipped. Auth: CRON_SECRET Bearer
 * or the agent API key, like the other crons.
 */
export const config = { maxDuration: 300 };

function authenticate(request: Request): void {
	const auth = request.headers.get('authorization')?.replace('Bearer ', '');
	if (env.CRON_SECRET && auth === env.CRON_SECRET) return;
	requireAgentApiKey(request);
}

async function run(request: Request, url: URL) {
	authenticate(request);
	try {
		const r = await runNightly({ day: url.searchParams.get('day'), trigger: 'cron' });
		console.log(`[SYNTHESIS] ${r.day} ${r.outcome}${r.outcome === 'draft' ? ` mode=${r.mode} proposals=${r.proposals} dropped=${r.dropped}${r.llmError ? ` note=${r.llmError}` : ''}` : ` (${r.reason})`}`);
		return json(r);
	} catch (e) {
		if (e instanceof SynthesisError) return json({ error: e.message, code: e.code }, { status: e.status });
		throw e;
	}
}

export const GET: RequestHandler = ({ request, url }) => run(request, url);
export const POST: RequestHandler = ({ request, url }) => run(request, url);
