import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

export const PM_TARGET_TYPES = ['equipment', 'area', 'spu', 'other'] as const;
export const PM_TRIGGER_KINDS = ['calendar', 'usage', 'calibration_due'] as const;
export const PM_COUNTERS = ['equipment.usageLog', 'manual'] as const;

/**
 * A preventive-maintenance obligation (hub PRD 12 §6.8). Generalises
 * `cleaning_schedules` from "an area, on a calendar" to "a target, on a trigger":
 *
 *   calendar         same frequency shape as cleaning; expanded by recurrence.ts
 *   usage            due when the counter has grown by `every` since `lastCount`
 *   calibration_due  due `leadDays` before the newest CalibrationRecord's nextCalibrationDue
 *
 * The discriminators are named `kind`, as in cleaning-schedule.ts; the target's
 * own `type` key is declared the long way so Mongoose reads it as a field.
 */
const pmScheduleSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	title: { type: String, required: true },
	instructions: String,
	target: {
		type: { type: String, enum: PM_TARGET_TYPES, default: 'other' },
		id: String,
		name: String
	},
	trigger: {
		kind: { type: String, enum: PM_TRIGGER_KINDS, required: true },
		// calendar
		frequency: {
			kind: { type: String, enum: ['daily', 'weekly', 'monthly'] },
			interval: { type: Number, min: 1 },
			daysOfWeek: { type: [Number], default: undefined },
			dayOfMonth: Number
		},
		startDate: String, // 'YYYY-MM-DD' lab day
		endDate: String,
		// usage
		counter: { type: String, enum: PM_COUNTERS },
		every: Number,
		lastCount: Number, // the counter at the last sign-off
		currentCount: Number, // the reading, for counter 'manual'
		// calibration_due
		leadDays: Number,
		intervalDays: Number // sign-off sets the next due date this many days out
	},
	assignedTo: { _id: String, username: String },
	checklist: [{
		_id: { type: String, default: () => generateId() },
		text: String,
		requiresValue: { type: Boolean, default: false },
		unit: String
	}],
	isActive: { type: Boolean, default: true },
	createdBy: { _id: String, username: String }
}, { timestamps: true });

pmScheduleSchema.index({ isActive: 1, 'target.type': 1, 'target.id': 1 });

export const PmSchedule =
	mongoose.models.PmSchedule || mongoose.model('PmSchedule', pmScheduleSchema, 'pm_schedules');

/**
 * One per occurrence, like `cleaning_records`. `draft` holds checklist values
 * typed in before the sign-off; the generator and the history ignore drafts.
 * The ids of anything the sign-off wrote elsewhere are kept so a reopen can
 * take exactly those back out.
 */
const pmRecordSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	scheduleId: { type: String, required: true },
	dueDate: { type: String, required: true }, // 'YYYY-MM-DD' = the item's occurrence date
	title: String,
	target: {
		type: { type: String },
		id: String,
		name: String
	},
	triggerKind: String,
	status: { type: String, enum: ['completed', 'skipped', 'draft'], required: true },
	completedBy: { _id: String, username: String },
	completedAt: Date,
	notes: String,
	checklistResults: [{
		_id: false,
		itemId: String,
		text: String,
		done: Boolean,
		value: String,
		unit: String
	}],
	calibrationRecordId: String, // calibration_due: the CalibrationRecord this sign-off wrote
	serviceRecordId: String, // spu target: the closed ServiceRecord this sign-off wrote
	equipmentUsageLogId: String, // equipment target: the usageLog entry this sign-off wrote
	usage: { previousLastCount: Number, countAtSignOff: Number }
}, { timestamps: true });

pmRecordSchema.index({ scheduleId: 1, dueDate: 1 }, { unique: true });
pmRecordSchema.index({ status: 1, completedAt: -1 });

export const PmRecord =
	mongoose.models.PmRecord || mongoose.model('PmRecord', pmRecordSchema, 'pm_records');
