import { redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, OpentronsRobot } from '$lib/server/db';
import { countArmMoves, listArmMoves, listMoveKinds, type ArmMoveRow } from '$lib/server/robot-arm-move-log';
import { syncOt2Robot, type Ot2SyncResult } from '$lib/server/ot2-move-log';
import { syncGpioEvents, type GpioSyncResult } from '$lib/server/robot-arm-gpio-events';
import { syncVideoEvents, type VideoSyncResult } from '$lib/server/robot-arm-video-events';
import { summarizeServoMoves, type ServoMoveSummary } from '$lib/robot-arm/move-log';
import { deviceOn, groupOn, MOVE_GROUPS, parseMoveSelection, type MoveDevice } from '$lib/robot-arm/move-types';
import { summarizeTiming, type TimingRow } from '$lib/robot-arm/ot2-move-log';
import type { PageServerLoad } from './$types';

/** Window choices, in minutes; 0 = all time. */
const WINDOWS = [60, 1440, 10080, 0];
/** Newest rows shown unless another number or All is picked. */
const DEFAULT_COUNT = 100;

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const w = Number(url.searchParams.get('minutes') ?? 0);
	const minutes = WINDOWS.includes(w) ? w : 0;
	// Device, Type and Servo chips, each a set (2026-12-10); old single device= / group= / servo= links still work.
	const selection = parseMoveSelection(url.searchParams);
	const kind = url.searchParams.get('kind')?.slice(0, 80) || null;
	const n = url.searchParams.get('n');
	const nn = Number(n);
	const count: number | 'all' = n === 'all' ? 'all' : Number.isInteger(nn) && nn >= 1 ? nn : DEFAULT_COUNT;
	const filter = { sinceMinutes: minutes, selection, kind };
	// A device is read in first only when any of its rows can show.
	const wanted = (d: MoveDevice) => deviceOn(selection, d) && MOVE_GROUPS.some((g) => g.device === d && groupOn(selection, g.id));
	// The Movement Log (2026-11-06). A read failure shows as a line, never a 500.
	let moves: ArmMoveRow[] = [];
	let total = 0;
	let kinds: { device: MoveDevice; kind: string; count: number }[] = [];
	let summary: ServoMoveSummary[] = [];
	let timing: TimingRow[] = [];
	let movesError: string | null = null;
	// Every active OT-2's new commands are read in first, side by side, within a few seconds.
	let ot2: Ot2SyncResult[] = [];
	// The arm Pi's pin changes too (2026-11-24), alongside.
	let gpio: GpioSyncResult | null = null;
	// And the arm camera's video streams and the Pi's heat (2026-12-03).
	let video: VideoSyncResult | null = null;
	try {
		await connectDB();
		const gpioRead = wanted('gpio') ? syncGpioEvents({ timeoutMs: 4000 }) : Promise.resolve(null);
		const videoRead = wanted('video') ? syncVideoEvents({ timeoutMs: 4000 }) : Promise.resolve(null);
		if (wanted('ot2') || wanted('link')) {
			const robots = (await OpentronsRobot.find({ isActive: { $ne: false } }).select('_id').lean()) as { _id: string }[];
			ot2 = await Promise.all(robots.map((r) => syncOt2Robot(String(r._id), { budgetMs: 6000 })));
		}
		gpio = await gpioRead;
		video = await videoRead;
		[moves, total, kinds] = await Promise.all([
			listArmMoves({ ...filter, limit: count === 'all' ? null : count }),
			countArmMoves(filter),
			listMoveKinds()
		]);
		summary = summarizeServoMoves(moves);
		timing = summarizeTiming(moves);
	} catch (err) {
		movesError = err instanceof Error ? err.message : String(err);
	}
	return { moves, total, kinds, summary, timing, ot2, gpio, video, movesError, minutes, selection, kind, count };
};
