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
 */
import { env } from '$env/dynamic/private';
import { isFloorServer } from '$lib/server/robot-arm-floor-routes';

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
		agentKey: (e.AGENT_API_KEY ?? '').trim()
	};
}

/** An error text with any connection string taken out (they can carry a password). */
export function scrub(text: string): string {
	return text.replace(/mongodb(\+srv)?:\/\/\S+/gi, '<uri>');
}
