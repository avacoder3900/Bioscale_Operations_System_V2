import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

export const ROUTINE_KINDS = ['cleaning', 'pm', 'supply'] as const;

/**
 * Who shares a kind of routine work, in turn order (hub PRD 12).
 * `cursor` only goes up; the next person is memberIds[cursor % memberIds.length].
 */
const routineRosterSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	kind: { type: String, enum: ROUTINE_KINDS, required: true },
	memberIds: { type: [String], default: [] },
	cursor: { type: Number, default: 0 },
	isActive: { type: Boolean, default: true },
	// 'YYYY-MM-DD' lab days, inclusive.
	away: [{
		_id: { type: String, default: () => generateId() },
		userId: String,
		from: String,
		to: String,
		note: String
	}],
	updatedBy: { _id: String, username: String }
}, { timestamps: true });

// One active roster per kind.
routineRosterSchema.index({ kind: 1 }, { unique: true, partialFilterExpression: { isActive: true } });

export const RoutineRoster =
	mongoose.models.RoutineRoster ||
	mongoose.model('RoutineRoster', routineRosterSchema, 'routine_rosters');

/** One document per kind per lab day ('<kind>:<YYYY-MM-DD>'); repeated runs update it. */
const routineRunSchema = new Schema({
	_id: { type: String, required: true },
	kind: { type: String, enum: ROUTINE_KINDS, required: true },
	dateKey: { type: String, required: true },
	firstRanAt: Date,
	lastRanAt: Date,
	runs: { type: Number, default: 0 },
	// created / redated / toHolding add up over the day's runs; skipped is the last run's.
	created: { type: Number, default: 0 },
	skipped: { type: Number, default: 0 },
	redated: { type: Number, default: 0 },
	toHolding: { type: Number, default: 0 },
	lastBy: String,
	// PRD 12 calls this `errors`; that name is reserved on Mongoose documents.
	runErrors: { type: [String], default: [] }
});

routineRunSchema.index({ kind: 1, dateKey: -1 });

export const RoutineRun =
	mongoose.models.RoutineRun ||
	mongoose.model('RoutineRun', routineRunSchema, 'routine_runs');
