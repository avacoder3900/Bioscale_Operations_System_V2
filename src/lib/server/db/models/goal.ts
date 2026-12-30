import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * A goal (hub PRD 22): a short, explicit stream of work ("Build wax filling
 * system") with one main owner, created only by management. Tasks sit under it
 * through `kanban_tasks.goalId`. src/lib/server/goals/service.ts is the only writer.
 */
const person = { _id: String, username: String };

const goalSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		/** GOAL-001, from nextTrackingNumber('goal'). */
		number: { type: String },
		title: { type: String, required: true },
		/** What exists or is true when the goal is done. Required before a goal can be Now. */
		output: String,
		owner: { type: new Schema(person, { _id: false }), default: undefined },
		horizon: { type: String, enum: ['now', 'next', 'later'], default: 'next' },
		/** Order inside its horizon, lowest first. */
		rank: { type: Number, default: 0 },
		status: { type: String, enum: ['open', 'closed', 'dropped'], default: 'open' },
		planId: String,
		planHistory: [{ _id: false, planId: String, from: Date, to: Date }],
		/** When the current plan was attached (the `from` of its planHistory row later). */
		planSince: Date,
		/** Starts at 1; goes up each time management says the plan was wrong. */
		cycle: { type: Number, default: 1 },
		checks: [{ _id: false, at: Date, by: String, outcome: String, note: String }],
		/** True once the goal has been in Now: from then on a change to `output` needs a reason (PRD 22 R20). */
		everNow: Boolean,
		outputHistory: [{ _id: false, output: String, previous: String, changedAt: Date, changedBy: String, reason: String }],
		/** "Keep": a person looked at this Later goal and it stays (PRD 23 R14). */
		laterReviewedAt: Date,
		/** PRD 23 R21: the owner also does the tasks: a queued task with no planned person is pulled for the owner. Default false. */
		ownerDoesWork: Boolean,
		createdBy: { type: new Schema(person, { _id: false }), default: undefined },
		closedAt: Date,
		closedBy: String,
		closeNote: String
	},
	{ timestamps: true, collection: 'goals' }
);

goalSchema.index({ status: 1, horizon: 1, rank: 1 });
goalSchema.index({ 'owner._id': 1, status: 1 });
goalSchema.index({ number: 1 }, { unique: true, sparse: true });

export const Goal = (mongoose.models.Goal as mongoose.Model<any>) || mongoose.model('Goal', goalSchema, 'goals');
