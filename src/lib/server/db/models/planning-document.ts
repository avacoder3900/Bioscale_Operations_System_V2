import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * KB2-27 — immortalized strategy documents. A PlanningDocument is the
 * finalized output of a Claude-app workshop (e.g. "Fall 2026 Roadmap — v4"),
 * filed verbatim with a timestamp BEFORE the tasks it spawns are captured, so
 * every spawned task can carry `source: 'plan'` + `sourceRef: 'plan:<_id>'`
 * and provenance is queryable both ways.
 *
 * Append-mostly: `content` is never edited after filing — file a new version
 * and let `supersedes` chain them. The only in-place mutation is the
 * active → superseded status flip when a successor is filed.
 *
 * Hub PRD 14 C1: a plan can also start as a `draft` (proposed from a meeting
 * note, or started by hand). A draft is editable: its goal, deliverable and
 * steps live in the fields below and `content` is re-rendered from them on
 * every save. A person finalizes it (status → active); from then on it is
 * immutable like any filed plan, and each step has become a list item with
 * `sourceRef: 'plan:<_id>'`. Every field added for drafts is optional, so
 * plans filed through kanban_file_plan are unchanged.
 */
const planStepSchema = new Schema(
	{
		title: { type: String, default: '' },
		description: { type: String, default: '' },
		doneWhen: { type: String, default: '' },
		/** Username of the person who does the step; empty = Holding. */
		ownerUsername: { type: String, default: null },
		/** The list item this step became at Finalize. */
		taskId: { type: String, default: null }
	},
	{ _id: false }
);

const planningDocumentSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		title: { type: String, required: true },
		version: String, // free string, e.g. "v4"
		content: { type: String, required: true }, // full markdown, verbatim
		context: String, // one-para: what question the workshop answered
		status: { type: String, enum: ['draft', 'active', 'superseded'], default: 'active' },
		supersedes: String, // PlanningDocument _id this one replaces
		authoredBy: String, // human username the workshop was on behalf of
		filedVia: { type: String, enum: ['mcp', 'ui', 'agent-api', 'voice'], default: 'mcp' },
		// KB2-39: the milestone task this plan workshopped. A plan and a chain
		// are the same object at two moments (rationale vs live DAG) — this is
		// the link that collapses them. Set at filing (kanban_file_plan
		// milestoneId) or by scripts/backfill-plan-milestones.ts.
		milestoneId: String,
		// Hub PRD 14 C1 (all optional).
		/** The meeting voice note this plan was proposed from. */
		sourceMemoId: String,
		goal: String,
		deliverable: String,
		steps: { type: [planStepSchema], default: undefined },
		/** Who reviews the draft, and the "Review plan: …" item on their list (C4). */
		reviewer: { type: new Schema({ _id: String, username: String }, { _id: false }), default: undefined },
		reviewTaskId: String,
		finalizedAt: Date,
		finalizedBy: { type: new Schema({ _id: String, username: String }, { _id: false }), default: undefined },
		/** Set while Finalize is creating the items, so two clicks cannot both create them. */
		finalizingAt: Date
	},
	{ timestamps: true }
);

planningDocumentSchema.index({ status: 1, createdAt: -1 });
planningDocumentSchema.index({ milestoneId: 1 });
planningDocumentSchema.index({ sourceMemoId: 1 });

export const PlanningDocument =
	mongoose.models.PlanningDocument ||
	mongoose.model('PlanningDocument', planningDocumentSchema, 'planning_documents');
