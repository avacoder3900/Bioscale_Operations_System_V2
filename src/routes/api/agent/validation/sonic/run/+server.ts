import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { resolveSpuToken, sonicRunState, startSonicRun } from '$lib/server/sonic/remote-run';
import type { RequestHandler } from './$types';

/**
 * Remote Sonic run (unattended recording sessions). See $lib/server/sonic/remote-run.
 *
 *   GET  ?spu=0247            → { reachable, spuUdi, mode, idle }  (device mode, 0 = idle)
 *   POST { spu, note? }       → { queued: true, spuUdi, arg, requestedAt }
 *                               or 409 { queued: false, error, retryable }
 */
export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();
	const spu = await resolveSpuToken(url.searchParams.get('spu') ?? '');
	return json(await sonicRunState(spu));
};

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = (await request.json().catch(() => null)) as { spu?: unknown; note?: unknown } | null;
	const spu = await resolveSpuToken(typeof body?.spu === 'string' ? body.spu : '');
	const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 300) : null;
	const r = await startSonicRun(spu, note);
	return json(r, { status: r.queued ? 200 : 409 });
};
