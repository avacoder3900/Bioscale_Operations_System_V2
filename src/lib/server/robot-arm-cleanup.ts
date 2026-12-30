/**
 * Recording clean-up (Clean-up tab) — server side.
 *
 * The flow, all operator-driven:
 *   1. Split: copy a Pi recording into a draft and group its moves into steps
 *      (recording-steps.ts). This is the only automatic part.
 *   2. Edit: the operator deletes, adds, retargets and retimes moves in the
 *      browser and saves the draft here. Optionally reads the follower's
 *      position into a target, or sends the follower to a step's pose to
 *      check it on the real arm.
 *   3. Save to Pi: the draft becomes a NEW recording on the Pi (via the
 *      recording-restore route), replayable from Maintenance › Control. The source
 *      recording is never modified. With smoothing on (recording-smooth.ts,
 *      the clean-up's `smoothing` settings), the file is the smoothed path of
 *      the recording or of the steps; otherwise the steps as straight lines.
 *      Re-saving under a name this clean-up saved before can replace that file.
 *   3b. Send to Animate: the draft becomes poses + a move set on the Teach
 *      tab (robot_arm_poses / robot_arm_move_sets), where the Animate engine
 *      eases between the poses and the operator can keep adjusting. The
 *      poses are goal poses (the recording's commanded goals), the same as
 *      poses set with Teach's sliders. The draft is not changed either.
 *
 * Per Robot Arm Set (ROBOT-ARM-SETS-DESIGN Step 6): a draft carries the Set of the Pi
 * its source recording is on, and the list shows the Set's drafts (Set 1 also
 * those from before Sets). Every call takes the Set (left out = the default
 * Set): a draft is opened, edited, saved and archived only from its own Set,
 * its arm buttons and Save To Pi go to that Set's Pi, and Send To Animate
 * makes poses and a move set in that Set's Teach library (2026-12-11).
 */
import { connectDB, AuditLog, generateId } from '$lib/server/db';
import { RobotArmMoveSet, RobotArmPose, RobotArmRecordingCleanup } from '$lib/server/db/models';
import { armClientFor, type RecordingSidecar, type ServoState } from '$lib/server/robot-arm-client';
import { setDataFilterFor, setDataStampFor, type SetArg } from '$lib/server/robot-arm-set-data';
import { teachScope } from '$lib/server/robot-arm-teach-scope';
import { parseRecording, recordingToSteps, DEFAULT_PAUSE_S } from '$lib/robot-arm/recording-steps';
import {
	ANIMATE_NAME_MAX,
	SERVO_IDS,
	cleanRecordingName,
	composeRecording,
	draftFromSteps,
	draftToAnimation,
	joints,
	uniqueName,
	validateDraft,
	type AnimationDraft,
	type CleanDraft
} from '$lib/robot-arm/recording-cleanup';
import { DEFAULT_RATE_HZ, cleanKeyframes, type Keyframe } from '$lib/robot-arm/animation';
import { archiveToR2, ArchiveError } from '$lib/server/robot-arm-archive';
import { floorAudit, floorWrite, onFloor } from '$lib/server/floor/api-write';
import { createRecord, updateRecord } from '$lib/server/floor/record-writes';
import { seriesFromFrames, type OverlayOptions } from '$lib/robot-arm/recording-overlay';
import {
	SMOOTHING_OFF,
	composeSmoothedRecording,
	smoothSeries,
	validateSmoothOptions,
	type SmoothOptions
} from '$lib/robot-arm/recording-smooth';

interface User {
	_id: string;
	username: string;
}

/** Positions the operator sees in the timeline; longer recordings are thinned for display only. */
const MAX_TRACE_POINTS = 6000;
/** The Pi caps one jog at 300 steps (manual_control.MAX_JOG_STEPS). */
const JOG_CHUNK = 300;
/** Move-to-pose refuses bigger per-servo moves; use Jog or replay for those. */
export const MAX_MOVE_STEPS = 1500;
/** Each jog is one round trip to the Pi; this keeps a move inside Vercel's 30 s. */
const MAX_JOGS = 20;
/** A servo within this many steps of its target is left alone. */
const MOVE_DEADBAND = 2;

export class CleanupError extends Error {
	constructor(
		message: string,
		readonly status = 400
	) {
		super(message);
	}
}

async function audit(user: User, action: string, recordId: string, details: Record<string, unknown>) {
	await auditRow(user, 'robot_arm_recording_cleanups', action, recordId, details);
}

async function auditRow(user: User, tableName: string, action: string, recordId: string, details: Record<string, unknown>) {
	if (onFloor()) return floorAudit({ tableName, recordId, action, details: { ...details, userId: user._id } });
	await AuditLog.create({
		_id: generateId(),
		tableName,
		recordId,
		action,
		newData: { ...details, userId: user._id },
		changedBy: user.username
	});
}

function opRef(user: User) {
	return { _id: user._id, username: user.username };
}

export function cleanSplit(thresholdSteps: unknown, pauseS: unknown) {
	const th = Number(thresholdSteps);
	const ps = Number(pauseS);
	if (!Number.isFinite(th) || th < 0 || th > 500) throw new CleanupError('Threshold must be 0–500 steps.');
	if (!Number.isFinite(ps) || ps < 0.05 || ps > 5) throw new CleanupError('Pause must be 0.05–5 s.');
	return { thresholdSteps: Math.round(th), pauseS: ps };
}

function framesFromRaw(rawT: number[], rawGoal: number[][]) {
	return rawT.map((t, i) => ({
		t,
		positions: Object.fromEntries(SERVO_IDS.map((sid, j) => [String(sid), rawGoal[i][j]]))
	}));
}

/** A Pi recording read and parsed, every frame with all six servos (the last known value fills a gap). */
export interface SourceRecording {
	name: string;
	header: Record<string, unknown> | null;
	rateHz: number;
	jointNames: string[];
	rawT: number[];
	rawGoal: number[][];
}

/** Read a recording off the Pi. Throws a CleanupError the operator can read. */
export async function readSourceRecording(name: string, set?: SetArg): Promise<SourceRecording> {
	if (!name) throw new CleanupError('Pick a recording.');
	let exported;
	try {
		exported = await armClientFor(set).exportRecording(name);
	} catch (err) {
		throw new CleanupError(`Could not read "${name}" from the Pi: ${(err as Error).message}`, 502);
	}
	let parsed;
	try {
		parsed = parseRecording(exported.jsonl);
	} catch (err) {
		throw new CleanupError(`"${name}" is not a readable recording: ${(err as Error).message}`);
	}
	const series = seriesFromFrames(parsed.frames);
	if (series.t.length < 2) throw new CleanupError(`"${name}" has no frames with all six servos.`);
	return {
		name,
		header: parsed.header?.raw ?? null,
		rateHz: parsed.header?.rateHz ?? 30,
		jointNames: joints(parsed.header),
		rawT: series.t,
		rawGoal: series.goal
	};
}

/** Where a clean-up's frames came from when they are an overlay (robot-arm-overlay.ts), not a recording as such. */
export interface CleanupOverlayInfo extends OverlayOptions {
	/** The pilot's (teleop) recording the positions were taken from; the clean-up's sourceName is the animated one. */
	preciseName: string;
	/** Mean joint distance after alignment, steps. */
	fit: number;
}

/** Split a Pi recording into a new draft. Returns the draft id. */
export async function createCleanup(
	user: User,
	o: { sourceName: string; thresholdSteps: unknown; pauseS?: unknown; smooth?: boolean; set?: SetArg }
): Promise<string> {
	const split = cleanSplit(o.thresholdSteps, o.pauseS ?? DEFAULT_PAUSE_S);
	const source = await readSourceRecording(o.sourceName, o.set);
	return insertCleanup(user, { source, split, smoothing: o.smooth ? validateSmoothOptions({}) : SMOOTHING_OFF, set: o.set });
}

/**
 * A new draft from frames already in hand: the split (the only automatic
 * part) and the row. `overlay` says the frames are an overlay of two
 * recordings rather than `source` as recorded.
 */
export async function insertCleanup(
	user: User,
	o: {
		source: SourceRecording;
		split: { thresholdSteps: number; pauseS: number };
		overlay?: CleanupOverlayInfo;
		title?: string;
		/** Smoothing to start with; without it Save to Pi writes the steps as straight lines. */
		smoothing?: SmoothOptions;
		/** The Set whose Pi holds the source; left out = the default Set. */
		set?: SetArg;
	}
): Promise<string> {
	const { source, split } = o;
	const result = recordingToSteps(framesFromRaw(source.rawT, source.rawGoal), split);
	const draft = draftFromSteps(result);

	const pi = await armClientFor(o.set).listRecordings().catch(() => null);
	const meta = pi?.recordings.find((r) => r.name === source.name) ?? null;

	await connectDB();
	const id = generateId();
	// On the floor: records.createCleanup (Floor Write API, 2026-12-11). A long recording can pass its 64 KB body limit.
	await createRecord('records.createCleanup', RobotArmRecordingCleanup, {
		_id: id,
		...(await setDataStampFor(o.set)),
		title: (o.title ?? source.name).replace(/\.jsonl$/i, ''),
		sourceName: source.name,
		sourceModified: meta?.modified ?? null,
		sourceSizeBytes: meta?.size_bytes ?? null,
		sourceHeader: source.header,
		rateHz: source.rateHz,
		jointNames: source.jointNames,
		rawT: source.rawT,
		rawGoal: source.rawGoal,
		...split,
		start: draft.start,
		steps: draft.steps,
		overlay: o.overlay ?? null,
		smoothing: o.smoothing ?? SMOOTHING_OFF,
		createdBy: opRef(user),
		updatedBy: opRef(user)
	});
	await audit(user, 'robot_arm.cleanup.create', id, {
		sourceName: source.name,
		...split,
		steps: draft.steps.length,
		frames: source.rawT.length,
		...(o.overlay ? { overlay: o.overlay } : {}),
		smoothing: o.smoothing ?? SMOOTHING_OFF
	});
	return id;
}

export interface CleanupListRow {
	_id: string;
	title: string;
	sourceName: string;
	stepCount: number;
	savedAs: { name: string; at: string }[];
	updatedAt: string;
	updatedBy: User | null;
}

export async function listCleanups(set?: SetArg): Promise<CleanupListRow[]> {
	await connectDB();
	const inSet = await setDataFilterFor(set);
	const rows = (await RobotArmRecordingCleanup.aggregate([
		{ $match: { status: 'draft', ...inSet } },
		{ $sort: { updatedAt: -1 } },
		{ $limit: 100 },
		{
			$project: {
				title: 1,
				sourceName: 1,
				savedAs: 1,
				updatedAt: 1,
				updatedBy: 1,
				stepCount: { $size: '$steps' }
			}
		}
	])) as CleanupListRow[];
	return JSON.parse(JSON.stringify(rows));
}

export interface CleanupDoc extends CleanDraft {
	_id: string;
	title: string;
	sourceName: string;
	sourceModified: string | null;
	rateHz: number;
	jointNames: string[];
	thresholdSteps: number;
	pauseS: number;
	savedAs: { name: string; at: string; by?: User; frames?: number; durationS?: number; smoothing?: SmoothOptions | null; replaced?: boolean }[];
	/**
	 * Move sets made from this draft (Send to Animate), newest last. `deleted`
	 * = no longer on the Teach tab (Delete moves it to the 30-day trash and out
	 * of Mongo), so the page shows the name without a link.
	 */
	moveSets: { moveSetId: string; name: string; at: string; by?: User; poses?: number; keyframes?: number; deleted: boolean }[];
	/** Set when the frames are an overlay: the pilot's positions on the animated sourceName (robot-arm-overlay.ts). */
	overlay: CleanupOverlayInfo | null;
	/** Smoothing settings (off for clean-ups made before smoothing existed). */
	smoothing: SmoothOptions;
	updatedAt: string;
	updatedBy: User | null;
	/** Display trace: times and goals per frame (thinned past MAX_TRACE_POINTS). */
	trace: { t: number[]; goal: number[][]; frames: number; durationS: number };
	followerMin: number[] | null;
	followerMax: number[] | null;
}

export async function getCleanup(id: string, set?: SetArg): Promise<CleanupDoc | null> {
	await connectDB();
	const doc = (await RobotArmRecordingCleanup.findOne({ _id: id, status: 'draft', ...(await setDataFilterFor(set)) }).lean()) as Record<string, any> | null;
	if (!doc) return null;
	const madeSets: { moveSetId: string }[] = doc.moveSets ?? [];
	const stillInTeach = new Set<string>(
		madeSets.length
			? ((await RobotArmMoveSet.find({ _id: { $in: madeSets.map((m) => m.moveSetId) } }).select('_id').lean()) as { _id: string }[]).map((m) => String(m._id))
			: []
	);
	const rawT: number[] = doc.rawT ?? [];
	const rawGoal: number[][] = doc.rawGoal ?? [];
	const every = Math.max(1, Math.ceil(rawT.length / MAX_TRACE_POINTS));
	const t: number[] = [];
	const goal: number[][] = [];
	for (let i = 0; i < rawT.length; i += every) {
		t.push(rawT[i]);
		goal.push(rawGoal[i]);
	}
	const header = (doc.sourceHeader ?? {}) as Record<string, unknown>;
	const arr = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === 'number') ? (v as number[]) : null);
	return JSON.parse(
		JSON.stringify({
			_id: doc._id,
			title: doc.title,
			sourceName: doc.sourceName,
			sourceModified: doc.sourceModified,
			rateHz: doc.rateHz,
			jointNames: doc.jointNames?.length ? doc.jointNames : joints(null),
			thresholdSteps: doc.thresholdSteps,
			pauseS: doc.pauseS,
			start: doc.start ?? {},
			steps: doc.steps ?? [],
			savedAs: doc.savedAs ?? [],
			moveSets: madeSets.map((m) => ({ ...m, deleted: !stillInTeach.has(String(m.moveSetId)) })),
			overlay: doc.overlay ?? null,
			smoothing: validateSmoothOptions(doc.smoothing ?? undefined, SMOOTHING_OFF),
			updatedAt: doc.updatedAt,
			updatedBy: doc.updatedBy ?? null,
			trace: {
				t,
				goal,
				frames: rawT.length,
				durationS: rawT.length ? rawT[rawT.length - 1] - rawT[0] : 0
			},
			followerMin: arr(header.follower_min),
			followerMax: arr(header.follower_max)
		})
	);
}

/** Save the operator's edits. `payload` is the editor's JSON ({title, start, steps}). */
export async function saveCleanup(user: User, id: string, payload: string, set?: SetArg): Promise<CleanDraft> {
	let parsed: { title?: unknown; start?: unknown; steps?: unknown; smoothing?: unknown };
	try {
		parsed = JSON.parse(payload);
	} catch {
		throw new CleanupError('The editor sent an unreadable draft. Reload the page.');
	}
	let draft: CleanDraft;
	try {
		draft = validateDraft(parsed);
	} catch (err) {
		throw new CleanupError((err as Error).message);
	}
	const title = typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 120) : undefined;
	let smoothing: SmoothOptions | undefined;
	if (parsed.smoothing !== undefined) {
		try {
			smoothing = validateSmoothOptions(parsed.smoothing, SMOOTHING_OFF);
		} catch (err) {
			throw new CleanupError((err as Error).message);
		}
	}
	await connectDB();
	const fields = {
		start: draft.start,
		steps: draft.steps,
		...(title !== undefined ? { title } : {}),
		...(smoothing ? { smoothing } : {}),
		updatedBy: opRef(user)
	};
	let res: { matchedCount: number };
	if (onFloor()) {
		// The cloud takes one record by id: check it is this Set's draft first.
		const draftThere = await RobotArmRecordingCleanup.exists({ _id: id, status: 'draft', ...(await setDataFilterFor(set)) });
		if (draftThere) await updateRecord('records.updateCleanup', RobotArmRecordingCleanup, id, { set: fields });
		res = { matchedCount: draftThere ? 1 : 0 };
	} else res = await RobotArmRecordingCleanup.updateOne({ _id: id, status: 'draft', ...(await setDataFilterFor(set)) }, { $set: fields });
	if (!res.matchedCount) throw new CleanupError('This clean-up no longer exists.', 404);
	await audit(user, 'robot_arm.cleanup.save', id, {
		steps: draft.steps.length,
		moves: draft.steps.reduce((n, s) => n + s.moves.length, 0),
		...(smoothing ? { smoothing } : {})
	});
	return draft;
}

/** Throw away the edits and split the raw recording again with new settings. */
export async function resplitCleanup(user: User, id: string, o: { thresholdSteps: unknown; pauseS: unknown }, set?: SetArg) {
	const split = cleanSplit(o.thresholdSteps, o.pauseS);
	await connectDB();
	const doc = (await RobotArmRecordingCleanup.findOne({ _id: id, status: 'draft', ...(await setDataFilterFor(set)) }).select('rawT rawGoal').lean()) as {
		rawT: number[];
		rawGoal: number[][];
	} | null;
	if (!doc) throw new CleanupError('This clean-up no longer exists.', 404);
	const draft = draftFromSteps(recordingToSteps(framesFromRaw(doc.rawT, doc.rawGoal), split));
	await updateRecord('records.updateCleanup', RobotArmRecordingCleanup, id, { set: { ...split, start: draft.start, steps: draft.steps, updatedBy: opRef(user) } });
	await audit(user, 'robot_arm.cleanup.resplit', id, { ...split, steps: draft.steps.length });
	return draft.steps.length;
}

/** Archive = move to the R2 trash for 30 days (robot-arm-archive), then gone. */
export async function archiveCleanup(user: User, id: string, set?: SetArg) {
	await connectDB();
	const doc = (await RobotArmRecordingCleanup.findOne({ _id: id, status: 'draft', ...(await setDataFilterFor(set)) }).select('title sourceName').lean()) as any;
	if (!doc) throw new CleanupError('This clean-up no longer exists.', 404);
	try {
		// A clean-up has a title, not a name; without this the trash would list it by id.
		await archiveToR2(user, 'cleanup', id, { name: String(doc.title || doc.sourceName || id) });
	} catch (err) {
		if (err instanceof ArchiveError) throw new CleanupError(err.message, err.status);
		throw err;
	}
	await audit(user, 'robot_arm.cleanup.archive', id, {});
}

async function requireIdle(set?: SetArg) {
	let active;
	try {
		active = (await armClientFor(set).getActive()).active;
	} catch (err) {
		throw new CleanupError(`Cannot reach the arm: ${(err as Error).message}`, 502);
	}
	if (active) throw new CleanupError(`A ${active.kind} session is using the arm. Stop it first.`, 409);
}

function servoMessage(err: unknown): string {
	const msg = (err as Error).message ?? String(err);
	if (/robot-arm 404/.test(msg)) {
		return 'The Pi has no GET /servos route yet (services/robot-arm/scripts/install_servos_route.py).';
	}
	return msg;
}

/** Follower positions, servo id → steps. Read-only. `set`: whose arm (left out = the default Set). */
export async function readArm(set?: SetArg): Promise<{ positions: Record<string, number>; servos: ServoState[] }> {
	await requireIdle(set);
	return readServos(set);
}

async function readServos(set?: SetArg): Promise<{ positions: Record<string, number>; servos: ServoState[] }> {
	let servos: ServoState[];
	try {
		servos = await armClientFor(set).listServos();
	} catch (err) {
		throw new CleanupError(`Could not read the follower: ${servoMessage(err)}`, 502);
	}
	if (!Array.isArray(servos) || !servos.length) throw new CleanupError('The follower reported no servos.', 502);
	const positions: Record<string, number> = {};
	for (const s of servos) if (Number.isFinite(s.position)) positions[String(s.id)] = s.position;
	return { positions, servos };
}

export interface MoveResult {
	before: Record<string, number>;
	after: Record<string, number>;
	jogs: number;
	/** Target minus where the servo ended up, servos that were moved. */
	residual: Record<string, number>;
}

/**
 * Send the follower to a pose with per-joint jogs (the Pi's only follower move
 * outside a session). Servos in id order, gripper last, each in ≤300-step
 * jogs, then one correction pass for anything still off.
 */
export async function moveArm(user: User, id: string, label: string, targets: Record<string, number>, set?: SetArg): Promise<MoveResult> {
	const want: [number, number][] = [];
	for (const [k, v] of Object.entries(targets)) {
		const sid = Number(k);
		if (!SERVO_IDS.includes(sid) || !Number.isInteger(v) || v < 0 || v > 4095) {
			throw new CleanupError(`Bad target for servo ${k}.`);
		}
		want.push([sid, v]);
	}
	if (!want.length) throw new CleanupError('Nothing to move.');
	want.sort((a, b) => a[0] - b[0]);

	const arm = armClientFor(set);
	const { positions: before } = await readArm(set);
	for (const [sid, target] of want) {
		const now = before[String(sid)];
		if (now === undefined) throw new CleanupError(`Servo ${sid} did not answer.`, 502);
		if (Math.abs(target - now) > MAX_MOVE_STEPS) {
			throw new CleanupError(
				`Servo ${sid} would move ${target - now} steps (more than ${MAX_MOVE_STEPS}). Move it closer on the Jog tab first, or replay instead.`
			);
		}
	}
	const planned = want.reduce((n, [sid, t]) => n + Math.ceil(Math.abs(t - before[String(sid)]) / JOG_CHUNK), 0);
	if (planned > MAX_JOGS) {
		throw new CleanupError(`That pose is ${planned} jogs away (max ${MAX_JOGS} per click). Move it closer on the Jog tab first.`);
	}

	let jogs = 0;
	const jogToward = async (positions: Record<string, number>) => {
		for (const [sid, target] of want) {
			let remaining = target - positions[String(sid)];
			while (Math.abs(remaining) > MOVE_DEADBAND) {
				const chunk = Math.max(-JOG_CHUNK, Math.min(JOG_CHUNK, remaining));
				try {
					await arm.jogJoint(sid, chunk);
				} catch (err) {
					throw new CleanupError(`Servo ${sid} jog failed after ${jogs} jogs: ${(err as Error).message}`, 502);
				}
				jogs += 1;
				remaining -= chunk;
			}
		}
	};

	await jogToward(before);
	// Jogs add to the *present* position, which lags a just-written goal, so
	// chunked moves can fall short. One correction pass from a fresh read.
	await new Promise((r) => setTimeout(r, 600));
	let { positions: after } = await readServos(set);
	if (want.some(([sid, t]) => Math.abs(t - after[String(sid)]) > MOVE_DEADBAND + 3)) {
		await jogToward(after);
		await new Promise((r) => setTimeout(r, 600));
		after = (await readServos(set)).positions;
	}

	const residual: Record<string, number> = {};
	for (const [sid, t] of want) residual[String(sid)] = t - after[String(sid)];
	await audit(user, 'robot_arm.cleanup.move_arm', id, { label, targets, before, after, jogs });
	return { before, after, jogs, residual };
}

/**
 * Write the saved draft to the Pi as a new recording: the smoothed path when
 * the clean-up's smoothing is on (of the recording or of the steps), else the
 * steps as straight lines. `replace` re-saves over a name this clean-up saved
 * before (the old file is deleted first); any other existing name is refused.
 */
export async function saveToPi(user: User, id: string, rawName: string, o: { replace?: boolean; set?: SetArg } = {}) {
	const name = cleanRecordingName(rawName);
	if (!name) throw new CleanupError('Name: letters, numbers, spaces, - _ . only (max 100).');
	await connectDB();
	const doc = (await RobotArmRecordingCleanup.findOne({ _id: id, status: 'draft', ...(await setDataFilterFor(o.set)) }).lean()) as Record<string, any> | null;
	if (!doc) throw new CleanupError('This clean-up no longer exists.', 404);
	const draft = validateDraft({ start: doc.start, steps: doc.steps });
	const smoothing = validateSmoothOptions(doc.smoothing ?? undefined, SMOOTHING_OFF);
	const useSteps = !smoothing.enabled || smoothing.source === 'steps';
	if (useSteps && !draft.steps.length) throw new CleanupError('There are no steps to save.');
	const fileName = `${name}.jsonl`;
	const ours = (doc.savedAs ?? []).some((e: { name: string }) => e.name === fileName);
	if (o.replace && !ours) throw new CleanupError(`"${fileName}" was not saved from this clean-up, so it cannot be replaced from here.`);

	const stepsOut = useSteps
		? composeRecording(draft, { sourceHeader: doc.sourceHeader ?? null, sourceName: doc.sourceName, rateHz: doc.rateHz })
		: null;
	let out: { jsonl: string; frames: number; durationS: number };
	let smoothSummary: Record<string, unknown> | null = null;
	if (!smoothing.enabled) {
		out = stepsOut!;
	} else {
		const src =
			smoothing.source === 'steps'
				? seriesFromFrames(parseRecording(stepsOut!.jsonl).frames)
				: { t: doc.rawT as number[], goal: doc.rawGoal as number[][] };
		if (src.t.length < 2) throw new CleanupError('There is nothing to smooth.');
		const r = smoothSeries(src, smoothing);
		out = composeSmoothedRecording(src.t, r.goal, {
			header: doc.sourceHeader ?? null,
			sourceName: doc.sourceName,
			options: smoothing,
			jointNames: doc.jointNames?.length ? doc.jointNames : joints(null),
			rateHz: doc.rateHz,
			cleanupId: id
		});
		smoothSummary = { stops: r.stops.length, peakSpeed: r.peakSpeed, sourcePeakSpeed: r.sourcePeakSpeed, servos: r.servos };
	}
	const now = new Date();
	// Extra keys ride along in the Pi's sidecar so a replayed file says where it came from.
	const meta: RecordingSidecar & Record<string, unknown> = {
		schema_version: 1,
		frame_count: out.frames,
		operator: user.username,
		started_at_iso: now.toISOString(),
		rate_hz: doc.rateHz,
		cleaned_from: doc.sourceName,
		cleanup_id: id,
		...(smoothing.enabled ? { smoothed: smoothing } : {})
	};
	if (o.replace) {
		try {
			await armClientFor(o.set).deleteRecording(fileName);
		} catch (err) {
			const msg = (err as Error).message ?? '';
			if (!msg.includes('robot-arm 404')) throw new CleanupError(`Could not replace "${fileName}" on the Pi: ${msg}`, 502);
		}
	}
	try {
		await armClientFor(o.set).restoreRecording({ name, jsonl: out.jsonl, meta });
	} catch (err) {
		const msg = (err as Error).message ?? '';
		if (msg.includes('robot-arm 409')) {
			throw new CleanupError(
				ours
					? `"${fileName}" already exists on the Pi. Tick "Replace it" to update it, or pick another name.`
					: `"${fileName}" already exists on the Pi. Pick another name.`,
				409
			);
		}
		throw new CleanupError(
			o.replace
				? `The old "${fileName}" was removed but the Pi did not take the new one: ${msg}. Save again.`
				: `The Pi did not take the recording: ${msg}`,
			502
		);
	}
	const entry = {
		name: fileName,
		at: now,
		by: opRef(user),
		frames: out.frames,
		durationS: out.durationS,
		smoothing: smoothing.enabled ? smoothing : null,
		replaced: !!o.replace
	};
	await updateRecord('records.updateCleanup', RobotArmRecordingCleanup, id, { push: { savedAs: { each: [entry] } } });
	await audit(user, 'robot_arm.cleanup.save_to_pi', id, {
		name: fileName,
		sourceName: doc.sourceName,
		steps: draft.steps.length,
		frames: out.frames,
		durationS: out.durationS,
		smoothing: smoothing.enabled ? smoothing : null,
		...(smoothSummary ? { smoothResult: smoothSummary } : {}),
		replaced: !!o.replace
	});
	return { name: fileName, frames: out.frames, durationS: out.durationS, smoothed: smoothing.enabled, replaced: !!o.replace };
}

export interface SendToAnimateResult {
	moveSetId: string;
	name: string;
	poses: number;
	keyframes: number;
	folded: number[];
}

/**
 * Turn the saved draft into a move set on the Teach tab: one saved pose for
 * the start and for the end of every step that moves something, and a move
 * set whose keyframes copy each step's time and pause. The Animate engine renders the easing
 * between the poses; the operator adjusts the rest there. The draft is left
 * as it is.
 *
 * The poses are GOAL poses (basis 'goal'): a recording's frames carry the
 * goals that were commanded, exactly what Teach stores when a pose is set
 * with the sliders. Move-set names are free text on Teach; pose names must
 * be unique among live poses (case-insensitive), so clashes get a suffix.
 * The keyframes go through Teach's own cleanKeyframes, so what is stored is
 * what Teach would have saved itself.
 */
export async function sendToAnimate(user: User, id: string, o: { name: unknown; easing: unknown; set?: SetArg }): Promise<SendToAnimateResult> {
	await connectDB();
	const doc = (await RobotArmRecordingCleanup.findOne({ _id: id, status: 'draft', ...(await setDataFilterFor(o.set)) }).lean()) as Record<string, any> | null;
	if (!doc) throw new CleanupError('This clean-up no longer exists.', 404);
	const draft = validateDraft({ start: doc.start, steps: doc.steps });
	if (!draft.steps.length) throw new CleanupError('There are no steps to animate.');
	let anim: AnimationDraft;
	try {
		anim = draftToAnimation(draft, { easing: o.easing });
	} catch (err) {
		throw new CleanupError((err as Error).message);
	}
	const fallback = String(doc.title || doc.sourceName || '').replace(/\.jsonl$/i, '');
	const name = (String(o.name ?? '').trim() || fallback).slice(0, ANIMATE_NAME_MAX);
	if (!name) throw new CleanupError('Give the move set a name.');

	// The poses and the move set go in the Set's own Teach library (Set 1 also sees those from before Sets).
	const scope = await teachScope(o.set);
	// Teach refuses a second live pose with the same name (case-insensitive) in a Set; suffix clashes.
	const live = (await RobotArmPose.find({ archivedAt: null, ...scope.filter }).select('name').lean()) as { name: string }[];
	const taken = new Set(live.map((p) => String(p.name).toLowerCase()));

	const now = new Date();
	const source = String(doc.sourceName);
	const poseDocs = anim.poses.map((p) => ({
		_id: generateId(),
		...scope.stamp,
		name: uniqueName(`${name} · ${p.label}`, taken),
		positions: p.positions,
		basis: 'goal' as const,
		notes: p.step === 0 ? `Start pose of clean-up "${source}".` : `End of step ${p.step} of clean-up "${source}".`,
		createdBy: opRef(user),
		archivedAt: null
	}));
	let keyframes: Keyframe[];
	try {
		keyframes = cleanKeyframes(
			anim.keyframes.map((k) => ({ poseId: poseDocs[k.pose]._id, holdS: k.holdS, durationS: k.durationS, easing: k.easing }))
		);
	} catch (err) {
		throw new CleanupError(`Teach would not accept these steps: ${(err as Error).message}`);
	}
	// The floor (Floor Write API, 2026-12-11): one call per record, settings.createPose each, then the move set and the link.
	if (onFloor()) {
		for (const { _id: pid, archivedAt: _a, ...rest } of poseDocs) await floorWrite('settings.createPose', { data: { id: pid, doc: rest } });
	} else await RobotArmPose.insertMany(poseDocs);
	const moveSetId = generateId();
	const notes = [
		`From clean-up "${source}" (${draft.steps.length} steps). Each step's time and pause became the move into its pose and the hold; adjust them, the easing and the pose values here.`,
		anim.folded.length ? `Step${anim.folded.length > 1 ? 's' : ''} ${anim.folded.join(', ')} moved nothing and became hold time.` : ''
	]
		.filter(Boolean)
		.join(' ')
		.slice(0, 500);
	await createRecord('settings.createMoveSet', RobotArmMoveSet, {
		_id: moveSetId,
		...scope.stamp,
		name,
		notes,
		keyframes,
		rateHz: Number(doc.rateHz) || DEFAULT_RATE_HZ,
		createdBy: opRef(user),
		updatedBy: opRef(user)
	});
	await updateRecord('records.updateCleanup', RobotArmRecordingCleanup, id, {
		push: { moveSets: { each: [{ moveSetId, name, at: now, by: opRef(user), poses: poseDocs.length, keyframes: keyframes.length }] } },
		set: { updatedBy: opRef(user) }
	});
	const details = { cleanupId: id, sourceName: source, moveSetId, name, poses: poseDocs.length, keyframes: keyframes.length, folded: anim.folded };
	await auditRow(user, 'robot_arm_poses', 'robot_arm.animate.pose_save_from_cleanup', moveSetId, {
		...details,
		basis: 'goal',
		source: 'cleanup',
		poseIds: poseDocs.map((p) => p._id)
	});
	await auditRow(user, 'robot_arm_move_sets', 'robot_arm.animate.move_set_create', moveSetId, details);
	await audit(user, 'robot_arm.cleanup.send_to_animate', id, details);
	return { moveSetId, name, poses: poseDocs.length, keyframes: keyframes.length, folded: anim.folded };
}
