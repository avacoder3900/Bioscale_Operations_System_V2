/**
 * POST /api/hub/newsletter/generate body { week? } → { newsletter }.
 * Writes (or rewrites) the draft for the week that holds `week` (YYYY-MM-DD;
 * default this week). Admin and a signed-in person only (hub PRD 14 §7).
 * A published week answers 409 and is left alone.
 */
import { json } from '@sveltejs/kit';
import { generateNewsletter } from '$lib/server/newsletter/service';
import { adminActor, errorResponse, fail } from '../http';
import { requireHuman } from '$lib/server/machine-actor';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, url }) => {
	const gate = adminActor(await requireHuman({ request, locals, url }, 'newsletter_generate'));
	if ('response' in gate) return gate.response;
	const body = await request.json().catch(() => ({}));
	if (body?.week != null && typeof body.week !== 'string') return fail(400, 'Week must be a date like 2026-12-28.');
	try {
		const newsletter = await generateNewsletter({ week: body?.week ?? null, actor: gate.actor, trigger: 'manual' });
		return json({ newsletter });
	} catch (e) {
		return errorResponse(e);
	}
};
