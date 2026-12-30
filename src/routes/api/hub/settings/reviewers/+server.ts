/**
 * GET  /api/hub/settings/reviewers → { reviewers }
 * POST /api/hub/settings/reviewers body { reviewers: string[] } → { reviewers }
 * Hub PRD 30 R14, R17: who sees and applies the morning review. Admin and a signed-in person only;
 * every name must be an active user; the change is written to the audit log.
 */
import { json } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/permissions';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewers, ReviewersError, setReviewers } from '$lib/server/synthesis/reviewers';
import type { RequestHandler } from './$types';

const fail = (status: number, message: string) => json({ message, error: message }, { status });

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) return fail(401, 'Sign in first.');
	if (!isAdmin(locals.user)) return fail(403, 'Admins only');
	return json({ reviewers: await reviewers() });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'hub_settings_write');
	if (!gate.ok) return gate.response;
	const user = gate.user;
	if (!isAdmin(user)) return fail(403, 'Admins only');
	const body = await request.json().catch(() => null);
	try {
		return json({ reviewers: await setReviewers(body?.reviewers, { _id: String(user._id), username: user.username }) });
	} catch (e) {
		if (e instanceof ReviewersError) return fail(400, e.message);
		throw e;
	}
};
