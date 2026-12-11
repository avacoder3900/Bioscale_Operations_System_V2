/**
 * The Run page on the floor (LOCAL-FIRST-1-C Phase 3): what the Robot Arm Run
 * page, its step panel endpoint and the layouts above it ask the floor.
 *
 * Every function here is a no-op (or answers null, "use the cloud") unless this
 * BIMS is the floor with FLOOR_MONGODB_URI and FLOOR_OWNS_RUNS=1. Vercel, dev and
 * Phase 2 never load the floor code from here.
 *
 *   floorCached      a page or layout load: the live load while the cloud answers
 *                    (kept on the floor), the kept copy while it does not
 *   floorCloudDown   true while the floor knows the cloud is not answering
 *   floorStepPanel   the active run the floor holds on a robot, as the panel shows it
 *   floorStepRun     one run the floor made (the panel's 1 s poll)
 *   floorStart       Start: a wax run made on the floor; null for a reagent run online (cloud)
 *   floorControl     Pause / Resume / Stop / Grab Tip From on a run the floor holds; null otherwise
 *   floorRecover     Recover of the runs the floor holds on a robot; null when it holds none
 */
import { floorRunsEnabled } from './config';
import type { StepRunView } from '$lib/server/step-program/service';
import type { RunnerControlAction } from '$lib/step-program/types';
import type { Runtime } from './runtime';
import type { RobotArmSetLike } from '$lib/server/robot-arm-set';

type User = { _id: string; username: string };

const PAGE_CACHE = 'floor_page_cache';
/** A live load that takes longer than this while the cloud is thought online falls back to the kept copy. */
const LIVE_ONLINE_MS = 20_000;

async function runtime(): Promise<Runtime | null> {
	if (!floorRunsEnabled()) return null;
	const rt = (await import('./runtime')).floorRuntime();
	return rt?.ownedCtx() ? rt : null;
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error('Cloud Too Slow')), ms);
		p.then(
			(v) => {
				clearTimeout(t);
				resolve(v);
			},
			(e) => {
				clearTimeout(t);
				reject(e);
			}
		);
	});
}

/** A cache key for the Robot Arm Set picked on the page (the Set cookie), read only on the floor. */
export function setCacheKey(prefix: string, cookies: { get(name: string): string | undefined }): () => Promise<string> {
	return async () => {
		const { SET_COOKIE } = await import('$lib/server/robot-arm-set');
		return `${prefix}:${cookies.get(SET_COOKIE) ?? ''}`;
	};
}

/** True while the floor owns runs and knows the cloud is not answering. */
export async function floorCloudDown(): Promise<boolean> {
	const rt = await runtime();
	return !!rt && !rt.cloudOnline();
}

/**
 * A load that reads the cloud, made offline-capable on the floor: while the cloud
 * answers, the live value (kept in floor_page_cache under `key`); while it does
 * not, or when the live load fails, the kept value. Without a kept value the live
 * load's own error stands. Values must survive JSON (page data does).
 */
export async function floorCached<T>(keyOf: string | (() => string | Promise<string>), live: () => Promise<T>): Promise<T> {
	const rt = await runtime();
	if (!rt) return live();
	const key = typeof keyOf === 'string' ? keyOf : await keyOf();
	const db = rt.local()!;
	const cache = (await import('./db')).writable(db, PAGE_CACHE);
	const kept = async (): Promise<T | undefined> => {
		const row = await cache.findOne({ _id: key }).catch(() => null);
		return row ? (JSON.parse(String(row.json)) as T) : undefined;
	};
	if (!rt.cloudOnline()) {
		const k = await kept();
		if (k !== undefined) return k;
	}
	try {
		const v = await within(live(), LIVE_ONLINE_MS);
		await cache.replaceOne({ _id: key }, { _id: key, json: JSON.stringify(v ?? null), at: new Date() }, { upsert: true }).catch(() => {});
		return v;
	} catch (e) {
		const k = await kept();
		if (k !== undefined) return k;
		throw e;
	}
}

/** The active run the floor holds on this robot, or null (also when the floor does not own runs). */
export async function floorStepPanel(robotId: string | null): Promise<StepRunView | null> {
	const rt = await runtime();
	if (!rt || !robotId) return null;
	const { activeOwnedForRobot, ownedView } = await import('./owned');
	const doc = await activeOwnedForRobot(rt.local()!, robotId);
	// A page load while online also keeps the robot's Start Snapshot fresh (never waits for it).
	void refreshSoon(rt, robotId);
	return doc ? ownedView(doc) : null;
}

async function refreshSoon(rt: Runtime, robotId: string): Promise<void> {
	if (!rt.cloudOnline()) return;
	const { readSnapshot, refreshSnapshot, SNAPSHOT_FRESH_MS } = await import('./start');
	const db = rt.local()!;
	const snap = await readSnapshot(db, robotId).catch(() => null);
	if (snap && Date.now() - new Date(snap.takenAt).getTime() < SNAPSHOT_FRESH_MS) return;
	await refreshSnapshot(db, robotId).catch((e) => console.warn('[floor] snapshot refresh:', e instanceof Error ? e.message : e));
}

/** One run the floor made, as the panel polls it; null when the floor did not make it (or the cloud took it back). */
export async function floorStepRun(runId: string): Promise<StepRunView | null> {
	const rt = await runtime();
	if (!rt) return null;
	const { getOwned, ours, ownedView } = await import('./owned');
	const doc = await getOwned(rt.local()!, runId);
	return ours(doc) ? ownedView(doc) : null;
}

/**
 * The robot the Run card starts on, without the cloud when it is away: the Set's
 * Opentron, else (no Set row, the default Setup) the robot of the newest snapshot
 * taken without a Set. Online the caller passes the live Setup's robot.
 */
async function robotFor(rt: Runtime, set: RobotArmSetLike | null, liveRobotId: (() => Promise<string | null>) | null): Promise<string | null> {
	if (set?.opentron?.robotId) return set.opentron.robotId;
	if (rt.cloudOnline() && liveRobotId) {
		try {
			return await within(liveRobotId(), 10_000);
		} catch {
			/* the kept snapshot below */
		}
	}
	const { SNAPSHOTS } = await import('./start');
	const { writable } = await import('./db');
	const rows = await writable(rt.local()!, SNAPSHOTS).find({ set: null }, { sort: { takenAt: -1 }, limit: 1, projection: { _id: 1 } }).toArray();
	return rows[0] ? String(rows[0]._id) : null;
}

/**
 * The Run card's Start on the floor. Null: not the floor's to make (Phase 3 off,
 * or a reagent Setup while the cloud answers: the cloud starts it as today).
 * `canWax`: the caller's waxFilling:write check, run once the Fill is known.
 */
export async function floorStart(
	user: User,
	set: RobotArmSetLike | null,
	input: { carts: number; tiprackRefilled: boolean },
	opts: { liveRobotId: (() => Promise<string | null>) | null; requireWax: () => void }
): Promise<StepRunView | null> {
	const rt = await runtime();
	if (!rt) return null;
	const { StepProgramError } = await import('$lib/server/step-program/service');
	const { floorStartStepRun, readSnapshot, refreshSnapshot, REAGENT_OFFLINE } = await import('./start');
	const robotId = await robotFor(rt, set, opts.liveRobotId);
	if (!robotId) throw new StepProgramError(400, 'No Robot Chosen');
	const db = rt.local()!;
	const fresh = rt.cloudOnline() ? await refreshSnapshot(db, robotId).catch(() => null) : null;
	const snap = fresh ?? (await readSnapshot(db, robotId));
	if (snap?.settings.fillKind === 'reagent') {
		if (rt.cloudOnline()) return null;
		throw new StepProgramError(409, REAGENT_OFFLINE);
	}
	opts.requireWax();
	return floorStartStepRun({ ctx: rt.ownedCtx()!, cloud: rt.cloud, online: rt.cloudOnline() && !!fresh, snapshot: fresh }, user, { robotId, carts: input.carts, tiprackRefilled: input.tiprackRefilled });
}

/** Pause / Resume / Stop / Grab Tip From on a run the floor made; null when it is not the floor's (the cloud's action runs). */
export async function floorControl(user: User, runId: string, action: RunnerControlAction): Promise<StepRunView | null> {
	const rt = await runtime();
	if (!rt) return null;
	const { controlOwned, getOwned } = await import('./owned');
	const { runnerSeenAt } = await import('./start');
	const ctx = rt.ownedCtx()!;
	const doc = await getOwned(ctx.db, runId);
	if (!doc) return null;
	return controlOwned(ctx, user, runId, action, await runnerSeenAt(ctx.db, doc.deviceId));
}

/** Recover of the runs the floor holds on the robot; null when it holds none there (the cloud's Recover runs). */
export async function floorRecover(user: User, robotId: string): Promise<StepRunView | null> {
	const rt = await runtime();
	if (!rt || !robotId) return null;
	const { recoverOwned } = await import('./owned');
	return recoverOwned(rt.ownedCtx()!, user, robotId);
}
