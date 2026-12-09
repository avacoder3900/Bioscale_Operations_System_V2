import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Metrology run (2026-11-17): one test of one part on a metrology tool.
 *   kind 'program'     — a saved program's path, point by point
 *   kind 'manual'      — jog freely and record points as you go
 *   kind 'calibration' — limit-switch repeatability / distance calibration results
 * Points are appended as they are measured, so an interrupted run keeps what it got.
 * Once status leaves 'running' the run is closed: the API refuses further points.
 */
const pointSchema = new Schema(
	{
		idx: { type: Number, required: true },
		label: { type: String, default: '' },
		/** Commanded position, real um. */
		x: { type: Number, required: true },
		y: { type: Number, required: true },
		/** Where the firmware reported each axis after the move, real um. */
		actualX: { type: Number, default: null },
		actualY: { type: Number, default: null },
		value: { type: Number, default: null },
		/** Where value came from, and the raw laser burst behind it. */
		source: { type: String, enum: ['laser', 'typed', 'none'], default: 'typed' },
		mA: { type: Number, default: null },
		sd: { type: Number, default: null },
		n: { type: Number, default: null },
		note: { type: String, default: '' },
		at: { type: Date, required: true }
	},
	{ _id: false }
);

const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });

const metrologyRunSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		toolId: { type: String, required: true },
		kind: { type: String, enum: ['program', 'manual', 'calibration'], required: true },
		programId: { type: String, default: null },
		programName: { type: String, default: '' },
		programRevision: { type: Number, default: null },
		surface: { type: String, default: '' },
		/** Which part was tested: serial, lot, or free text. */
		partLabel: { type: String, default: '' },
		/** The expanded path as it was when the run started (program runs). */
		path: { type: [{ label: String, x: Number, y: Number }], default: [] },
		readingUnit: { type: String, default: 'um' },
		readingSource: { type: String, enum: ['laser', 'typed', 'none'], default: 'typed' },
		/** What the page did and what the tool answered, in order, for troubleshooting. */
		log: { type: [{ _id: false, at: Date, level: String, msg: String }], default: [] },
		/** The tool's calibration at the time of the run. */
		calibrationSnapshot: { type: Schema.Types.Mixed, default: null },
		points: { type: [pointSchema], default: [] },
		/** Calibration runs: the computed result (repeatability stats, scale, …). */
		result: { type: Schema.Types.Mixed, default: null },
		status: { type: String, enum: ['running', 'completed', 'aborted', 'failed'], default: 'running' },
		error: { type: String, default: '' },
		notes: { type: String, default: '' },
		startedAt: { type: Date, required: true },
		finishedAt: { type: Date, default: null },
		startedBy: { type: operatorRef, default: null }
	},
	{ timestamps: false, minimize: false, collection: 'metrology_runs' }
);

metrologyRunSchema.index({ toolId: 1, startedAt: -1 });
metrologyRunSchema.index({ programId: 1, startedAt: -1 });

export const MetrologyRun =
	mongoose.models.MetrologyRun || mongoose.model('MetrologyRun', metrologyRunSchema, 'metrology_runs');
