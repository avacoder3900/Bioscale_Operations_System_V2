import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Step Program Run (STEP-PROGRAM-1 §9.1): one run of a checked Step Program on
 * one OT-2's runner. Holds its own copy of the program text (an edit to the
 * program never changes a run), the operator's controls (pause / resume / stop,
 * numbered by `seq` so the runner applies each once), the per-cart outcomes and
 * what the runner's events said last. The runner's events themselves are the
 * Movement Log rows `sp-<runId>-<seq>` in robot_arm_moves.
 *
 * status: queued → preflight → running ⇄ paused → stopping → completed | stopped | failed.
 */
const userRef = new Schema({ _id: String, username: String }, { _id: false });

const controlSchema = new Schema(
	{
		seq: { type: Number, required: true },
		// retryTip:<well> = Try Again At (2026-12-08)
		action: {
			type: String,
			required: true,
			validate: { validator: (v: string) => ['pause', 'resume', 'stop', 'abort'].includes(v) || /^retryTip:[A-H](?:[1-9]|1[0-2])$/.test(v), message: 'Unknown control action' }
		},
		by: { type: userRef, default: null },
		at: { type: Date, required: true },
		ackedAt: { type: Date, default: null }
	},
	{ _id: false }
);

/**
 * A control the operator sent through the lab floor helper (runner 0.6.0,
 * docs/prds/FLOOR-HELPER-CONTRACT.md): applied by the runner over the cables,
 * recorded here from the uploaded journal. Its seq is the helper's own counter,
 * never a `control` seq: kept apart so the runner's long-poll and the acks never mix them.
 */
const localControlSchema = new Schema(
	{
		seq: { type: Number, required: true },
		action: { type: String, required: true },
		by: { type: userRef, default: null },
		/** When the operator pressed it (the helper's clock), else when the runner applied it. */
		at: { type: Date, default: null },
		/** The journal event that reported it. */
		eventSeq: { type: Number, default: null },
		recordedAt: { type: Date, required: true }
	},
	{ _id: false }
);

const cartRecheckSchema = new Schema(
	{
		decision: { type: String, enum: ['fill', 'skip'], required: true },
		reason: { type: String, default: null },
		agrees: { type: Boolean, required: true },
		at: { type: Date, required: true }
	},
	{ _id: false }
);

const cartOutcomeSchema = new Schema(
	{
		cart: { type: Number, required: true },
		barcode: { type: String, default: null },
		decision: { type: String, enum: ['fill', 'skip', null], default: null },
		/** Why BIMS answered skip (check-cart), or what the runner reported. */
		reason: { type: String, default: null },
		/** Set when BIMS answered the runner's check-cart (the decision came from here). */
		decidedAt: { type: Date, default: null },
		/** The cart was put on the wax run (attachCart's record changes). */
		attached: { type: Boolean, default: false },
		outcome: { type: String, enum: ['filled', 'skipped', null], default: null },
		outcomeAt: { type: Date, default: null },
		/** Runner 0.5.0: a fill reported after BIMS had ended the run, recorded on the cart late (once per cart). */
		lateRecordedAt: { type: Date, default: null },
		/** Cart Check Pre-fetched (§14.22): how the runner decided — {mode:'prefetched', rule} or {mode:'live', why}, + snapshot time/age. */
		basis: { type: Schema.Types.Mixed, default: undefined },
		/** Cart Check Pre-fetched: BIMS's live re-check of a decision made on the Pi. agrees false = flagged. */
		recheck: { type: cartRecheckSchema, default: undefined }
	},
	{ _id: false }
);

const currentStepSchema = new Schema({ stepId: String, label: String, at: Date }, { _id: false });

const stepProgramRunSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		programId: { type: String, required: true },
		programName: { type: String, required: true },
		programVersion: { type: Number, default: null },
		/** The exact program text the runner downloads (sha256 = stamp). */
		programJson: { type: String, required: true },
		stamp: { type: String, required: true },
		robot: { type: new Schema({ _id: String, name: String, slot: String }, { _id: false }), required: true },
		/** ot2-<slot>-steprunner — only this device is given the run. */
		deviceId: { type: String, required: true },
		status: {
			type: String,
			enum: ['queued', 'preflight', 'running', 'paused', 'stopping', 'completed', 'stopped', 'failed'],
			default: 'queued'
		},
		// Real fills only (2026-12-07): BIMS writes 'wax' or 'reagent' (2026-12-10). 'dry' stays readable for records made before then.
		fluid: { type: String, enum: ['wax', 'reagent', 'dry'], required: true },
		carts: { type: Number, required: true },
		tiprackRefilled: { type: Boolean, default: false },
		/** Setting at start: barcode present only (nothing looked up or recorded). Runs before 2026-12-10 may carry testMode; it is not read. */
		scanPresenceOnly: { type: Boolean, default: false },
		/** Setup's Skip Tip Calibration Error at start: the runner stands in for the probe's switches. */
		skipTipCalError: { type: Boolean, default: false },
		/** Settings' cartPosition at start, stamped on attached carts like the Protocol mode's loop does. */
		cartPosition: { type: Number, default: 1 },
		control: { type: [controlSchema], default: [] },
		/** The newest control's seq (0 = none); the atomic guard for the next one. */
		controlSeq: { type: Number, default: 0 },
		/** Floor helper controls the runner applied (runner 0.6.0), from its journal; never sent back to the runner. */
		localControls: { type: [localControlSchema], default: undefined },
		/** The highest localControls seq recorded: the once-only guard for the next one. */
		localControlSeq: { type: Number, default: null },
		cartOutcomes: { type: [cartOutcomeSchema], default: [] },
		/**
		 * Cart Check Pre-fetched (§14.22): the first snapshot handed out with the assignment (summary; the
		 * barcodes are not kept). A queued run handed out again gets a fresh one: handouts counts them and
		 * lastTakenAt is the newest. Each cart row's basis.snapshotTakenAt says which one the Pi used.
		 */
		cartSnapshot: {
			// refreshedAt / refreshes / changes / lastChangedAt: the heartbeat refresh of the Pi's list (2026-12-07).
			type: new Schema(
				{ takenAt: Date, lastTakenAt: Date, handouts: Number, eligible: Number, complete: Boolean, maxAgeS: Number, refreshedAt: Date, refreshes: Number, changes: Number, lastChangedAt: Date },
				{ _id: false }
			),
			default: undefined
		},
		/** Cart Check Pre-fetched: Pi decisions BIMS's live re-check disagreed with. */
		checkDisagreements: { type: Number, default: undefined },
		current: {
			ot2: { type: currentStepSchema, default: null },
			arm: { type: currentStepSchema, default: null }
		},
		lastEventSeq: { type: Number, default: 0 },
		/** The journal seq of the run_state the live status came from (runner 0.5.0 heartbeat or event): an older one never replaces it. */
		stateSeq: { type: Number, default: null },
		/** The highest event seq whose effects landed (null on runs from before it: lastEventSeq stands in). */
		appliedThroughSeq: { type: Number, default: null },
		eventCount: { type: Number, default: 0 },
		lastEventAt: { type: Date, default: null },
		links: {
			arm: { type: Boolean, default: null },
			bims: { type: Boolean, default: null }
		},
		error: { type: String, default: null },
		/** Why the runner paused ("No Tip Detected", "Operator Pause"); null when it is not paused (2026-12-09). */
		pauseReason: { type: String, default: null },
		/** The WaxFillingRun this run records its carts and tips on. */
		waxRunId: { type: String, default: null },
		/** A reagent run (2026-12-10): the ReagentBatchRecord it records its carts and tips on (waxRunId stays null). */
		reagentRunId: { type: String, default: null },
		/** Setup's Wax Lot at the start (2026-12-10), the same key as the wax run's waxSourceLot. */
		waxSourceLot: { type: String, default: null },
		/** The runner first took the assignment. */
		assignedAt: { type: Date, default: null },
		/** The end effects (carts, wax run, arm lease) were applied. */
		finalizedAt: { type: Date, default: null },
		/** An end-effects attempt in progress (a claim older than a minute may be retried). */
		finalizeClaimAt: { type: Date, default: null },
		finalizeError: { type: String, default: null },
		/** Ended by Recover: the end effects close the wax run but leave its carts as they are. */
		leaveCarts: { type: Boolean, default: false },
		/**
		 * LOCAL-FIRST-1-C Phase 3: set while the floor server holds this run (floor_leases run:<id>);
		 * the cloud then refuses Pause, Resume, Recover and its own ends ("Held By The Floor") and sends
		 * Stop down to the floor. null = the cloud owns it (every run before Phase 3).
		 */
		floorHeld: { type: new Schema({ owner: String, floorId: String, epoch: Number, at: Date }, { _id: false }), default: null },
		startedBy: { type: userRef, default: null },
		startedAt: { type: Date, required: true },
		endedAt: { type: Date, default: null }
	},
	{ timestamps: true, minimize: false }
);

// Listed for scripts/ensure-indexes.ts (not created on boot).
stepProgramRunSchema.index({ 'robot._id': 1, status: 1 });
// The runner's assignment long-poll: queued runs for one device.
stepProgramRunSchema.index({ deviceId: 1, status: 1, createdAt: 1 });

export const StepProgramRun =
	mongoose.models.StepProgramRun || mongoose.model('StepProgramRun', stepProgramRunSchema, 'step_program_runs');
