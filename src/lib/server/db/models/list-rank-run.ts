import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * One row per person per ranking run of the daily list (hub PRD 13 §5).
 * Source for the daily cost cap, the manual re-rank limit and debugging.
 * Written only by src/lib/server/list/ranking.ts.
 */
const listRankRunSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		day: { type: String, required: true }, // lab day 'YYYY-MM-DD'
		userId: { type: String, required: true },
		trigger: { type: String, enum: ['cron', 'manual'], required: true },
		scope: { type: String, enum: ['person', 'all'], default: 'person' }, // 'all' = "Rank all now" / cron
		by: { type: String, default: null }, // username, or 'cron'
		mode: { type: String, enum: ['ai', 'rule'], required: true },
		model: { type: String, default: null }, // set only when a model call was made
		itemCount: { type: Number, default: 0 },
		inputTokens: { type: Number, default: 0 },
		outputTokens: { type: Number, default: 0 },
		costUsd: { type: Number, default: 0 },
		ok: { type: Boolean, default: true },
		error: { type: String, default: null },
		startedAt: Date,
		finishedAt: Date
	},
	{ collection: 'list_rank_runs', versionKey: false }
);
listRankRunSchema.index({ day: 1, userId: 1 });

export const ListRankRun =
	(mongoose.models.ListRankRun as mongoose.Model<any>) || mongoose.model('ListRankRun', listRankRunSchema);
