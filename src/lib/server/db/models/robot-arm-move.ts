import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';
import { applyImmutableMiddleware } from '../middleware/immutable.js';

/**
 * Robot arm Movement Log (2026-11-06): one row per command BIMS sent that
 * moves the arm — each servo move or jog, and each whole-arm command (hold,
 * Cartesian jog, torque, play, leader arm, task, Stop). Written by
 * robotArmFetch via $lib/server/robot-arm-move-log; shapes in
 * $lib/robot-arm/move-log. Kept so "it kept going back and forth an hour
 * ago" can be checked. Immutable, no TTL, like the Change Log.
 *
 * 2026-11-06: the OT-2 too (device 'ot2') — one row per command its run
 * executed, with the robot's own start and end ($lib/server/ot2-move-log),
 * and the arm's loop steps (kind 'loop_step', play sent → arrival checked),
 * so the two machines' timing sits on one timeline. Rows from before have no
 * device and are the arm's.
 *
 * 2026-11-06: servo readings before and after each arm move (kinds
 * reading_before / reading_after, linked by moveId), and the OT-2's home and
 * rail lights sent outside a run (kinds home, lights_on, lights_off).
 *
 * 2026-11-06: a play keeps every frame the Pi was given (frames, with
 * frameCount and per-servo frameStats for the summary), and the Conveyor
 * Belt and Trapdoor Solenoid fires are rows too (kinds fire, fire_sequence,
 * conveyor, conveyor_stop, fires_play, fires_stop).
 */
const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });
const robotRef = new Schema({ _id: { type: String }, name: { type: String } }, { _id: false });

const robotArmMoveSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		/** RobotArmSet._id (ROBOT-ARM-SETS-DESIGN Step 4). Missing on older rows, which are never rewritten (immutable log): an arm row (no robot) or a row of Set 1's OT-2 belongs to Set 1; a row of another OT-2 belongs to no Set. */
		setId: { type: String, default: undefined },
		/** 'arm' | 'ot2'; missing on rows from before 2026-11-06 (all arm). */
		device: { type: String, default: 'arm' },
		at: { type: Date, required: true, default: () => new Date() },
		/** When it ended, for rows with a measured end (OT-2 commands, arm loop steps). */
		endAt: { type: Date, default: null },
		kind: { type: String, required: true },
		servo: { type: Number, default: null },
		goal: { type: Number, default: null },
		delta: { type: Number, default: null },
		goals: { type: Schema.Types.Mixed, default: null },
		what: { type: String, default: null },
		line: { type: String, required: true },
		/** False when the Pi refused or did not answer. */
		ok: { type: Boolean, required: true },
		error: { type: String, default: null },
		/** An OT-2 command the run was cancelled under (2026-11-20): not ok, but not its own failure either. */
		cancelled: { type: Boolean, default: undefined },
		durationMs: { type: Number, default: null },
		/** The BIMS page or route that sent it. */
		from: { type: String, default: null },
		movedBy: { type: operatorRef, default: null },
		/** OT-2 rows: the robot, its run, the command's place in the run, its params. */
		robot: { type: robotRef, default: undefined },
		runId: { type: String, default: undefined },
		seq: { type: Number, default: undefined },
		commandId: { type: String, default: undefined },
		intent: { type: String, default: undefined },
		params: { type: Schema.Types.Mixed, default: undefined },
		/** OT-2 rows: the robot's clock − the arm Pi's, ms, subtracted from at / endAt (2026-11-06); null = not measured. */
		clockOffsetMs: { type: Number, default: undefined },
		/** Arm loop steps: the wax-fill loop and cart. */
		loopId: { type: String, default: undefined },
		cart: { type: Number, default: undefined },
		/** Reading rows (reading_before / reading_after): the servos as GET /servos gave them, and the move they bracket. */
		readings: { type: Schema.Types.Mixed, default: undefined },
		moveId: { type: String, default: undefined },
		/** Play rows: { rateHz, t[], goals[][], fires[] } ($lib/robot-arm/move-log PlayFrames). Left out of list reads. */
		frames: { type: Schema.Types.Mixed, default: undefined },
		frameCount: { type: Number, default: undefined },
		frameStats: { type: Schema.Types.Mixed, default: undefined },
		/** Arm Pi drive-step rows (2026-11-10 to 2026-12-10, the retired Protocol loop): the Pi's request id, on BIMS's rows and the Pi's. */
		reqId: { type: String, default: undefined },
		/** Drive-step rows: status, attempt, Vercel request id and region, the Pi's Wi-Fi. */
		detail: { type: Schema.Types.Mixed, default: undefined },
		/** Arrival rows (2026-11-10): per servo target vs where the play left it ($lib/robot-arm/arrival ArrivalReport). */
		arrival: { type: Schema.Types.Mixed, default: undefined },
		/** Arrival rows: the servos' own registers (goal, current, error flags, gains) from the Pi's GET /servos/state. */
		servoState: { type: Schema.Types.Mixed, default: undefined },
		/** Pose Saved rows (2026-11-10): what changed and whether the arm was at the saved numbers (PoseSaveReport). */
		poseSave: { type: Schema.Types.Mixed, default: undefined },
		/** Arrival rows (2026-11-11): the arm sampled fast on the Pi right after the play ({ t[], servos[{id, position[], load[]}] }). Left out of list reads. */
		trace: { type: Schema.Types.Mixed, default: undefined },
		/** Arrival rows (2026-11-11): where each servo was during the play, read on the Pi after each frame ({ samples[[t, frame, loop, s1..s6]], skipped, readMsAvg }). Left out of list reads. */
		inPlay: { type: Schema.Types.Mixed, default: undefined },
		/** Arrival and Pose Saved rows: the pose, when the play or save was of one. */
		poseId: { type: String, default: undefined },
		/** Arrival rows: ms from the first read that answered to the arm standing still; null = still moving at the cap. */
		settledMs: { type: Number, default: undefined }
	},
	{ timestamps: false, minimize: false, collection: 'robot_arm_moves' }
);

robotArmMoveSchema.index({ at: -1 });
robotArmMoveSchema.index({ servo: 1, at: -1 });
robotArmMoveSchema.index({ setId: 1, at: -1 });
robotArmMoveSchema.index({ setId: 1, servo: 1, at: -1 });
// Movement Log speed (2026-12-10), created by scripts/ensure-indexes.ts --apply:
// one device's newest rows (the page's per-device pages and Load More), so a quiet device does not
// walk the whole window of `at`;
robotArmMoveSchema.index({ device: 1, at: -1 });
// one device's kinds newest first: the GPIO and video sync cursors, a run's Run Action Sent rows
// (a full collection scan per open run without it) and the oldest Run Action Sent.
robotArmMoveSchema.index({ device: 1, kind: 1, at: -1 });
// One Robot Arm Set's device page, its Load More and its GPIO and video sync cursors (Step 7, 2026-12-10),
// so a quiet device of one Set does not walk another Set's rows on { device, at }.
robotArmMoveSchema.index({ setId: 1, device: 1, at: -1 });

// Every write this server attempts, so a read made while the Movement Log's syncs ran can tell
// whether it is still current (readBesideSyncs). Counted before the write, so a failed one counts too.
let writesAttempted = 0;
robotArmMoveSchema.pre('save', function () {
	writesAttempted++;
});
robotArmMoveSchema.pre('insertMany', function () {
	writesAttempted++;
});
/** How many robot_arm_moves writes this server has attempted since it started. */
export const robotArmMoveWrites = (): number => writesAttempted;

applyImmutableMiddleware(robotArmMoveSchema);

export const RobotArmMove = mongoose.models.RobotArmMove || mongoose.model('RobotArmMove', robotArmMoveSchema, 'robot_arm_moves');
