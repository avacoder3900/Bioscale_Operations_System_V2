/** Hub PRD 30 R4, R5: a review note is attached to the open draft; one with no draft waits for the next. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ memos: [] as any[], drafts: [] as any[] }));
vi.mock('$lib/server/db', () => {
	const chain = (rows: any) => {
		const q: any = { select: () => q, sort: () => q, limit: () => q, lean: () => Promise.resolve(rows) };
		return q;
	};
	const byTime = (a: any, b: any) => +a.recordedAt - +b.recordedAt;
	return {
		connectDB: async () => {},
		VoiceMemo: {
			find: (f: any) =>
				chain(
					state.memos
						.filter((m) => m.kind === f.kind && m.sourceDeletedAt === null && (!f._id || f._id.$in.includes(m._id)) && (!f.recordedAt || m.recordedAt >= f.recordedAt.$gte))
						.sort(byTime)
				)
		},
		DailySynthesis: {
			find: (f: any) => chain(state.drafts.filter((d) => d.reviewNoteIds.some((id: string) => f.reviewNoteIds.$in.includes(id)))),
			findOne: (f: any) => chain(state.drafts.filter((d) => d.status === f.status && (!f._id || d._id === f._id)).sort((a, b) => b.day.localeCompare(a.day))[0] ?? null),
			updateOne: async (f: any, u: any) => {
				const d = state.drafts.find((x) => x._id === f._id && x.status === f.status);
				for (const id of u.$addToSet.reviewNoteIds.$each) if (d && !d.reviewNoteIds.includes(id)) d.reviewNoteIds.push(id);
			}
		}
	};
});

import { attachReviewNotes, REVIEW_NOTES_MAX, reviewNotesOf, unreadReviewNotes } from './review-notes';

const NOW = new Date('2026-12-30T14:00:00Z');
const memo = (id: string, hoursAgo: number, x: any = {}) => ({ _id: id, kind: 'review', sourceDeletedAt: null, recordedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000), transcript: `words of ${id}`, speaker: { username: 'jacob' }, wordCount: 3, ...x });
const draft = (id: string, day: string, x: any = {}) => ({ _id: id, day, status: 'draft', reviewNoteIds: [] as string[], ...x });

beforeEach(() => Object.assign(state, { memos: [], drafts: [] }));

describe('attachReviewNotes', () => {
	it('attaches the waiting review notes to the newest open draft, oldest first', async () => {
		state.memos = [memo('n2', 1), memo('n1', 3), memo('e1', 2, { kind: 'eod' })];
		state.drafts = [draft('s1', '2026-12-28'), draft('s2', '2026-12-29')];
		expect(await attachReviewNotes(null, NOW)).toEqual({ id: 's2', day: '2026-12-29', attached: 2 });
		expect(state.drafts[1].reviewNoteIds).toEqual(['n1', 'n2']);
		expect(state.drafts[0].reviewNoteIds).toEqual([]);
	});
	it('a note recorded with no draft waits, and goes to the next draft (R5)', async () => {
		state.memos = [memo('n1', 5)];
		expect(await attachReviewNotes(null, NOW)).toBeNull();
		state.drafts = [draft('s1', '2026-12-29')];
		expect(await attachReviewNotes('s1', NOW)).toMatchObject({ id: 's1', attached: 1 });
	});
	it('a note is on one draft only, and an old or deleted note is not offered', async () => {
		state.memos = [memo('n1', 2), memo('old', 24 * 8), memo('gone', 1, { sourceDeletedAt: new Date() })];
		state.drafts = [draft('s0', '2026-12-27', { status: 'reviewed', reviewNoteIds: ['n1'] }), draft('s1', '2026-12-29')];
		expect(await attachReviewNotes(null, NOW)).toBeNull();
		expect(state.drafts[1].reviewNoteIds).toEqual([]);
	});
	it('never a reviewed or skipped day, and never more than the limit', async () => {
		state.memos = Array.from({ length: REVIEW_NOTES_MAX + 5 }, (_, n) => memo(`n${n}`, 100 - n));
		state.drafts = [draft('s1', '2026-12-29', { status: 'reviewed' })];
		expect(await attachReviewNotes('s1', NOW)).toBeNull();
		state.drafts[0].status = 'draft';
		expect((await attachReviewNotes('s1', NOW))!.attached).toBe(REVIEW_NOTES_MAX);
	});
});

describe('reading them', () => {
	it('reviewNotesOf gives the words, oldest first; unread counts attached-and-unread plus waiting', async () => {
		state.memos = [memo('n2', 1), memo('n1', 3), memo('n3', 0.5)];
		expect((await reviewNotesOf(['n2', 'n1'])).map((n) => [n.id, n.by, n.text])).toEqual([['n1', 'jacob', 'words of n1'], ['n2', 'jacob', 'words of n2']]);
		expect(await reviewNotesOf([])).toEqual([]);
		state.drafts = [draft('s1', '2026-12-29', { reviewNoteIds: ['n1', 'n2'] })];
		expect(await unreadReviewNotes({ reviewNoteIds: ['n1', 'n2'], review: { readNoteIds: ['n1'] } }, NOW)).toBe(2); // n2 attached, n3 waiting
	});
});
