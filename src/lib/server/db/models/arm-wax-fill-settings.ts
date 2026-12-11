import mongoose, { Schema } from 'mongoose';

/**
 * ArmWaxFillSettings — one document (`_id: 'default'`) for the robot-arm wax
 * fill line (/manufacturing/cart-mfg/robot-arm/run).
 *
 * The arm feeds ONE cartridge at a time to an OT-2. With the stage protocol
 * (protocols/Wax_Filling_GEN7_ArmStage.py, which declares arm_cart_x/y/z)
 * the fill lands on the taught cart location (ArmWaxFillCalibration, taught
 * on the Stage calibration tab);
 * with the ordinary carriage protocol it fills `cartPosition` on `deckId`
 * (the legacy stopgap). The grab, withdraw and fail animations are Animate
 * move sets or sequences, chosen once and kept: the page only lets them change
 * after an explicit "Change animations", so a run never asks for them again.
 * The fail animation plays instead of the fill when the scan fails (the fail
 * route, see $lib/server/arm-wax-fill); it may be the same as the withdraw.
 *
 * 2026-10-30 (the speed work): `channels` picks which rows of the cart the
 * stage protocol fills (sent as the carriage line's row_pattern_0/1/2);
 * `chainGrab` plays a cart's withdraw and the next cart's grab as one arm
 * path. (`grabDuringProbe`, 2026-10-30 to 2026-11-06, is gone: the first grab
 * always waits for 'ARM CALIBRATED' — a successful probe with a tip on. Old
 * documents may still carry the field; it is ignored.)
 *
 * 2026-12-10: the Protocol mode is retired; the line runs as one Step Program
 * run. Experimental reads robotId, channels, gateVolumes, the three
 * animations, waxSourceLot, scanPresenceOnly, skipTipCalError,
 * cartPosition, useArmLink, stepRunOptions and conveyorPulseMs. `chainGrab`,
 * `armPiDrives`, `runModeByRobot` and `testMode` (Test Mode, gone 2026-12-10)
 * are kept on old documents and no longer read (the Step Program takes chainGrab from its own options).
 */
const animationRefSchema = new Schema(
	{
		kind: { type: String, enum: ['move_set', 'sequence'], required: true },
		id: { type: String, required: true },
		// Denormalised for display when the move set is later archived or renamed.
		name: String
	},
	{ _id: false }
);

const armWaxFillSettingsSchema = new Schema(
	{
		_id: { type: String, default: 'default' },
		/** OpentronsRobot._id of the OT-2 the arm feeds. */
		robotId: String,
		/** 1-based deck position the protocol fills (`resume_cartridge`), default 1. */
		cartPosition: { type: Number, default: 1 },
		/**
		 * Setup's Wax Lot (back 2026-12-10): the wax wizard's lot key ($lib/server/manufacturing/wax-lots).
		 * An Experimental Start needs it; it is copied onto the StepProgramRun and its WaxFillingRun, and
		 * from there onto each filled cart's waxFilling.waxSourceLot.
		 */
		waxSourceLot: String,
		/**
		 * Setup's Fill (2026-12-10): which fill the line runs. Wax uses the Wax Lot;
		 * Reagent uses the three fields below ($lib/server/manufacturing/reagent-choices).
		 */
		fillKind: { type: String, enum: ['wax', 'reagent'], default: 'wax' },
		/** Reagent only: AssayDefinition._id from the reagent wizard's assay list. Null on a Research Run. */
		assayTypeId: { type: String, default: null },
		/** Reagent only: a Research Run needs no assay (the wizard's research path). */
		isResearch: { type: Boolean, default: false },
		/**
		 * Reagent only, the Fill Lot step (2026-12-10, the reagent wizard's): the reagent lot picked
		 * (reagentLotId; '' with a fill lot = non-calibrated) and today's fill lot it opened or joined at
		 * pick time ($lib/server/manufacturing/fill-lot-choice). fillLotDay is the lab day (YYYYMMDD) of the
		 * choice: a choice from an earlier day is not used (the page and Start take today's default).
		 * Null fillLotId with a day = "No fill lot" picked that day.
		 */
		fillLotDay: { type: String, default: null },
		fillLotId: { type: String, default: null },
		fillLotNumber: { type: String, default: null },
		reagentLotId: { type: String, default: null },
		reagentLotNumber: { type: String, default: null },
		/** Reagent only: the Batch Note (the wizard's), written on each cart an arm reagent run fills on the day it was saved. */
		batchNote: {
			type: new Schema(
				{
					noteId: String,
					body: String,
					author: { _id: String, username: String },
					savedAt: Date
				},
				{ _id: false }
			),
			default: null
		},
		/**
		 * Which channels (rows of four wax holes) the stage fill does. On the stage the
		 * cart has one taught orientation: C = row X (the first row from the taught
		 * hole), B = row W, A = row V. Sent to the protocol as row_pattern_0/1/2.
		 */
		channels: {
			// Defaults (Alejandro, 2026-11-04): channel A only — C and B off.
			c: { type: Boolean, default: false },
			b: { type: Boolean, default: false },
			a: { type: Boolean, default: true }
		},
		/**
		 * Wax per gate, µL (2026-11-09), sent to the stage protocol as vol_gate1…4.
		 * Defaults are the carriage line's ($lib/robot-arm/gate-volumes); a document
		 * saved before this reads as those defaults.
		 */
		gateVolumes: {
			g1: { type: Number, default: 1.8 },
			g2: { type: Number, default: 2.2 },
			g3: { type: Number, default: 2.2 },
			g4: { type: Number, default: 2.2 }
		},
		/** Protocol mode only (retired 2026-12-10), no longer read: between carts the withdraw and the next grab played as ONE arm path. */
		chainGrab: { type: Boolean, default: true },
		/**
		 * Robot calls go through the arm Pi's USB-B cable link to the OT-2 when it is
		 * up (2026-11-06); off = the Mongo queue only.
		 */
		useArmLink: { type: Boolean, default: true },
		/**
		 * Protocol mode only (retired 2026-12-10), no longer read: the arm Pi drove the
		 * loop's steps (2026-11-06; on by default since 2026-11-16).
		 */
		armPiDrives: { type: Boolean, default: true },
		/**
		 * Barcode present only (Alejandro, 2026-11-06): the scan only asks whether a
		 * barcode is there. Any barcode passes — unknown cart, bucket label, any
		 * status — nothing is looked up, the cart is not put on the wax run and
		 * not advanced; only an empty read takes the fail route.
		 */
		scanPresenceOnly: { type: Boolean, default: false },
		/**
		 * Skip Tip Calibration Error (Alejandro, 2026-12-09): the tip probe makes its usual moves but the
		 * calibrator's switches are stood in for, clicking where the last real calibration found them, so a
		 * run without a real tip goes through every step without stopping at No Tip Detected.
		 */
		skipTipCalError: { type: Boolean, default: false },
		/**
		 * Default conveyor belt pulse (BCM 22 on the arm Pi), ms. Set from the Robot
		 * Arm Conveyor tab's Save button (2026-11-04); kept here because the belt
		 * controls are moving into Wax fill.
		 */
		conveyorPulseMs: { type: Number, default: 600 },
		conveyorPulseChangedBy: { _id: String, username: String },
		grabAnimation: animationRefSchema,
		withdrawAnimation: animationRefSchema,
		/** Plays when a cycle takes the fail route (today: the scan failed). May equal the withdraw animation. */
		failAnimation: animationRefSchema,
		/**
		 * Run Mode per OT-2 (STEP-PROGRAM-1 §9.4, 2026-12-04): robotId → 'protocol' |
		 * 'step-program'. Kept on old documents and no longer read or written: since
		 * 2026-12-10 every robot runs the Step Program (Protocol mode retired).
		 */
		runModeByRobot: { type: Map, of: { type: String, enum: ['protocol', 'step-program'] }, default: undefined },
		/**
		 * The Step Program run's own settings (Run tab ▸ Setup ▸ Run Mode, saved with
		 * Setup on each change).
		 */
		stepRunOptions: {
			type: new Schema(
				{
					cartCheck: { type: String, enum: ['live', 'prefetched'], default: 'prefetched' },
					cartCheckMaxAgeS: { type: Number, default: 1800 },
					/** Touch Tip Speed, mm/s (1–80). */
					touchTipSpeed: { type: Number, default: 60 },
					/** Touch Tip Radius, fraction of the well radius (0.1–1). */
					touchTipRadius: { type: Number, default: 1 },
					/** Lift Mode: 'home' (Z home every lift) or 'safeHeight' (straight rise to safeTravelZ). */
					liftMode: { type: String, enum: ['home', 'safeHeight'], default: 'safeHeight' },
					/** Safe Travel Z, tip end, mm (130–149). */
					safeTravelZ: { type: Number, default: 140 },
					/** Rows filled per trip to the wax tube (1 or 2). */
					rowsPerTrip: { type: Number, enum: [1, 2], default: 2 }
				},
				{ _id: false }
			),
			default: undefined
		},
		animationsChangedAt: Date,
		animationsChangedBy: { _id: String, username: String },
		updatedBy: { _id: String, username: String }
	},
	{ timestamps: true }
);

export const ArmWaxFillSettings =
	mongoose.models.ArmWaxFillSettings ||
	mongoose.model('ArmWaxFillSettings', armWaxFillSettingsSchema, 'arm_wax_fill_settings');
