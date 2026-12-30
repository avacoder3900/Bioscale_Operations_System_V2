/**
 * The floor server's local database switch (LOCAL-FIRST-1-C, Phase 2 on the lab iMac).
 *
 * On only when this BIMS is the floor server (`BIMS_ROLE=floor`, never on Vercel:
 * isFloorServer) AND `FLOOR_MONGODB_URI` names the local MongoDB. Anything else is
 * today's behaviour exactly: the step runner routes go straight to Atlas.
 *
 * Env (never logged):
 *   FLOOR_MONGODB_URI  the local one-node replica set, e.g. mongodb://127.0.0.1:27017/?replicaSet=floor
 *   FLOOR_MIRROR_URI   a read-only Atlas login for the mirror; unset = MONGODB_URI, only ever read through
 *   FLOOR_CLOUD_URL    where the outbox and heartbeat summaries go; default the production BIMS
 *   AGENT_API_KEY      the key the runner already uses; the forwards send it to the cloud
 *
 * Phase 3 (floor-owned step runs), off unless FLOOR_OWNS_RUNS=1 on top of the above:
 *   FLOOR_OWNS_RUNS    '1': Start, Pause, Resume and Stop of B07 step runs are made on the floor
 *   FLOOR_ID           this floor's name in the cloud's leases (owner floor:<id>); default 'imac'
 *   FLOOR_SYNC_KEY     the key for /api/agent/floor/* on the cloud; unset = floor sync refused (PRD 01 R14)
 */
import { env } from '$env/dynamic/private';
import { isFloorServer } from '$lib/server/robot-arm-floor-routes';
import { FLOOR_ID_RE } from './scope';
import { floorSyncKey } from './sync-auth';

export const DEFAULT_CLOUD_URL = 'https://bioscale-operations-system-mongodb.vercel.app';
/** The local database's name (the local URI carries no database). */
export const FLOOR_DB_NAME = 'bims_floor';

type Env = Record<string, string | undefined>;

export interface FloorConfig {
	localUri: string;
	mirrorUri: string;
	/** True when the mirror reads through MONGODB_URI (no FLOOR_MIRROR_URI yet). */
	mirrorUsesMainUri: boolean;
	cloudUrl: string;
	agentKey: string;
	/** Phase 3: step runs are created and owned on the floor (FLOOR_OWNS_RUNS=1). */
	ownsRuns: boolean;
	/** This floor's id in floor_leases (owner `floor:<floorId>`). */
	floorId: string;
	/** The key sent to /api/agent/floor/* (FLOOR_SYNC_KEY; '' when unset, no fallback). */
	syncKey: string;
}

export const DEFAULT_FLOOR_ID = 'imac';

/** FLOOR_ID, lower case; the default when unset or not a short plain name. */
export function floorIdOf(e: Env = env): string {
	const raw = (e.FLOOR_ID ?? '').trim().toLowerCase();
	return FLOOR_ID_RE.test(raw) ? raw : DEFAULT_FLOOR_ID;
}

/** True when the floor owns step runs (Phase 3): the local database is on and FLOOR_OWNS_RUNS is '1'. */
export function floorRunsEnabled(e: Env = env): boolean {
	return floorEnabled(e) && (e.FLOOR_OWNS_RUNS ?? '').trim() === '1';
}

/** True when the local database is switched on: floor role and FLOOR_MONGODB_URI. */
export function floorEnabled(e: Env = env): boolean {
	return isFloorServer(e) && !!(e.FLOOR_MONGODB_URI ?? '').trim();
}

/** The floor's settings, or null when the local database is off. */
export function floorConfig(e: Env = env): FloorConfig | null {
	if (!floorEnabled(e)) return null;
	const own = (e.FLOOR_MIRROR_URI ?? '').trim();
	const cloud = (e.FLOOR_CLOUD_URL ?? '').trim().replace(/\/+$/, '');
	return {
		localUri: String(e.FLOOR_MONGODB_URI).trim(),
		mirrorUri: own || (e.MONGODB_URI ?? '').trim(),
		mirrorUsesMainUri: !own,
		cloudUrl: cloud || DEFAULT_CLOUD_URL,
		agentKey: (e.AGENT_API_KEY ?? '').trim(),
		ownsRuns: floorRunsEnabled(e),
		floorId: floorIdOf(e),
		syncKey: floorSyncKey(e)
	};
}

/** An error text with any connection string taken out (they can carry a password). */
export function scrub(text: string): string {
	return text.replace(/mongodb(\+srv)?:\/\/\S+/gi, '<uri>');
}
