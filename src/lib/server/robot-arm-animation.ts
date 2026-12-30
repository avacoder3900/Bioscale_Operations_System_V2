/**
 * Robot arm — pose animation (ARM-06 Animate): the I/O half.
 *
 * Pure decisions live in $lib/robot-arm/animation (easing, path rendering,
 * sequence flattening, the Pi's recording format), unit-tested. This module
 * owns the pose / move-set / sequence records, posing (live sliders, or the
 * control arm), and playback: render the path from where the arm is now,
 * write it to the Pi as a scratch recording, start a replay.
 *
 * The 2026-10-22 redo (PRD §13) in one paragraph: every move is ABSOLUTE.
 * A pose made with the sliders stores the goals the operator set, and the
 * arm is always sent to a pose as a rendered path of absolute goals (Go to
 * pose is a one-pose play), so it ends in the same place whatever it did
 * before. The old Go to chained relative jogs (goal = present + 300) fired
 * while the arm was still moving, so where it stopped depended on where it
 * started. Torque is never left off: the Pi drops follower torque when a
 * session stops, so BIMS turns it straight back on (the servos return to
 * their last goal, which is the pose).
 *
 * Pi calls:
 *   GET  /servos                 follower positions, temperatures, torque state
 *   POST /servos/{id}/move       live slider: one servo to an absolute goal
 *   POST /teleop/start           follower tracks the control (leader) arm under torque
 *   POST /sessions/stop          stop that / a play
 *   POST /torque                 torque back ON after a session dropped it
 *   POST /servos/hold            goal := present, torque ON (no jump) — hold.py, if installed
 *   POST /recordings/restore     write the rendered path
 *   POST /replay/start           play it
 *   GET  /gpio/status            before a path with fire steps: can this Pi's replay fire?
 *   POST /gpio/pulse             Test fire from the editor
 */
import { connectDB, generateId } from '$lib/server/db';
import { withStop } from '$lib/server/robot-control';
import { auditRow, floorRecordLater, floorWritesOn } from '$lib/server/floor/motion-writes';
import { RobotArmMoveSet, RobotArmPose, RobotArmPoseCalibration, RobotArmRun, RobotArmSequence } from '$lib/server/db/models';
import { armClientFor, recordingStem, robotArm, type ArmClient, type RecordingSidecar, type ServoState } from './robot-arm-client';
import { teachScope, type TeachScope } from './robot-arm-teach-scope';
import type { SetArg } from './robot-arm-set-data';
import { PreviewWriteError, writePreviewRecording } from './robot-arm-preview';
import { ArmMotionBusy, claimArmMotion, releaseArmMotion } from './robot-arm-motion';
import { setKeysFor } from './robot-arm-set';
import { withPlayRecording } from './robot-arm-move-log';
import { logPlayArrivalLater, logPoseSave } from './robot-arm-arrival';
import { syncGpioEvents } from './robot-arm-gpio-events';
import { archiveToR2, ArchiveError, listArchived, purgeNow, restoreFromR2, whoUses } from '$lib/server/robot-arm-archive';
import { floorAudit, floorWrite, onFloor } from './floor/api-write';
import { DEFAULT_JOINT_NAMES } from '$lib/robot-arm/recording-cleanup';
import {
	autoDurationS,
	buildPath,
	cleanAnimationName,
	cleanKeyframes,
	cleanOffsets,
	cleanPoseIds,
	cleanPositions,
	planPoseDelete,
	type PoseSkip,
	composeAnimationJsonl,
	fireFrames,
	fireOnlySchedule,
	flattenSequence,
	heatCheck,
	isEasing,
	keyframePositions,
	pathStats,
	isFireTarget,
	canScanAfter,
	cleanStepGains,
	stepGainsLabel,
	solenoidLabel,
	solenoidPin,
	DEFAULT_RATE_HZ,
	maxPulseMs,
	MIN_PULSE_MS,
	type FireTarget,
	type SolenoidStatus,
	ENCODER_MAX,
	MAX_OFFSET_STEPS,
	MAX_TRANSITION_S,
	MIN_TRANSITION_S,
	SERVO_COUNT,
	SERVO_TEMP_STOP_C,
	type Easing,
	type Keyframe,
	type RenderedPath,
	type ResolvedKeyframe,
	type SequenceItem
} from '$lib/robot-arm/animation';

type User = { _id: string; username: string };

/** Archived rows (now in the R2 trash) shaped like the lists' own rows; never one for an item in `rows`. */
function archivedRows(entries: any[], fill: Record<string, unknown>, rows: any[] = []): any[] {
	const inMongo = new Set(rows.map((r) => String(r._id)));
	return entries.filter((e) => !inMongo.has(String(e.itemId))).map((e) => ({ ...fill, ...(e.meta ?? {}), _id: e.itemId, name: e.name, archivedAt: e.archivedAt, expiresAt: e.expiresAt }));
}

/** ArchiveError -> AnimateError, so the pages' failFrom shows it. */
async function viaArchive<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (err instanceof ArchiveError) throw new AnimateError(err.message, err.status);
		throw err;
	}
}

/** Scratch recording every Play / Go to writes on the Pi (overwritten each time). */
export const PREVIEW_RECORDING = 'animate-preview';
/** Go to pose holds the pose this long at the end. */
const GOTO_HOLD_S = 1;

export class AnimateError extends Error {
	constructor(
		message: string,
		readonly status = 400
	) {
		super(message);
	}
}

/**
 * Take the arm-motion lease (one BIMS mover at a time: Return Home, the start of a Play). Busy becomes a 409 for the page.
 */
async function holdArmMotion(user: User, owner: string, label: string, ttlMs: number, set?: SetArg): Promise<void> {
	try {
		await claimArmMotion({ owner, label, username: user.username, ttlMs, set });
	} catch (err) {
		if (err instanceof ArmMotionBusy) throw new AnimateError(err.message.charAt(0).toUpperCase() + err.message.slice(1) + '.', 409);
		throw err;
	}
}

export async function audit(user: User, action: string, tableName: string, recordId: string, newData: Record<string, unknown>) {
	await auditRow({
		tableName,
		recordId,
		action,
		newData: { ...newData, userId: user._id },
		changedBy: user.username,
		changedAt: new Date()
	});
}

const opRef = (u: User) => ({ _id: u._id, username: u.username });

/* ── Teach library writes (Floor Write API, 2026-12-11) ─────────────────────
 * On the floor each goes to the cloud as one call (settings.create<Kind> /
 * settings.update<Kind>); edits need the internet. Off the floor: as before.
 */
type TeachKind = 'Pose' | 'MoveSet' | 'Sequence';
const TEACH_MODEL = { Pose: RobotArmPose, MoveSet: RobotArmMoveSet, Sequence: RobotArmSequence } as const;

async function insertTeach(kind: TeachKind, doc: { _id: string } & Record<string, unknown>): Promise<void> {
	if (onFloor()) {
		const { _id, ...rest } = doc;
		await floorWrite(`settings.create${kind}`, { data: { id: _id, doc: rest } });
		return;
	}
	await TEACH_MODEL[kind].create(doc);
}

async function updateTeach(kind: TeachKind, id: string, set: Record<string, unknown>, push?: Record<string, unknown>): Promise<void> {
	if (onFloor()) {
		await floorWrite(`settings.update${kind}`, { target: { id }, data: { ...(Object.keys(set).length ? { set } : {}), ...(push ? { push: Object.fromEntries(Object.entries(push).map(([k, v]) => [k, { each: [v] }])) } : {}) } });
		return;
	}
	await TEACH_MODEL[kind].updateOne({ _id: id }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(push ? { $push: push } : {}) });
}

/** A trash entry's Set (meta.setId), so each Set's Deleted list shows its own; nothing for a row from before Step 6. */
const setMeta = (doc: { setId?: unknown } | null | undefined): { setId?: string } => (doc?.setId ? { setId: String(doc.setId) } : {});
/** A Duplicate stays on its source's Set; a caller without a Set keeps the source's (or gets the default's). */
const copyStamp = (scope: TeachScope, src: { setId?: unknown }): { setId?: string } => (scope.set === undefined && src.setId ? { setId: String(src.setId) } : scope.stamp);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cleanName(raw: unknown, what: string): string {
	const name = String(raw ?? '').trim();
	if (!name) throw new AnimateError(`A ${what} needs a name.`);
	if (name.length > 80) throw new AnimateError(`${what} names are limited to 80 characters.`);
	return name;
}

function cleanNotes(raw: unknown): string | null {
	const n = String(raw ?? '').trim();
	return n ? n.slice(0, 500) : null;
}

// ── the arm ──────────────────────────────────────────────────────────────

export interface ArmNow {
	positions: number[];
	/** °C per servo (index = id − 1); null where the Pi did not report one. */
	temps: (number | null)[];
	/** All six torque-on; null when the Pi does not report it. */
	torqueOn: boolean | null;
	servos: ServoState[];
}

function servoMessage(err: unknown): string {
	const msg = (err as Error).message ?? String(err);
	if (/robot-arm 404/.test(msg)) return 'The Pi has no GET /servos route yet (services/robot-arm/scripts/install_servos_route.py).';
	return msg;
}

/** A Set (or nothing: the default Set) → its Pi client; a Pi client passes through. */
function armOf(on?: SetArg | ArmClient): ArmClient {
	return on && typeof (on as ArmClient).getActive === 'function' ? (on as ArmClient) : armClientFor(on as SetArg);
}

/**
 * Follower positions (servo 1..6), temperatures and torque state. Read-only, no session needed.
 * `on`: the Robot Arm Set whose arm to read, or that Set's Pi client (left out: the default Set).
 */
export async function readArm(on?: SetArg | ArmClient): Promise<ArmNow> {
	let servos: ServoState[];
	try {
		servos = await armOf(on).listServosRetry();
	} catch (err) {
		// The Pi refuses a servo read while a session owns the bus: that is "busy", not a fault (2026-11-05,
		// it also stands in for the separate session check a play used to make first).
		const msg = (err as Error)?.message ?? '';
		if (/robot-arm 409/.test(msg) && /session/i.test(msg)) throw new AnimateError('A session is using the arm. Stop it first.', 409);
		throw new AnimateError(`Could not read the follower: ${servoMessage(err)}`, 502);
	}
	if (!Array.isArray(servos) || !servos.length) throw new AnimateError('The follower reported no servos.', 502);
	const positions: number[] = [];
	const temps: (number | null)[] = [];
	for (let sid = 1; sid <= SERVO_COUNT; sid++) {
		const s = servos.find((x) => x?.id === sid);
		if (!s || !Number.isFinite(s.position)) throw new AnimateError(`Servo ${sid} did not report a position.`, 502);
		positions.push(Math.round(s.position));
		temps.push(Number.isFinite(s.temperature) ? Number(s.temperature) : null);
	}
	const torques = servos.filter((s) => s.id >= 1 && s.id <= SERVO_COUNT).map((s) => s.torque);
	const torqueOn = torques.every((t) => typeof t === 'boolean') ? torques.every(Boolean) : null;
	return { positions, temps, torqueOn, servos };
}

/**
 * Refuse to start a motion when a servo is at or above SERVO_TEMP_STOP_C:
 * the STS3215 cuts its own torque at ~70 °C, and a joint that quits mid-move
 * drops the arm. Hot-but-allowed servos come back as warnings.
 */
export function requireCool(now: ArmNow): string[] {
	const h = heatCheck(now.temps);
	if (h.tooHot.length) {
		const list = h.tooHot.map((sid) => `servo ${sid} ${now.temps[sid - 1]} °C`).join(', ');
		throw new AnimateError(`Too hot to move: ${list} (limit ${SERVO_TEMP_STOP_C} °C). Let the arm rest with torque on, or power it down, until it cools.`, 409);
	}
	return h.hot.length ? [`Running warm: ${h.hot.map((sid) => `servo ${sid} ${now.temps[sid - 1]} °C`).join(', ')}.`] : [];
}

export async function requireIdle(on?: SetArg | ArmClient) {
	let active;
	try {
		active = (await armOf(on).getActive()).active;
	} catch (err) {
		throw new AnimateError(`Cannot reach the arm: ${(err as Error).message}`, 502);
	}
	if (active) throw new AnimateError(`A ${active.kind} session is using the arm. Stop it first.`, 409);
}

/**
 * Torque back on after a session ended. The Pi's teleop and (older) replay
 * loops write torque OFF when they stop, which lets the arm sag off where it
 * was. Turning it on drives each servo back to its last goal — the pose the
 * session left it at — so this is a small lift back, not a jump. One retry.
 */
export async function torqueBackOn(set?: SetArg): Promise<{ ok: boolean; error: string | null }> {
	let error: string | null = null;
	for (let i = 0; i < 2; i++) {
		if (i) await sleep(300);
		try {
			await armClientFor(set).setTorque(true);
			return { ok: true, error: null };
		} catch (e) {
			error = (e as Error).message;
		}
	}
	return { ok: false, error };
}

export interface HoldResult {
	held: boolean;
	/** Why torque is still off, when it is. */
	error: string | null;
}

/** Torque on through the Pi's hold route (goal := present first, so nothing moves). */
export async function holdArm(user: User, set?: SetArg): Promise<HoldResult> {
	await connectDB();
	await requireIdle(set);
	try {
		const r = await armClientFor(set).holdServos();
		await audit(user, 'robot_arm.animate.hold', 'robot_arm_poses', 'arm', { positions: r.positions, via: 'hold' });
		return { held: !!r.held, error: r.held ? null : 'The Pi did not confirm the hold.' };
	} catch (err) {
		return { held: false, error: `Torque is still OFF: ${(err as Error).message ?? String(err)}` };
	}
}

// ── live sliders ─────────────────────────────────────────────────────────
//
// Each slider drives one servo of the real arm to an ABSOLUTE goal, so
// posing is just moving sliders and watching the arm. The browser sends at
// most a short step from its last goal per request (stepToward) and only one
// request at a time, which also keeps the Pi's non-thread-safe bus to one
// caller: every request reads the arm first (temperature, torque, how far the
// move is) and then writes the goals.

export interface LiveResult {
	/** Goals written, by servo id. */
	goals: Record<number, number>;
	/** The arm as read just before the goals were written. */
	positions: number[];
	temps: (number | null)[];
	torqueOn: boolean | null;
	warnings: string[];
}

/**
 * Send servos to absolute goals (live slider). Refused while a session owns
 * the arm, when torque is off, or when a servo is too hot. No distance
 * limit: a typed value is where the joint goes (operator decision
 * 2026-10-23 — the 600-step cap refused "Servo 1 is 693 steps from that
 * value"; the only bounds left are the encoder range and the servo's own
 * EEPROM angle limits on the Pi). The arm MOVES. Not audited per move —
 * the pose save that ends an edit is.
 */
export async function liveMove(input: { goals: unknown }, set?: SetArg): Promise<LiveResult> {
	const raw = input.goals && typeof input.goals === 'object' ? (input.goals as Record<string, unknown>) : null;
	if (!raw) throw new AnimateError('goals must be { servoId: position }.');
	const goals: Record<number, number> = {};
	for (const [k, v] of Object.entries(raw)) {
		const sid = Number(k);
		const pos = Math.round(Number(v));
		if (!Number.isInteger(sid) || sid < 1 || sid > SERVO_COUNT) throw new AnimateError(`Servo must be 1..${SERVO_COUNT}.`);
		if (!Number.isFinite(pos)) throw new AnimateError(`Servo ${sid}: position is not a number.`);
		goals[sid] = Math.max(0, Math.min(ENCODER_MAX, pos));
	}
	if (!Object.keys(goals).length) throw new AnimateError('Nothing to move.');
	await requireIdle(set);
	const now = await readArm(set);
	if (now.torqueOn === false) throw new AnimateError('Torque is off — press Torque on first.', 409);
	const warnings = requireCool(now);
	for (const [k, pos] of Object.entries(goals)) {
		const sid = Number(k);
		try {
			await armClientFor(set).moveJoint(sid, pos);
		} catch (err) {
			const msg = (err as Error).message ?? String(err);
			if (/robot-arm 409/.test(msg)) throw new AnimateError(/torque/i.test(msg) ? `Torque is off on servo ${sid} — press Torque on first.` : `The arm is busy: ${msg}`, 409);
			throw new AnimateError(`Servo ${sid} did not move: ${msg}`, 502);
		}
	}
	return { goals, positions: now.positions, temps: now.temps, torqueOn: now.torqueOn, warnings };
}

// ── pose with the control (leader) arm ───────────────────────────────────
//
// A teleop session snaps the follower's goal to where it is, turns torque ON
// and then drives it to wherever the leader is, so the follower is powered
// and where the operator put it. Good for getting roughly into a pose fast;
// the sliders finish it.

/** Stamped on the teleop runs the Animate tab starts, so the Runs tab can tell them apart. */
export const LEADER_POSING_STEP = 'animate-pose';
/** Teleop rate while posing; the follower only has to keep up with a hand. */
const LEADER_POSING_RATE_HZ = 30;
/** After the stop + torque-on the follower is still lifting back onto its last goal; wait before reading it. */
const SETTLE_MS = 500;

export interface LeaderPosing {
	runId: string;
}

function leaderMessage(err: unknown): string {
	const msg = (err as Error).message ?? String(err);
	if (/robot-arm 503/.test(msg) && /leader/i.test(msg)) {
		return 'The Pi reports no control (leader) arm connected — check its USB and power on the Control tab.';
	}
	if (/robot-arm 409/.test(msg)) return `The Pi refused: ${msg}`;
	return msg;
}

async function startTeleopForPosing(user: User, why: string, set?: SetArg): Promise<LeaderPosing> {
	let started;
	try {
		started = await armClientFor(set).startTeleop({ rate_hz: LEADER_POSING_RATE_HZ, triggered_by: opRef(user), manufacturing_step: LEADER_POSING_STEP });
	} catch (err) {
		throw new AnimateError(leaderMessage(err), 502);
	}
	await audit(user, 'robot_arm.animate.leader_posing_start', 'robot_arm_poses', 'arm', { runId: started.run_id, rateHz: LEADER_POSING_RATE_HZ, why });
	return { runId: started.run_id };
}

/** Is the follower tracking the control arm right now (any teleop session, whoever started it)? */
export async function leaderPosingActive(set?: SetArg): Promise<LeaderPosing | null> {
	const a = (await armClientFor(set).getActive()).active;
	return a?.kind === 'teleop' ? { runId: a.run_id } : null;
}

/**
 * Pose with the control arm: start a teleop session. The follower snaps its
 * goal to where it is, torque ON, then follows the leader (which goes limp)
 * at 30 Hz. Poses are then taken with savePoseFromLeader; stopLeaderPosing
 * ends it with the follower holding.
 */
export async function startLeaderPosing(user: User, set?: SetArg): Promise<LeaderPosing> {
	await connectDB();
	await requireIdle(set);
	requireCool(await readArm(set));
	return startTeleopForPosing(user, 'start', set);
}

/**
 * Stop the teleop session and put torque straight back on. The Pi writes
 * torque OFF on the follower when teleop stops (every control-arm save before
 * 2026-10-22 logged torqueOnAtCapture: false — the arm was read after sagging
 * for 400 ms). The last goal is still the leader's position, so torque-on
 * brings the follower back up onto it.
 */
function stopTeleopHolding(set?: SetArg): Promise<{ stoppedRunId: string | null; torque: { ok: boolean; error: string | null } }> {
	return withStop(() => stopTeleopHoldingNow(set));
}

async function stopTeleopHoldingNow(set?: SetArg): Promise<{ stoppedRunId: string | null; torque: { ok: boolean; error: string | null } }> {
	let stoppedRunId: string | null;
	try {
		stoppedRunId = (await armClientFor(set).stop()).stopped_run_id ?? null;
	} catch (err) {
		throw new AnimateError(`Could not stop following the control arm: ${(err as Error).message}`, 502);
	}
	return { stoppedRunId, torque: await torqueBackOn(set) };
}

export interface LeaderPoseResult {
	pose: PoseSummary;
	/** The follower is following the control arm again (a new teleop run). */
	resumed: boolean;
	runId: string | null;
	/** Why it is not following, when it is not. */
	warning: string | null;
}

/**
 * Save the follower's position while posing with the control arm. The Pi's
 * driver is not thread-safe and the teleop thread owns the bus, so it is
 * never read mid-session: stop (torque straight back on), let it settle on
 * the leader's last position, read it, save, then start a fresh teleop so the
 * operator carries on. The pose is a READING, played exactly as read.
 */
export async function savePoseFromLeader(user: User, input: { name: unknown; notes?: unknown; resume: boolean }, set?: SetArg): Promise<LeaderPoseResult> {
	await connectDB();
	const scope = await teachScope(set);
	const name = cleanName(input.name, 'pose');
	await assertPoseNameFree(name, scope);
	const posing = await leaderPosingActive(set);
	if (!posing) throw new AnimateError('The follower is not following the control arm — press "Follow the control arm" first.', 409);
	const stop = await stopTeleopHolding(set);
	await sleep(SETTLE_MS);
	const now = await readArm(set);
	const _id = generateId();
	await insertTeach('Pose', { _id, ...scope.stamp, name, positions: now.positions, basis: 'reading', notes: cleanNotes(input.notes), createdBy: opRef(user) });
	await audit(user, 'robot_arm.animate.pose_save', 'robot_arm_poses', _id, {
		name,
		positions: now.positions,
		basis: 'reading',
		torqueOnAtCapture: now.torqueOn,
		torqueRestored: stop.torque.ok,
		temps: now.temps,
		source: 'leader',
		pausedRunId: posing.runId
	});
	logPoseSave({ user, action: 'save', poseId: _id, name, before: null, after: now.positions, basis: 'reading', source: 'leader', set });
	let warning: string | null = !stop.torque.ok || now.torqueOn === false ? `Torque could not be turned back on (${stop.torque.error ?? 'the servos report it off'}), so the pose may be low — check it.` : null;
	let resumed = false;
	let runId: string | null = null;
	if (input.resume) {
		try {
			runId = (await startTeleopForPosing(user, 'after pose_save', set)).runId;
			resumed = true;
		} catch (err) {
			warning = [warning, `Saved, but the follower is no longer following the control arm: ${(err as Error).message} It is holding where it is.`].filter(Boolean).join(' ');
		}
	}
	return { pose: poseSummary(await RobotArmPose.findById(_id).lean()), resumed, runId, warning };
}

/** Done posing: stop the teleop session and keep the follower holding (torque back on). */
export async function stopLeaderPosing(user: User, set?: SetArg): Promise<{ stoppedRunId: string | null; torqueOn: boolean; error: string | null }> {
	await connectDB();
	const posing = await leaderPosingActive(set);
	if (!posing) return { stoppedRunId: null, torqueOn: true, error: null };
	const r = await stopTeleopHolding(set);
	await audit(user, 'robot_arm.animate.leader_posing_stop', 'robot_arm_poses', 'arm', { runId: r.stoppedRunId, torqueOn: r.torque.ok, error: r.torque.error });
	return { stoppedRunId: r.stoppedRunId, torqueOn: r.torque.ok, error: r.torque.error };
}

// ── poses ────────────────────────────────────────────────────────────────

export type PoseBasis = 'goal' | 'reading';

export interface PoseSummary {
	_id: string;
	name: string;
	positions: number[];
	/**
	 * goal = set with the sliders or typed in; reading = encoder capture. Kept as
	 * history only: both are played back exactly as stored (droop correction
	 * removed 2026-11-06).
	 */
	basis: PoseBasis;
	notes: string | null;
	archived: boolean;
	/** When the 30-day trash deletes it for good (null: live, or archived before the trash). */
	deletesAt: string | null;
	createdAt: string | null;
	updatedAt: string | null;
	createdBy: { username?: string } | null;
}

export function poseSummary(d: any): PoseSummary {
	const basis: PoseBasis = d.basis === 'goal' ? 'goal' : 'reading';
	return {
		_id: String(d._id),
		name: d.name,
		positions: (d.positions ?? []).map(Number),
		basis,
		notes: d.notes ?? null,
		archived: !!d.archivedAt,
		deletesAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null,
		createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null,
		updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
		createdBy: d.createdBy ?? null
	};
}

/** The pose library of `set` (left out: every pose, as before Sets). */
export async function listPoses(set?: SetArg): Promise<PoseSummary[]> {
	await connectDB();
	await purgeDroopTrims();
	const scope = await teachScope(set);
	const [rows, archived] = await Promise.all([RobotArmPose.find({ ...scope.filter }).select('-lastPlay').sort({ archivedAt: 1, createdAt: -1 }).lean(), listArchived('pose', { ...scope.archiveFilter })]);
	return [...(rows as any[]), ...archivedRows(archived, { positions: [] }, rows as any[])].map(poseSummary);
}

/** Pose names are unique within a Set. */
async function assertPoseNameFree(name: string, scope: TeachScope, exceptId?: string) {
	const clash = await RobotArmPose.findOne({
		...scope.filter,
		archivedAt: null,
		name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
		...(exceptId ? { _id: { $ne: exceptId } } : {})
	})
		.select('_id')
		.lean();
	if (clash) throw new AnimateError(`A pose called "${name}" already exists.`);
}

function positionsOrThrow(raw: unknown): number[] {
	try {
		return cleanPositions(raw);
	} catch (e) {
		throw new AnimateError((e as Error).message);
	}
}

/**
 * A new pose from the sliders: `positions` are the goals the operator set
 * (basis goal). Without positions, the arm's encoders are read instead
 * (basis reading) — "save where the arm is".
 */
export async function createPose(user: User, input: { name: unknown; notes?: unknown; positions?: unknown }, set?: SetArg): Promise<PoseSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const name = cleanName(input.name, 'pose');
	await assertPoseNameFree(name, scope);
	let positions: number[];
	let basis: PoseBasis;
	let temps: (number | null)[] | null = null;
	if (input.positions != null) {
		positions = positionsOrThrow(input.positions);
		basis = 'goal';
	} else {
		await requireIdle(set);
		const now = await readArm(set);
		positions = now.positions;
		temps = now.temps;
		basis = 'reading';
	}
	const _id = generateId();
	await insertTeach('Pose', { _id, ...scope.stamp, name, positions, basis, notes: cleanNotes(input.notes), createdBy: opRef(user) });
	await audit(user, 'robot_arm.animate.pose_save', 'robot_arm_poses', _id, { name, positions, basis, source: basis === 'goal' ? 'sliders' : 'arm', ...(temps ? { temps } : {}) });
	logPoseSave({ user, action: 'save', poseId: _id, name, before: null, after: positions, basis, source: basis === 'goal' ? 'sliders' : 'arm', set });
	return poseSummary(await RobotArmPose.findById(_id).lean());
}

/**
 * Save the sliders into an existing pose (it becomes a goal pose). Every move
 * set using the pose follows.
 */
export async function setPosePositions(user: User, id: string, raw: unknown, set?: SetArg): Promise<{ pose: PoseSummary; moved: number[] }> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmPose.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!before) throw new AnimateError('Pose not found.', 404);
	if (before.archivedAt) throw new AnimateError('That pose is archived — restore it first.');
	const positions = positionsOrThrow(raw);
	const old: number[] = (before.positions ?? []).map(Number);
	await updateTeach('Pose', id, { positions, basis: 'goal' });
	await audit(user, 'robot_arm.animate.pose_edit', 'robot_arm_poses', id, {
		name: before.name,
		before: old,
		after: positions,
		beforeBasis: before.basis ?? 'reading'
	});
	logPoseSave({ user, action: 'edit', poseId: id, name: String(before.name), before: old, after: positions, basis: 'goal', source: 'sliders', set });
	return { pose: poseSummary(await RobotArmPose.findById(id).lean()), moved: positions.map((p, i) => p - (old[i] ?? p)) };
}

export async function updatePose(user: User, id: string, input: { name: unknown; notes?: unknown }, set?: SetArg): Promise<PoseSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmPose.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!before) throw new AnimateError('Pose not found.', 404);
	const name = cleanName(input.name, 'pose');
	await assertPoseNameFree(name, scope, id);
	const patch = { name, notes: cleanNotes(input.notes) };
	await updateTeach('Pose', id, patch);
	await audit(user, 'robot_arm.animate.pose_update', 'robot_arm_poses', id, { before: { name: before.name, notes: before.notes }, after: patch });
	return poseSummary(await RobotArmPose.findById(id).lean());
}

/**
 * Duplicate Pose (Move Set page, 2026-11-05): a new pose with the same values
 * (positions, basis, notes) under the first free "<name> Copy",
 * "<name> Copy 2", … The copy is its own pose, so editing it leaves the
 * original and every move set using it alone. Camera references are not
 * copied: they belong to the original pose.
 */
export async function duplicatePose(user: User, id: string, set?: SetArg): Promise<PoseSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const src = (await RobotArmPose.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!src) throw new AnimateError('Pose not found.', 404);
	if (src.archivedAt) throw new AnimateError('That pose is archived — restore it first.');
	const name = await freeCopyName(RobotArmPose, String(src.name), scope);
	const _id = generateId();
	await insertTeach('Pose', {
		_id,
		...copyStamp(scope, src),
		name,
		positions: (src.positions ?? []).map(Number),
		basis: src.basis ?? 'reading',
		notes: src.notes ?? null,
		createdBy: opRef(user)
	});
	await audit(user, 'robot_arm.animate.pose_duplicate', 'robot_arm_poses', _id, { name, from: { _id: id, name: src.name }, positions: src.positions, basis: src.basis ?? 'reading' });
	logPoseSave({ user, action: 'duplicate', poseId: _id, name, before: null, after: (src.positions ?? []).map(Number), basis: src.basis ?? 'reading', source: 'duplicate', fromPose: String(src.name), set });
	return poseSummary(await RobotArmPose.findById(_id).lean());
}

/** The first free "<name> Copy", "<name> Copy 2", … among the live rows of `model` in the scope's Set. */
async function freeCopyName(model: typeof RobotArmPose, name: string, scope: TeachScope): Promise<string> {
	const taken = new Set(((await model.find({ ...scope.filter, archivedAt: null }).select('name').lean()) as any[]).map((p) => String(p.name).toLowerCase()));
	for (let n = 1; n < 1000; n++) {
		const suffix = n === 1 ? ' Copy' : ` Copy ${n}`;
		const candidate = name.slice(0, 80 - suffix.length).trimEnd() + suffix;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
	throw new AnimateError(`Too many copies of "${name}" already.`);
}

/**
 * Archive = to the R2 trash with its camera references, refused while a move
 * set uses it; restore = back from R2 (refused if its name is taken now).
 */
export async function setPoseArchived(user: User, id: string, archived: boolean, set?: SetArg): Promise<void> {
	await connectDB();
	const scope = await teachScope(set);
	if (archived) {
		const doc = (await RobotArmPose.findOne({ _id: id, ...scope.filter }).select('name positions basis setId').lean()) as any;
		if (!doc) throw new AnimateError('Pose not found.', 404);
		await viaArchive(() => archiveToR2(user, 'pose', id, { name: doc.name, meta: { positions: doc.positions, basis: doc.basis, ...setMeta(doc) }, related: { poseCalibrations: { poseId: id } } }));
		await audit(user, 'robot_arm.animate.pose_archive', 'robot_arm_poses', id, { name: doc.name });
		return;
	}
	const entry = (await listArchived('pose', { itemId: id, ...scope.archiveFilter }, 1))[0];
	if (!entry) {
		const legacy = (await RobotArmPose.findOne({ _id: id, ...scope.filter, archivedAt: { $ne: null } }).select('name').lean()) as any;
		if (!legacy) throw new AnimateError('Pose not found in the archive.', 404);
		await assertPoseNameFree(legacy.name, scope, id);
		// On the floor: settings.restorePose (Floor Write API wave 3); off the floor as before.
		if (onFloor()) await floorWrite('settings.restorePose', { target: { id }, data: {} });
		else await RobotArmPose.updateOne({ _id: id }, { $set: { archivedAt: null } });
		await audit(user, 'robot_arm.animate.pose_restore', 'robot_arm_poses', id, { name: legacy.name, legacy: true });
		return;
	}
	await assertPoseNameFree(entry.name, scope, id);
	await viaArchive(() => restoreFromR2(user, 'pose', id));
	await audit(user, 'robot_arm.animate.pose_restore', 'robot_arm_poses', id, { name: entry.name });
}

export interface PoseBulkResult {
	done: string[];
	skipped: PoseSkip[];
}

function poseIdsOrThrow(raw: unknown[]): string[] {
	try {
		return cleanPoseIds(raw);
	} catch (e) {
		throw new AnimateError((e as Error).message);
	}
}

/**
 * Archive (or restore) many poses: each goes through setPoseArchived, so a
 * restore still refuses a name that is taken (two archived "Home" poses
 * restore one) and every pose gets its own audit entry. Poses already in
 * the asked state are left alone.
 */
export async function setPosesArchived(user: User, rawIds: unknown[], archived: boolean, set?: SetArg): Promise<PoseBulkResult> {
	await connectDB();
	const ids = poseIdsOrThrow(rawIds);
	const scope = await teachScope(set);
	const [live, inTrash] = await Promise.all([
		RobotArmPose.find({ _id: { $in: ids }, ...scope.filter }).select('_id name').lean(),
		listArchived('pose', { itemId: { $in: ids }, ...scope.archiveFilter })
	]);
	const docs = [...(live as any[]).map((d) => ({ _id: String(d._id), name: d.name, archivedAt: null })), ...inTrash.map((e) => ({ _id: e.itemId, name: e.name, archivedAt: e.archivedAt }))];
	const byId = new Map(docs.map((d) => [String(d._id), d]));
	const out: PoseBulkResult = { done: [], skipped: [] };
	for (const id of ids) {
		const d = byId.get(id);
		if (!d) {
			out.skipped.push({ id, name: id, reason: 'not found' });
			continue;
		}
		if (!!d.archivedAt === archived) continue;
		try {
			await setPoseArchived(user, id, archived, set);
			out.done.push(id);
		} catch (err) {
			if (!(err instanceof AnimateError)) throw err;
			out.skipped.push({ id, name: d.name, reason: err.message });
		}
	}
	return out;
}

/**
 * Delete archived poses for good: they are already in the R2 trash (archiving
 * refuses a pose a move set uses), so this deletes the R2 copy now instead of
 * at day 30. A pose that is not archived is skipped.
 */
export async function deleteArchivedPoses(user: User, rawIds: unknown[], set?: SetArg): Promise<PoseBulkResult> {
	await connectDB();
	const ids = poseIdsOrThrow(rawIds);
	const scope = await teachScope(set);
	// Only this Set's trash: another Set's pose is "not found" here.
	const mine = new Set((await listArchived('pose', { itemId: { $in: ids }, ...scope.archiveFilter })).map((e) => String(e.itemId)));
	const out: PoseBulkResult = { done: [], skipped: [] };
	for (const id of ids) {
		const gone = mine.has(id) ? await purgeNow(user, 'pose', id) : null;
		if (!gone) {
			const live = (await RobotArmPose.findOne({ _id: id, ...scope.filter }).select('name').lean()) as any;
			out.skipped.push({ id, name: live?.name ?? id, reason: live ? 'not archived' : 'not found' });
			continue;
		}
		await audit(user, 'robot_arm.animate.pose_delete', 'robot_arm_poses', id, { name: gone.name });
		out.done.push(id);
	}
	return out;
}

/**
 * Go to a pose: played like a one-pose move set — a smooth path of absolute
 * goals from where the arm is, ending held on the pose — so it lands in the
 * same place whatever the arm did before. Returns the play for the page's
 * playback poll; the page's afterPlay puts torque back on (older Pi). The arm MOVES.
 */
export async function goToPose(user: User, poseId: string, set?: SetArg): Promise<PlayResult> {
	await connectDB();
	const scope = await teachScope(set);
	const pose = (await RobotArmPose.findOne({ _id: poseId, ...scope.filter }).select('-lastPlay').lean()) as any;
	if (!pose) throw new AnimateError('Pose not found.', 404);
	const summary = poseSummary(pose);
	const keyframes = resolveKeyframes([{ poseId, holdS: GOTO_HOLD_S, durationS: 1, easing: 'ease' }], new Map([[poseId, summary]]));
	return writeAndPlay(user, { title: summary.name, keyframes, rateHz: DEFAULT_RATE_HZ, kind: 'pose', id: poseId, set });
}

// ── after a play ─────────────────────────────────────────────────────────

export interface AfterPlayResult {
	/** Torque was off when the play ended (older Pi replay) and was turned back on. */
	torqueRestored: boolean;
	torqueError: string | null;
	/** The arm right after, for the page's sliders and temperatures (null if it could not be read). */
	arm: ArmNow | null;
	/** Why nothing was done beyond the torque check ('already done': a second call for the same play). */
	skipped: string | null;
}

/**
 * Called by the page when a Play or Go to finished on its own (not stopped).
 * Torque only: a Pi replay without `hold_at_end` support writes torque OFF
 * at the end and the arm sags off the last pose — put it straight back on
 * (the last goal is the last frame, so it lifts back onto the pose).
 *
 * No droop correction (removed 2026-11-06, Alejandro): the arm is left
 * exactly where the recording's last goals put it, nothing is measured and
 * nothing is learned. The `droop` form field older pages send is ignored.
 * Runs once per play (lastPlay.settledAt is the claim).
 */
export async function afterPlay(user: User, runId: string, _opts: { droop?: boolean } = {}, set?: SetArg): Promise<AfterPlayResult> {
	await connectDB();
	const base = { torqueRestored: false, torqueError: null as string | null, arm: null as ArmNow | null };
	// A fires-only run never moved the arm (and may have played with it unpowered).
	if (runId.startsWith(FIRES_RUN_PREFIX)) return { ...base, skipped: 'fires only' };
	// Where the play left the arm, as a Movement Log Arrival row (2026-11-10; once per run, after the response).
	logPlayArrivalLater(runId, 'after_play', set);
	// Torque first, whatever else happens: a limp arm is the worst end state.
	try {
		await requireIdle(set);
		const now = await readArm(set);
		if (now.torqueOn === false) {
			const t = await torqueBackOn(set);
			base.torqueRestored = t.ok;
			base.torqueError = t.ok ? null : t.error;
			await audit(user, 'robot_arm.animate.torque_after_play', 'robot_arm_runs', runId, { ok: t.ok, error: t.error, positions: now.positions });
			if (t.ok) await sleep(400);
		}
		base.arm = await readArm(set);
	} catch (err) {
		base.torqueError = (err as Error).message;
	}
	// Claim the play so a double call (two tabs, a retry) reports once.
	if (floorWritesOn()) return (await settleOnFloor(runId)) ? { ...base, skipped: null } : { ...base, skipped: 'already done' };
	const q = { 'lastPlay.runId': runId, 'lastPlay.settledAt': null };
	for (const m of [RobotArmMoveSet, RobotArmSequence, RobotArmPose] as (typeof RobotArmMoveSet)[]) {
		const r = await m.updateOne(q, { $set: { 'lastPlay.settledAt': new Date() } });
		if (r.modifiedCount) return { ...base, skipped: null };
	}
	return { ...base, skipped: 'already done' };
}

/** How long the backstop waits for the Pi to release the bus after `replay.stop`. */
const HOLD_IDLE_WAIT_MS = 10000;
const HOLD_IDLE_POLL_MS = 250;

/**
 * Backstop for torque after an Animate play, run from the webhook on the
 * Pi's `replay.stop` — so it does not depend on the page being open and
 * watching the play end. The live Pi's replay (2026-10-26: replay_settle.py
 * without `hold_at_end` was never re-copied to arm-pi) writes torque OFF at
 * the end of every play; 18 of 19 Go to pose plays that day were found limp
 * by afterPlay. Torque-on sends each servo to its last goal, the last frame,
 * so the arm lifts back onto the pose. Waits for the session to release the
 * bus first and never touches it while any session is active. Only Animate
 * plays (the scratch recording); Control-tab replays are left as they are.
 */
export async function holdAfterReplayStop(runId: string, stop: Record<string, unknown>): Promise<void> {
	// A Pi with the hold_at_end replay says so on replay.stop and never dropped torque.
	if (stop.held === true) return;
	await connectDB();
	const run = (await RobotArmRun.findOne({ runId }).select('events triggeredBy').lean()) as any;
	const start = run?.events?.find((e: any) => e?.type === 'replay.start');
	const source = String(start?.payload?.source_path ?? '');
	if (recordingStem(source.split(/[\\/]/).pop() ?? '') !== PREVIEW_RECORDING) return;
	const user: User = run.triggeredBy?._id ? { _id: run.triggeredBy._id, username: run.triggeredBy.username } : { _id: 'robot-arm', username: 'robot-arm' };

	const deadline = Date.now() + HOLD_IDLE_WAIT_MS;
	for (;;) {
		try {
			if (!(await robotArm.getActive()).active) break;
		} catch {
			// Pi unreachable for a moment; keep trying until the deadline.
		}
		// Still this session winding down, or the next play already started: either way, hands off.
		if (Date.now() >= deadline) return;
		await sleep(HOLD_IDLE_POLL_MS);
	}
	const now = await readArm();
	if (now.torqueOn !== false) return;
	const t = await torqueBackOn();
	await audit(user, 'robot_arm.animate.torque_after_replay_stop', 'robot_arm_runs', runId, { ok: t.ok, error: t.error, positions: now.positions });
}

/**
 * Droop correction was removed on 2026-11-06 (Alejandro: the animation must
 * match what was set in Live posing exactly). Trims learned before then are
 * inert — nothing reads them — and are dropped from the records the first
 * time the pose library is listed after a deploy, so the old numbers can
 * never come back. Idempotent; audited once when it finds any.
 */
let droopPurged = false;
async function purgeDroopTrims(): Promise<void> {
	if (droopPurged) return;
	droopPurged = true;
	// A one-time many-record clean-up, done by the cloud long ago; the floor never sends it (no permission writes many).
	if (onFloor()) return;
	try {
		const r = await RobotArmPose.updateMany(
			{ $or: [{ trim: { $exists: true } }, { trimMeasuredAt: { $exists: true } }, { trimMeasuredBy: { $exists: true } }] },
			{ $unset: { trim: 1, trimMeasuredAt: 1, trimMeasuredBy: 1 } },
			{ strict: false }
		);
		if (r.modifiedCount) await audit({ _id: 'system', username: 'system' }, 'robot_arm.animate.pose_droop_purged', 'robot_arm_poses', 'all', { count: r.modifiedCount });
	} catch (err) {
		droopPurged = false;
		console.warn('robot-arm: droop trim purge failed, will retry on the next listing:', (err as Error).message);
	}
}

// ── move sets ────────────────────────────────────────────────────────────

export interface MoveSetSummary {
	_id: string;
	name: string;
	notes: string | null;
	keyframes: Keyframe[];
	rateHz: number;
	archived: boolean;
	/** When the 30-day trash deletes it for good (null: live, or archived before the trash). */
	deletesAt: string | null;
	updatedAt: string | null;
	lastPlay: { at: string; by: { username?: string } | null; durationS: number | null } | null;
}

function moveSetSummary(d: any): MoveSetSummary {
	return {
		_id: String(d._id),
		name: d.name,
		notes: d.notes ?? null,
		// A fire step whose target is none of A, B or the conveyor (a stale record: it
		// crashed the withdraw / fail play on 2026-11-05 and the editor could not show
		// it) is DROPPED here (Alejandro: "just remove those fire steps"): the play
		// skips it and the next save of the move set writes it out for good.
		keyframes: (d.keyframes ?? []).flatMap((k: any, i: number): Keyframe[] => {
			if (k.fire) {
				if (!isFireTarget(k.fire.solenoid)) {
					console.warn(`robot-arm move set "${d.name}" (${d._id}): step ${i + 1} fires unknown target ${JSON.stringify(k.fire.solenoid ?? null)} — dropped`);
					return [];
				}
				return [{ poseId: '', holdS: Number(k.holdS ?? 0), durationS: 0, easing: 'linear', fire: { solenoid: k.fire.solenoid, pulseMs: Number(k.fire.pulseMs), ...(k.fire.scan === true && canScanAfter(k.fire.solenoid) ? { scan: true, scanDelayMs: Number(k.fire.scanDelayMs ?? 0) } : {}) } }];
			}
			const out: Keyframe = { poseId: String(k.poseId), holdS: Number(k.holdS ?? 0), durationS: Number(k.durationS ?? 1), easing: isEasing(k.easing) ? k.easing : 'ease' };
			const offsets = cleanOffsets(k.offsets, MAX_OFFSET_STEPS);
			if (offsets) out.offsets = offsets;
			// Kept so the editor round-trips them (they were dropped here before 2026-10-28,
			// so a save from the editor cleared a step's verify / tolerances).
			if (k.verify === true || k.verify === false) out.verify = k.verify;
			if (k.tolerances) {
				const t = { positionMm: k.tolerances.positionMm ?? null, angleDeg: k.tolerances.angleDeg ?? null, steps: k.tolerances.steps ?? null };
				if (t.positionMm != null || t.angleDeg != null || t.steps != null) out.tolerances = t;
			}
			// Step PID (2026-11-19); a stored value that no longer cleans is dropped, never played.
			try {
				const gains = cleanStepGains(k.gains, i + 1);
				if (gains) out.gains = gains;
			} catch (err) {
				console.warn(`robot-arm move set "${d.name}" (${d._id}): ${(err as Error).message} — gains dropped`);
			}
			return [out];
		}),
		rateHz: Number(d.rateHz) || DEFAULT_RATE_HZ,
		archived: !!d.archivedAt,
		deletesAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null,
		updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
		lastPlay: d.lastPlay?.at ? { at: new Date(d.lastPlay.at).toISOString(), by: d.lastPlay.by ?? null, durationS: d.lastPlay.durationS ?? null } : null
	};
}

/** The move sets of `set` (left out: every move set, as before Sets). */
export async function listMoveSets(set?: SetArg): Promise<MoveSetSummary[]> {
	await connectDB();
	const scope = await teachScope(set);
	const [rows, archived] = await Promise.all([RobotArmMoveSet.find({ ...scope.filter }).sort({ archivedAt: 1, updatedAt: -1 }).lean(), listArchived('move_set', { ...scope.archiveFilter })]);
	return [...(rows as any[]), ...archivedRows(archived, { keyframes: [] }, rows as any[])].map(moveSetSummary);
}

/** With a Set, null for another Set's move set. */
export async function getMoveSet(id: string, set?: SetArg): Promise<MoveSetSummary | null> {
	await connectDB();
	const scope = await teachScope(set);
	const d = await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).lean();
	return d ? moveSetSummary(d) : null;
}

export async function createMoveSet(user: User, input: { name: unknown; notes?: unknown }, set?: SetArg): Promise<MoveSetSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const name = cleanName(input.name, 'move set');
	const _id = generateId();
	await insertTeach('MoveSet', { _id, ...scope.stamp, name, notes: cleanNotes(input.notes), keyframes: [], rateHz: DEFAULT_RATE_HZ, createdBy: opRef(user), updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.move_set_create', 'robot_arm_move_sets', _id, { name });
	return moveSetSummary(await RobotArmMoveSet.findById(_id).lean());
}

/**
 * Duplicate (Teach library, 2026-11-06): a new move set with the same steps,
 * notes and rate under the first free "<name> Copy". The steps point at the
 * same poses (no pose is copied); the play history is not copied.
 */
export async function duplicateMoveSet(user: User, id: string, set?: SetArg): Promise<MoveSetSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const src = (await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!src) throw new AnimateError('Move set not found.', 404);
	if (src.archivedAt) throw new AnimateError('That move set is deleted — restore it first.');
	const { keyframes, rateHz } = moveSetSummary(src);
	const name = await freeCopyName(RobotArmMoveSet, String(src.name), scope);
	const _id = generateId();
	await insertTeach('MoveSet', { _id, ...copyStamp(scope, src), name, notes: src.notes ?? null, keyframes, rateHz, createdBy: opRef(user), updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.move_set_duplicate', 'robot_arm_move_sets', _id, { name, from: { _id: id, name: src.name }, keyframes: keyframes.length });
	return moveSetSummary(await RobotArmMoveSet.findById(_id).lean());
}

export async function updateMoveSet(user: User, id: string, input: { name: unknown; notes?: unknown; keyframes: unknown }, set?: SetArg): Promise<MoveSetSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!before) throw new AnimateError('Move set not found.', 404);
	const name = cleanName(input.name, 'move set');
	let keyframes: Keyframe[];
	try {
		keyframes = cleanKeyframes(input.keyframes);
	} catch (e) {
		throw new AnimateError((e as Error).message);
	}
	const poseIds = [...new Set(keyframes.filter((k) => !k.fire).map((k) => k.poseId))];
	// Only this Set's poses: another arm's encoder steps would put this arm somewhere else.
	const found = await RobotArmPose.find({ _id: { $in: poseIds }, ...scope.filter }).select('_id').lean();
	if (found.length !== poseIds.length) throw new AnimateError('A keyframe refers to a pose that no longer exists — reload the page.');
	await updateTeach('MoveSet', id, { name, notes: cleanNotes(input.notes), keyframes, updatedBy: opRef(user) });
	const fires = keyframes.filter((k) => k.fire).map((k) => ({ solenoid: k.fire!.solenoid, pulseMs: k.fire!.pulseMs, waitS: k.holdS }));
	// Step PID (2026-11-19): which steps carry their own gains, before and after.
	const gainsOf = (kfs: any[]) => (kfs ?? []).flatMap((k: any, i: number) => (k?.gains?.length ? [{ step: i + 1, poseId: String(k.poseId ?? ''), gains: k.gains.map((g: any) => ({ servo: g.servo, ...(g.p != null ? { p: g.p } : {}), ...(g.d != null ? { d: g.d } : {}), ...(g.i != null ? { i: g.i } : {}) })) }] : []));
	const stepGains = gainsOf(keyframes);
	const stepGainsBefore = gainsOf(before.keyframes);
	await audit(user, 'robot_arm.animate.move_set_update', 'robot_arm_move_sets', id, {
		name,
		keyframes: keyframes.length,
		...(fires.length ? { fires } : {}),
		...(stepGains.length || stepGainsBefore.length ? { stepGains } : {}),
		before: { name: before.name, keyframes: before.keyframes?.length ?? 0, ...(stepGainsBefore.length ? { stepGains: stepGainsBefore } : {}) }
	});
	return moveSetSummary(await RobotArmMoveSet.findById(id).lean());
}

/** Archive = to the R2 trash, refused while a sequence or a Run animation uses it; restore = back from R2. */
export async function setMoveSetArchived(user: User, id: string, archived: boolean, set?: SetArg): Promise<void> {
	await connectDB();
	const scope = await teachScope(set);
	if (!archived && !(await listArchived('move_set', { itemId: id, ...scope.archiveFilter }, 1)).length) {
		// Archived before the R2 trash (archivedAt in Mongo): restore in place.
		const legacy = (await RobotArmMoveSet.findOne({ _id: id, ...scope.filter, archivedAt: { $ne: null } }).select('name').lean()) as any;
		if (!legacy) throw new AnimateError('Move set not found.', 404);
		// On the floor: settings.restoreMoveSet (Floor Write API wave 3); off the floor as before.
		if (onFloor()) await floorWrite('settings.restoreMoveSet', { target: { id }, data: {} });
		else await RobotArmMoveSet.updateOne({ _id: id }, { $set: { archivedAt: null } });
		await audit(user, 'robot_arm.animate.move_set_restore', 'robot_arm_move_sets', id, { name: legacy.name, legacy: true });
		return;
	}
	const live = archived ? ((await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).select('name setId').lean()) as any) : null;
	const name = archived ? live?.name : (await listArchived('move_set', { itemId: id, ...scope.archiveFilter }, 1))[0]?.name;
	if (name == null) throw new AnimateError('Move set not found.', 404);
	await viaArchive<unknown>(() => (archived ? archiveToR2(user, 'move_set', id, { name, meta: setMeta(live) }) : restoreFromR2(user, 'move_set', id)));
	await audit(user, archived ? 'robot_arm.animate.move_set_archive' : 'robot_arm.animate.move_set_restore', 'robot_arm_move_sets', id, { name });
}

export interface MoveSetArchiveResult {
	name: string;
	/** Poses archived (or restored) along with the move set. */
	poses: number;
	/** Poses left live because something else still uses them. */
	kept: { name: string; usedBy: string[] }[];
}

/**
 * Archive a move set and, with `withPoses`, each of its poses no other move
 * set uses; a pose still in use is kept and named in `kept`. Restore brings
 * the move set back and, with `withPoses`, its poses still in the trash.
 */
export async function setMoveSetArchivedWithPoses(user: User, id: string, archived: boolean, withPoses: boolean, set?: SetArg): Promise<MoveSetArchiveResult> {
	await connectDB();
	const scope = await teachScope(set);
	const before = archived ? ((await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).select('name keyframes').lean()) as any) : null;
	await setMoveSetArchived(user, id, archived, set);
	const ms = archived ? before : ((await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).select('name keyframes').lean()) as any);
	const out: MoveSetArchiveResult = { name: ms?.name ?? id, poses: 0, kept: [] };
	if (!withPoses || !ms) return out;
	const poseIds = [...new Set(((ms.keyframes ?? []) as any[]).filter((k) => !k.fire && k.poseId).map((k) => String(k.poseId)))];
	if (!archived) {
		out.poses = (await setPosesArchived(user, poseIds, false, set)).done.length;
		return out;
	}
	const live = (await RobotArmPose.find({ _id: { $in: poseIds }, ...scope.filter, archivedAt: null }).select('name').lean()) as any[];
	for (const p of live) {
		const usedBy = await whoUses('pose', String(p._id));
		if (usedBy.length) {
			out.kept.push({ name: p.name, usedBy });
			continue;
		}
		try {
			await setPoseArchived(user, String(p._id), true, set);
			out.poses++;
		} catch (err) {
			if (!(err instanceof AnimateError)) throw err;
			out.kept.push({ name: p.name, usedBy: [err.message] });
		}
	}
	return out;
}

/**
 * Keyframes with the positions the ARM is sent to: pose + the keyframe's
 * timeline offsets, exactly (no droop trim since 2026-11-06). Everything
 * that resolves here goes to the Pi (play, save to Pi). Archived poses still
 * resolve.
 */
export function resolveKeyframes(keyframes: Keyframe[], poses: Map<string, PoseSummary>): ResolvedKeyframe[] {
	// A fire step's positions are where the arm holds while it fires (the pose
	// before it; [] when it comes first — buildPath works that out from the arm).
	let here: number[] = [];
	return keyframes.map((k, i): ResolvedKeyframe => {
		if (k.fire) return { ...k, name: `Fire ${solenoidLabel(k.fire.solenoid)}`, positions: here };
		const r = resolvePoseKeyframe(k, i, poses);
		here = r.positions;
		return r;
	});
}

function resolvePoseKeyframe(k: Keyframe, i: number, poses: Map<string, PoseSummary>): ResolvedKeyframe {
	const p = poses.get(k.poseId);
	if (!p) throw new AnimateError(`Keyframe ${i + 1} refers to a pose that no longer exists.`);
	return { ...k, name: p.name, positions: keyframePositions(p.positions, k.offsets) };
}

async function posesById(ids: string[], scope: TeachScope): Promise<Map<string, PoseSummary>> {
	const rows = await RobotArmPose.find({ _id: { $in: [...new Set(ids)] }, ...scope.filter }).select('-lastPlay').lean();
	return new Map((rows as any[]).map((d) => [String(d._id), poseSummary(d)]));
}

export async function resolveMoveSet(id: string, set?: SetArg): Promise<{ summary: MoveSetSummary; keyframes: ResolvedKeyframe[] }> {
	const summary = await getMoveSet(id, set);
	if (!summary) throw new AnimateError('Move set not found.', 404);
	const poses = await posesById(summary.keyframes.filter((k) => !k.fire).map((k) => k.poseId), await teachScope(set));
	return { summary, keyframes: resolveKeyframes(summary.keyframes, poses) };
}

// ── sequences ────────────────────────────────────────────────────────────

export interface SequenceItemRecord {
	moveSetId: string;
	joinDurationS: number | null;
	joinEasing: Easing;
}

export interface SequenceSummary {
	_id: string;
	name: string;
	notes: string | null;
	items: SequenceItemRecord[];
	archived: boolean;
	/** When the 30-day trash deletes it for good (null: live, or archived before the trash). */
	deletesAt: string | null;
	updatedAt: string | null;
	lastPlay: { at: string; by: { username?: string } | null; durationS: number | null } | null;
	savedAs: { name: string; at: string; by: { username?: string } | null; frames: number; durationS: number }[];
}

function sequenceSummary(d: any): SequenceSummary {
	return {
		_id: String(d._id),
		name: d.name,
		notes: d.notes ?? null,
		items: (d.items ?? []).map((it: any): SequenceItemRecord => ({
			moveSetId: String(it.moveSetId),
			joinDurationS: Number.isFinite(it.joinDurationS) ? Number(it.joinDurationS) : null,
			joinEasing: isEasing(it.joinEasing) ? it.joinEasing : 'ease'
		})),
		archived: !!d.archivedAt,
		deletesAt: d.expiresAt ? new Date(d.expiresAt).toISOString() : null,
		updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
		lastPlay: d.lastPlay?.at ? { at: new Date(d.lastPlay.at).toISOString(), by: d.lastPlay.by ?? null, durationS: d.lastPlay.durationS ?? null } : null,
		savedAs: (d.savedAs ?? []).map((s: any) => ({ name: s.name, at: new Date(s.at).toISOString(), by: s.by ?? null, frames: s.frames, durationS: s.durationS }))
	};
}

/** The sequences of `set` (left out: every sequence, as before Sets). */
export async function listSequences(set?: SetArg): Promise<SequenceSummary[]> {
	await connectDB();
	const scope = await teachScope(set);
	const [rows, archived] = await Promise.all([RobotArmSequence.find({ ...scope.filter }).sort({ archivedAt: 1, updatedAt: -1 }).lean(), listArchived('sequence', { ...scope.archiveFilter })]);
	return [...(rows as any[]), ...archivedRows(archived, { items: [] }, rows as any[])].map(sequenceSummary);
}

/** With a Set, null for another Set's sequence. */
export async function getSequence(id: string, set?: SetArg): Promise<SequenceSummary | null> {
	await connectDB();
	const scope = await teachScope(set);
	const d = await RobotArmSequence.findOne({ _id: id, ...scope.filter }).lean();
	return d ? sequenceSummary(d) : null;
}

export async function createSequence(user: User, input: { name: unknown; notes?: unknown }, set?: SetArg): Promise<SequenceSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const name = cleanName(input.name, 'sequence');
	const _id = generateId();
	await insertTeach('Sequence', { _id, ...scope.stamp, name, notes: cleanNotes(input.notes), items: [], createdBy: opRef(user), updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.sequence_create', 'robot_arm_sequences', _id, { name });
	return sequenceSummary(await RobotArmSequence.findById(_id).lean());
}

/**
 * Duplicate (Teach library, 2026-11-06): a new sequence with the same move sets
 * and joins under the first free "<name> Copy". The move sets are shared, not
 * copied; the play history and Save To Pi records are not copied.
 */
export async function duplicateSequence(user: User, id: string, set?: SetArg): Promise<SequenceSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const src = (await RobotArmSequence.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!src) throw new AnimateError('Sequence not found.', 404);
	if (src.archivedAt) throw new AnimateError('That sequence is deleted — restore it first.');
	const { items } = sequenceSummary(src);
	const name = await freeCopyName(RobotArmSequence, String(src.name), scope);
	const _id = generateId();
	await insertTeach('Sequence', { _id, ...copyStamp(scope, src), name, notes: src.notes ?? null, items, createdBy: opRef(user), updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.sequence_duplicate', 'robot_arm_sequences', _id, { name, from: { _id: id, name: src.name }, items: items.length });
	return sequenceSummary(await RobotArmSequence.findById(_id).lean());
}

function cleanItems(input: unknown): SequenceItemRecord[] {
	if (!Array.isArray(input)) throw new AnimateError('items must be a list');
	if (input.length > 100) throw new AnimateError('at most 100 move sets in a sequence');
	return input.map((it: any, i) => {
		const moveSetId = String(it?.moveSetId ?? '').trim();
		if (!moveSetId) throw new AnimateError(`item ${i + 1}: no move set`);
		const raw = it?.joinDurationS;
		let joinDurationS: number | null = null;
		if (raw != null && raw !== '') {
			const n = Number(raw);
			if (!Number.isFinite(n) || n < MIN_TRANSITION_S || n > MAX_TRANSITION_S) throw new AnimateError(`item ${i + 1}: join must be ${MIN_TRANSITION_S}–${MAX_TRANSITION_S} s or automatic`);
			joinDurationS = Math.round(n * 10) / 10;
		}
		return { moveSetId, joinDurationS, joinEasing: isEasing(it?.joinEasing) ? it.joinEasing : 'ease' };
	});
}

export async function updateSequence(user: User, id: string, input: { name: unknown; notes?: unknown; items: unknown }, set?: SetArg): Promise<SequenceSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmSequence.findOne({ _id: id, ...scope.filter }).lean()) as any;
	if (!before) throw new AnimateError('Sequence not found.', 404);
	const name = cleanName(input.name, 'sequence');
	const items = cleanItems(input.items);
	const ids = [...new Set(items.map((i) => i.moveSetId))];
	const found = await RobotArmMoveSet.find({ _id: { $in: ids }, ...scope.filter }).select('_id').lean();
	if (found.length !== ids.length) throw new AnimateError('An item refers to a move set that no longer exists — reload the page.');
	await updateTeach('Sequence', id, { name, notes: cleanNotes(input.notes), items, updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.sequence_update', 'robot_arm_sequences', id, { name, items: items.length, before: { name: before.name, items: before.items?.length ?? 0 } });
	return sequenceSummary(await RobotArmSequence.findById(id).lean());
}

/** Rename from the Teach library (2026-12-04): the name only; steps, items and notes stay. */
export async function renameMoveSet(user: User, id: string, rawName: unknown, set?: SetArg): Promise<MoveSetSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmMoveSet.findOne({ _id: id, ...scope.filter }).select('name').lean()) as any;
	if (!before) throw new AnimateError('Move set not found.', 404);
	const name = cleanName(rawName, 'move set');
	await updateTeach('MoveSet', id, { name, updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.move_set_rename', 'robot_arm_move_sets', id, { before: before.name, after: name });
	return moveSetSummary(await RobotArmMoveSet.findById(id).lean());
}

export async function renameSequence(user: User, id: string, rawName: unknown, set?: SetArg): Promise<SequenceSummary> {
	await connectDB();
	const scope = await teachScope(set);
	const before = (await RobotArmSequence.findOne({ _id: id, ...scope.filter }).select('name').lean()) as any;
	if (!before) throw new AnimateError('Sequence not found.', 404);
	const name = cleanName(rawName, 'sequence');
	await updateTeach('Sequence', id, { name, updatedBy: opRef(user) });
	await audit(user, 'robot_arm.animate.sequence_rename', 'robot_arm_sequences', id, { before: before.name, after: name });
	return sequenceSummary(await RobotArmSequence.findById(id).lean());
}

/** Archive = to the R2 trash, refused while a Run animation uses it; restore = back from R2. */
export async function setSequenceArchived(user: User, id: string, archived: boolean, set?: SetArg): Promise<void> {
	await connectDB();
	const scope = await teachScope(set);
	if (!archived && !(await listArchived('sequence', { itemId: id, ...scope.archiveFilter }, 1)).length) {
		// Archived before the R2 trash (archivedAt in Mongo): restore in place.
		const legacy = (await RobotArmSequence.findOne({ _id: id, ...scope.filter, archivedAt: { $ne: null } }).select('name').lean()) as any;
		if (!legacy) throw new AnimateError('Sequence not found.', 404);
		// On the floor: settings.restoreSequence (Floor Write API wave 3); off the floor as before.
		if (onFloor()) await floorWrite('settings.restoreSequence', { target: { id }, data: {} });
		else await RobotArmSequence.updateOne({ _id: id }, { $set: { archivedAt: null } });
		await audit(user, 'robot_arm.animate.sequence_restore', 'robot_arm_sequences', id, { name: legacy.name, legacy: true });
		return;
	}
	const live = archived ? ((await RobotArmSequence.findOne({ _id: id, ...scope.filter }).select('name setId').lean()) as any) : null;
	const name = archived ? live?.name : (await listArchived('sequence', { itemId: id, ...scope.archiveFilter }, 1))[0]?.name;
	if (name == null) throw new AnimateError('Sequence not found.', 404);
	await viaArchive<unknown>(() => (archived ? archiveToR2(user, 'sequence', id, { name, meta: setMeta(live) }) : restoreFromR2(user, 'sequence', id)));
	await audit(user, archived ? 'robot_arm.animate.sequence_archive' : 'robot_arm.animate.sequence_restore', 'robot_arm_sequences', id, { name });
}

/** The sequence as one keyframe list (joins included). */
export async function resolveSequence(id: string, set?: SetArg): Promise<{ summary: SequenceSummary; keyframes: ResolvedKeyframe[]; items: SequenceItem[] }> {
	const summary = await getSequence(id, set);
	if (!summary) throw new AnimateError('Sequence not found.', 404);
	const scope = await teachScope(set);
	const sets = (await RobotArmMoveSet.find({ _id: { $in: summary.items.map((i) => i.moveSetId) }, ...scope.filter }).lean()) as any[];
	const byId = new Map(sets.map((d) => [String(d._id), moveSetSummary(d)]));
	const poses = await posesById(sets.flatMap((d) => (d.keyframes ?? []).map((k: any) => String(k.poseId ?? '')).filter(Boolean)), scope);
	const items: SequenceItem[] = summary.items.map((it, i) => {
		const ms = byId.get(it.moveSetId);
		if (!ms) throw new AnimateError(`Item ${i + 1} refers to a move set that no longer exists.`);
		return { name: ms.name, keyframes: resolveKeyframes(ms.keyframes, poses), join: { durationS: it.joinDurationS, easing: it.joinEasing } };
	});
	return { summary, keyframes: flattenSequence(items), items };
}

// ── playback ─────────────────────────────────────────────────────────────

export interface PlayResult {
	runId: string;
	/** Whole path including the lead-in, seconds. */
	durationS: number;
	leadInS: number;
	frames: number;
	warnings: string[];
}

function render(keyframes: ResolvedKeyframe[], from: number[] | null, rateHz: number): RenderedPath {
	try {
		return buildPath(keyframes, { rateHz, leadIn: from ? { from } : null });
	} catch (e) {
		throw new AnimateError((e as Error).message);
	}
}

export type PlayKind = 'move_set' | 'sequence' | 'pose';
const PLAY_MODEL = { move_set: RobotArmMoveSet, sequence: RobotArmSequence, pose: RobotArmPose } as Record<PlayKind, typeof RobotArmMoveSet>;
const PLAY_TABLE: Record<PlayKind, string> = { move_set: 'robot_arm_move_sets', sequence: 'robot_arm_sequences', pose: 'robot_arm_poses' };

/** A Play's hold on the arm-motion lease while it uploads its path and starts the Pi's run. */
const PLAY_START_LEASE_MS = 30_000;

/**
 * Render `keyframes` from where the arm is, write the path to the Pi and
 * start the replay. Play, Go to pose and (ARM-09) each chunk of a verified
 * run come through here. `lastPlay: false` leaves the source record's
 * lastPlay alone (a verified run keeps its own record and never settles).
 */
export async function writeAndPlay(
	user: User,
	o: {
		title: string;
		keyframes: ResolvedKeyframe[];
		rateHz: number;
		kind: PlayKind;
		id: string;
		lastPlay?: boolean;
		auditAction?: string;
		auditExtra?: Record<string, unknown>;
		/** The Robot Arm Set whose arm plays it and whose lease it takes (left out: the default Set). */
		set?: SetArg;
	}
): Promise<PlayResult> {
	if (!o.keyframes.length) throw new AnimateError('Nothing to play — add poses first.');
	const arm = armClientFor(o.set);
	const firesOnly = fireOnlySchedule(o.keyframes);
	// A fires-only play never reads the servos, so it checks for a session itself. Every other play
	// skips that call (2026-11-05): readArm below is refused (409) while a session owns the arm.
	if (firesOnly) {
		await requireIdle(o.set);
		return playFiresOnly(user, o, firesOnly, arm);
	}
	// Held from the first read until the Pi's run has started (from then the Pi's own busy check keeps
	// Return Home off), so a Play cannot start under Return Home, nor Return Home under it.
	const owner = `play:${generateId()}`;
	await holdArmMotion(user, owner, `Playing "${o.title}"`, PLAY_START_LEASE_MS, o.set);
	try {
		const fireSteps = o.keyframes.filter((k) => k.fire);
		const coilSteps = fireSteps.filter((k) => k.fire!.solenoid !== 'conveyor');
		const gpio = coilSteps.length ? await requireReplayFire(arm) : null;
		if (fireSteps.length > coilSteps.length) await requireConveyorFire(arm);
		const gainSteps = o.keyframes.filter((k) => !k.fire && k.gains?.length);
		if (gainSteps.length) await requireReplayGains(arm);
		const now = await readArm(o.set);
		if (now.torqueOn === false) throw new AnimateError('Torque is off — press Torque on first.', 409);
		const warnings: string[] = requireCool(now);
		if (gpio?.simulated) warnings.push('The Pi has no GPIO right now (simulated): the fire steps are timed but nothing is driven.');
		const path = render(o.keyframes, now.positions, o.rateHz);
		// No speed check (2026-11-06): the servo limits its own speed and still lands where it should.
		const stats = pathStats(path);
		const leadInS = path.markers[0]?.kind === 'lead-in' ? (path.markers[1]?.t ?? 0) : 0;
		const out = composeAnimationJsonl(path, { jointNames: DEFAULT_JOINT_NAMES, title: o.title, extras: { animate_kind: o.kind, animate_id: o.id, operator: user.username } });
		const meta: RecordingSidecar & Record<string, unknown> = {
			schema_version: 1,
			frame_count: out.frames,
			operator: user.username,
			started_at_iso: new Date().toISOString(),
			rate_hz: o.rateHz,
			animated: o.title
		};
		// Write the scratch recording (one replacing upload; see robot-arm-preview.ts) and
		// replay it by the path the Pi lists, exactly as the Control tab does: the live Pi's replay does not
		// find a restored recording by bare name (seen 2026-10-21: "400: recording not found: animate-preview").
		let source: string;
		try {
			source = await writePreviewRecording(arm, PREVIEW_RECORDING, out.jsonl, meta);
		} catch (err) {
			if (err instanceof PreviewWriteError) throw new AnimateError(err.message, /session is active/i.test(err.message) ? 409 : 502);
			throw err;
		}
		const replay = (src: string) =>
			// The path starts where the arm is, so preflight (±50 steps of frame 0) passes by construction.
			// The JSONL rides along so the Movement Log row keeps every frame.
			withPlayRecording({ title: o.title, jsonl: out.jsonl }, () =>
				arm.startReplay({ source: src, loops: 1, triggered_by: opRef(user), enforce_preflight: true, preflight_tolerance_steps: 50 })
			);
		let runId: string;
		try {
			runId = (await replay(source)).run_id;
		} catch (err) {
			if (err instanceof AnimateError) throw err;
			const msg = (err as Error).message ?? String(err);
			throw new AnimateError(msg.includes('409') ? `The Pi refused to start: ${msg}` : `Replay did not start: ${msg}`, 502);
		}
		// Where the play leaves the arm (for the record; afterPlay only puts torque back
		// on): the last pose — fire steps after it do not move the arm.
		const last = [...o.keyframes].reverse().find((k) => !k.fire);
		const end = last ? { poseId: last.poseId, target: last.positions } : { poseId: '', target: [] as number[] };
		if (o.lastPlay !== false) {
			const lastPlay = { at: new Date(), by: opRef(user), runId, durationS: path.durationS, end, settledAt: null };
			if (floorWritesOn()) playedOnFloor(o.kind, o.id, lastPlay);
			else await PLAY_MODEL[o.kind].updateOne({ _id: o.id }, { $set: { lastPlay } });
		}
		await audit(user, o.auditAction ?? (o.kind === 'pose' ? 'robot_arm.animate.go_to_pose' : `robot_arm.animate.play_${o.kind}`), PLAY_TABLE[o.kind], o.id, {
			...(o.auditExtra ?? {}),
			runId,
			durationS: path.durationS,
			leadInS,
			frames: out.frames,
			from: now.positions,
			temps: now.temps,
			maxStepsPerS: stats.maxStepsPerS,
			...(gainSteps.length ? { stepGains: gainSteps.map((k) => ({ step: k.name, gains: k.gains, label: stepGainsLabel(k.gains) })) } : {}),
			...(out.fires ? { fires: fireFrames(path).map((f) => ({ t: f.t, solenoid: f.solenoid, pin: f.pin, ms: f.ms })), gpioSimulated: !!gpio?.simulated } : {})
		});
		return { runId, durationS: path.durationS, leadInS, frames: out.frames, warnings };
	} finally {
		await releaseArmMotion(owner, 0, o.set);
	}
}

/**
 * lastPlay on the floor (Floor Write API, motion.lastPlayed): the stamp goes up in the
 * background, and this process remembers which record each play belongs to, so the
 * settle claim (afterPlay) is answered here, once, without waiting for the cloud.
 */
const floorPlays = new Map<string, { kind: PlayKind; id: string; settled: boolean; at: number }>();
const FLOOR_PLAYS_KEEP_MS = 6 * 3600_000;

function playedOnFloor(kind: PlayKind, id: string, p: { at: Date; runId: string; durationS: number; end: { poseId: string; target: number[] } }): void {
	const now = Date.now();
	for (const [k, v] of floorPlays) if (now - v.at > FLOOR_PLAYS_KEEP_MS) floorPlays.delete(k);
	floorPlays.set(p.runId, { kind, id, settled: false, at: now });
	floorRecordLater('motion.lastPlayed', { target: { id }, data: { kind, played: { at: p.at.toISOString(), runId: p.runId, durationS: p.durationS, end: { poseId: p.end.poseId ?? '', target: p.end.target ?? [] } } } });
}

/** True when this call claims the settle of `runId` (the first one does). */
async function settleOnFloor(runId: string): Promise<boolean> {
	let play = floorPlays.get(runId);
	if (!play) {
		// Played before this process started: find its record (a read), then claim it.
		for (const kind of ['move_set', 'sequence', 'pose'] as PlayKind[]) {
			const doc = (await PLAY_MODEL[kind].findOne({ 'lastPlay.runId': runId }).select('_id lastPlay.settledAt').lean()) as { _id: string; lastPlay?: { settledAt?: unknown } } | null;
			if (!doc) continue;
			if (doc.lastPlay?.settledAt) return false;
			play = { kind, id: String(doc._id), settled: false, at: Date.now() };
			floorPlays.set(runId, play);
			break;
		}
	}
	if (!play || play.settled) return false;
	play.settled = true;
	floorRecordLater('motion.lastPlayed', { target: { id: play.id }, data: { kind: play.kind, settled: { runId, at: new Date().toISOString() } } });
	return true;
}

/** Fires-only runs from playFiresOnly carry this run-id prefix (the Pi's fires.py makes them). */
export const FIRES_RUN_PREFIX = 'fires-';

/**
 * Only fire steps, no pose: play the schedule on the Pi's /fires route, which
 * drives the pins without the servo bus, so it works with the arm's power off
 * (2026-11-04: a fires-only move set did nothing with the arm unplugged). The
 * page follows it like any play — playbackActive and stopPlayback know the
 * `fires-` run ids, and afterPlay has nothing to settle.
 */
async function playFiresOnly(
	user: User,
	o: { title: string; kind: PlayKind; id: string; auditAction?: string; auditExtra?: Record<string, unknown> },
	s: NonNullable<ReturnType<typeof fireOnlySchedule>>,
	arm: ArmClient
): Promise<PlayResult> {
	let started;
	try {
		started = await arm.firesPlay({ fires: s.fires, title: o.title });
	} catch (err) {
		const msg = (err as Error).message ?? String(err);
		if (/robot-arm 404/.test(msg)) throw new AnimateError('The arm Pi cannot play fire steps without the arm yet. Install fires.py on the Pi and restart robot-arm.', 409);
		if (/robot-arm 409/.test(msg)) throw new AnimateError('Fire steps are already playing on the Pi. Stop them first.', 409);
		throw new AnimateError(`The fire steps did not start: ${msg}`, 502);
	}
	await audit(user, o.auditAction ?? `robot_arm.animate.play_${o.kind}`, PLAY_TABLE[o.kind], o.id, {
		...(o.auditExtra ?? {}),
		runId: started.run_id,
		durationS: s.durationS,
		firesOnly: true,
		fires: s.fires
	});
	return { runId: started.run_id, durationS: s.durationS, leadInS: 0, frames: 0, warnings: [] };
}

/**
 * A path with fire steps plays only on a Pi whose replay fires them: an older
 * replay would ignore the `fire` frames and play the arm without a single
 * trapdoor opening, which is worse than refusing. replay_fire comes from
 * GET /gpio/status (services/robot-arm gpio.py, set by replay_settle.install).
 */
async function requireReplayFire(arm: ArmClient): Promise<{ simulated: boolean }> {
	let s: { replay_fire?: boolean; simulated?: boolean };
	try {
		s = await arm.gpioStatus();
	} catch (err) {
		const msg = (err as Error).message ?? String(err);
		if (/robot-arm 404/.test(msg)) throw new AnimateError('This move set fires solenoids, but the arm Pi has no GPIO routes. Install the solenoid module on the Pi first.', 409);
		throw new AnimateError(`Could not check the Pi's solenoids before playing: ${msg}`, 502);
	}
	if (!s.replay_fire) throw new AnimateError("This move set fires solenoids, but the arm Pi's replay cannot fire them yet. Update replay_settle.py and gpio.py on the Pi and restart robot-arm.", 409);
	return { simulated: !!s.simulated };
}

/**
 * A path with conveyor steps plays only on a Pi whose replay drives the belt
 * (conveyor.py's replay_fire); otherwise the belt would silently stay still.
 */
async function requireConveyorFire(arm: ArmClient): Promise<void> {
	let s: { replay_fire?: boolean };
	try {
		s = await arm.conveyorStatus();
	} catch (err) {
		const msg = (err as Error).message ?? String(err);
		if (/robot-arm 404/.test(msg)) throw new AnimateError('This move set runs the conveyor belt, but the arm Pi has no conveyor routes. Install conveyor.py on the Pi first.', 409);
		throw new AnimateError(`Could not check the conveyor belt before playing: ${msg}`, 502);
	}
	if (!s.replay_fire) throw new AnimateError("This move set runs the conveyor belt, but the arm Pi's replay cannot drive it yet. Update conveyor.py and replay_settle.py on the Pi and restart robot-arm.", 409);
}

/**
 * A path with step gains plays only on a Pi whose replay sets them (gpio.py's
 * replay_gains, set by replay_settle.install, 2026-11-19): an older replay
 * ignores the `gains` frames and the step would play on the normal gains.
 */
async function requireReplayGains(arm: ArmClient): Promise<void> {
	let s: { replay_gains?: boolean };
	try {
		s = await arm.gpioStatus();
	} catch (err) {
		const msg = (err as Error).message ?? String(err);
		if (/robot-arm 404/.test(msg)) throw new AnimateError('This move set has step PID, but the arm Pi has no GPIO routes to report it. Update gpio.py and replay_settle.py on the Pi.', 409);
		throw new AnimateError(`Could not check the Pi's replay before playing: ${msg}`, 502);
	}
	if (!s.replay_gains) throw new AnimateError("This move set has step PID, but the arm Pi's replay cannot set it yet. Update replay_settle.py and gpio.py on the Pi and restart robot-arm.", 409);
}

/** Solenoid status for the Animate pages (null when the Pi or its GPIO routes are not there). */
export async function solenoidStatus(set?: SetArg): Promise<SolenoidStatus | null> {
	try {
		const s = await armClientFor(set).gpioStatus();
		const pins: SolenoidStatus['pins'] = {};
		for (const [k, v] of Object.entries(s.pins ?? {})) pins[k] = { state: v.state, last: v.last ?? null, lastOn: v.last_on ?? null };
		// The Pi's pin changes into the Movement Log while the card is open (2026-11-24); a Pi without them costs nothing.
		// The Set's own Pi, cursor and rows (left out: the default Set).
		const sync = s.events ? await syncGpioEvents({ timeoutMs: 3000, ...(set !== undefined ? { set } : {}) }) : null;
		return { pins, simulated: !!s.simulated, busy: !!s.busy, replayFire: !!s.replay_fire, readAt: new Date().toISOString(), warnings: sync?.warnings ?? [] };
	} catch {
		return null;
	}
}

/**
 * Test fire one solenoid from the Animate pages (the editor's Test fire, the
 * Solenoids card). Same Pi route and audit table as the Control tab's buttons.
 * Allowed while the arm plays, like the Control tab: the Pi's lock still
 * refuses a pulse while another is on, so both trapdoors never open at once.
 */
export async function testFire(user: User, solenoid: FireTarget, pulseMs: number, set?: SetArg): Promise<{ simulated: boolean; elapsedMs: number }> {
	const max = maxPulseMs(solenoid);
	if (!Number.isFinite(pulseMs) || pulseMs < MIN_PULSE_MS || pulseMs > max) throw new AnimateError(`The pulse must be ${MIN_PULSE_MS}–${max} ms.`);
	const pin = solenoidPin(solenoid);
	if (solenoid === 'conveyor') {
		// The belt's pulse runs in the background on the Pi (conveyor.py), so this answers at once.
		let st;
		try {
			st = await armClientFor(set).conveyorPulse({ ms: Math.round(pulseMs), delay_ms: 0 });
		} catch (err) {
			const msg = (err as Error).message ?? String(err);
			if (/robot-arm 409/.test(msg)) throw new AnimateError('The conveyor belt is already running — wait for it to finish.', 409);
			if (/robot-arm 404/.test(msg)) throw new AnimateError('The arm Pi has no conveyor routes yet.', 409);
			throw new AnimateError(`Conveyor pulse failed: ${msg}`, 502);
		}
		await connectDB();
		await auditRow({
			tableName: 'robot_arm_gpio',
			recordId: (await setKeysFor(set)).deviceEventId,
			action: 'robot_arm.conveyor.pulse',
			newData: { pin, ms: Math.round(pulseMs), delay_ms: 0, simulated: st.simulated, from: 'animate', userId: user._id },
			changedBy: user.username
		});
		return { simulated: !!st.simulated, elapsedMs: 0 };
	}
	let r;
	try {
		r = await armClientFor(set).pulseGpio({ pin, ms: Math.round(pulseMs) });
	} catch (err) {
		const msg = (err as Error).message ?? String(err);
		if (/robot-arm 409/.test(msg)) throw new AnimateError('A solenoid is already firing on the Pi — wait for it to finish.', 409);
		if (/robot-arm 404/.test(msg)) throw new AnimateError('The arm Pi has no GPIO routes yet.', 409);
		throw new AnimateError(`Fire failed: ${msg}`, 502);
	}
	await connectDB();
	await auditRow({
		tableName: 'robot_arm_gpio',
		recordId: (await setKeysFor(set)).deviceEventId,
		action: 'robot_arm.gpio.pulse',
		newData: { pin, solenoid, ms: Math.round(pulseMs), simulated: r.simulated, from: 'animate', userId: user._id },
		changedBy: user.username
	});
	return { simulated: !!r.simulated, elapsedMs: r.elapsed_ms ?? Math.round(pulseMs) };
}

/** Play a move set from wherever the arm is now. The arm MOVES. */
export async function playMoveSet(user: User, id: string, set?: SetArg): Promise<PlayResult> {
	const { summary, keyframes } = await resolveMoveSet(id, set);
	return writeAndPlay(user, { title: summary.name, keyframes, rateHz: summary.rateHz, kind: 'move_set', id, set });
}

/** Play a whole sequence from wherever the arm is now. The arm MOVES. */
export async function playSequence(user: User, id: string, set?: SetArg): Promise<PlayResult> {
	const { summary, keyframes } = await resolveSequence(id, set);
	return writeAndPlay(user, { title: summary.name, keyframes, rateHz: DEFAULT_RATE_HZ, kind: 'sequence', id, set });
}

export interface StopResult {
	stoppedRunId: string | null;
	torqueOn: boolean;
	error: string | null;
	/** A fires-only run (no arm) was stopped; torque was not touched. */
	firesOnly?: boolean;
}

/**
 * Stop whatever is playing and leave the arm holding where it is (torque on, one retry).
 * `arm` is the Set's client (left out: the default Set).
 */
export function stopPlayback(user: User, arm: ArmClient = robotArm): Promise<StopResult> {
	return withStop(() => stopPlaybackNow(user, arm));
}

async function stopPlaybackNow(user: User, arm: ArmClient): Promise<StopResult> {
	await connectDB();
	// Fires-only runs (no arm): stop those first; with no arm session as well, there is no torque to restore.
	let firesRunId: string | null = null;
	try {
		firesRunId = (await arm.firesStop()).stopped_run_id ?? null;
	} catch {
		/* an older Pi without /fires: nothing of that kind can be playing */
	}
	if (firesRunId) {
		let armActive = true;
		try {
			armActive = !!(await arm.getActive()).active;
		} catch {
			armActive = false;
		}
		if (!armActive) {
			await audit(user, 'robot_arm.animate.stop', 'robot_arm_runs', firesRunId, { firesOnly: true });
			return { stoppedRunId: firesRunId, torqueOn: true, error: null, firesOnly: true };
		}
	}
	let stoppedRunId: string | null = null;
	try {
		stoppedRunId = (await arm.stop()).stopped_run_id ?? null;
	} catch (err) {
		throw new AnimateError(`Stop failed: ${(err as Error).message}`, 502);
	}
	let torqueOn = false;
	let error: string | null = null;
	for (let i = 0; i < 2 && !torqueOn; i++) {
		if (i) await new Promise((r) => setTimeout(r, 600));
		try {
			await arm.setTorque(true);
			torqueOn = true;
		} catch (e) {
			error = (e as Error).message;
		}
	}
	await audit(user, 'robot_arm.animate.stop', 'robot_arm_runs', stoppedRunId ?? 'none', { torqueOn, error });
	return { stoppedRunId, torqueOn, error: torqueOn ? null : error };
}

/**
 * Is a session using the arm? With `runId`, the Pi's own `replay.stop` webhook
 * for that run (already in robot_arm_runs) answers first — no Pi round trip,
 * so a Pi slow to answer cannot stall the end of a play (2026-10-30: one
 * end-of-play poll hung for a minute on the arm wax-fill line).
 */
export async function playbackActive(runId?: string | null, arm: ArmClient = robotArm): Promise<{ runId: string; kind: string } | null> {
	if (runId?.startsWith(FIRES_RUN_PREFIX)) {
		const active = (await arm.firesStatus()).active;
		return active === runId ? { runId, kind: 'fires' } : null;
	}
	if (runId) {
		await connectDB();
		const run = (await RobotArmRun.findOne({ runId }).select('events').lean()) as any;
		if (Array.isArray(run?.events) && run.events.some((e: any) => e?.type === 'replay.stop')) return null;
	}
	const a = (await arm.getActive()).active;
	return a ? { runId: a.run_id, kind: a.kind } : null;
}

// ── save to Pi ───────────────────────────────────────────────────────────

/**
 * Write a move set or sequence to the Pi as a named recording (no lead-in:
 * it starts at the first pose, so Control's replay preflight asks the arm
 * to be there first). Usable from the Control tab and in tasks.
 */
export async function saveToPi(user: User, kind: 'move_set' | 'sequence', id: string, rawName: unknown, set?: SetArg): Promise<{ name: string; frames: number; durationS: number }> {
	const name = cleanAnimationName(String(rawName ?? ''));
	if (!name) throw new AnimateError('Name: letters, numbers, spaces, - _ . only (max 100).');
	const r = kind === 'move_set' ? await resolveMoveSet(id, set) : await resolveSequence(id, set);
	if (!r.keyframes.length) throw new AnimateError('Nothing to save — add poses first.');
	const rateHz = kind === 'move_set' ? (r.summary as MoveSetSummary).rateHz : DEFAULT_RATE_HZ;
	const path = render(r.keyframes, null, rateHz);
	const out = composeAnimationJsonl(path, { jointNames: DEFAULT_JOINT_NAMES, title: r.summary.name, extras: { animate_kind: kind, animate_id: id, operator: user.username } });
	const now = new Date();
	const meta: RecordingSidecar & Record<string, unknown> = { schema_version: 1, frame_count: out.frames, operator: user.username, started_at_iso: now.toISOString(), rate_hz: rateHz, animated: r.summary.name };
	try {
		await armClientFor(set).restoreRecording({ name, jsonl: out.jsonl, meta });
	} catch (err) {
		const msg = (err as Error).message ?? '';
		if (msg.includes('robot-arm 409')) throw new AnimateError(`"${name}" already exists on the Pi. Pick another name.`, 409);
		throw new AnimateError(`The Pi did not take the recording: ${msg}`, 502);
	}
	const entry = { name: `${name}.jsonl`, at: now, by: opRef(user), frames: out.frames, durationS: out.durationS };
	if (kind === 'sequence') await updateTeach('Sequence', id, {}, { savedAs: entry });
	await audit(user, `robot_arm.animate.save_to_pi`, kind === 'move_set' ? 'robot_arm_move_sets' : 'robot_arm_sequences', id, { ...entry, kind });
	return { name: entry.name, frames: out.frames, durationS: out.durationS };
}

/** For the editors: the automatic join length between two poses. */
export { autoDurationS };
