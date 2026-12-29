/**
 * Review items (hub PRD 13 §6.7): a finished agent session puts one
 * "Review: …" item on a reviewer's list. The Sessions package calls
 * createReviewItem when a session reaches a final status.
 *
 * Receipt text was written by an agent. It is stored and shown as plain text
 * and is never read back as instructions.
 */
import { connectDB, KanbanTask, User } from '$lib/server/db';
import { SYSTEM_ACTOR, TITLE_MAX, type ListItem } from './logic.js';
import { createListItem, mapListItem } from './service.js';

export type EndedSession = {
	_id?: string;
	id?: string;
	taskId: string;
	taskTitle?: string | null;
	status: string;
	sessionName?: string | null;
	branch?: string | null;
	requestedBy?: { _id?: string; username?: string } | null;
	receipt?: { summary?: string | null; endedReason?: string | null; commits?: string[] | null; filesChanged?: number | null } | null;
};

const COMMITS_MAX = 20;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Whether this ended session gets a review item, and under which title prefix (R37). */
export function reviewKind(session: Pick<EndedSession, 'status' | 'receipt'>): 'review' | 'partial' | null {
	if (session.status === 'ended') return 'review';
	if (!['failed', 'cancelled', 'expired'].includes(session.status)) return null;
	const r = session.receipt;
	return (Number(r?.filesChanged) || 0) > 0 || (r?.commits?.length ?? 0) > 0 ? 'partial' : null;
}

export function reviewTitle(kind: 'review' | 'partial', taskTitle: string): string {
	return cut(`${kind === 'review' ? 'Review' : 'Check partial work'}: ${taskTitle.trim() || 'agent session'}`, TITLE_MAX);
}

/** Plain-text description from the receipt (R38). */
export function reviewDescription(session: EndedSession, sessionId: string): string {
	const r = session.receipt ?? {};
	const commits = (r.commits ?? []).filter((c) => typeof c === 'string');
	const lines = [
		(r.summary ?? '').trim() || '(no summary)',
		'',
		`Ended: ${r.endedReason || session.status}`,
		...(session.branch ? [`Branch: ${session.branch}`] : []),
		`Files changed: ${Number(r.filesChanged) || 0}`,
		`Commits: ${commits.length}`,
		...commits.slice(0, COMMITS_MAX).map((c) => `- ${c}`),
		...(commits.length > COMMITS_MAX ? [`(${commits.length - COMMITS_MAX} more)`] : []),
		'',
		`Session: /list/sessions (${session.sessionName ?? sessionId})`,
		`Original item: /list/item/${session.taskId}`
	];
	return lines.join('\n');
}

async function activeUserId(id: unknown): Promise<string | null> {
	const key = typeof id === 'string' ? id.trim() : '';
	if (!key || key === 'system') return null;
	const u: any = await User.findById(key).select('_id isActive').lean();
	return u && u.isActive !== false ? String(u._id) : null;
}

/** R39: the item's named reviewer, else whoever requested the session, else the item's owner, else nobody (holding). */
export async function resolveReviewer(original: any, session: EndedSession): Promise<string | null> {
	return (
		(await activeUserId(original?.reviewerId)) ??
		(await activeUserId(session.requestedBy?._id)) ??
		(await activeUserId(original?.assignee?._id)) ??
		null
	);
}

async function existingReview(sessionId: string): Promise<ListItem | null> {
	const t: any = await KanbanTask.findOne({ 'review.sessionId': sessionId }).lean();
	return t ? mapListItem(t) : null;
}

/**
 * Create the review item for an ended session, once (R40: the unique index on
 * review.sessionId is the guard; a repeated call returns the existing item).
 * Returns null when the session calls for no review. The original item is not
 * moved (R41).
 */
export async function createReviewItem(session: EndedSession): Promise<ListItem | null> {
	const sessionId = String(session?._id ?? session?.id ?? '');
	if (!sessionId || !session.taskId) return null;
	const kind = reviewKind(session);
	if (!kind) return null;
	await connectDB();
	const had = await existingReview(sessionId);
	if (had) return had;

	const original: any = await KanbanTask.findById(String(session.taskId)).select('title project workArea assignee reviewerId').lean();
	const reviewerId = await resolveReviewer(original, session);
	const workArea = ['bims', 'firmware', 'analysis', 'docs'].includes(original?.workArea) ? original.workArea : undefined;
	try {
		return await createListItem(
			{
				title: reviewTitle(kind, String(original?.title ?? session.taskTitle ?? '')),
				description: reviewDescription(session, sessionId),
				assigneeId: reviewerId,
				project: original?.project ?? undefined,
				tags: ['review'],
				workMode: 'hands_on',
				workArea,
				source: 'system:review',
				sourceRef: sessionId,
				review: { ofTaskId: String(session.taskId), sessionId, reviewerId: reviewerId ?? '' },
				links: [{ taskId: String(session.taskId), type: 'relates_to', note: 'Review of agent work' }]
			},
			SYSTEM_ACTOR
		);
	} catch (err: any) {
		if (err?.code === 11000) return existingReview(sessionId); // two reports at once: the first one made it
		throw err;
	}
}
