/**
 * POST /api/robot-arm/set  { setId } → { set: { _id, name } }
 *
 * The Set picker on the Teach, Calibrate and Maintenance tabs (2026-12-10):
 * remembers the picked Robot Arm Set for this browser, the same cookie the
 * Run page's switchSet action sets. A view choice, not a setting: nothing is
 * written to the database and nothing is audited.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { rememberSet } from '$lib/server/robot-arm-set-picker';

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
	if (!locals.user) error(401, 'Unauthorized');
	requirePermission(locals.user, 'manufacturing:write');
	let body: { setId?: unknown } = {};
	try {
		body = (await request.json()) as { setId?: unknown };
	} catch {
		body = {};
	}
	const r = await rememberSet(cookies, body?.setId);
	if (!r.ok) return json({ error: r.error }, { status: r.status });
	return json({ set: { _id: String(r.set._id), name: r.set.name || `Set ${r.set.number}` } });
};
