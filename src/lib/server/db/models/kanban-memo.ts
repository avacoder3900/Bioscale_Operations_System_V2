import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * KBV2 — one voice/text memo and what the parser made of it.
 *
 * Unlike Ask BIMS voice input (zero retention), a memo IS a work-log entry:
 * the transcript is stored on purpose so every task/deliverable change it
 * caused can be traced back to the words that caused it. Audio is never
 * stored — only the text.
 *
 * Lifecycle: parsed → applied | partly_applied | discarded. `plan` is what the
 * parser proposed (possibly edited by the human before applying); `results` is
 * what actually happened per operation.
 *
 * Hub PRD 06 §5.2: a plan that came from a voice note carries `voiceMemoId` and
 * `origin`. An end-of-day note may not change someone else's item by itself, so
 * such an operation is stored in `results` with `state: 'pending'` (plus the
 * operation itself in `op`, the item's `ownerId` / `ownerUsername`) and the memo
 * is `partly_applied` until the speaker, the owner or an admin decides it
 * (`state` → confirmed | rejected | failed, with `decidedBy` / `decidedAt`).
 */
const kanbanMemoSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		source: { type: String, enum: ['voice', 'upload', 'text', 'mcp'], default: 'text' },
		transcript: { type: String, required: true },
		// When the work described happened: spoken date > file date > upload time.
		memoDate: Date,
		submittedBy: { _id: String, username: String },
		speaker: { _id: String, username: String },
		status: { type: String, enum: ['parsed', 'applied', 'partly_applied', 'discarded'], default: 'parsed' },
		/** The voice_memos record this plan came from (voice notes only). */
		voiceMemoId: { type: String, default: null },
		origin: { type: String, enum: ['eod', 'meeting', 'panel', 'mcp'], default: 'panel' },
		summary: String,
		plan: Schema.Types.Mixed,
		results: Schema.Types.Mixed,
		model: String,
		usage: { inputTokens: Number, outputTokens: Number },
		appliedAt: Date,
		appliedBy: String
	},
	{ timestamps: true }
);

kanbanMemoSchema.index({ createdAt: -1 });
kanbanMemoSchema.index({ 'speaker._id': 1, createdAt: -1 });
kanbanMemoSchema.index({ voiceMemoId: 1 });

export const KanbanMemo =
	mongoose.models.KanbanMemo || mongoose.model('KanbanMemo', kanbanMemoSchema, 'kanban_memos');
