/**
 * Times the Movement Log page load's database reads (2026-12-10), read only.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/time-movement-log.ts
 *
 * Runs each query the page load runs, for the default view (every device,
 * all time, newest 100) and for a 24 h window, against MONGODB_URI, and prints
 * each one's time, row count and, for the slow ones, its explain summary
 * (plan stages, index used, keys and docs examined vs returned). The page's
 * Pi and OT-2 reads (syncOt2Robot, syncGpioEvents, syncVideoEvents) write
 * rows, so only their database reads are timed here.
 * Never writes; connects with autoIndex and autoCreate off.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../src/lib/server/db/connection';
import { RobotArmMove, OpentronsRobot, Ot2MoveSync, Ot2BridgeCommand } from '../src/lib/server/db/models';
import { countArmMoves, listArmMoves, listMoveKinds } from '../src/lib/server/robot-arm-move-log';
import { buildMoveQuery, MOVE_DEVICES, type MoveDevice } from '../src/lib/robot-arm/move-types';
import { FIRE_KINDS } from '../src/lib/robot-arm/move-log';
import { GPIO_EVENT_KINDS } from '../src/lib/robot-arm/gpio-events';
import { PI_VIDEO_ROW_KINDS } from '../src/lib/robot-arm/video-events';
import { summarizeServoMoves } from '../src/lib/robot-arm/move-log';
import { summarizeTiming } from '../src/lib/robot-arm/ot2-move-log';

/** Explain everything slower than this; 0 = explain every query. */
const SLOW_MS = Number(process.env.SLOW_MS ?? 0);
const ALL = { devices: null, groups: null, servos: null };

async function timed<T>(label: string, fn: () => Promise<T>, size: (r: T) => string): Promise<{ ms: number; r: T }> {
	const t0 = performance.now();
	const r = await fn();
	const ms = performance.now() - t0;
	console.log(`${label.padEnd(44)} ${ms.toFixed(0).padStart(6)} ms  ${size(r)}`);
	return { ms, r };
}

/** The parts of an explain that say whether an index carried it. */
function summarize(ex: any): string {
	const find = (o: any, key: string): any[] => {
		if (!o || typeof o !== 'object') return [];
		const out: any[] = [];
		if (key in o) out.push(o[key]);
		for (const v of Object.values(o)) out.push(...find(v, key));
		return out;
	};
	const stats = find(ex, 'executionStats')[0] ?? {};
	const plan = find(ex, 'winningPlan')[0];
	const stages: string[] = [];
	const walk = (p: any) => {
		if (!p || typeof p !== 'object') return;
		if (p.stage) stages.push(p.indexName ? `${p.stage}(${p.indexName})` : p.stage);
		for (const k of ['inputStage', 'queryPlan']) walk(p[k]);
		for (const s of p.inputStages ?? []) walk(s);
	};
	walk(plan?.queryPlan ?? plan);
	return `    plan ${stages.join(' <- ') || '?'}; keysExamined ${stats.totalKeysExamined ?? '?'}, docsExamined ${stats.totalDocsExamined ?? '?'}, returned ${stats.nReturned ?? '?'}, ${stats.executionTimeMillis ?? '?'} ms on server`;
}

async function explainFind(q: Record<string, unknown>, sort: Record<string, 1 | -1>, limit: number | null, select?: string) {
	let f = RobotArmMove.find(q).sort(sort);
	if (limit) f = f.limit(limit);
	if (select) f = f.select(select);
	return summarize(await f.explain('executionStats'));
}

async function explainAgg(pipeline: any[], hint?: Record<string, 1 | -1>) {
	const agg = RobotArmMove.aggregate(pipeline);
	if (hint) agg.option({ hint } as any);
	return summarize(await agg.explain('executionStats'));
}

async function view(name: string, sinceMinutes: number) {
	console.log(`\n== ${name} ==`);
	const filter = { sinceMinutes, selection: ALL, kind: null };
	const q = buildMoveQuery(ALL, { sinceMinutes, fireKinds: FIRE_KINDS });
	const t0 = performance.now();
	const [list, count, kinds] = await Promise.all([
		timed('listArmMoves (newest 100)', () => listArmMoves({ ...filter, limit: 100 }), (r) => `${r.length} rows, ${(JSON.stringify(r).length / 1024).toFixed(0)} KB`),
		timed('countArmMoves', () => countArmMoves(filter), (r) => `${r} rows`),
		timed('listMoveKinds', () => listMoveKinds(), (r) => `${r.length} kinds`)
	]);
	console.log(`${'  the three side by side'.padEnd(44)} ${(performance.now() - t0).toFixed(0).padStart(6)} ms`);
	await timed('summarize + timing (in memory)', async () => [summarizeServoMoves(list.r), summarizeTiming(list.r)], (r) => `${r[0].length} servo, ${r[1].length} timing rows`);
	// Each alone too, so the side-by-side numbers above are not just pool contention.
	const solo = [
		await timed('  alone: listArmMoves', () => listArmMoves({ ...filter, limit: 100 }), (r) => `${r.length} rows`),
		await timed('  alone: countArmMoves', () => countArmMoves(filter), (r) => `${r} rows`),
		await timed('  alone: listMoveKinds', () => listMoveKinds(), (r) => `${r.length} kinds`)
	];
	if (list.ms > SLOW_MS || solo[0].ms > SLOW_MS) console.log('listArmMoves explain:\n' + (await explainFind(q, { at: -1 }, 100)));
	if (count.ms > SLOW_MS || solo[1].ms > SLOW_MS) console.log('countArmMoves explain (as countDocuments runs it):\n' + (await explainAgg([{ $match: q }, { $group: { _id: 1, n: { $sum: 1 } } }])));
	if (kinds.ms > SLOW_MS || solo[2].ms > SLOW_MS)
		console.log(
			'listMoveKinds explain:\n' +
				(await explainAgg([{ $group: { _id: { device: { $cond: [{ $in: ['$device', ['ot2', 'link', 'gpio', 'video']] }, '$device', 'arm'] }, kind: '$kind' }, count: { $sum: 1 } } }]))
		);
}

/**
 * The OT-2 sync's robot reads go through the bridge queue on Vercel: each GET
 * is a command row the robot's daemon answers. Their real latency, from the
 * last 24 h of rows (read only), is what the page load waits on.
 */
async function bridgeLatency() {
	console.log('\n== OT-2 bridge GETs the sync makes, last 24 h (created -> completed) ==');
	const rows = (await Ot2BridgeCommand.find({ createdAt: { $gte: new Date(Date.now() - 86_400_000) }, 'request.method': 'GET', 'request.path': { $regex: '^/runs' } })
		.select('deviceId status request.path createdAt completedAt')
		.lean()) as any[];
	const groups = new Map<string, number[]>();
	for (const r of rows) {
		const path = String(r.request.path).replace(/[0-9a-f-]{36}/g, ':id').replace(/\?.*$/, '');
		const key = `${r.deviceId} ${path} ${r.status}`;
		if (!groups.has(key)) groups.set(key, []);
		if (r.completedAt) groups.get(key)!.push(+new Date(r.completedAt) - +new Date(r.createdAt));
	}
	for (const [key, d] of [...groups].sort()) {
		d.sort((a, b) => a - b);
		const q = (p: number) => (d.length ? `${d[Math.floor(p * (d.length - 1))]}` : '-');
		console.log(`${key.padEnd(52)} n ${String(d.length).padStart(4)}  p50 ${q(0.5).padStart(6)} ms  p90 ${q(0.9).padStart(6)} ms  max ${q(1).padStart(6)} ms`);
	}
}

/** The fields listArmMoves and listMovePages read. */
const ROW_FIELDS =
	'device at endAt kind servo goal delta goals what line ok error cancelled durationMs from movedBy robot runId loopId seq params cart readings moveId frameCount frameStats arrival servoState poseSave poseId settledMs detail';
const NON_ARM = MOVE_DEVICES.filter((d) => d !== 'arm');

/**
 * The reads of feat/movelog-ui's first load (src/lib/server/robot-arm-move-pages.ts
 * at bfe14c9b), mirrored here so they can be timed from this branch: each
 * device's newest cap+1 rows side by side, and the window's bucket counts.
 */
async function pagesView(name: string, sinceMinutes: number) {
	console.log(`\n== ${name} ==`);
	const now = Date.now();
	const q = (d: MoveDevice) => buildMoveQuery({ devices: [d], groups: null, servos: null }, { sinceMinutes, now });
	const page = (d: MoveDevice) => RobotArmMove.find(q(d)).sort({ at: -1 }).limit(101).select(ROW_FIELDS).lean();
	const t0 = performance.now();
	const got = await Promise.all(MOVE_DEVICES.map((d) => timed(`listMovePages ${d}`, () => page(d), (r: any[]) => `${r.length} rows, ${(JSON.stringify(r).length / 1024).toFixed(0)} KB`)));
	console.log(`${'  the five side by side'.padEnd(44)} ${(performance.now() - t0).toFixed(0).padStart(6)} ms`);
	void got;
	for (const d of MOVE_DEVICES) console.log(`${d} explain:\n` + (await explainFind(q(d), { at: -1 }, 101, ROW_FIELDS)));
	const match = sinceMinutes > 0 ? { at: { $gte: new Date(now - sinceMinutes * 60_000) } } : {};
	const pipeline = [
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
	];
	await timed('countMoveBuckets', () => RobotArmMove.aggregate(pipeline), (r: any[]) => `${r.length} buckets`);
	console.log('countMoveBuckets explain:\n' + (await explainAgg(pipeline)));
}

async function main() {
	const t = await timed('connectDB', () => connectDB(), () => '');
	void t;
	const stats = await mongoose.connection.db!.command({ collStats: 'robot_arm_moves', scale: 1024 * 1024 });
	console.log(`robot_arm_moves: ${stats.count} docs, ${stats.size?.toFixed?.(1) ?? stats.size} MB data, avg ${(stats.avgObjSize / 1024).toFixed(1)} KB/doc (scale MB), ${stats.storageSize?.toFixed?.(1)} MB on disk`);
	const idx = await RobotArmMove.collection.indexes();
	console.log('indexes: ' + idx.map((i) => JSON.stringify(i.key)).join('  '));
	const declared = RobotArmMove.schema.indexes().map(([k]: [Record<string, unknown>]) => JSON.stringify(k));
	const missing = declared.filter((k: string) => !idx.some((i) => JSON.stringify(i.key) === k));
	if (missing.length) console.log(`declared but not created yet (scripts/ensure-indexes.ts --apply): ${missing.join('  ')}`);

	console.log('\n== before the list: the page load\'s sync reads (database part only) ==');
	await timed('OpentronsRobot.find active', () => OpentronsRobot.find({ isActive: { $ne: false } }).select('_id').lean(), (r: any[]) => `${r.length} robots`);
	const gpioQ = { device: 'gpio', kind: { $in: [...GPIO_EVENT_KINDS] } };
	const g = await timed('gpio cursor (newest gpio event)', () => RobotArmMove.findOne(gpioQ).sort({ at: -1 }).select('at').lean(), (r: any) => `${r?.at ? new Date(r.at).toISOString() : 'none'}`);
	if (g.ms > SLOW_MS) console.log(await explainFind(gpioQ, { at: -1 }, 1, 'at'));
	const videoQ = { device: 'video', kind: { $in: PI_VIDEO_ROW_KINDS } };
	const v = await timed('video cursor (newest Pi video event)', () => RobotArmMove.findOne(videoQ).sort({ at: -1 }).select('at').lean(), (r: any) => `${r?.at ? new Date(r.at).toISOString() : 'none'}`);
	if (v.ms > SLOW_MS) console.log(await explainFind(videoQ, { at: -1 }, 1, 'at'));
	const sentQ = { device: 'ot2', kind: 'run_action_sent' };
	const s = await timed('OT-2 sentLoggedSince (oldest run_action_sent)', () => RobotArmMove.findOne(sentQ).sort({ at: 1 }).select('at').lean(), (r: any) => `${r?.at ? new Date(r.at).toISOString() : 'none'}`);
	if (s.ms > SLOW_MS) console.log(await explainFind(sentQ, { at: 1 }, 1, 'at'));
	const open = await timed('Ot2MoveSync runs not done (last 7 days)', () => Ot2MoveSync.find({ done: { $ne: true }, syncedAt: { $gte: new Date(Date.now() - 7 * 86_400_000) } }).select('_id').lean(), (r: any[]) => `${r.length} runs a load re-reads`);
	const runId = (open.r as any[])[0]?._id ?? ((await RobotArmMove.findOne({ device: 'ot2', runId: { $exists: true } }).sort({ at: -1 }).select('runId').lean()) as any)?.runId;
	if (runId) {
		const rq = { device: 'ot2', kind: 'run_action_sent', runId: String(runId) };
		const r = await timed('OT-2 run actions sent, one run (per open run)', () => RobotArmMove.find(rq).select('at ok detail movedBy from').lean(), (x: any[]) => `${x.length} rows`);
		console.log(await explainFind(rq, {}, null, 'at ok detail movedBy from'));
	}

	await bridgeLatency();
	await pagesView('Per-device pages (feat/movelog-ui bfe14c9b): all time, 100 per device', 0);
	await pagesView('Per-device pages (feat/movelog-ui bfe14c9b): 24 h, 100 per device', 1440);
	await view('Default view: every device, all time, newest 100', 0);
	await view('24 h window, every device, newest 100', 1440);
	await mongoose.disconnect();
}

main().catch(async (e) => {
	console.error(e instanceof Error ? e.message : e);
	await mongoose.disconnect();
	process.exit(1);
});
