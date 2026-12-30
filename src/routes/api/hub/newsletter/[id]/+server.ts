/**
 * PATCH /api/hub/newsletter/[id] body { markdown } → { newsletter }.
 * Changes the text of a draft. Admin and a signed-in person only. 409 once published.
 */
import { json } from '@sveltejs/kit';
import { editDraft } from '$lib/server/newsletter/service';
import { adminActor, errorResponse } from '../http';
import { requireHuman } from '$lib/server/machine-actor';
import type { RequestHandler } from './$types';

export const PATCH: RequestHandler = async ({ request, locals, url, params }) => {
	const gate = adminActor(await requireHuman({ request, locals, url }, 'newsletter_edit'));
	if ('response' in gate) return gate.response;
	const body = await request.json().catch(() => null);
	try {
		return json({ newsletter: await editDraft(params.id, body?.markdown, gate.actor) });
	} catch (e) {
		return errorResponse(e);
	}
};
