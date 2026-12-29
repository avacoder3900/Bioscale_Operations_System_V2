/**
 * POST /api/hub/sessions/[id]/stop → { session }. Requester, assignee or admin; a signed-in
 * person only (PRD 07 R19, D14): a key-authenticated caller has no `locals.user` and gets 401/403.
 */
import { json } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/permissions';
import { requireHuman } from '$lib/server/machine-actor';
import { stopSession, HubError } from '$lib/server/hub/sessions';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'hub_stop');
	if (!gate.ok) return gate.response;
	const user = gate.user;
	try {
		const session = await stopSession(params.id, { _id: String(user._id), username: user.username }, isAdmin(user));
		return json({ session });
	} catch (e) {
		if (e instanceof HubError) return json({ message: e.message, error: e.message, ...e.body }, { status: e.status });
		throw e;
	}
};
