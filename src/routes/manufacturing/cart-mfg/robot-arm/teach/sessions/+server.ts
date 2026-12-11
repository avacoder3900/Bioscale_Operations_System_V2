/**
 * Teach › Teleop Sessions (moved off History, 2026-12-10): the old arm
 * session log (RobotArmRun, collection robot_arm_runs — mostly teleop, plus
 * two old record/replay rows; plays no longer land there). Fetched by the
 * Teleop Sessions card only when it is shown, so a Teach page load costs no query.
 *
 * GET ?type=&status=&page=  → { runs, total, page, pageSize, filters }
 * Newest first, 50 per page. Unknown filter values are ignored.
 * The picked Robot Arm Set's sessions (2026-12-11); Set 1 also those without setId.
 */
import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { RobotArmRun } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { setRowFilter } from '$lib/server/robot-arm-set-logs';
import type { RequestHandler } from './$types';

const PAGE_SIZE = 50;
const VALID_TYPES = new Set(['teleop', 'record', 'replay', 'calibrate', 'task']);
const VALID_STATUSES = new Set(['pending', 'running', 'completed', 'failed', 'cancelled']);

export const GET: RequestHandler = async ({ locals, url, cookies }) => {
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();

	const rawType = url.searchParams.get('type');
	const rawStatus = url.searchParams.get('status');
	const type = rawType && VALID_TYPES.has(rawType) ? rawType : null;
	const status = rawStatus && VALID_STATUSES.has(rawStatus) ? rawStatus : null;
	const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1);

	const query: Record<string, unknown> = { ...setRowFilter(await selectedRobotArmSet(cookies)) };
	if (type) query.type = type;
	if (status) query.status = status;

	const [runs, total] = await Promise.all([
		RobotArmRun.find(query)
			.select('_id runId type status startedAt endedAt triggeredBy parameters lotId')
			.sort({ createdAt: -1 })
			.skip((page - 1) * PAGE_SIZE)
			.limit(PAGE_SIZE)
			.lean(),
		RobotArmRun.countDocuments(query)
	]);

	return json({
		runs: JSON.parse(JSON.stringify(runs)),
		total,
		page,
		pageSize: PAGE_SIZE,
		filters: { type, status }
	});
};
