/**
 * Handoff (PRD 09 § 6.4): when a session closes, its note goes back onto the task as one
 * system comment, plus a progress note on each checkpoint the note names. Nothing else on
 * the task changes: a session cannot mark work done, reassign it or retitle it (R18, R19).
 */
import { connectDB, AgentSession, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import { LAB_TIMEZONE } from '$lib/server/cleaning/recurrence';
import { sanitizeText } from './start-package.js';

const CLOSED = ['ended', 'failed', 'expired'];

/** Lines under `## Checkpoints`: `title — done | in progress | not started — one sentence`. */
export function parseCheckpointLines(markdown: string): { title: string; state: string; sentence: string }[] {
	const out: { title: string; state: string; sentence: string }[] = [];
	let inside = false;
	for (const raw of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
		const line = raw.trim();
		if (/^#{1,6}\s/.test(line)) {
			inside = /^##\s+checkpoints\b/i.test(line);
			continue;
		}
		if (!inside || !line) continue;
		const body = line.replace(/^[-*+]\s+/, '').replace(/^\[[^\]]*\]\s*/, '');
		const parts = body.split(/\s+[—–-]{1,2}\s+/);
		if (parts.length < 2) continue;
		const title = parts[0].trim();
		const state = parts[1].trim().toLowerCase();
		const sentence = parts.slice(2).join(' — ').trim();
		if (title) out.push({ title, state, sentence });
	}
	return out;
}

const labTime = (d: Date) =>
	new Intl.DateTimeFormat('en-US', { timeZone: LAB_TIMEZONE, year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);

/** The comment text (R17, R21). Exported for tests. */
export function handoffCommentText(s: any): string {
	const name = s.sessionName ?? 'session';
	const by = s.requestedBy?.username ?? 'unknown';
	const summary = String(s.receipt?.summary ?? '').trim();
	if (s.status === 'failed' && !summary) {
		return `Agent session ${name} — requested by ${by}, failed: ${String(s.error ?? 'unknown error').replace(/\.+$/, '')}.`;
	}
	const reason = s.receipt?.endedReason ?? (s.status === 'expired' ? 'expired_24h' : s.status === 'failed' ? 'crashed' : 'finished');
	const lines = [`Agent session ${name} — requested by ${by}, ended ${labTime(new Date(s.endedAt ?? Date.now()))} (${reason}).`];
	if (s.branch) lines.push(`commits: ${s.receipt?.commits?.length ?? 0}, files changed: ${s.receipt?.filesChanged ?? 0}`);
	lines.push('', summary || 'No handoff note was written.');
	if (s.status === 'failed' && s.error) lines.push('', `Error: ${s.error}`);
	return lines.join('\n');
}

/** Runs once per session (guarded by `handoffAppliedAt`). Never throws into the report path. */
export async function applyHandoff(sessionId: string): Promise<{ commented: boolean; notesUpdated: number }> {
	const result = { commented: false, notesUpdated: 0 };
	try {
		await connectDB();
		const now = new Date();
		// Take the guard atomically: a repeated final report cannot post a second comment.
		const s = (await AgentSession.findOneAndUpdate(
			{ _id: sessionId, status: { $in: CLOSED }, handoffAppliedAt: null },
			{ $set: { handoffAppliedAt: now } },
			{ returnDocument: 'after', strict: false } // strict off: a model cached before this field existed must still store it
		)
			.select('-startPackage')
			.lean()) as any;
		if (!s) return result;

		const task = (await KanbanTask.findById(s.taskId).select('_id deliverables').lean()) as any;
		if (!task) return result; // task deleted: the receipt stays on the session (R17)

		const reason = s.receipt?.endedReason ?? null;
		const content = sanitizeText(handoffCommentText(s), 6000);
		const res = await KanbanTask.updateOne(
			{ _id: task._id },
			{
				$push: {
					comments: { _id: generateId(), content, createdAt: now, createdBy: { _id: 'system', username: 'system' } },
					activityLog: {
						_id: generateId(),
						action: 'hub.handoff',
						details: { sessionId: String(s._id), sessionName: s.sessionName ?? null, requestedBy: s.requestedBy?.username ?? null, endedReason: reason },
						createdAt: now,
						createdBy: 'system'
					}
				}
			}
		);
		result.commented = (res.modifiedCount ?? 0) > 0;

		// R18: note only, never the status. Titles must match exactly (case-insensitive, trimmed).
		const lines = parseCheckpointLines(String(s.receipt?.summary ?? ''));
		for (const d of (task.deliverables ?? []) as any[]) {
			const want = String(d.title ?? '').trim().toLowerCase();
			const hit = want && lines.find((l) => l.title.toLowerCase() === want);
			if (!hit) continue;
			const note = sanitizeText([hit.state, hit.sentence].filter(Boolean).join(' — '), 2000);
			const up = await KanbanTask.updateOne(
				{ _id: task._id, 'deliverables._id': d._id },
				{ $set: { 'deliverables.$.note': note, 'deliverables.$.updatedBy': 'system', 'deliverables.$.updatedAt': now } }
			);
			result.notesUpdated += up.modifiedCount ?? 0;
		}

		await AuditLog.create({
			_id: generateId(), tableName: 'kanban_tasks', recordId: String(task._id), action: 'HANDOFF',
			newData: { sessionName: s.sessionName ?? null, endedReason: reason, commented: result.commented, notesUpdated: result.notesUpdated },
			changedBy: 'system', changedAt: now, reason: `agent session ${String(s._id)}`
		}).catch((e: unknown) => console.warn('[hub] handoff audit failed:', e instanceof Error ? e.message : e));
	} catch (e) {
		console.warn('[hub] applyHandoff failed:', e instanceof Error ? e.message : e);
	}
	return result;
}
