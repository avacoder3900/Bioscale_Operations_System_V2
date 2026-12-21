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
 * Lifecycle: parsed → applied | discarded. `plan` is what the parser proposed
 * (possibly edited by the human before applying); `results` is what actually
 * happened per operation, including refusals from the kanban gates.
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
		status: { type: String, enum: ['parsed', 'applied', 'discarded'], default: 'parsed' },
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

export const KanbanMemo =
	mongoose.models.KanbanMemo || mongoose.model('KanbanMemo', kanbanMemoSchema, 'kanban_memos');
