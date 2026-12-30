/**
 * Hub PRD 06 §9: every list write caused by a voice note says so.
 *
 * The list service records its own AuditLog and activityLog entry per write,
 * with the speaker as the actor, but it takes no audit reason and no extra
 * details. So the Voice package adds, next to each of those, one AuditLog
 * entry whose `reason` starts with `Voice <kind> <memo id>` and one
 * `activityLog` entry (`action: 'voice.note'`) carrying `details.memoId` and
 * `details.speaker`. A confirmed end-of-day change names both the speaker and
 * the person who confirmed it.
 */
import { AuditLog, KanbanTask, generateId } from '$lib/server/db';

export const voiceReason = (memo: { _id: unknown; kind?: string | null }) => `Voice ${memo.kind ?? 'note'} ${String(memo._id)}`;

export async function recordVoiceWrite(
	taskId: string,
	memo: { _id: unknown; kind?: string | null; speaker?: { username?: string } | null },
	actor: { username: string },
	what: string,
	extra: { confirmedBy?: string; event?: string } = {}
): Promise<void> {
	const now = new Date();
	const speaker = memo.speaker?.username ?? null;
	const details = { memoId: String(memo._id), speaker, kind: memo.kind ?? null, what, ...(extra.confirmedBy ? { confirmedBy: extra.confirmedBy } : {}) };
	await AuditLog.create({
		_id: generateId(),
		tableName: 'kanban_tasks',
		recordId: taskId,
		action: 'UPDATE',
		newData: { event: extra.event ?? 'voice.write', ...details, via: 'voice' },
		reason: `${voiceReason(memo)}: ${what}`.slice(0, 500) + (extra.confirmedBy ? ` (speaker ${speaker}, confirmed by ${extra.confirmedBy})` : ''),
		changedAt: now,
		changedBy: actor.username
	});
	await KanbanTask.updateOne(
		{ _id: taskId },
		{ $push: { activityLog: { _id: generateId(), action: 'voice.note', details, createdAt: now, createdBy: actor.username } } }
	);
}
