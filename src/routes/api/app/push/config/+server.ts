/** GET /api/app/push/config → { enabled, publicKey } (hub PRD 19 R9). The public key only; the private key never leaves the server. */
import { json } from '@sveltejs/kit';
import { pushActor, pushResponse } from '$lib/server/push/http';
import { pushState } from '$lib/server/push/notify';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	const actor = pushActor(locals);
	if (actor instanceof Response) return actor;
	return pushResponse(async () => {
		const state = await pushState();
		return json({ enabled: state.enabled, publicKey: state.enabled ? state.publicKey : null }, { headers: { 'cache-control': 'no-store' } });
	});
};
