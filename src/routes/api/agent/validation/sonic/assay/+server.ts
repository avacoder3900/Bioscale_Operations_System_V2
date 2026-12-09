import { json } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { connectDB } from '$lib/server/db';
import { requestSonicAssayLoad, resolveSpuToken } from '$lib/server/sonic/remote-run';
import type { RequestHandler } from './$types';

/**
 * Load the Sonic assay (A78C7989) onto a unit: POST { spu } → device load_assay.
 * The download finishes on the device a few seconds after this returns.
 * 200 { requested: true } or 409 { requested: false, error }.
 */
export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = (await request.json().catch(() => null)) as { spu?: unknown } | null;
	const spu = await resolveSpuToken(typeof body?.spu === 'string' ? body.spu : '');
	const r = await requestSonicAssayLoad(spu);
	return json(r, { status: r.requested ? 200 : 409 });
};
