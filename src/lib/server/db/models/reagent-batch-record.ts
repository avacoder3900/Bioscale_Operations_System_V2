import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';
import { applySacredMiddleware } from '../middleware/sacred.js';

const operatorRef = { _id: String, username: String };

/**
 * What an operator can tag a reagent well with during a run. Kept short and
 * physical — these are the things you can SEE from beside the robot. Shared
 * with the run-page tracker (labels live in $lib/manufacturing/reagent-well-issues).
 */
export const REAGENT_WELL_ISSUES = [
	'no_fill',       // well stayed empty
	'partial_fill',  // visibly short volume
	'overfill',      // volume over the rim / pooled
	'missed_hole',   // dispensed on the rim / next to the hole
	'splash',        // droplets on the cartridge surface or wall
	'bubble',        // air bubble in the well
	'bent_tip',      // tip bent going in (fill suspect)
	'other'
] as const;
export type ReagentWellIssue = (typeof REAGENT_WELL_ISSUES)[number];

const correctionSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	fieldPath: String, previousValue: Schema.Types.Mixed, correctedValue: Schema.Types.Mixed,
	reason: String, correctedBy: operatorRef, correctedAt: Date, approvedBy: operatorRef, approvedAt: Date
}, { _id: false });

/**
 * Crash-safe marker for the two-phase run start (OT2-TAILNET-5 §7.1). Written by
 * the start prepare, cleared by the confirm; if the page dies in between, the
 * load reconcile finds the robot's run (or rules it out) from this. createArgs
 * holds the server-computed POST /runs arguments, so a confirm never trusts
 * RTP values from the browser.
 */
const startIntentSchema = new Schema({
	token: String,
	requestedAt: Date,
	requestedBy: { _id: String, username: String },
	line: String, // 'queue' | 'tailnet'
	opentronsRunId: String,
	confirmedAt: Date,
	createArgs: Schema.Types.Mixed,
	resync: Schema.Types.Mixed,
	uncertainAt: Date
}, { _id: false });

const reagentBatchRecordSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	runNumber: String,
	robot: { _id: String, name: String, side: String },
	assayType: { _id: String, name: String, skuCode: String },
	// Research runs bypass the assay-required gate. When true, assayType stays
	// null and downstream fields that would be populated from the assay are
	// left blank. The cartridge flow still completes end-to-end.
	isResearch: { type: Boolean, default: false },
	operator: operatorRef,
	deckId: String,

	// Historical only (retired 2026-10-13): runs no longer write per-well tube records; the fill
	// lot / reagent lot on the run carry the reagent lineage. Kept so old runs still read.
	tubeRecords: [{
		_id: false,
		wellPosition: Number, reagentName: String, sourceLotId: String,
		transferTubeId: String, preparedAt: Date
	}],
	// DOMAIN-32: the research-app FILL LOT (fill_lots) picked at fill time — it carries the reagent lot.
	// OPTIONAL (2026-10-13): the default is no fill lot; the operator opts in when the run belongs to a
	// curve set. fillLotSelectedAt records that the step was decided, lot or none.
	fillLotId: String,
	fillLotNumber: String,
	// 1-based deck within the fill lot (a fill lot = one reagent lot on one day), set on finalize
	deckNumber: Number,
	reagentLotId: String,
	reagentLotNumber: String,
	fillLotSelectedAt: Date,

	setupTimestamp: Date, runStartTime: Date, runEndTime: Date,
	// Set when the OT-2 finishes (completeRunFilling). Once present, the run
	// no longer locks the robot — operators can start a new run while the
	// post-OT-2 steps (inspection/sealing/storage) continue on Opentron Control.
	robotReleasedAt: Date,
	// Tray the cartridges sit on between Inspection and Top Sealing. Not a
	// fridge/oven location — purely a holding surface.
	trayId: String,
	// status stores the current UI workflow stage or terminal state
	status: {
		type: String,
		enum: [
			// Legacy values (keep for existing data)
			'setup', 'running', 'completed', 'aborted', 'voided',
			// Full workflow stages. 'Inspection' (REAGENT-INSPECT-AFTER-TOPSEAL) and
			// 'Top Sealing' / 'Storage' (REAGENT-TOPSEAL-IMPLICIT, 2026-08-19) are
			// retired — kept so historical rows validate. Live flow: Setup →
			// Loading → Running → Completed.
			'Setup', 'Loading', 'Running', 'Inspection', 'Top Sealing', 'Storage',
			// Terminal states (PascalCase)
			'Completed', 'Aborted', 'Cancelled'
		]
	},
	abortReason: String, abortPhotoUrl: String,
	// A robot-arm Step Program reagent run (2026-12-10): its step run. Written with strict off before
	// 2026-12-11; declared since for the Floor Write API's checked updates.
	armReagentFill: { stepProgramRunId: String, experimental: Boolean },

	cartridgesFilled: [{
		_id: false,
		cartridgeId: String, deckPosition: Number,
		inspectionStatus: { type: String, enum: ['Accepted', 'Rejected', 'Pending', 'QA/QC'] },
		inspectionReason: String, inspectedBy: operatorRef, inspectedAt: Date,
		topSealBatchId: String, storageLocation: String, storedAt: Date
	}],
	cartridgeCount: Number,

	// Top seal batches (supports multiple batches per run)
	sealBatches: [{
		_id: { type: String, default: () => generateId() },
		topSealLotId: String, operator: operatorRef,
		firstScanTime: Date, completionTime: Date, durationSeconds: Number,
		cartridgeIds: [String], status: { type: String, default: 'in_progress' }
	}],

	// Legacy single topSeal for backward compat
	topSeal: {
		_id: { type: String, default: () => generateId() },
		topSealLotId: String, operator: operatorRef,
		firstScanTime: Date, completionTime: Date, durationSeconds: Number,
		cartridgeCount: Number, status: String
	},

	qcRelease: {
		shippingLotId: String,
		qaqcCartridgeIds: [String],
		testResult: { type: String, enum: ['pass', 'fail', 'pending', 'testing'] },
		testedBy: operatorRef, testedAt: Date, notes: String,
		createdAt: Date
	},

	// Free-text operator notes attached to the run. Append-only metadata —
	// never gates state transitions. Mirrored to each cartridge's notes[]
	// at write time so the same note appears on the run AND on every
	// cartridge in the run. phase tags the workflow point (e.g. 'reagent_prep').
	notes: [{
		_id: { type: String, default: () => generateId() },
		body: String,
		phase: String,
		author: operatorRef,
		createdAt: Date
	}],

	// Per-well fill mistakes spotted by the operator while watching the run
	// (2026-10-06). Calibration looks perfect in the Studio and the run still
	// misses "here and there" — this is the log of exactly which deck position
	// and which reagent well went wrong, so the misses can be charted by
	// position across runs instead of remembered. Append-only; an entry can be
	// removed by the operator who is watching (mis-tap), which is audited.
	// `well` is the cartridge reagent well (2 beads, 3 tracer, 4 wash, 5
	// elution) — the same numbering the protocol's well_2..well_5 RTPs use.
	wellIssues: [{
		_id: { type: String, default: () => generateId() },
		deckPosition: Number,
		cartridgeId: String,
		well: Number,
		reagentName: String,
		issue: { type: String, enum: REAGENT_WELL_ISSUES },
		note: String,
		loggedBy: operatorRef,
		loggedAt: Date,
		// Set from the Deck Calibration Studio once the deck has been corrected
		// for this entry (2026-10-09). Resolved entries drop off the Studio's
		// open list so the next run's notes start from a blank slate; the row
		// itself is kept (it is the DHR for that cartridge).
		resolvedAt: Date,
		resolvedBy: operatorRef,
		resolvedNote: String
	}],

	finalizedAt: Date, voidedAt: Date, voidReason: String,
	corrections: [correctionSchema],

	// --- OT-2 integration (the parameter set + linkage to the executed run) ---
	// Captured when the operator hits "Start Run" on this reagent batch.
	// Mixed because protocol parameter schemas evolve; the reagent protocol's
	// add_parameters() is the source of truth for valid keys.
	protocolParameters: Schema.Types.Mixed,
	// Operator's planned cartridge count, saved at the params step BEFORE any
	// scan — the scanner sweep clamps its default walk to this so a lost browser
	// tab state can no longer make it sweep all 24 positions on a partial fill.
	plannedCartridgeCount: Number,
	plannedCountAt: Date,
	// OT-2 run id (UUID, returned by `POST /runs` on the robot). Lets us
	// pull commands/errors from the robot for this specific run.
	opentronsRunId: String,
	// Terminal status of the OT-2 .py (succeeded/failed/stopped), stamped when
	// the protocol lands terminal. Lets the page show the deck-removal
	// confirmation only after the run completes, on reload too.
	opentronsRunFinalStatus: String,
	// Persistent tip tracker snapshot — captured pre-run from the robot's
	// /data/tip_tracker_reagent_<hostname>.json file and stamped again
	// post-run. `consumed` is `after.nextTipIndex - before.nextTipIndex`
	// (or (96 - before) + after if the rack was refilled mid-run).
	pipetteTipState: {
		_id: false,
		before: { nextTipIndex: Number, hostname: String, capturedAt: Date },
		after:  { nextTipIndex: Number, hostname: String, capturedAt: Date },
		consumed: Number,
		rackRefilledDuringRun: Boolean
	},
	// Two-phase start marker (OT2-TAILNET-5). Unset except while a start is in flight.
	startIntent: { type: startIntentSchema, default: undefined },
}, { timestamps: true });

reagentBatchRecordSchema.index({ 'assayType._id': 1, status: 1 });
reagentBatchRecordSchema.index({ 'operator._id': 1 });
reagentBatchRecordSchema.index({ 'robot._id': 1 });
reagentBatchRecordSchema.index({ status: 1, createdAt: -1 });
reagentBatchRecordSchema.index({ 'cartridgesFilled.cartridgeId': 1 });

// Robot + deck are held through the filling-page-owned stages only.
// REAGENT-TOPSEAL-IMPLICIT: 'Top Sealing' / 'Storage' are retired (a run ends at
// Running → Completed), so in practice the two windows below are the same. The
// retired values are deliberately KEPT in the partialFilterExpression — changing
// it would make Mongoose's index sync conflict with the existing
// `tray_active_unique` index in Atlas (same name, different options). They are
// inert: nothing writes those statuses any more.
const REAGENT_PAGE_OWNED = ['Setup', 'Loading', 'Running', 'Inspection',
	'setup', 'loading', 'running', 'inspection'];
const REAGENT_NON_TERMINAL = ['Setup', 'Loading', 'Running', 'Inspection', 'Top Sealing', 'Storage',
	'setup', 'loading', 'running', 'inspection', 'top_sealing', 'storage'];

reagentBatchRecordSchema.index(
	{ 'robot._id': 1 },
	{ unique: true, partialFilterExpression: { status: { $in: REAGENT_PAGE_OWNED }, 'robot._id': { $exists: true } }, name: 'robot_active_unique' }
);
reagentBatchRecordSchema.index(
	{ deckId: 1 },
	{ unique: true, partialFilterExpression: { status: { $in: REAGENT_PAGE_OWNED }, deckId: { $exists: true } }, name: 'deck_active_unique' }
);
reagentBatchRecordSchema.index(
	{ trayId: 1 },
	{ unique: true, partialFilterExpression: { status: { $in: REAGENT_NON_TERMINAL }, trayId: { $exists: true } }, name: 'tray_active_unique' }
);

applySacredMiddleware(reagentBatchRecordSchema);

export const ReagentBatchRecord = mongoose.models.ReagentBatchRecord || mongoose.model('ReagentBatchRecord', reagentBatchRecordSchema, 'reagent_batch_records');
