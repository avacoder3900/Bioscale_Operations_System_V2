import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * Agent sessions (hub "Spawn agent", PRD 00-contracts §Agent sessions). One row per
 * request to start a Claude Code Remote Control session on a list item. BIMS writes
 * the request; the runner on the Mini claims it and reports progress. All state moves
 * go through src/lib/server/hub/sessions.ts.
 */
export const AGENT_SESSION_STATUSES = [
	'requested', 'claimed', 'starting', 'running', 'ended', 'failed', 'cancelled', 'expired'
] as const;

const personRef = new Schema({ _id: String, username: String }, { _id: false });

const agentSessionSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		taskId: { type: String, required: true }, // a review session: 'review:<draft id>' (no task)
		// Hub PRD 30 R19: 'review' is the morning review talked through; it belongs to a draft, not a task.
		kind: { type: String, enum: ['task', 'review'], default: 'task' },
		draftId: { type: String, default: null },
		taskTitle: String,
		trackingNumber: { type: String, default: null },
		requestedBy: { type: personRef, required: true },
		forUser: { type: personRef, default: null }, // task assignee at request time
		workArea: { type: String, default: 'none' },
		status: { type: String, enum: AGENT_SESSION_STATUSES, default: 'requested', required: true },
		runnerId: { type: String, default: null },
		sessionName: { type: String, default: null },
		remoteUrl: { type: String, default: null },
		branch: { type: String, default: null },
		worktreePath: { type: String, default: null },
		startPackage: { type: Schema.Types.Mixed }, // frozen at request time
		requestedAt: { type: Date, required: true },
		claimedAt: { type: Date, default: null },
		startedAt: { type: Date, default: null },
		endedAt: { type: Date, default: null },
		expiresAt: { type: Date, default: null }, // startedAt + 24 h
		lastReportAt: { type: Date, default: null },
		lastNote: { type: String, default: null },
		stopRequested: { type: Boolean, default: false },
		// PRD 07 § 5.1 (additive to the contracts). Mixed: early prototype rows hold a bare username.
		stopRequestedBy: { type: Schema.Types.Mixed, default: null }, // { _id, username }
		stopRequestedAt: { type: Date, default: null },
		handoffAppliedAt: { type: Date, default: null }, // PRD 09 R16: the handoff is written to the task once
		briefError: { type: String, default: null }, // PRD 16 R15: why the team brief is missing from the start package
		error: { type: String, default: null },
		receipt: {
			type: new Schema(
				{ summary: String, endedReason: String, commits: [String], filesChanged: Number },
				{ _id: false }
			),
			default: null
		}
	},
	{ collection: 'agent_sessions', versionKey: false, minimize: false }
);

agentSessionSchema.index({ status: 1, requestedAt: 1 });
agentSessionSchema.index({ taskId: 1, requestedAt: -1 });
agentSessionSchema.index({ taskId: 1, status: 1 });
agentSessionSchema.index({ 'requestedBy._id': 1, requestedAt: -1 });
agentSessionSchema.index({ runnerId: 1, status: 1 });
// PRD 07 D8/R7: one live session per item, enforced by the database (a double click cannot make two).
agentSessionSchema.index(
	{ taskId: 1 },
	{
		name: 'one_live_session_per_task',
		unique: true,
		partialFilterExpression: { status: { $in: ['requested', 'claimed', 'starting', 'running'] } }
	}
);

export const AgentSession =
	(mongoose.models.AgentSession as mongoose.Model<any>) || mongoose.model('AgentSession', agentSessionSchema);
