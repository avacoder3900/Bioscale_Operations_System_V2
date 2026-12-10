import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, OpentronsRobot } from '$lib/server/db';
import type { ArmMoveRow } from '$lib/server/robot-arm-move-log';
import { countMoveBuckets, listMovePages } from '$lib/server/robot-arm-move-pages';
import { syncOt2Robot, type Ot2SyncResult } from '$lib/server/ot2-move-log';
import { syncGpioEvents, type GpioSyncResult } from '$lib/server/robot-arm-gpio-events';
import { syncVideoEvents, type VideoSyncResult } from '$lib/server/robot-arm-video-events';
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
 */
export const load: PageServerLoad = async ({ locals, url }) => {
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
	// Every active OT-2's new commands are read in first, side by side, within a few seconds.
	let ot2: Ot2SyncResult[] = [];
	// The arm Pi's pin changes too (2026-11-24), alongside.
	let gpio: GpioSyncResult | null = null;
	// And the arm camera's video streams and the Pi's heat (2026-12-03).
	let video: VideoSyncResult | null = null;
	try {
		await connectDB();
		const gpioRead = syncGpioEvents({ timeoutMs: 4000 });
		const videoRead = syncVideoEvents({ timeoutMs: 4000 });
		const robots = (await OpentronsRobot.find({ isActive: { $ne: false } }).select('_id').lean()) as { _id: string }[];
		ot2 = await Promise.all(robots.map((r) => syncOt2Robot(String(r._id), { budgetMs: 6000 })));
		gpio = await gpioRead;
		video = await videoRead;
		const [paged, counted] = await Promise.all([listMovePages({ sinceMinutes: minutes, cap: count }), countMoveBuckets(minutes)]);
		moves = paged.moves;
		pages = paged.pages;
		buckets = counted;
	} catch (err) {
		movesError = err instanceof Error ? err.message : String(err);
	}
	return { moves, pages, buckets, ot2, gpio, video, movesError, minutes, count };
};
