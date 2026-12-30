import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Weekly newsletter (hub PRD 14 §7). One issue per week, keyed by the Monday of
 * that week in lab time. Generation leaves a draft; a signed-in admin publishes.
 * Written only by src/lib/server/newsletter/service.ts.
 *
 * `sources` are the records the issue was written from (end-of-day notes,
 * finalized plans, meetings with decisions, finished tasks). Nothing here comes
 * from subjects, app users, sessions, users or integrations.
 */
const sourceSchema = new Schema(
	{
		ref: { type: String, required: true }, // 'S1' … as cited in the markdown
		kind: { type: String, enum: ['eod', 'meeting', 'plan', 'task', 'experiment'], required: true },
		id: { type: String, required: true },
		label: { type: String, required: true },
		href: { type: String, required: true }
	},
	{ _id: false }
);

const newsletterSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		week: { type: String, required: true }, // Monday, 'YYYY-MM-DD' (lab time)
		weekEnd: { type: String, required: true }, // Sunday, 'YYYY-MM-DD'
		title: { type: String, required: true },
		markdown: { type: String, required: true },
		sources: { type: [sourceSchema], default: [] },
		status: { type: String, enum: ['draft', 'published'], default: 'draft' },
		generatedAt: { type: Date, required: true },
		generatedBy: { type: String, default: null }, // username, or 'cron'
		trigger: { type: String, enum: ['cron', 'manual'], default: 'manual' },
		llmUsed: { type: Boolean, default: false },
		model: { type: String, default: null }, // set only when a model wrote the issue
		llmError: { type: String, default: null }, // why the plain listing was used instead
		counts: { type: Schema.Types.Mixed, default: null }, // how many of each kind of item went in
		editedAt: { type: Date, default: null },
		editedBy: { type: String, default: null },
		publishedAt: { type: Date, default: null },
		publishedBy: { type: String, default: null }
	},
	{ timestamps: true, collection: 'newsletters', versionKey: false }
);

// One issue per week. Indexes are not built on boot (scripts/ensure-indexes.ts);
// the service also checks for an existing issue before it writes.
newsletterSchema.index({ week: 1 }, { unique: true });
newsletterSchema.index({ status: 1, week: -1 });

export const Newsletter =
	(mongoose.models.Newsletter as mongoose.Model<any>) || mongoose.model('Newsletter', newsletterSchema, 'newsletters');
