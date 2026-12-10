/**
 * Robot Arm — History: one place for what the line did — wax-fill runs
 * (ArmWaxFillRun), newest first, 50 per page. Reads BIMS only, so History
 * works while the Pi is down.
 *
 * The raw arm session log (RobotArmRun, the old ?view=sessions Arm Sessions
 * tab) moved to Teach › Teleop Sessions on 2026-12-10; an old
 * ?view=sessions link now just shows the runs.
 */
import { redirect } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { ArmWaxFillRun } from '$lib/server/db/models';
import { requirePermission } from '$lib/server/permissions';
import { loopView, type LoopView } from '$lib/server/arm-wax-fill';
import type { PageServerLoad } from './$types';

const PAGE_SIZE = 50;

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();

	const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1);

	const [rows, total] = await Promise.all([
		ArmWaxFillRun.find({})
			.sort({ createdAt: -1 })
			.skip((page - 1) * PAGE_SIZE)
			.limit(PAGE_SIZE)
			.lean(),
		ArmWaxFillRun.countDocuments({})
	]);
	const loops: LoopView[] = (rows as any[]).map(loopView);
	return { loops, total, page, pageSize: PAGE_SIZE };
};
