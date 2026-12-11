/**
 * Floor-only robot control (2026-12-11, Floor Write API wave 2).
 *
 * Decided by the user: moving a Robot Arm Set's arm AND its Opentron happens only
 * on the floor (the lab Mac, BIMS_ROLE=floor). Vercel BIMS shows status and video.
 *
 * Each Set carries `robotControl` ('anywhere' by default, so nothing changes until
 * scripts/robot-control-mode.ts flips it to 'floor'). With 'floor', a user request
 * that is NOT on the floor server is refused with ROBOT_CONTROL_ON_FLOOR before any
 * command leaves BIMS.
 *
 * Fallback (2026-12-11): the refusal holds only while the floor is alive, i.e. its
 * motion.floorHeartbeat reached the cloud under 90 s ago (floor/liveness.ts). When the
 * floor has been silent longer, control works from here as before and one line is
 * logged; scripts/robot-control-mode.ts --mode anywhere turns the rule off at once
 * (a refusal first re-reads the Set's robotControl, cached 10 s, not the 5 min Set cache).
 *
 * Stop is the exception and always goes through, from anywhere: arm stop, playback
 * stop, conveyor stop / force off, fires stop, Torque Off and an OT-2 run's stop.
 * Its check is a few string compares, made before any read (the liveness read comes
 * last, for a user's command only), so it never gets slower.
 *
 * Where it is enforced (one place per device, so no route can miss it):
 *   - the arm Pi: robot-arm-client.ts armFetch / armFetchRaw (every non-GET call)
 *   - the Opentron: opentrons/proxy.ts robotPost / Patch / Put / Delete / multipart
 *   - commands that only queue work for a device (step runs, scanner triggers,
 *     sweeps, deck scans, tip calibration, tailnet job tokens): their routes call
 *     assertRobotControl / robotControlRefusal for the robot's Set.
 *
 * Only user requests are gated (hooks.server.ts puts the signed-in user on every
 * request). A device's own calls (the step runner, the Pi's webhooks) carry no user
 * and are left alone, so a run started on the floor is never cut off half way.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '$env/dynamic/private';
import { isFloorServer } from './robot-arm-floor-routes';
import { floorAlive, logSilentFloorOnce } from './floor/liveness';
import { currentArmActor } from './robot-arm-move-log';
import { listRobotArmSets, setForRobot, type RobotArmSetLike } from './robot-arm-set';

export type RobotControl = 'anywhere' | 'floor';
export const ROBOT_CONTROLS: readonly RobotControl[] = ['anywhere', 'floor'];
export const ROBOT_CONTROL_ON_FLOOR = 'Robot Control Is On The Floor';
export const ROBOT_CONTROL_STATUS = 403;

type Env = Record<string, string | undefined>;

export class RobotControlOnFloor extends Error {
	readonly status = ROBOT_CONTROL_STATUS;
	constructor() {
		super(ROBOT_CONTROL_ON_FLOOR);
		this.name = 'RobotControlOnFloor';
	}
}

export function isRobotControlOnFloor(err: unknown): boolean {
	return err instanceof RobotControlOnFloor || (err as Error)?.message === ROBOT_CONTROL_ON_FLOOR;
}

/** The Set's setting; anything but 'floor' (missing, null, an old row) is 'anywhere'. */
export function robotControlOf(set: Pick<RobotArmSetLike, 'robotControl'> | null | undefined): RobotControl {
	return set?.robotControl === 'floor' ? 'floor' : 'anywhere';
}

/** True when the Set's setting rules this BIMS out: control is on the floor and this is not the floor server (liveness aside). */
export function robotControlBlocked(control: RobotControl | null | undefined, e: Env = env): boolean {
	return control === 'floor' && !isFloorServer(e);
}

/** True while the request being handled has a signed-in user (not a device's own call). */
export function isUserRequest(): boolean {
	return !!currentArmActor()?.user;
}

/** How long a re-read of one Set's robotControl is reused before a refusal (the override's delay). */
export const CONTROL_FRESH_MS = 10_000;

type ControlReader = (setId: string) => Promise<RobotControl>;

async function readControlFromAtlas(setId: string): Promise<RobotControl> {
	const [{ connectDB }, { RobotArmSet }] = await Promise.all([import('./db/connection'), import('./db/models/robot-arm-set')]);
	await connectDB();
	return robotControlOf((await RobotArmSet.findById(setId, { robotControl: 1 }).lean()) as Pick<RobotArmSetLike, 'robotControl'> | null);
}

let controlReader: ControlReader = readControlFromAtlas;
const freshControl = new Map<string, { at: number; control: RobotControl }>();

/** Tests only: replace the Set re-read (null restores it) and forget what was read. */
export function _setControlReader(r: ControlReader | null): void {
	controlReader = r ?? readControlFromAtlas;
	freshControl.clear();
}

/** The Set's robotControl as stored now (cached CONTROL_FRESH_MS); the cached Set's value if the read fails. */
async function storedControl(setId: string, cached: RobotControl): Promise<RobotControl> {
	const now = Date.now();
	const hit = freshControl.get(setId);
	if (hit && now - hit.at < CONTROL_FRESH_MS) return hit.control;
	try {
		const control = await controlReader(setId);
		if (freshControl.size > 50) freshControl.clear();
		freshControl.set(setId, { at: now, control });
		return control;
	} catch {
		return cached;
	}
}

/**
 * True when a move must be refused here now: the setting rules this BIMS out, the
 * floor is alive, and the Set (re-read, so --mode anywhere works at once) still says
 * 'floor'. A silent floor lets it through, with one log line per silent spell.
 */
export async function refusedNow(control: RobotControl | null | undefined, e: Env = env, setId: string | null = null): Promise<boolean> {
	if (!robotControlBlocked(control, e)) return false;
	if (!(await floorAlive())) {
		logSilentFloorOnce();
		return false;
	}
	return setId ? (await storedControl(setId, 'floor')) === 'floor' : true;
}

type SetControl = (Pick<RobotArmSetLike, 'robotControl'> & { _id?: string }) | null | undefined;

/** The refusal message for a user request that may not move this Set here; null when it may. */
export async function robotControlRefusal(set: SetControl, e: Env = env): Promise<string | null> {
	return (await refusedNow(robotControlOf(set), e, set?._id ?? null)) ? ROBOT_CONTROL_ON_FLOOR : null;
}

/** Throws RobotControlOnFloor when this BIMS may not move the Set. */
export async function assertRobotControl(set: SetControl, e: Env = env): Promise<void> {
	if (await robotControlRefusal(set, e)) throw new RobotControlOnFloor();
}

/**
 * For routes that only queue work for a robot's daemon (scanner, sweep, deck scan, tip
 * calibration, tailnet job tokens): the refusal for that robot's Set, or null. On the
 * floor it never reads anything.
 */
export async function robotControlRefusalForRobot(robotId: string | null | undefined, e: Env = env): Promise<string | null> {
	if (isFloorServer(e) || !robotId) return null;
	return robotControlRefusal(await setForRobot(String(robotId)), e);
}

/** The active Sets whose control is on the floor (cached Set list); none on the floor itself, or while the floor is silent. */
export async function anySetOnFloor(e: Env = env): Promise<RobotArmSetLike[]> {
	if (isFloorServer(e)) return [];
	const sets = (await listRobotArmSets()).filter((s) => robotControlOf(s) === 'floor');
	if (!sets.length) return sets;
	if (await floorAlive()) return sets;
	logSilentFloorOnce();
	return [];
}

/** What a device call is, for the gate: Stop always passes, free never moves anything, command is gated. */
export type CallKind = 'stop' | 'free' | 'command';

const ARM_STOP_PATHS = new Set(['/sessions/stop', '/fires/stop', '/conveyor/stop', '/conveyor/off']);
/** Camera, video and vision calls: they read pixels or set the camera, never move the arm. */
const ARM_CAMERA_RE = /^\/(cameras\/auth|cameras\/[^/]+\/(apriltags\/detect|controls(\/reset)?)|depth\/config)$/;
/** Recording files on the Pi (trash, restore, the scratch Play upload): disk only. */
const ARM_FILES_RE = /^\/recordings(\/|$)/;

const pathOnly = (path: string) => (path.split('?')[0] || '/').replace(/\/+$/, '') || '/';

/** One call to an arm Pi. GETs are free; the OT-2's own calls over the cable (/ot2/…) are gated in opentrons/proxy.ts. */
export function armCallKind(method: string, path: string, body?: unknown): CallKind {
	const m = method.toUpperCase();
	if (m === 'GET' || m === 'HEAD') return 'free';
	const p = pathOnly(path);
	if (ARM_STOP_PATHS.has(p)) return 'stop';
	if (p === '/torque' && (body as { enable?: unknown } | null)?.enable === false) return 'stop';
	if (p.startsWith('/ot2/')) return 'free';
	if (ARM_CAMERA_RE.test(p) || ARM_FILES_RE.test(p)) return 'free';
	return 'command';
}

/** One call to an Opentron's HTTP API. A run's stop action is Stop; every other non-GET commands the robot. */
export function ot2CallKind(method: string, path: string, body?: unknown): CallKind {
	const m = method.toUpperCase();
	if (m === 'GET' || m === 'HEAD') return 'free';
	const p = pathOnly(path);
	if (m === 'POST' && /^\/(maintenance_)?runs\/[^/]+\/actions$/.test(p)) {
		const action = (body as { data?: { actionType?: unknown } } | null)?.data?.actionType;
		if (action === 'stop') return 'stop';
	}
	return 'command';
}

const stopScope = new AsyncLocalStorage<true>();

/**
 * Runs a Stop (stopArm, stopPlayback, a verified run's or teleop's stop). Inside it every
 * arm call passes the gate: the stop itself and the torque hold that keeps the arm
 * from sagging after it. Stop must always work, from anywhere, and never get slower.
 */
export function withStop<T>(fn: () => Promise<T>): Promise<T> {
	return stopScope.run(true, fn);
}

/** True inside withStop. */
export function inStop(): boolean {
	return stopScope.getStore() === true;
}

/**
 * The arm gate (robot-arm-client.ts). The Set's setting rides on the call's target;
 * Stop and every Set left 'anywhere' return before anything is read. Only a user's
 * command off the floor on a 'floor' Set reads the floor's liveness (cached 10 s).
 */
export async function gateArmCall(control: RobotControl | null | undefined, method: string, path: string, body?: unknown, e: Env = env, setId: string | null = null): Promise<void> {
	if (control !== 'floor' || inStop()) return;
	if (armCallKind(method, path, body) !== 'command') return;
	if (!robotControlBlocked(control, e) || !isUserRequest()) return;
	if (await refusedNow(control, e, setId)) throw new RobotControlOnFloor();
}

/**
 * The Opentron gate (opentrons/proxy.ts). The robot's Set is looked up only for a
 * user's command made off the floor (cached 5 min per instance); Stop and reads never look.
 */
export async function gateOt2Call(
	robotId: string | null | undefined,
	method: string,
	path: string,
	body: unknown,
	setFor: (robotId: string) => Promise<SetControl>,
	e: Env = env
): Promise<void> {
	if (isFloorServer(e) || !robotId) return;
	if (ot2CallKind(method, path, body) !== 'command' || !isUserRequest()) return;
	const set = await setFor(robotId);
	if (await refusedNow(robotControlOf(set), e, set?._id ?? null)) throw new RobotControlOnFloor();
}
