/**
 * Movement Log Load More (2026-12-10).
 *
 *   GET ?minutes=60&n=100&c=<JSON [{ d, at, ids }]>
 *     → { moves: [...newest first], pages: [{ device, oldestAt, ids, more }] }
 *
 * c holds one cursor per device with older rows left: the oldest `at` the
 * page has for it and the ids loaded at that instant
 * ($lib/robot-arm/move-pages). Each device's next n rows older than its
 * cursor, in the same window, Robot Arm Set and row shape as the page's load.
 */
import { error, json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { listMovePages } from '$lib/server/robot-arm-move-pages';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { parseCap, parseCursors } from '$lib/robot-arm/move-pages';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url, cookies }) => {
	if (!locals.user) error(401, 'Unauthorized');
	requirePermission(locals.user, 'manufacturing:read');
	const cursors = parseCursors(url.searchParams.get('c'));
	if (!cursors.length) return json({ moves: [], pages: [] });
	const minutes = Math.max(0, Number(url.searchParams.get('minutes')) || 0);
	const cap = parseCap(url.searchParams.get('n'));
	const set = await selectedRobotArmSet(cookies);
	return json(await listMovePages({ sinceMinutes: minutes || null, cap, cursors, set }));
};
