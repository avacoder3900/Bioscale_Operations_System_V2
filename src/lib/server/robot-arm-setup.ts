/**
 * Which Robot Arm Setup a call is for (docs/agent/LINES-DESIGN.md, Step 2).
 *
 * A Robot Arm Setup is one OT-2 plus its arm Pi (robot_arm_setups). Today
 * there is one. getRobotArmSetup() with no reference gives the default Setup:
 * the active one with the lowest number, i.e. Setup 1.
 *
 * Null means "no Setup": no row yet (before the seed runs) or the lookup
 * failed. Callers then keep today's behaviour (robot-arm-client.ts falls back
 * to ROBOT_ARM_BASE_URL and the 'tunnel' row), so this never throws and a DB
 * hiccup never takes the arm down.
 */
import { connectDB } from './db/connection';
import { RobotArmSetup } from './db/models';

export interface RobotArmSetupLike {
	_id: string;
	number: number;
	name: string;
	robotId: string;
	runnerDeviceId?: string | null;
	armPi: {
		deviceId: string;
		hostname?: string | null;
		lanUrl?: string | null;
		funnelUrl?: string | null;
	};
	cameras?: string[];
	legacy?: {
		settingsId?: string | null;
		homeId?: string | null;
		leaseId?: string | null;
		endpointId?: string | null;
		deviceEventId?: string | null;
	} | null;
	active?: boolean;
}

/** One of these picks a Setup; none picks the default (Setup 1). */
export interface RobotArmSetupRef {
	setupId?: string;
	robotId?: string;
	deviceId?: string;
	number?: number;
}

/** A found Setup, or a confirmed "no row", is reused this long per instance: Setups change rarely and every lookup is an Atlas trip (LOCAL-FIRST-1). */
export const SETUP_CACHE_MS = 5 * 60_000;
/** A failed lookup is retried after this long, not on every Pi call. */
export const SETUP_ERROR_CACHE_MS = 5_000;

const setupCache = new Map<string, { setup: RobotArmSetupLike | null; at: number; ttl: number }>();

export function clearRobotArmSetupCache(): void {
	setupCache.clear();
}

function refFilter(ref: RobotArmSetupRef): { key: string; filter: Record<string, unknown> } {
	if (ref.setupId) return { key: `id:${ref.setupId}`, filter: { _id: ref.setupId } };
	if (ref.robotId) return { key: `robot:${ref.robotId}`, filter: { robotId: ref.robotId } };
	if (ref.deviceId) return { key: `device:${ref.deviceId}`, filter: { 'armPi.deviceId': ref.deviceId } };
	if (ref.number != null) return { key: `number:${ref.number}`, filter: { number: ref.number } };
	return { key: 'default', filter: {} };
}

export async function getRobotArmSetup(ref: RobotArmSetupRef = {}): Promise<RobotArmSetupLike | null> {
	const { key, filter } = refFilter(ref);
	const hit = setupCache.get(key);
	if (hit && Date.now() - hit.at < hit.ttl) return hit.setup;
	let setup: RobotArmSetupLike | null = null;
	let ttl = SETUP_CACHE_MS;
	try {
		await connectDB();
		const row = (await RobotArmSetup.findOne({ ...filter, active: { $ne: false } })
			.sort({ number: 1 })
			.lean()) as RobotArmSetupLike | null;
		setup = row ? (JSON.parse(JSON.stringify(row)) as RobotArmSetupLike) : null;
	} catch {
		setup = null;
		ttl = SETUP_ERROR_CACHE_MS;
	}
	setupCache.set(key, { setup, at: Date.now(), ttl });
	return setup;
}

/**
 * The setupId a new log row gets (LINES-DESIGN Step 4): a row about one OT-2
 * gets that OT-2's Setup (none when the OT-2 has no arm); any other row gets
 * the default Setup. Null before the seed runs or when the lookup fails; a row
 * without setupId is read by the rule in LINES-DESIGN.md (Rows Written Before Step 4);
 * old rows are never rewritten.
 */
export async function logSetupId(robotId?: string | null): Promise<string | null> {
	const setup = robotId ? await getRobotArmSetup({ robotId }) : await getRobotArmSetup();
	return setup?._id ?? null;
}

/** `{ setupId }` to spread into a new log row, or `{}` when there is none. */
export async function setupStamp(robotId?: string | null): Promise<{ setupId?: string }> {
	const setupId = await logSetupId(robotId);
	return setupId ? { setupId } : {};
}

/** Stamp a batch of new robot_arm_moves rows: each by its own `robot._id`, else the default Setup. Rows already stamped are kept. */
export async function stampMoveRows<T extends Record<string, unknown>>(rows: T[]): Promise<T[]> {
	const out: T[] = [];
	for (const r of rows) {
		if (typeof r.setupId === 'string' && r.setupId) {
			out.push(r);
			continue;
		}
		const robotId = (r.robot as { _id?: unknown } | null | undefined)?._id;
		out.push({ ...r, ...(await setupStamp(typeof robotId === 'string' && robotId ? robotId : null)) });
	}
	return out;
}
