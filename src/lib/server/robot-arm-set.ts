/**
 * Which Robot Arm Set a call is for (docs/agent/ROBOT-ARM-SETS-DESIGN.md, Step 2).
 *
 * A Robot Arm Set is one OT-2 plus its arm Pi (robot_arm_sets). Today
 * there is one. getRobotArmSet() with no reference gives the default Set:
 * the active one with the lowest number, i.e. Set 1.
 *
 * Null means "no Set": no row yet (before the seed runs) or the lookup
 * failed. Callers then keep today's behaviour (robot-arm-client.ts falls back
 * to ROBOT_ARM_BASE_URL and the 'tunnel' row), so this never throws and a DB
 * hiccup never takes the arm down.
 */
import { connectDB } from './db/connection';
import { RobotArmSet } from './db/models';

export interface RobotArmSetLike {
	_id: string;
	number: number;
	name: string;
	opentron: { robotId: string; name?: string | null };
	arm?: { name?: string | null } | null;
	runnerDeviceId?: string | null;
	armPi: {
		name?: string | null;
		deviceId: string;
		hostname?: string | null;
		lanUrl?: string | null;
		funnelUrl?: string | null;
		/** The Pi's Ed25519 public key (base64), once its own key is installed ($lib/server/arm-pi-auth). */
		publicKey?: string | null;
		keyId?: string | null;
		/** 'signed' = only a valid signature lets this Set's Pi in ($lib/server/arm-pi-auth). Missing = 'either'. */
		authMode?: 'either' | 'signed' | null;
	};
	cameras?: { name: string }[];
	controls?: { kind: string; name: string; gpio?: number | null; pin?: number | null }[];
	legacy?: {
		settingsId?: string | null;
		homeId?: string | null;
		leaseId?: string | null;
		endpointId?: string | null;
		deviceEventId?: string | null;
	} | null;
	active?: boolean;
	/** Where the Set may be moved from ($lib/server/robot-control.ts). Missing = 'anywhere'. */
	robotControl?: 'anywhere' | 'floor' | null;
}

/** One of these picks a Set; none picks the default (Set 1). */
export interface RobotArmSetRef {
	setId?: string;
	/** The Opentron's OpentronsRobot._id. */
	robotId?: string;
	deviceId?: string;
	number?: number;
}

/** A found Set, or a confirmed "no row", is reused this long per instance: Sets change rarely and every lookup is an Atlas trip (LOCAL-FIRST-1). */
export const SET_CACHE_MS = 5 * 60_000;
/** A failed lookup is retried after this long, not on every Pi call. */
export const SET_ERROR_CACHE_MS = 5_000;

let listCache: { sets: RobotArmSetLike[]; at: number; ttl: number } | null = null;
const setCache = new Map<string, { set: RobotArmSetLike | null; at: number; ttl: number }>();

export function clearRobotArmSetCache(): void {
	setCache.clear();
	listCache = null;
}

function refFilter(ref: RobotArmSetRef): { key: string; filter: Record<string, unknown> } {
	if (ref.setId) return { key: `id:${ref.setId}`, filter: { _id: ref.setId } };
	if (ref.robotId) return { key: `robot:${ref.robotId}`, filter: { 'opentron.robotId': ref.robotId } };
	if (ref.deviceId) return { key: `device:${ref.deviceId}`, filter: { 'armPi.deviceId': ref.deviceId } };
	if (ref.number != null) return { key: `number:${ref.number}`, filter: { number: ref.number } };
	return { key: 'default', filter: {} };
}

export async function getRobotArmSet(ref: RobotArmSetRef = {}): Promise<RobotArmSetLike | null> {
	const { key, filter } = refFilter(ref);
	const hit = setCache.get(key);
	if (hit && Date.now() - hit.at < hit.ttl) return hit.set;
	let set: RobotArmSetLike | null = null;
	let ttl = SET_CACHE_MS;
	try {
		await connectDB();
		const row = (await RobotArmSet.findOne({ ...filter, active: { $ne: false } })
			.sort({ number: 1 })
			.lean()) as RobotArmSetLike | null;
		set = row ? (JSON.parse(JSON.stringify(row)) as RobotArmSetLike) : null;
	} catch {
		set = null;
		ttl = SET_ERROR_CACHE_MS;
	}
	setCache.set(key, { set, at: Date.now(), ttl });
	return set;
}

/**
 * The setId a new log row gets (ROBOT-ARM-SETS-DESIGN Step 4): a row about one OT-2
 * gets that OT-2's Set (none when the OT-2 has no arm); any other row gets
 * the default Set. Null before the seed runs or when the lookup fails; a row
 * without setId is read by the rule in ROBOT-ARM-SETS-DESIGN.md (Rows Written Before Step 4);
 * old rows are never rewritten.
 */
export async function logSetId(robotId?: string | null): Promise<string | null> {
	const set = robotId ? await getRobotArmSet({ robotId }) : await getRobotArmSet();
	return set?._id ?? null;
}

/** `{ setId }` to spread into a new log row, or `{}` when there is none. */
export async function setStamp(robotId?: string | null): Promise<{ setId?: string }> {
	const setId = await logSetId(robotId);
	return setId ? { setId } : {};
}

/** Stamp a batch of new robot_arm_moves rows: each by its own `robot._id`, else the default Set. Rows already stamped are kept. */
export async function stampMoveRows<T extends Record<string, unknown>>(rows: T[]): Promise<T[]> {
	const out: T[] = [];
	for (const r of rows) {
		if (typeof r.setId === 'string' && r.setId) {
			out.push(r);
			continue;
		}
		const robotId = (r.robot as { _id?: unknown } | null | undefined)?._id;
		out.push({ ...r, ...(await setStamp(typeof robotId === 'string' && robotId ? robotId : null)) });
	}
	return out;
}

// ── Keyed singletons and the selected Set (ROBOT-ARM-SETS-DESIGN Steps 3 and 7) ─────

/** The singleton ids one Set uses. Set 1 keeps today's ids; Set N gets ids keyed by its _id. */
export interface SetKeys {
	/** arm_wax_fill_settings _id: the Run page's Setup. */
	settingsId: string;
	/** robot_arm_home _id. */
	homeId: string;
	/** robot_arm_motion _id: the one-mover lease. */
	leaseId: string;
	/** robot_arm_endpoints _id: the Pi's tunnel URL. */
	endpointId: string;
	/** device_events deviceId of the arm Pi. */
	deviceEventId: string;
}

/** Today's ids: what every caller used before Sets, and what Set 1 keeps. */
export const LEGACY_SET_KEYS: Readonly<SetKeys> = Object.freeze({
	settingsId: 'default',
	homeId: 'home',
	leaseId: 'arm',
	endpointId: 'tunnel',
	deviceEventId: 'robot-arm-pi'
});

export function setKeys(set: RobotArmSetLike | null | undefined): SetKeys {
	if (!set) return { ...LEGACY_SET_KEYS };
	const l = set.legacy ?? {};
	return {
		settingsId: l.settingsId || set._id,
		homeId: l.homeId || set._id,
		leaseId: l.leaseId || `arm:${set._id}`,
		endpointId: l.endpointId || `tunnel:${set._id}`,
		deviceEventId: l.deviceEventId || set.armPi.deviceId
	};
}

/**
 * The Set a call is for: the one given, or (left out) the default Set.
 * Null means no Set row: callers then use LEGACY_SET_KEYS, today's behaviour.
 */
export async function resolveSet(set?: RobotArmSetLike | null): Promise<RobotArmSetLike | null> {
	return set === undefined ? getRobotArmSet() : set;
}

export async function setKeysFor(set?: RobotArmSetLike | null): Promise<SetKeys> {
	return setKeys(await resolveSet(set));
}

/**
 * The Set whose Opentron is `robotId`. An Opentron in no Set keeps today's
 * ids (null here, LEGACY_SET_KEYS at the caller), so nothing changes for it.
 */
export async function setForRobot(robotId: string | null | undefined): Promise<RobotArmSetLike | null> {
	return robotId ? getRobotArmSet({ robotId }) : null;
}

/** Every active Set, by number. Cached like getRobotArmSet; [] when there are none or the lookup fails. */
export async function listRobotArmSets(): Promise<RobotArmSetLike[]> {
	if (listCache && Date.now() - listCache.at < listCache.ttl) return listCache.sets;
	let sets: RobotArmSetLike[] = [];
	let ttl = SET_CACHE_MS;
	try {
		await connectDB();
		const rows = (await RobotArmSet.find({ active: { $ne: false } }).sort({ number: 1 }).lean()) as RobotArmSetLike[];
		sets = JSON.parse(JSON.stringify(rows)) as RobotArmSetLike[];
	} catch {
		ttl = SET_ERROR_CACHE_MS;
	}
	listCache = { sets, at: Date.now(), ttl };
	return sets;
}

/** The cookie that holds which Set this browser has picked on the Robot Arm pages: a view choice, not a setting. */
export const SET_COOKIE = 'bims_arm_set';

/** The Set this browser picked (SET_COOKIE), else the default Set; null when no Set row exists. */
export async function selectedRobotArmSet(cookies: { get(name: string): string | undefined }): Promise<RobotArmSetLike | null> {
	const picked = cookies.get(SET_COOKIE);
	if (picked) {
		const set = await getRobotArmSet({ setId: picked });
		if (set) return set;
	}
	return getRobotArmSet();
}
