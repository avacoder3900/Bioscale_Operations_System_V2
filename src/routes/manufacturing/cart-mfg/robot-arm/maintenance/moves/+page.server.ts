import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db';
import type { ArmMoveRow } from '$lib/server/robot-arm-move-log';
import { countMoveBuckets, listMovePages } from '$lib/server/robot-arm-move-pages';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import { parseCap, type DevicePage, type MoveBucket } from '$lib/robot-arm/move-pages';
import type { PageServerLoad } from './$types';

/** Window choices, in minutes; 0 = all time. */
const WINDOWS = [60, 1440, 10080, 0];
/** Newest rows read per device unless another number or All is picked. */
const DEFAULT_COUNT = 100;

/*
 * Every device, type and servo is read in once (2026-12-10): the Device,
 * Type and Servo chips and Exact Type filter these rows in the browser
 * ($lib/robot-arm/move-pages). Only Time (minutes=) and Newest (n=, per
 * device) come from the URL; Load More reads older rows from ./more.
 * Rows are the picked Robot Arm Set's (robot-arm-set-logs, 2026-12-10).
 */
export const load: PageServerLoad = async ({ locals, url, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const w = Number(url.searchParams.get('minutes') ?? 0);
	const minutes = WINDOWS.includes(w) ? w : 0;
	const count = parseCap(url.searchParams.get('n'), DEFAULT_COUNT);
	// The Movement Log (2026-11-06). A read failure shows as a line, never a 500.
	let moves: ArmMoveRow[] = [];
	let pages: DevicePage[] = [];
	let buckets: MoveBucket[] = [];
	let movesError: string | null = null;
	try {
		// The log shows straight from the database; the OT-2, GPIO and video
		// reads run after it shows (./sync, 2026-12-10).
		await connectDB();
		const set = await selectedRobotArmSet(cookies);
		const [paged, counted] = await Promise.all([listMovePages({ sinceMinutes: minutes, cap: count, set }), countMoveBuckets(minutes, set)]);
		moves = paged.moves;
		pages = paged.pages;
		buckets = counted;
	} catch (err) {
		movesError = err instanceof Error ? err.message : String(err);
	}
	return { moves, pages, buckets, movesError, minutes, count };
};
