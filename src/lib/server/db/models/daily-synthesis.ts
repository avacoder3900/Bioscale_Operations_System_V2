import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Nightly synthesis (hub PRD 18). One document per lab day: what happened, in
 * plain words, and proposals for tomorrow's lists. A draft changes nothing on
 * anyone's list; a manager accepts, edits or rejects each proposal on
 * /list/morning and applies the accepted ones.
 * Written only by src/lib/server/synthesis/service.ts.
 *
 * Built from voice notes, the session trail, list changes in the audit log and
 * the open lists. Nothing here comes from subjects, app users, sessions or keys.
 */
const personSchema = new Schema(
	{
		username: { type: String, required: true },
		did: { type: [String], default: [] },
		doing: { type: [String], default: [] },
		blocked: { type: [String], default: [] },
		reported: { type: Boolean, default: false }
	},
	{ _id: false }
);

const proposalSchema = new Schema(
	{
		id: { type: String, required: true }, // 'p1' …, stable inside one draft
		type: {
			type: String,
			// nightly-v1 (PRD 18), then the goal-aware types of nightly-v2 (PRD 25).
			enum: [
				'mark_done', 'follow_up', 'add_task', 'assign', 'move_to_holding', 'set_waiting', 'reorder', 'needs_detail',
				'attach_to_goal', 'pull_to_now', 'hold_back', 'size', 'split', 'pair', 'goal_check', 'suggest_goal'
			],
			required: true
		},
		taskId: { type: String, default: null },
		username: { type: String, default: null },
		goalId: { type: String, default: null }, // PRD 25: the goal it serves or is about
		payload: { type: Schema.Types.Mixed, default: {} },
		reason: { type: String, default: '' },
		sources: { type: [String], default: [] }, // input ids ('n1', 'h3', 'c12')
		decision: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
		editedPayload: { type: Schema.Types.Mixed, default: null },
		appliedAt: { type: Date, default: null },
		applyError: { type: String, default: null }
	},
	{ _id: false }
);

const dailySynthesisSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		day: { type: String, required: true }, // lab day, 'YYYY-MM-DD'
		status: { type: String, enum: ['draft', 'reviewed', 'skipped'], default: 'draft' },
		mode: { type: String, enum: ['ai', 'fallback'], default: 'fallback' },
		promptVersion: { type: String, default: null },
		summary: {
			type: new Schema(
				{
					headline: { type: String, default: '' },
					byPerson: { type: [personSchema], default: [] },
					decisions: {
						type: [new Schema({ text: String, by: { type: String, default: null }, source: { type: String, default: null } }, { _id: false })],
						default: []
					},
					risks: { type: [String], default: [] },
					// PRD 25: each goal in Now: what moved, what is next, what blocks it.
					byGoal: {
						type: [
							new Schema(
								{ goalId: String, number: { type: String, default: null }, title: { type: String, default: '' }, moved: { type: [String], default: [] }, next: { type: [String], default: [] }, blocked: { type: [String], default: [] } },
								{ _id: false }
							)
						],
						default: []
					}
				},
				{ _id: false }
			),
			default: () => ({})
		},
		proposals: { type: [proposalSchema], default: [] },
		/** The input lines the proposals and decisions cite, kept so the review page can quote them. */
		sourceLines: {
			type: [new Schema({ id: String, label: String, text: String }, { _id: false })],
			default: []
		},
		inputCut: { type: Boolean, default: false },
		dropped: { type: Number, default: 0 },
		model: { type: String, default: null },
		costUsd: { type: Number, default: null },
		tokens: { type: Schema.Types.Mixed, default: null }, // { input, output }
		llmError: { type: String, default: null }, // why the fallback was used
		trigger: { type: String, enum: ['cron', 'manual'], default: 'cron' },
		reviewTaskId: { type: String, default: null },
		/** Hub PRD 30 R4: review voice notes attached to this draft, oldest first. */
		reviewNoteIds: { type: [String], default: [] },
		/**
		 * Hub PRD 30 R13: the spoken review, for the record: what was said
		 * (`dictations`), what was understood (`instructions`, each with the
		 * words it came from, and `removedAt` / `appliedAt` / `applyError`), the
		 * sentences nobody could place (`unclear`) and who was told (`notified`).
		 * Written only by src/lib/server/synthesis/review-voice.ts.
		 */
		review: { type: Schema.Types.Mixed, default: null },
		/**
		 * Hub PRD 30 R19, R21: the session the review is talked through in: { id, name, requestedBy, at }.
		 * Only this session may write the proposed instruction list. Written only by
		 * src/lib/server/synthesis/review-session.ts.
		 */
		reviewSession: { type: Schema.Types.Mixed, default: null },
		applyingAt: { type: Date, default: null }, // short lock while accepted proposals are applied
		reviewedBy: { type: String, default: null },
		reviewedAt: { type: Date, default: null },
		/** Hub PRD 30 R12: who was told their list changed when the day was applied. */
		notified: { type: [new Schema({ username: String, count: Number }, { _id: false })], default: [] }
	},
	{ timestamps: true, collection: 'daily_syntheses', versionKey: false }
);

// One per day. Indexes are not built on boot (scripts/ensure-indexes.ts); the
// service also looks for the day's document before it writes.
dailySynthesisSchema.index({ day: 1 }, { unique: true });

export const DailySynthesis =
	(mongoose.models.DailySynthesis as mongoose.Model<any>) || mongoose.model('DailySynthesis', dailySynthesisSchema, 'daily_syntheses');
