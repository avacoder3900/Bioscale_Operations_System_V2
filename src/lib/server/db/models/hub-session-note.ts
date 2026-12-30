import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Notes a hub agent session leaves while it works (hub PRD 17): progress lines, a question
 * to another running session, and the answer. Append-only: there is no edit or delete path.
 * Only the delivery stamps (`deliveredAt`, `answeredAt`, `undeliverableAt`) are set later.
 * The only writer is src/lib/server/hub/session-notes.ts, called with the runner key.
 */
// `start` (PRD 17 Amendment 1, R-A1): what a session says it is going to do, before it changes anything.
export const HUB_NOTE_KINDS = ['progress', 'question', 'answer', 'start'] as const;

const hubSessionNoteSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		sessionId: { type: String, required: true },
		sessionName: { type: String, default: null },
		taskId: { type: String, required: true },
		kind: { type: String, enum: HUB_NOTE_KINDS, required: true },
		text: { type: String, required: true, maxlength: 1500 },
		toSessionId: { type: String, default: null },
		toSessionName: { type: String, default: null },
		toTaskId: { type: String, default: null }, // the addressed session's task, so both task trails show the exchange
		inReplyTo: { type: String, default: null }, // an answer names its question
		deliveredAt: { type: Date, default: null }, // written to the addressed session's INBOX
		undeliverableAt: { type: Date, default: null }, // the runner gave up telling the session (PRD 17 R10)
		answeredAt: { type: Date, default: null }, // on a question, when its answer was posted
		createdAt: { type: Date, required: true }
	},
	{ collection: 'hub_session_notes', versionKey: false }
);

hubSessionNoteSchema.index({ taskId: 1, createdAt: 1 });
hubSessionNoteSchema.index({ sessionId: 1, createdAt: 1 });
hubSessionNoteSchema.index({ toSessionId: 1, deliveredAt: 1 });
hubSessionNoteSchema.index({ toTaskId: 1, createdAt: 1 });

export const HubSessionNote =
	(mongoose.models.HubSessionNote as mongoose.Model<any>) || mongoose.model('HubSessionNote', hubSessionNoteSchema);
