import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';
import {
	ALL_STATUSES,
	ITEM_TYPES,
	CLASSES_OF_SERVICE,
	SIZE_CLASSES,
	ORIGINS
} from '../../../shared/kanban-status.js';
import { LIST_STATUSES } from '../../../shared/list-status.js';

const operatorRef = { _id: String, username: String };

/**
 * Two-tier kanban task. See docs/prds/KB2-00-OVERVIEW.md + KB2-01.
 * Status writes go through src/lib/server/kanban/transition.ts ONLY —
 * tier is derived from status (tierOf), never stored.
 */
const kanbanTaskSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	// KB2-20: human-facing tracking number, e.g. TASK-001. Allocated once at
	// capture from the atomic KanbanCounter; never reused, never renumbered.
	// Cosmetic identity only — `_id` stays the key for every relation/route.
	trackingNumber: { type: String },
	title: { type: String, required: true },
	description: String,
	status: { type: String, enum: ALL_STATUSES, default: 'captured' },
	// Strict ordinal, no ties. Scope (KB2-16): Tier 1 = one global list; Tier 2 = the global ready order. 0 = unranked.
	rank: { type: Number, default: 0 },
	itemType: { type: String, enum: ITEM_TYPES, default: 'deliverable' },
	classOfService: { type: String, enum: CLASSES_OF_SERVICE, default: 'standard' },
	sizeClass: { type: String, enum: SIZE_CLASSES }, // set at processing (KB2-03); replaces taskLength
	// KB2-27: workshopped estimate in working days (Claude-app ↔ MCP). Rung 1 of
	// the scheduler's ladder; checked against actuals (wipDate→completedDate).
	// KB2-31: estimateDays is DURATION (calendar-shaped: drives CPM chain dates).
	estimateDays: Number,
	// KB2-31: hands-on team effort in working days, when it differs from
	// duration (elapsed-time tasks: incubations, at-home testing). The capacity
	// clamp + measured velocity + calibration consume effortDays ?? estimateDays
	// so long experiments stop eating fictional team-weeks.
	effortDays: Number,
	origin: { type: String, enum: ORIGINS, default: 'planned' },
	spawnedFrom: String, // task that was in wip when this option was captured (provenance, ≠ parentTaskId)
	// KB2-16: the project subdoc and board discriminator are gone — tags carry both jobs.
	assignee: operatorRef,
	// KBV2 (Kanban v2 people board, test/kanban-v2): the work stream this task
	// belongs to, in the owner's words ("optical bench", "deck calibration").
	// Free text on purpose — voice memos name projects loosely; tags keep their
	// KB2-16 job. The task's FINAL OUTPUT is dor.deliverable (same meaning).
	project: String,
	// KBV2: the 3–4 checkpoints on the way to the final output. Voice memos
	// update these one memo at a time (src/lib/server/kanban/memo.ts).
	deliverables: [{
		_id: { type: String, default: () => generateId() },
		title: { type: String, required: true },
		status: { type: String, enum: ['pending', 'in_progress', 'done'], default: 'pending' },
		note: String, // latest progress note
		updatedAt: Date,
		updatedBy: String, // username
		memoId: String // memo that last touched it, if any
	}],
	// KBV2: order inside the assignee's column on the people board. Personal
	// arrangement only — NOT the ready-queue rank, which stays `rank`.
	personRank: { type: Number, default: 0 },
	// KBV2: the voice memo that last changed this task, and when it was applied.
	// The people board highlights the tasks its latest memo touched.
	lastMemoId: String,
	lastMemoAt: Date,
	dueDate: Date,
	tags: [String],
	source: String,
	sourceRef: String,
	statusChangedAt: Date,
	// Per-status stamps (transition service writes; STATUS_DATE_FIELD maps status → field)
	processedDate: Date,
	declinedDate: Date,
	readyDate: Date,
	wipDate: Date,
	waitingDate: Date,
	blockedDate: Date,
	reviewDate: Date,
	completedDate: Date,
	committedAt: Date, // first entry into Tier 2 — the commitment timestamp
	waitingReason: String,
	waitingOn: String,
	waitingUntil: Date,
	blockedReason: String,
	declineReason: String,
	// Definition of Ready (KB2-03/KB2-12; handoffBrief is the software-board coding-agent brief, KB2-08).
	// deliverable = what will exist/be true when this is done + how you'd verify it (one field,
	// collapsed from the old outcome + acceptanceCriteria pair — KB2-12 addendum 2026-08-03).
	dor: {
		deliverable: String,
		handoffBrief: String
	},
	// Spike fields (KB2-07): question required at creation, outcome at close
	spike: {
		question: String,
		timebox: { amount: Number, unit: { type: String, enum: ['hours', 'days'] } },
		outcome: String
	},
	// Last commitment-point crossing (KB2-02)
	replenishment: { eventId: String, promotedBy: String, promotedAt: Date },
	comments: [{
		_id: { type: String, default: () => generateId() },
		content: String, createdAt: Date, createdBy: operatorRef
	}],
	parentTaskId: String,
	// KB2-20: explicit, typed task-to-task links. Stored one-way on the task
	// that declares the relationship; the reverse direction is derived at read
	// time so a link can never be half-written.
	//   blocks     — this task must finish before `taskId` can start
	//   blocked_by — `taskId` must finish before this one can start
	//   relates_to — soft association, no scheduling meaning
	//   follows    — this task is the follow-up of `taskId` (hub PRD 14 B); the
	//                reverse reads "Followed By" on the finished task
	links: [{
		_id: { type: String, default: () => generateId() },
		taskId: { type: String, required: true },
		type: { type: String, enum: ['blocks', 'blocked_by', 'relates_to', 'follows'], default: 'relates_to' },
		note: String,
		createdAt: { type: Date, default: Date.now },
		createdBy: String // username
	}],
	transitions: [{
		_id: { type: String, default: () => generateId() },
		fromStatus: String, toStatus: String,
		changedBy: String, // username — kept name for back-compat reads
		via: String, // 'ui' | 'mcp' | 'agent-api' | 'system'
		reason: String,
		timestamp: { type: Date, default: Date.now }
	}],
	activityLog: [{
		_id: { type: String, default: () => generateId() },
		action: String, details: Schema.Types.Mixed, createdAt: Date, createdBy: String
	}],
	proposals: [{
		_id: { type: String, default: () => generateId() },
		proposedBy: String, proposalType: String,
		details: String, suggestedActions: [String],
		decision: { type: String, enum: ['pending', 'approved', 'edited', 'vetoed'] },
		decidedBy: String, editNotes: String, vetoReason: String, batchId: String,
		createdAt: Date, decidedAt: Date
	}],
	// Hub daily list (hub PRD 00-contracts). All optional so old documents stay
	// valid. src/lib/server/list/service.ts is the only writer; it dual-writes
	// the legacy `status` above (LEGACY_STATUS_FOR) without the transition gates.
	listStatus: { type: String, enum: LIST_STATUSES },
	onListSince: Date, // when it landed on the current assignee's list (reset on reassignment)
	workMode: { type: String, enum: ['agent', 'hands_on', 'either'], default: 'either' },
	workArea: { type: String, enum: ['none', 'bims', 'firmware', 'analysis', 'docs'], default: 'none' },
	routine: { kind: { type: String, enum: ['cleaning', 'pm', 'supply'] }, scheduleId: String, occurrenceDate: String }, // 'YYYY-MM-DD'
	listPriority: Number, // 0–100 from the morning ranking pass; null = unranked
	priorityReason: String, // one sentence, shown on the item
	managerPinned: { type: Boolean, default: false }, // a manager put it at the top; ranking never moves it down
	// Hub PRD 13 (morning ranking, pairing, review). All optional.
	rankedAt: Date, // when listPriority was last written
	rankedBy: String, // 'ai:<model>', 'rule' or a username
	handOrderedOn: String, // lab day 'YYYY-MM-DD' the list was last re-ordered by hand
	pinnedBy: String,
	pinnedAt: Date,
	reviewerId: String, // who should review agent work on this item
	// Present only on review items (one per agent session). Never write review: null.
	review: { type: new Schema({ ofTaskId: String, sessionId: String, reviewerId: String }, { _id: false }), default: undefined },
	// Goals (hub PRD 22 R2, PRD 23). All optional; a task with none of them behaves as before.
	goalId: String, // the goal this task sits under
	goalOrder: Number, // order inside the goal, lowest first
	// Who it goes to when it is pulled onto a list; unset = the goal's owner.
	plannedFor: { type: new Schema({ _id: String, username: String }, { _id: false }), default: undefined },
	// Only meaningful for a task with no goal that sits in holding; unset reads as 'later'.
	horizon: { type: String, enum: ['next', 'later'] },
	// PRD 23 R20: working days the task spent in doing, written when it is marked done (quarter-day steps).
	actualDays: Number,
	laterReviewedAt: Date, // "Keep" on a flagged Later item (PRD 23 R14)
	// Work someone asked for another person during the day: placed by the next night's plan (PRD 23 R9).
	pendingPlacement: { type: new Schema({ by: String, at: Date }, { _id: false }), default: undefined },
	archived: { type: Boolean, default: false },
	archivedAt: Date,
	createdBy: String
}, { timestamps: true });

kanbanTaskSchema.index({ status: 1, rank: 1 });
kanbanTaskSchema.index({ 'assignee._id': 1, status: 1 });
kanbanTaskSchema.index({ tags: 1 });
kanbanTaskSchema.index({ 'assignee._id': 1, personRank: 1 });
kanbanTaskSchema.index({ archived: 1, archivedAt: -1 });
kanbanTaskSchema.index({ parentTaskId: 1 });
// Sparse+unique: legacy tasks with no number stay legal, new ones can't collide.
kanbanTaskSchema.index({ trackingNumber: 1 }, { unique: true, sparse: true });
kanbanTaskSchema.index({ 'links.taskId': 1 });
kanbanTaskSchema.index({ spawnedFrom: 1 });
// wip-mtime watermark poll: findOne().sort({updatedAt:-1}) every few seconds
// per open board — needs this or it full-scans + in-memory-sorts every poll
// (Atlas query-targeting alert, 2026-07-31).
kanbanTaskSchema.index({ updatedAt: -1 });
// archive cron + status-scoped time reads
kanbanTaskSchema.index({ status: 1, archived: 1, statusChangedAt: 1 });

// Hub daily list: one person's list in order; one routine item per schedule occurrence.
kanbanTaskSchema.index({ listStatus: 1, 'assignee._id': 1, personRank: 1 });
kanbanTaskSchema.index(
	{ 'routine.scheduleId': 1, 'routine.occurrenceDate': 1 },
	{ unique: true, partialFilterExpression: { 'routine.scheduleId': { $exists: true } } }
);
// Hub PRD 13: one review item per agent session; review items of an original item.
kanbanTaskSchema.index(
	{ 'review.sessionId': 1 },
	{ unique: true, partialFilterExpression: { 'review.sessionId': { $exists: true } } }
);
kanbanTaskSchema.index({ 'review.ofTaskId': 1 }, { sparse: true });
// Hub PRD 22: a goal's tasks in order.
kanbanTaskSchema.index({ goalId: 1, goalOrder: 1 });

export const KanbanTask = mongoose.models.KanbanTask || mongoose.model('KanbanTask', kanbanTaskSchema, 'kanban_tasks');
