/**
 * One mover at a time (2026-11-06).
 *
 * Return Home and a Play / Go to pose both move the arm from BIMS, and
 * neither is a run on the Pi for the whole time it moves, so the Pi's busy
 * check (getActive) cannot keep them apart. Born at 16:28 UTC that day, when
 * Return Home jogged the shoulder toward home while the (since removed) droop
 * settle kept writing the pose's goal back and the shoulder swung 300–480
 * steps every 1.2 s round. The settle is gone (2df2d785, no droop
 * correction); the lease stays, since two BIMS movers can still overlap.
 *
 * Each mover claims this lease first; a second one is refused with "the arm
 * is busy (…)". The lease lives in Mongo (Vercel runs every request in its
 * own instance) and ends on its own at `until`, so a crashed request cannot
 * strand the arm. The same owner may claim again to renew it.
 *
 * One lease per Robot Arm Set (2026-12-10): Set 1 keeps `_id: 'arm'`, Set N
 * uses `arm:<setId>` (setKeys). A claim without `set` is the default Set's.
 *
 * On the floor (2026-12-11, floorEnabled(): the lab Mac with its local MongoDB) the
 * lease lives in the floor's LOCAL database, same collection name, same ids, same
 * rules; never Atlas. Robot control is on the floor, so every BIMS mover that can
 * reach a floor-controlled arm runs in that one process. A local database that is
 * not up refuses the claim (Floor Database Not Ready) rather than move unguarded.
 *
 * One addition on the floor: a step run's lease (`step-program:<runId>`) taken on the
 * floor is renewed and released by the runner's calls, which the cloud may answer on
 * its own copy. A floor lease whose run is no longer active in the floor's copies
 * (the mirrored step_program_runs and floor_runs) is taken over instead of waiting
 * out its 30 minutes. While the mirror is not ready it is honoured as before.
 */
import { connectDB } from './db/connection';
import { RobotArmMotion } from './db/models';
import { setKeysFor, type RobotArmSetLike } from './robot-arm-set';
import { floorEnabled } from './floor/config';
import type { CollLike } from './floor/db';

/** The collection, on Atlas and on the floor. */
export const LEASE_COLLECTION = 'robot_arm_motion';
/** How long a claim waits for the floor's local database right after a restart. */
export const FLOOR_DB_WAIT_MS = 3_000;
export const FLOOR_DB_NOT_READY = 'Floor Database Not Ready';
const RUN_OWNER_PREFIX = 'step-program:';
/** step-program/common.ts ACTIVE_STATUSES (not imported: common → service → this module). */
const ACTIVE_RUN = ['queued', 'preflight', 'running', 'paused', 'stopping'];

/** The floor's lease store: the local collection, and whether a step run is still active there. */
export interface FloorLeaseStore {
	coll: CollLike;
	/** True / false when the floor's copies can say; null when they cannot (mirror not ready). */
	runActive(runId: string): Promise<boolean | null>;
}

async function liveFloorStore(): Promise<FloorLeaseStore> {
	const [{ floorRuntime }, { writable, readOnly }, { OWNED }] = await Promise.all([import('./floor/runtime-ref').then((m) => m.floorRuntimeModule()), import('./floor/db'), import('./floor/owned')]);
	const rt = floorRuntime();
	let db = rt?.local() ?? null;
	if (rt && !db) {
		await Promise.race([rt.started, new Promise((r) => setTimeout(r, FLOOR_DB_WAIT_MS))]);
		db = rt.local();
	}
	if (!rt || !db) throw new Error(FLOOR_DB_NOT_READY);
	const local = db;
	return {
		coll: writable(local, LEASE_COLLECTION),
		async runActive(runId) {
			const own = await writable(local, OWNED).findOne({ _id: runId }, { projection: { status: 1 } });
			if (own) return ACTIVE_RUN.includes(String(own.status));
			if (!rt.mirror?.ready()) return null;
			const copy = await readOnly(local, 'step_program_runs').findOne({ _id: runId }, { projection: { status: 1 } });
			return !!copy && ACTIVE_RUN.includes(String(copy.status));
		}
	};
}

let floorStoreImpl: () => Promise<FloorLeaseStore> = liveFloorStore;

/** Tests only: the floor store to use. */
export function _setFloorLeaseStore(f: (() => Promise<FloorLeaseStore>) | null): void {
	floorStoreImpl = f ?? liveFloorStore;
}

export interface ArmMotionClaim {
	owner: string;
	label: string;
	username?: string | null;
	ttlMs: number;
	/** The Set whose arm moves; left out = the default Set. */
	set?: RobotArmSetLike | null;
}

export class ArmMotionBusy extends Error {
	constructor(readonly holder: { label: string; username: string | null }) {
		super(`the arm is busy (${holder.label}${holder.username ? `, ${holder.username}` : ''}) — wait for it to finish or stop it first`);
	}
}

function isDuplicateKey(err: unknown): boolean {
	return (err as { code?: number })?.code === 11000;
}

/** Take or renew the lease. Throws ArmMotionBusy while someone else holds it. */
export async function claimArmMotion(c: ArmMotionClaim): Promise<void> {
	if (floorEnabled()) return claimOnFloor(c);
	await connectDB();
	const LEASE_ID = (await setKeysFor(c.set)).leaseId;
	const now = new Date();
	try {
		await RobotArmMotion.updateOne(
			{ _id: LEASE_ID, $or: [{ until: { $lte: now } }, { owner: c.owner }] },
			{ $set: leaseFields(c, now) },
			{ upsert: true }
		);
	} catch (err) {
		// The row exists, is still live and is someone else's: the upsert's insert collides on _id.
		if (!isDuplicateKey(err)) throw err;
		const h = (await RobotArmMotion.findById(LEASE_ID).select('label username').lean()) as { label?: string; username?: string | null } | null;
		throw new ArmMotionBusy({ label: h?.label ?? 'another move', username: h?.username ?? null });
	}
}

const leaseFields = (c: ArmMotionClaim, now: Date) => ({ owner: c.owner, label: c.label, username: c.username ?? null, claimedAt: now, until: new Date(now.getTime() + c.ttlMs) });

/** The same claim against the floor's local database. */
async function claimOnFloor(c: ArmMotionClaim): Promise<void> {
	const LEASE_ID = (await setKeysFor(c.set)).leaseId;
	const store = await floorStoreImpl();
	const now = new Date();
	try {
		await store.coll.updateOne({ _id: LEASE_ID, $or: [{ until: { $lte: now } }, { owner: c.owner }] }, { $set: leaseFields(c, now) }, { upsert: true });
		return;
	} catch (err) {
		if (!isDuplicateKey(err)) throw err;
	}
	const h = await store.coll.findOne({ _id: LEASE_ID }, { projection: { owner: 1, label: 1, username: 1 } });
	const holder = typeof h?.owner === 'string' ? h.owner : '';
	if (holder.startsWith(RUN_OWNER_PREFIX) && (await store.runActive(holder.slice(RUN_OWNER_PREFIX.length))) === false) {
		// The run ended (its release went to the cloud's copy): take the lease over, only from that holder.
		const r = await store.coll.updateOne({ _id: LEASE_ID, owner: holder }, { $set: leaseFields(c, now) });
		if ((r.matchedCount ?? r.modifiedCount ?? 0) > 0) return;
	}
	throw new ArmMotionBusy({ label: (h?.label as string | undefined) ?? 'another move', username: (h?.username as string | null | undefined) ?? null });
}

/**
 * Give the lease up. `lingerMs` keeps it a moment longer, so the gap between
 * two requests of one operation (Return Home's attempts, its claw close) is
 * not a window for anything else to start.
 */
export async function releaseArmMotion(owner: string, lingerMs = 0, set?: RobotArmSetLike | null): Promise<void> {
	try {
		const LEASE_ID = (await setKeysFor(set)).leaseId;
		const until = { $set: { until: new Date(Date.now() + lingerMs) } };
		if (floorEnabled()) {
			await (await floorStoreImpl()).coll.updateOne({ _id: LEASE_ID, owner }, until);
			return;
		}
		await connectDB();
		await RobotArmMotion.updateOne({ _id: LEASE_ID, owner }, until);
	} catch (err) {
		// Never fails the move it ends: the lease runs out by itself.
		console.error('[robot-arm-motion] release failed:', err);
	}
}
