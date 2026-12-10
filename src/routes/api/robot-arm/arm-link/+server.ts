/**
 * GET /api/robot-arm/arm-link → { link: RunnerArmLink | null, at }
 *
 * The Robot Arm page polls this every 5 s: during a step run, the arm status
 * it shows is the runner's cable link (see $lib/server/step-program/arm-link),
 * not the page's own internet reach to the Pi. One small database read, no Pi call.
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requirePermission } from '$lib/server/permissions';
import { getRunnerArmLink } from '$lib/server/step-program/arm-link';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';

export const GET: RequestHandler = async ({ locals, cookies }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'manufacturing:read');
	// The runner of the Robot Arm Set picked on the page.
	const set = await selectedRobotArmSet(cookies);
	const link = await getRunnerArmLink(set?.opentron?.robotId);
	return json({ link, at: new Date().toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
};
