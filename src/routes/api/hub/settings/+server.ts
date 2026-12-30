/**
 * POST /api/hub/settings body { spawnEnabled } → { settings }. The off switch: admin and a
 * signed-in person only (PRD 07 R20, D14). Switching off also cancels waiting requests.
 */
import { json } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/permissions';
import { requireHuman } from '$lib/server/machine-actor';
import { setSpawnEnabled } from '$lib/server/hub/sessions';
import type { RequestHandler } from './$types';

const fail = (status: number, message: string) => json({ message, error: message }, { status });

export const POST: RequestHandler = async ({ request, locals }) => {
	const gate = await requireHuman({ request, locals }, 'hub_settings_write');
	if (!gate.ok) return gate.response;
	const user = gate.user;
	if (!isAdmin(user)) return fail(403, 'Admins only');
	const body = await request.json().catch(() => null);
	if (typeof body?.spawnEnabled !== 'boolean') return fail(400, 'spawnEnabled (true or false) is required');
	const settings = await setSpawnEnabled(body.spawnEnabled, { _id: String(user._id), username: user.username });
	return json({ settings });
};
