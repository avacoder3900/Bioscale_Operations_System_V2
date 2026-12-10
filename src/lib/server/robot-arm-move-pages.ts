/**
 * Movement Log pages and buckets (2026-12-10): the reads behind the page's
 * browser-side chips ($lib/robot-arm/move-pages).
 *
 * listMovePages: the newest rows of each device in the window, up to a cap
 * per device, with each device's cursor so Load More can go on from it.
 * countMoveBuckets: the window's rows counted per device, kind, servo and
 * goal servos, so the browser can total any chip choice.
 */
import { connectDB } from './db/connection';
import { RobotArmMove } from './db/models';
import { buildMoveQuery, MOVE_DEVICES, type MoveDevice } from '$lib/robot-arm/move-types';
import { cursorQuery, pageOf, type DevicePage, type MoveBucket, type MoveCursor } from '$lib/robot-arm/move-pages';
import type { ArmMoveRow } from './robot-arm-move-log';

/** The same fields the Movement Log list reads (listArmMoves). */
const ROW_FIELDS =
	'device at endAt kind servo goal delta goals what line ok error cancelled durationMs from movedBy robot runId loopId seq params cart readings moveId frameCount frameStats arrival servoState poseSave poseId settledMs detail';

const NON_ARM = MOVE_DEVICES.filter((d) => d !== 'arm');

/** One device's newest rows in the window, older than its cursor when given. */
async function devicePage(device: MoveDevice, o: { sinceMinutes: number | null; cap: number | 'all'; cursor: MoveCursor | null; now: number }) {
	const base = buildMoveQuery({ devices: [device], groups: null, servos: null }, { sinceMinutes: o.sinceMinutes, now: o.now });
	const q = o.cursor ? { $and: [base, cursorQuery(o.cursor)] } : base;
	let find = RobotArmMove.find(q).sort({ at: -1 });
	if (o.cap !== 'all') find = find.limit(o.cap + 1);
	const raw = JSON.parse(JSON.stringify(await find.select(ROW_FIELDS).lean())) as ArmMoveRow[];
	const more = o.cap !== 'all' && raw.length > o.cap;
	const rows = more ? raw.slice(0, o.cap as number) : raw;
	return { rows, page: pageOf(device, rows, more) };
}

/**
 * The newest rows of each device, newest first overall, and each device's
 * page. With cursors, only those devices are read, each from its cursor.
 */
export async function listMovePages(o: {
	sinceMinutes: number | null;
	cap: number | 'all';
	cursors?: MoveCursor[] | null;
}): Promise<{ moves: ArmMoveRow[]; pages: DevicePage[] }> {
	await connectDB();
	const now = Date.now();
	const jobs: { device: MoveDevice; cursor: MoveCursor | null }[] = o.cursors
		? o.cursors.map((c) => ({ device: c.device, cursor: c }))
		: MOVE_DEVICES.map((d) => ({ device: d, cursor: null }));
	const got = await Promise.all(jobs.map((j) => devicePage(j.device, { sinceMinutes: o.sinceMinutes, cap: o.cap, cursor: j.cursor, now })));
	const moves = got.flatMap((g) => g.rows).sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
	return { moves, pages: got.map((g) => g.page) };
}

/** The window's rows per device, kind, servo and goal servos. */
export async function countMoveBuckets(sinceMinutes: number | null): Promise<MoveBucket[]> {
	await connectDB();
	const match = sinceMinutes && sinceMinutes > 0 ? { at: { $gte: new Date(Date.now() - sinceMinutes * 60_000) } } : {};
	const rows: { _id: { device: MoveDevice; kind: string; servo: number | null; gk: string[] | null }; count: number }[] = await RobotArmMove.aggregate([
		{ $match: match },
		{
			$group: {
				_id: {
					device: { $cond: [{ $in: ['$device', NON_ARM] }, '$device', 'arm'] },
					kind: '$kind',
					servo: { $ifNull: ['$servo', null] },
					gk: {
						$switch: {
							branches: [
								{ case: { $eq: [{ $ifNull: ['$goals', null] }, null] }, then: null },
								{ case: { $eq: [{ $type: '$goals' }, 'object'] }, then: { $map: { input: { $objectToArray: '$goals' }, as: 'g', in: '$$g.k' } } }
							],
							default: []
						}
					}
				},
				count: { $sum: 1 }
			}
		}
	]);
	return rows.map((r) => ({
		device: r._id.device,
		kind: String(r._id.kind),
		servo: typeof r._id.servo === 'number' ? r._id.servo : null,
		goalKeys: Array.isArray(r._id.gk) ? r._id.gk.map(String) : null,
		count: r.count
	}));
}
