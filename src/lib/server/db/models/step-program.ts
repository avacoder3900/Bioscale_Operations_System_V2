import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Step Program (STEP-PROGRAM-1 §9.1) — one compiled, checked program for the
 * experimental Robot Arm Mode: every OT-2 move and arm play as steps on two
 * tracks ($lib/step-program/types StepProgram). `programJson` is the exact text
 * the runner downloads and hashes; `stamp` is sha256(programJson) hex.
 * Recompiles and Teach-page edits keep the _id and bump `version`.
 * Written only through $lib/server/step-program/service.
 */
const userRef = new Schema({ _id: String, username: String }, { _id: false });

const stepProgramSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		name: { type: String, required: true },
		robot: { type: new Schema({ _id: String, name: String, slot: String }, { _id: false }), required: true },
		// Real fills only (2026-12-07): BIMS writes 'wax' or 'reagent' (2026-12-10). 'dry' stays readable for records made before then.
		fluid: { type: String, enum: ['wax', 'reagent', 'dry'], required: true },
		carts: { type: Number, required: true },
		/** CompileOptions as compiled (recompile reuses them). */
		options: { type: Schema.Types.Mixed, required: true },
		/** The StepProgram as JSON text — the bytes the runner verifies against `stamp`. */
		programJson: { type: String, required: true },
		stamp: { type: String, required: true },
		/** CheckResult of the current programJson. */
		check: { type: Schema.Types.Mixed, required: true },
		version: { type: Number, default: 1 },
		archived: { type: Boolean, default: false },
		createdBy: { type: userRef, default: null },
		updatedBy: { type: userRef, default: null }
	},
	{ timestamps: true, minimize: false }
);

// Listed for scripts/ensure-indexes.ts (not created on boot).
stepProgramSchema.index({ 'robot._id': 1, archived: 1, updatedAt: -1 });

export const StepProgram = mongoose.models.StepProgram || mongoose.model('StepProgram', stepProgramSchema, 'step_programs');
