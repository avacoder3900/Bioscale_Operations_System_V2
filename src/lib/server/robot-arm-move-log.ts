/**
 * Robot arm Movement Log — the writes and reads (2026-11-06).
 *
 * robotArmFetch calls recordArmMove() after every POST to the Pi; the ones
 * describeArmMove() calls a movement become a robot_arm_moves row, whether
 * the Pi took them or not. Who sent it comes from withArmActor(), which
 * hooks.server.ts wraps every request in, so no route has to pass the user
 * down. Never throws: a move that happened must not fail because its log
 * row did not.
 *
 * A play's row keeps its frames (2026-11-06): a BIMS-built play hands its
 * JSONL over with withPlayRecording(); a play of a Pi recording by name has
 * it read back from the Pi once the play has started (robot-arm-client).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { connectDB } from './db/connection';
import { RobotArmMove } from './db/models';
import {
	describeArmMove,
	FIRE_KINDS,
	frameStats,
	moveLine,
	playFramesFromJsonl,
	readingLine,
	type ArmMoveEntry,
	type ArmMoveKind,
	type FrameServoStats,
	type PlayFrames,
	type ServoReading
} from '$lib/robot-arm/move-log';
import { ot2ActionOf } from '$lib/robot-arm/ot2-move-log';
import type { ArrivalReport, PoseSaveReport, ServoRegisterState, ServoTrace } from '$lib/robot-arm/arrival';
import { generateId } from './db/utils';
import { setStamp, type RobotArmSetLike } from './robot-arm-set';
import { andFilter, setMoveFilter } from './robot-arm-set-logs';
import { buildMoveQuery, legacyMoveSelection, type MoveSelection } from '$lib/robot-arm/move-types';
import { floorEnabled } from './floor/config';

interface ArmActor {
	user: { _id: string; username: string } | null;
	from: string | null;
	/**
	 * The request's session id (SHA-256 hex of the cookie token, locals.session._id), for the
	 * floor's Floor Write API calls (floor/motion-writes.ts). Never the token itself.
	 */
	sessionId?: string | null;
	/** The recording a Play inside withPlayRecording() is starting. */
	play?: { title: string; jsonl: string } | null;
}

const actorStore = new AsyncLocalStorage<ArmActor>();

/** Run a request with its user and path on hand for the Movement Log. */
export function withArmActor<T>(actor: ArmActor, fn: () => T): T {
	return actorStore.run(actor, fn);
}

/** Start a Play with the JSONL it plays on hand, so its Movement Log row keeps every frame. */
export function withPlayRecording<T>(play: { title: string; jsonl: string }, fn: () => T): T {
	const cur = actorStore.getStore();
	return actorStore.run({ user: cur?.user ?? null, from: cur?.from ?? null, sessionId: cur?.sessionId ?? null, play }, fn);
}

/** The user and page of the request being handled, when there is one. */
export const currentArmActor = (): ArmActor | null => actorStore.getStore() ?? null;

/**
 * One Movement Log row. On the floor with a logged-in user behind it, it goes up
 * through the Floor Write API (logs.appendMove, queued offline); otherwise it is
 * written as always. Returns the row's id.
 */
export async function writeArmMoveRow(doc: Record<string, unknown>): Promise<{ _id: string }> {
	if (floorEnabled()) {
		const _id = typeof doc._id === 'string' && doc._id ? doc._id : generateId();
		const sent = await (await import('./floor/log-writer')).floorAppendMoves([{ ...doc, _id }]);
		if (sent !== null) return { _id };
	}
	const row = (await RobotArmMove.create(doc)) as { _id: unknown };
	return { _id: String(row._id) };
}

/**
 * The floor's half of an AuditLog row of a robot control action (Stop, torque,
 * conveyor and solenoid fires): on the floor with a logged-in user behind it, the
 * row goes up as logs.appendAudit (queued offline) and this answers true; the
 * caller then writes nothing. False (off the floor, or no session): the caller
 * writes AuditLog as always.
 */
export async function floorArmAudit(doc: { tableName: string; recordId: string; action: string; oldData?: unknown; newData?: Record<string, unknown> }): Promise<boolean> {
	if (!floorEnabled()) return false;
	return !!(await (await import('./floor/log-writer')).floorAudit(doc));
}

export interface ArmMoveRow {
	_id: string;
	/** 'ot2' for an Opentrons command, 'gpio' for an arm Pi pin change; missing or 'arm' for the arm. */
	device?: 'arm' | 'ot2' | 'link' | 'gpio' | 'video';
	at: string;
	endAt?: string | null;
	/** An arm kind, or an OT-2 commandType for an Opentrons row. */
	kind: ArmMoveKind | string;
	servo: number | null;
	goal: number | null;
	delta: number | null;
	goals: Record<string, number> | null;
	what: string | null;
	line: string;
	ok: boolean;
	error: string | null;
	/** OT-2: the run was cancelled under the command (2026-11-20). */
	cancelled?: boolean;
	durationMs: number | null;
	from: string | null;
	movedBy: { _id?: string; username?: string } | null;
	robot?: { _id?: string; name?: string } | null;
	runId?: string | null;
	seq?: number | null;
	params?: Record<string, unknown> | null;
	cart?: number | null;
	readings?: ServoReading[] | null;
	moveId?: string | null;
	/** Play rows: how many frames, and per servo its travel and turns (the frames themselves load on demand). */
	frameCount?: number | null;
	frameStats?: Record<string, FrameServoStats> | null;
	/** Arrival rows (2026-11-10): target vs where the play left each servo. */
	arrival?: ArrivalReport | null;
	/** Arrival rows: the servos' own registers, when the Pi has GET /servos/state. */
	servoState?: ServoRegisterState[] | null;
	/** Pose Saved rows: what changed and where the arm was. */
	poseSave?: PoseSaveReport | null;
	poseId?: string | null;
	settledMs?: number | null;
	/** Wax-fill loop rows and GPIO rows fired while a loop drove the arm. */
	loopId?: string | null;
	/** GPIO rows (2026-11-24): pin, state, source, pulse ms, held ms, the Pi's note and event id. */
	detail?: Record<string, unknown> | null;
}

export async function recordArmMove(
	method: string,
	path: string,
	body: unknown,
	response: unknown,
	error: unknown,
	startedAt: number,
	id: string = generateId(),
	/** A play's frames when they did not come through withPlayRecording (a Pi recording read back). */
	given: PlayFrames | null = null,
	/** The Robot Arm Set whose Pi was called; missing or null stamps the default Set. */
	setId: string | null = null
): Promise<ArmMoveEntry | null> {
	const e = describeArmMove(method, path, body, response);
	// Unit tests drive mocked Pi calls; they must never write to the shared DB.
	if (!e || process.env.VITEST) return e;
	const actor = actorStore.getStore();
	const play = e.kind === 'play' ? (actor?.play ?? null) : null;
	if (play) e.what = play.title;
	const frames = e.kind === 'play' ? (play ? playFramesFromJsonl(play.jsonl) : given) : null;
	try {
		await connectDB();
		const stamp = setId ? { setId } : await setStamp();
		await writeArmMoveRow({
			_id: id,
			...stamp,
			at: new Date(startedAt),
			...e,
			line: frames ? `${moveLine(e)}  ${frames.t.length} Frames` : moveLine(e),
			...(frames ? { frames, frameCount: frames.t.length, frameStats: frameStats(frames) } : {}),
			// The Pi's run id (2026-11-10), so the play's Arrival row can find it.
			...(e.kind === 'play' && typeof (response as { run_id?: unknown } | null)?.run_id === 'string' ? { runId: (response as { run_id: string }).run_id } : {}),
			ok: !error,
			error: error ? (error instanceof Error ? error.message : String(error)).slice(0, 300) : null,
			durationMs: Date.now() - startedAt,
			from: actor?.from ?? null,
			movedBy: actor?.user ? { _id: actor.user._id, username: actor.user.username } : null
		});
	} catch (err) {
		console.warn('[arm-move-log] write failed:', err instanceof Error ? err.message : err);
	}
	return e;
}

/** One servo reading row around move `moveId`: the read's result, or why it failed. */
export async function recordArmReading(o: {
	phase: 'before' | 'after';
	moveId: string;
	at: number;
	durationMs: number;
	readings: ServoReading[] | null;
	error: string | null;
	servo: number | null;
	goal?: number | null;
	settledMs?: number | null;
	note?: string | null;
	/** The Robot Arm Set whose Pi was read; missing or null stamps the default Set. */
	setId?: string | null;
}): Promise<void> {
	if (process.env.VITEST) return;
	const actor = actorStore.getStore();
	const title = o.phase === 'before' ? 'Before' : 'After';
	try {
		await connectDB();
		await writeArmMoveRow({
			...(o.setId ? { setId: o.setId } : await setStamp()),
			device: 'arm',
			at: new Date(o.at),
			kind: o.phase === 'before' ? 'reading_before' : 'reading_after',
			servo: o.servo,
			line: o.readings
				? readingLine(o.phase, o.readings, { servo: o.servo, goal: o.goal, settledMs: o.settledMs, note: o.note })
				: `${title}${o.servo != null ? `  Servo ${o.servo}` : ''}  Not Read`,
			ok: !!o.readings,
			error: o.error ? o.error.slice(0, 300) : null,
			durationMs: o.durationMs,
			from: actor?.from ?? null,
			movedBy: actor?.user ? { _id: actor.user._id, username: actor.user.username } : null,
			readings: o.readings ? (o.servo != null ? o.readings.filter((r) => r.id === o.servo) : o.readings) : null,
			moveId: o.moveId
		});
	} catch (err) {
		console.warn('[arm-move-log] reading write failed:', err instanceof Error ? err.message : err);
	}
}

/**
 * An OT-2 home or rail-lights request sent outside a run (2026-11-06), from
 * the server (proxy.ts robotPost: BIMS routes and the relay) or reported by
 * the browser's direct line (direct-calls). Anything else is ignored.
 */
export async function recordOt2Action(o: {
	robot: { _id?: unknown; name?: unknown };
	method: string;
	path: string;
	body: unknown;
	ok: boolean;
	error: string | null;
	at: number;
	durationMs: number;
	from?: string | null;
	user?: { _id?: string; username?: string } | null;
}): Promise<void> {
	const a = ot2ActionOf(o.method, o.path, o.body);
	if (!a || process.env.VITEST) return;
	const actor = actorStore.getStore();
	const user = actor?.user ?? o.user ?? null;
	try {
		await connectDB();
		await writeArmMoveRow({
			...(await setStamp(o.robot._id ? String(o.robot._id) : null)),
			device: 'ot2',
			at: new Date(o.at),
			endAt: new Date(o.at + o.durationMs),
			durationMs: o.durationMs,
			kind: a.kind,
			servo: null,
			goal: null,
			delta: null,
			goals: null,
			what: null,
			line: a.line,
			ok: o.ok,
			error: o.error ? o.error.slice(0, 300) : null,
			from: o.from ?? actor?.from ?? null,
			movedBy: user?.username ? { _id: user._id, username: user.username } : null,
			robot: { _id: String(o.robot._id ?? ''), name: String(o.robot.name ?? '') },
			...(a.runId ? { runId: a.runId, detail: { actionType: a.actionType } } : {})
		});
	} catch (err) {
		console.warn('[ot2-move-log] action write failed:', err instanceof Error ? err.message : err);
	}
}

export interface ArmMoveFilter {
	sinceMinutes?: number | null;
	/** Devices, type groups and servos picked (2026-12-10, $lib/robot-arm/move-types); wins over the single ones below. */
	selection?: MoveSelection | null;
	servo?: number | null;
	device?: 'arm' | 'ot2' | 'link' | 'gpio' | 'video' | null;
	/** A Movement Log type group id ("ot2:liquid"); picks its device too. */
	group?: string | null;
	/** One exact kind ("aspirate"); wins over the group. */
	kind?: string | null;
	/** One Robot Arm Set's rows (robot-arm-set-logs); left out or null = every row. */
	set?: RobotArmSetLike | null;
}

function moveQuery(o: ArmMoveFilter): Record<string, unknown> {
	const sel = o.selection ?? legacyMoveSelection({ device: o.device, group: o.group, servo: o.servo });
	// Conveyor Belt and Trapdoor Solenoid rows drive no servo, so a servo filter leaves them out.
	return andFilter(buildMoveQuery(sel, { sinceMinutes: o.sinceMinutes, kind: o.kind, fireKinds: FIRE_KINDS }), setMoveFilter(o.set));
}

/**
 * Newest first; `sinceMinutes` and `servo` narrow it. A servo also matches
 * whole-arm rows: the ones that set it (hold, Cartesian jog) and the ones
 * that drive every servo (play, leader arm, task, torque, Stop). `device`
 * picks the arm or the OT-2 (Opentrons rows, 2026-11-06); `group` and `kind`
 * a type ($lib/robot-arm/move-types). `limit` null = every row.
 */
export async function listArmMoves(o: ArmMoveFilter & { limit?: number | null } = {}): Promise<ArmMoveRow[]> {
	await connectDB();
	let find = RobotArmMove.find(moveQuery(o)).sort({ at: -1 });
	if (o.limit !== null) find = find.limit(Math.min(Math.max(o.limit ?? 500, 1), 5000));
	const rows = await find
		.select('device at endAt kind servo goal delta goals what line ok error cancelled durationMs from movedBy robot runId loopId seq params cart readings moveId frameCount frameStats arrival servoState poseSave poseId settledMs detail')
		.lean();
	return JSON.parse(JSON.stringify(rows));
}

/** One play's frames, for the log's Show Frames. Null when the row has none. */
export async function getArmMoveFrames(id: string): Promise<PlayFrames | null> {
	await connectDB();
	const row = (await RobotArmMove.findById(id).select('frames').lean()) as { frames?: PlayFrames } | null;
	return row?.frames ?? null;
}

/** One Arrival row's fast trace, for the log's Show Trace (2026-11-11). Null when the row has none. */
export async function getArmMoveTrace(id: string): Promise<ServoTrace | null> {
	await connectDB();
	const row = (await RobotArmMove.findById(id).select('trace').lean()) as { trace?: ServoTrace } | null;
	return row?.trace ?? null;
}

/** One Arrival row's in-play samples and the play's goals, for Show In Play (2026-11-11). */
export async function getArmMoveInPlay(id: string): Promise<{ inPlay: unknown; goals: (number | null)[][] | null } | null> {
	await connectDB();
	const row = (await RobotArmMove.findById(id).select('inPlay moveId').lean()) as { inPlay?: unknown; moveId?: string } | null;
	if (!row?.inPlay) return null;
	const play = row.moveId ? ((await RobotArmMove.findById(row.moveId).select('frames.goals').lean()) as { frames?: { goals?: (number | null)[][] } } | null) : null;
	return { inPlay: row.inPlay, goals: play?.frames?.goals ?? null };
}

/** How many rows match, for "Showing 100 of 4210". */
export async function countArmMoves(o: ArmMoveFilter = {}): Promise<number> {
	await connectDB();
	return RobotArmMove.countDocuments(moveQuery(o));
}

/** Every kind in the log per device, for the type filter; of one Robot Arm Set when `set` is given. */
export async function listMoveKinds(set?: RobotArmSetLike | null): Promise<{ device: 'arm' | 'ot2' | 'link' | 'gpio' | 'video'; kind: string; count: number }[]> {
	await connectDB();
	const match = setMoveFilter(set);
	const rows: { _id: { device: string; kind: string }; count: number }[] = await RobotArmMove.aggregate([
		...(Object.keys(match).length ? [{ $match: match }] : []),
		{ $group: { _id: { device: { $cond: [{ $in: ['$device', ['ot2', 'link', 'gpio', 'video']] }, '$device', 'arm'] }, kind: '$kind' }, count: { $sum: 1 } } }
	]);
	return rows.map((r) => ({ device: r._id.device as 'arm' | 'ot2' | 'link' | 'gpio' | 'video', kind: r._id.kind, count: r.count }));
}
