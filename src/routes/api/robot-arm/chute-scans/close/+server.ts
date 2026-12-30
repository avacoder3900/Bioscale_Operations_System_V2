/**
 * Close the chute scan warning (2026-11-16): every failed chute scan up to now
 * is dismissed for everyone, and an audit row says who closed it. A later
 * failed scan raises the warning again. Only the scans of the Robot Arm Set
 * picked on the arm pages (2026-12-10).
 *
 *   POST /api/robot-arm/chute-scans/close   session → { closed }
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { closeChuteWarning } from '$lib/server/robot-arm-chute-scan';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';

export const POST: RequestHandler = async ({ locals, cookies }) => {
	requirePermission(locals.user, 'manufacturing:write');
	const user = locals.user!;
	const set = await selectedRobotArmSet(cookies);
	return json({ closed: await closeChuteWarning({ _id: user._id, username: user.username }, new Date(), set) });
};
