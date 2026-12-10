/**
 * The arm Pi's key: routes the Pi calls (it pushes the OT-2's commands to
 * /api/robot-arm/ot2-commands) take x-api-key = ROBOT_ARM_API_KEY, compared in
 * constant time.
 */
import { env } from '$env/dynamic/private';
import { timingSafeEqual } from 'node:crypto';

export function isArmPiKey(request: Request): boolean {
	const given = request.headers.get('x-api-key') ?? '';
	const expected = env.ROBOT_ARM_API_KEY ?? '';
	if (!given || !expected) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}
