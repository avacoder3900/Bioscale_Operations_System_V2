import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * History only (2026-12-10): the Protocol mode that wrote these is retired and
 * nothing creates or changes them now. The History page still reads them
 * ($lib/server/arm-wax-fill loopView); the line runs as Step Program runs.
 *
 * ArmWaxFillRun — one operator-requested loop of N single-cart cycles on the
 * robot-arm wax fill line. Each cycle is grab → scan → fill → withdraw; the
 * browser drives the steps one page action at a time (as the Animate verified
 * run does) and every step's ids land here, so a reload resumes where the
 * cycle was and the loop is queryable against the arm runs, the scanner sweep
 * and the WaxFillingRun it produced.
 *
 * A scan that fails (nothing read, or the cart is not a backed cart) takes the
 * FAIL ROUTE instead of failing the loop where it stands: the cycle goes to
 * step 'fail', the arm plays the fail animation, and the loop ends failed.
 * `failedStep` records which step sent it there (only 'scan' today; more fail
 * modes will add theirs).
 */
export const ARM_WAX_FILL_STEPS = ['grab', 'scan', 'decide', 'fill', 'withdraw', 'done'] as const;
export type ArmWaxFillStep = (typeof ARM_WAX_FILL_STEPS)[number];

const animationRefSchema = new Schema(
	{ kind: { type: String, enum: ['move_set', 'sequence'], required: true }, id: { type: String, required: true }, name: String },
	{ _id: false }
);

const cycleSchema = new Schema(
	{
		index: { type: Number, required: true }, // 1-based
		// 'skipped' (2026-10-30): the fail animation played and the run went on to the next cart.
		step: { type: String, enum: [...ARM_WAX_FILL_STEPS, 'fail', 'failed', 'skipped', 'stopped'], default: 'grab' },
		startedAt: Date,
		endedAt: Date,
		grabArmRunId: String,
		sweepRunId: String,
		barcode: String,
		waxRunId: String,
		opentronsRunId: String,
		opentronsRunFinalStatus: String,
		withdrawArmRunId: String,
		/** Fail route: the step that failed ('scan' / 'decide') and the arm run of the fail animation. */
		failedStep: String,
		failArmRunId: String,
		/**
		 * ARM-WAX-LOOP-B: the instruction seqs this cycle sent the protocol (scan / fill /
		 * skip), and when the protocol answered.
		 */
		scanSeq: Number,
		fillSeq: Number,
		skipSeq: Number,
		scanReadAt: Date,
		filledAt: Date,
		/** 2026-10-30: the withdraw play also carried the NEXT cart's grab (one arm path); the next cycle starts at 'scan'. */
		chainedGrab: Boolean,
		/** 2026-10-30: the daemon's scan_at_pause command for this cycle's scan (it reads the scanner the moment the run pauses at the scan position). */
		scanCommandId: String,
		/** 2026-11-06: 'arm-pi' = the barcode comes over the arm Pi's cable (daemon 1.7.0); 'queue' = scan_at_pause. */
		scanVia: String,
		/** 2026-11-04: the arm did not reach the end of this cycle's last play; a replay is allowed only from that animation's start pose. */
		arrivalMiss: Boolean,
		/**
		 * When the OT-2 reported its gantry home before each arm move. cycleGrab /
		 * cycleWithdraw / cycleFail refuse to play the arm without a fresh stamp,
		 * so the arm never swings in over a gantry that is still out on the deck.
		 */
		gantryHomedForGrabAt: Date,
		gantryHomedForWithdrawAt: Date,
		gantryHomedForFailAt: Date,
		/** 2026-11-06 Movement Log: when each play was sent and its planned seconds (the logged step runs to the arrival check). */
		grabPlayedAt: Date,
		grabPlannedS: Number,
		withdrawPlayedAt: Date,
		withdrawPlannedS: Number,
		failPlayedAt: Date,
		failPlannedS: Number,
		error: String
	},
	{ _id: false }
);

const armWaxFillRunSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		robot: { _id: String, name: String },
		cartPosition: Number,
		requestedRuns: { type: Number, required: true },
		completedRuns: { type: Number, default: 0 },
		/** Loops that took the fail route (the cart was taken off again) — the run went on. */
		skippedRuns: { type: Number, default: 0 },
		status: { type: String, enum: ['running', 'completed', 'stopped', 'failed'], default: 'running', index: true },
		stopRequested: { type: Boolean, default: false },
		/** 2026-11-05: the step the first cart started at — grab, or scan / decide (fill, barcode typed) / withdraw with a cart already on the stage. */
		startStep: { type: String, enum: ['grab', 'scan', 'decide', 'withdraw'], default: 'grab' },
		grabAnimation: animationRefSchema,
		withdrawAnimation: animationRefSchema,
		failAnimation: animationRefSchema,
		cycles: { type: [cycleSchema], default: [] },
		/**
		 * ARM-WAX-LOOP-B: ONE WaxFillingRun + ONE OT-2 run serve the whole loop. The
		 * protocol parks its tip in the wax between carts and pauses; BIMS steers it
		 * through the instruction file (seq + the record last written) and resumes it.
		 */
		waxRunId: String,
		opentronsRunId: String,
		instructionSeq: { type: Number, default: 0 },
		pendingInstruction: { seq: Number, loop: String, cart: Number, action: String, barcode: String },
		/** The 'end' instruction went out: the run is finishing (tip to the trash, home). */
		ending: { type: Boolean, default: false },
		/** The run's end was recorded on the wax run (loopFinish / halt). */
		runFinished: { type: Boolean, default: false },
		opentronsRunFinalStatus: String,
		/** 2026-11-10: the OT-2 run as it stood when the loop failed — { at, status, message, last } (a failed loop leaves the run open). */
		opentronsRunAtFail: Schema.Types.Mixed,
		/** 2026-11-20: what the loop was doing when STOP RUN / Reset ended it — step, how long pending, OT-2 run, last event, Pi driver. */
		stopSnapshot: Schema.Types.Mixed,
		/** 2026-11-20: why the fill profile could not be saved at the loop's end ({ at, error }). */
		fillProfileError: Schema.Types.Mixed,
		/**
		 * The run's fill profile (seconds per cart and per station, from the robot's
		 * command log — $lib/robot-arm/run-profile), saved once the run is over
		 * because the robot keeps only its most recent runs.
		 */
		fillProfile: Schema.Types.Mixed,
		/** 2026-11-06: who drives the steps — 'browser' (the Run tab) or 'arm-pi' (Setup "Arm Pi Drives The Loop"); why not the Pi, when it could not. */
		driver: { type: String, default: 'browser' },
		driverNote: String,
		error: String,
		startedBy: { _id: String, username: String },
		startedAt: Date,
		endedAt: Date
	},
	{ timestamps: true }
);

armWaxFillRunSchema.index({ status: 1, createdAt: -1 });

export const ArmWaxFillRun =
	mongoose.models.ArmWaxFillRun || mongoose.model('ArmWaxFillRun', armWaxFillRunSchema, 'arm_wax_fill_runs');
