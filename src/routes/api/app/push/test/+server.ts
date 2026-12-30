/** POST /api/app/push/test → sends "Test Notification" to the caller's own devices (hub PRD 19 R13). Five a minute per person. */
import { json } from '@sveltejs/kit';
import { pushActor, pushResponse } from '$lib/server/push/http';
import { makeRateLimiter } from '$lib/server/push/logic';
import { notify, pushState } from '$lib/server/push/notify';
import type { RequestHandler } from './$types';

// Kept in this server process: on Vercel each warm instance counts on its own, so the limit is per instance.
const allow = makeRateLimiter(5);

export const POST: RequestHandler = async ({ locals }) => {
	const actor = pushActor(locals);
	if (actor instanceof Response) return actor;
	if (!allow(actor._id)) return json({ error: 'Too many tests. Wait a minute.' }, { status: 429 });
	return pushResponse(async () => {
		const state = await pushState();
		if (!state.enabled) return json({ error: 'Notifications are not set up.' }, { status: 503 });
		const result = await notify(actor._id, { kind: 'test', title: 'Test Notification', url: '/app/notifications', tag: 'test' });
		return json(result);
	});
};
