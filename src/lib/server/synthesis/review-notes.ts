/**
 * Morning review by voice (hub PRD 30 §3): review voice notes and the draft
 * they belong to. A review note creates nothing. It is attached to the open
 * morning draft (`daily_syntheses.reviewNoteIds`), oldest first; one recorded
 * when there is no draft is kept and attached when there is one (R5).
 *
 * Only notes stored with `kind: 'review'` count, and ingest stores that kind
 * only for a reviewer (D5, R14). Nothing here changes a list.
 */
import { connectDB, DailySynthesis, VoiceMemo } from '$lib/server/db';

/** A note older than this is not offered to a new draft. */
export const REVIEW_NOTE_DAYS = 7;
export const REVIEW_NOTES_MAX = 20;

export type ReviewNote = { id: string; by: string | null; recordedAt: string | null; words: number; text: string };

/** Review notes on no draft yet, oldest first. */
async function waitingNotes(now: Date): Promise<any[]> {
	const since = new Date(now.getTime() - REVIEW_NOTE_DAYS * 86_400_000);
	const notes: any[] = await VoiceMemo.find({ kind: 'review', sourceDeletedAt: null, recordedAt: { $gte: since } })
		.select('_id recordedAt')
		.sort({ recordedAt: 1 })
		.limit(200)
		.lean();
	if (!notes.length) return [];
	const ids = notes.map((n) => String(n._id));
	const holders: any[] = await DailySynthesis.find({ reviewNoteIds: { $in: ids } }).select('reviewNoteIds').lean();
	const taken = new Set(holders.flatMap((h) => (h.reviewNoteIds ?? []).map(String)));
	return notes.filter((n) => !taken.has(String(n._id)));
}

/**
 * Attach every waiting review note to a draft: the one named, else the newest
 * open draft. Returns null when there is no such draft or nothing is waiting.
 */
export async function attachReviewNotes(synthesisId?: string | null, now: Date = new Date()): Promise<{ id: string; day: string; attached: number } | null> {
	await connectDB();
	const draft: any = synthesisId
		? await DailySynthesis.findOne({ _id: synthesisId, status: 'draft' }).select('_id day reviewNoteIds').lean()
		: await DailySynthesis.findOne({ status: 'draft' }).select('_id day reviewNoteIds').sort({ day: -1 }).lean();
	if (!draft) return null;
	const room = REVIEW_NOTES_MAX - (draft.reviewNoteIds?.length ?? 0);
	const ids = (await waitingNotes(now)).map((n) => String(n._id)).slice(0, Math.max(0, room));
	if (!ids.length) return null;
	await DailySynthesis.updateOne({ _id: draft._id, status: 'draft' }, { $addToSet: { reviewNoteIds: { $each: ids } } });
	return { id: String(draft._id), day: String(draft.day), attached: ids.length };
}

/** The notes attached to a draft, oldest first, with their words. Deleted notes are left out. */
export async function reviewNotesOf(noteIds: string[]): Promise<ReviewNote[]> {
	if (!noteIds?.length) return [];
	await connectDB();
	const rows: any[] = await VoiceMemo.find({ _id: { $in: noteIds }, kind: 'review', sourceDeletedAt: null })
		.select('_id speaker transcript recordedAt wordCount')
		.sort({ recordedAt: 1 })
		.lean();
	return rows.map((n) => ({
		id: String(n._id),
		by: n.speaker?.username ?? null,
		recordedAt: n.recordedAt ? new Date(n.recordedAt).toISOString() : null,
		words: typeof n.wordCount === 'number' ? n.wordCount : 0,
		text: String(n.transcript ?? '')
	}));
}

/** How many review notes a draft could still read: attached and not yet read, plus the ones waiting for a draft. */
export async function unreadReviewNotes(draft: { reviewNoteIds?: string[]; review?: { readNoteIds?: string[] } | null }, now: Date = new Date()): Promise<number> {
	await connectDB();
	const read = new Set(draft.review?.readNoteIds ?? []);
	const attached = (await reviewNotesOf((draft.reviewNoteIds ?? []).filter((id) => !read.has(id)))).length;
	return attached + (await waitingNotes(now)).length;
}
