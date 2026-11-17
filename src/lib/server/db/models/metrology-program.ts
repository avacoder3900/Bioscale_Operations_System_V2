import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Metrology test program (2026-11-17): the saved motion path for testing one kind of surface /
 * part on a metrology tool. Either a grid (raster, row by row in Y) or an explicit point list,
 * which is what "save recorded points as a program" produces from a manual jog session.
 * Positions are real micrometres. Every run snapshots the expanded path, so editing a program
 * never changes what an earlier run says it did.
 */
const pointSchema = new Schema(
	{
		label: { type: String, default: '' },
		x: { type: Number, required: true },
		y: { type: Number, required: true }
	},
	{ _id: false }
);

const operatorRef = new Schema({ _id: { type: String }, username: { type: String } }, { _id: false });

const metrologyProgramSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		toolId: { type: String, required: true },
		name: { type: String, required: true },
		/** The surface / part this program tests. */
		surface: { type: String, default: '' },
		description: { type: String, default: '' },
		kind: { type: String, enum: ['grid', 'points'], required: true },
		grid: {
			x0: { type: Number, default: 0 },
			x1: { type: Number, default: 0 },
			dx: { type: Number, default: 1000 },
			y0: { type: Number, default: 0 },
			y1: { type: Number, default: 0 },
			dy: { type: Number, default: 1000 }
		},
		points: { type: [pointSchema], default: [] },
		/** null = the tool's default settle. */
		settleMs: { type: Number, default: null },
		/** 'prompt' waits for the operator to enter a reading at each point; 'dwell' only pauses. */
		readingMode: { type: String, enum: ['prompt', 'dwell'], default: 'prompt' },
		readingUnit: { type: String, default: 'um' },
		/** Bumped on every edit; runs record which revision they ran. */
		revision: { type: Number, default: 1 },
		archived: { type: Boolean, default: false },
		createdBy: { type: operatorRef, default: null },
		updatedBy: { type: operatorRef, default: null }
	},
	{ timestamps: true, minimize: false, collection: 'metrology_programs' }
);

metrologyProgramSchema.index({ toolId: 1, archived: 1, name: 1 });

export const MetrologyProgram =
	mongoose.models.MetrologyProgram || mongoose.model('MetrologyProgram', metrologyProgramSchema, 'metrology_programs');
