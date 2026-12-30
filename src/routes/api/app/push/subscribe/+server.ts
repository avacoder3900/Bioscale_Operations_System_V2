/**
 * /api/app/push/subscribe (hub PRD 19 R10–R12) — the signed-in person's own devices.
 *   POST   { subscription, deviceLabel } → { device }   turn on, or refresh
 *   PATCH  { endpoint, kindsOff }        → { device }   switch kinds off
 *   DELETE { endpoint }                  → { removed }  turn off
 */
import { json } from '@sveltejs/kit';
import { pushActor, pushBody, pushResponse } from '$lib/server/push/http';
import { removeSubscription, saveSubscription, setKindsOff } from '$lib/server/push/subscriptions';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = pushActor(locals);
	if (actor instanceof Response) return actor;
	const body = await pushBody(request);
	if (body instanceof Response) return body;
	return pushResponse(async () => {
		const device = await saveSubscription(actor, { subscription: body.subscription, deviceLabel: body.deviceLabel, userAgent: request.headers.get('user-agent') });
		return json({ device });
	});
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
	const actor = pushActor(locals);
	if (actor instanceof Response) return actor;
	const body = await pushBody(request);
	if (body instanceof Response) return body;
	return pushResponse(async () => json({ device: await setKindsOff(actor, body.endpoint, body.kindsOff) }));
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
	const actor = pushActor(locals);
	if (actor instanceof Response) return actor;
	const body = await pushBody(request);
	if (body instanceof Response) return body;
	return pushResponse(async () => json(await removeSubscription(actor, body.endpoint)));
};
