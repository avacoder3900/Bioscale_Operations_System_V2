/**
 * POST /api/hub/newsletter/[id]/publish → { newsletter }.
 * Draft → published. Admin and a signed-in person only: publishing is a
 * person's click, never a key or a cron (hub PRD 14 §7). Nothing is emailed.
 */
import { json } from '@sveltejs/kit';
import { publishNewsletter } from '$lib/server/newsletter/service';
import { adminActor, errorResponse } from '../../http';
import { requireHuman } from '$lib/server/machine-actor';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, url, params }) => {
	const gate = adminActor(await requireHuman({ request, locals, url }, 'newsletter_publish'));
	if ('response' in gate) return gate.response;
	try {
		return json({ newsletter: await publishNewsletter(params.id, gate.actor) });
	} catch (e) {
		return errorResponse(e);
	}
};
