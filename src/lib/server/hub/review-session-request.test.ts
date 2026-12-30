/**
 * Hub PRD 30 R19: one live review session per draft. `requestReviewSession` is run with the
 * database replaced by rows in memory; a session that ends frees the draft for a new one; a
 * finished review session leaves no "Review:" item on anyone's list.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as any[], spawnEnabled: true, n: 0, audits: [] as any[], reviewItems: [] as any[], raceWith: null as any }));

vi.mock('$lib/server/push/notify', () => ({ notifySessionEvent: async () => {} }));
vi.mock('$lib/server/db', () => {
	const chain = (v: any) => {
		const q: any = { select: () => q, sort: () => q, limit: () => q, lean: async () => (v ? structuredClone(v) : v) };
		return q;
	};
	const hit = (r: any, f: any) => Object.entries(f).every(([k, v]: [string, any]) => (v && typeof v === 'object' && '$in' in v ? v.$in.includes(r[k]) : r[k] === v));
	return {
		connectDB: async () => {},
		generateId: () => `sess${++state.n}`,
		AuditLog: { create: async (row: any) => void state.audits.push(row) },
		HubSetting: { findById: () => chain({ spawnEnabled: state.spawnEnabled }) },
		KanbanTask: { updateOne: () => Promise.resolve({}), findById: () => chain(null) },
		AgentSession: {
			find: () => chain([]), // nothing for the lazy sweep
			findOne: (f: any) => chain(state.rows.filter((r) => hit(r, f)).sort((a, b) => a.requestedAt - b.requestedAt)[0] ?? null),
			findById: (id: string) => chain(state.rows.find((r) => r._id === id) ?? null),
			create: async (row: any) => {
				// The partial unique index: one live session per taskId.
				const live = ['requested', 'claimed', 'starting', 'running'];
				if (state.raceWith) (state.rows.push(state.raceWith), (state.raceWith = null));
				if (state.rows.some((r) => r.taskId === row.taskId && live.includes(r.status))) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
				state.rows.push({ ...row });
			},
			findOneAndUpdate: (f: any, u: any) => {
				const r = state.rows.find((x) => x._id === f._id && x.status === f.status);
				if (!r) return chain(null);
				Object.assign(r, u.$set);
				return chain(r);
			},
			deleteOne: async () => ({}),
			updateOne: async () => ({ modifiedCount: 0 })
		}
	};
});
vi.mock('./handoff.js', () => ({ applyHandoff: async () => {} }));
vi.mock('./team-brief.js', () => ({ buildTeamBrief: async () => null }));
vi.mock('$lib/server/list/review', () => ({ createReviewItem: async (s: any) => void state.reviewItems.push(s) }));

import { reportSession, requestReviewSession, reviewTaskKey } from './sessions';

const jacob = { _id: 'u1', username: 'jacob' };
const DRAFT = { id: 'd1', day: '2026-12-29' };
const pkg = vi.fn(async (session: { id: string; name: string }) => ({ kind: 'review', session }));

beforeEach(() => {
	Object.assign(state, { rows: [], spawnEnabled: true, n: 0, audits: [], reviewItems: [], raceWith: null });
	pkg.mockClear();
});

describe('requestReviewSession (R19)', () => {
	it('makes a request not tied to a task, with the reviewer as the requesting person', async () => {
		const out = await requestReviewSession(DRAFT, jacob, pkg);
		expect(out.existing).toBe(false);
		expect(out.session).toMatchObject({ kind: 'review', draftId: 'd1', taskId: 'review:d1', status: 'requested', sessionName: 'jacob-review-2026-12-29', requestedBy: jacob, forUser: null, workArea: 'review', taskTitle: 'Morning Review 2026-12-29', trackingNumber: null });
		expect(state.rows[0].startPackage).toEqual({ kind: 'review', session: { id: out.session.id, name: 'jacob-review-2026-12-29' } });
		expect(state.audits.at(-1)).toMatchObject({ action: 'SPAWN_REQUEST', changedBy: 'jacob', newData: { kind: 'review', draftId: 'd1' } });
		expect(reviewTaskKey('d1')).toBe('review:d1');
	});

	it('a second press returns the live session; no second row, no second package', async () => {
		const first = await requestReviewSession(DRAFT, jacob, pkg);
		for (const status of ['requested', 'claimed', 'starting', 'running']) {
			state.rows[0].status = status;
			const again = await requestReviewSession(DRAFT, jacob, pkg);
			expect(again).toMatchObject({ existing: true, session: { id: first.session.id, status } });
		}
		expect(state.rows).toHaveLength(1);
		expect(pkg).toHaveBeenCalledTimes(1);
	});

	it('two presses at once: the unique index keeps one, and the loser gets the winner', async () => {
		state.raceWith = { _id: 'winner', taskId: 'review:d1', kind: 'review', draftId: 'd1', status: 'requested', requestedBy: jacob, requestedAt: new Date() };
		const out = await requestReviewSession(DRAFT, jacob, pkg);
		expect(out).toMatchObject({ existing: true, session: { id: 'winner' } });
		expect(state.rows.map((r) => r._id)).toEqual(['winner']);
	});

	it('another draft gets its own session; an ended session frees its draft', async () => {
		const a = await requestReviewSession(DRAFT, jacob, pkg);
		const b = await requestReviewSession({ id: 'd2', day: '2026-12-30' }, jacob, pkg);
		expect(b.existing).toBe(false);
		expect(b.session.id).not.toBe(a.session.id);
		state.rows[0].status = 'ended';
		const c = await requestReviewSession(DRAFT, jacob, pkg);
		expect(c.existing).toBe(false);
		expect(state.rows.filter((r) => r.draftId === 'd1')).toHaveLength(2);
	});

	it('is refused while agent sessions are switched off', async () => {
		state.spawnEnabled = false;
		await expect(requestReviewSession(DRAFT, jacob, pkg)).rejects.toMatchObject({ status: 409, body: { code: 'spawn_off' } });
		expect(state.rows).toEqual([]);
	});

	it('a review session that ends puts no review item on a list; a task session still does', async () => {
		const now = new Date();
		const base = { runnerId: 'r1', status: 'running', requestedBy: jacob, startedAt: now, claimedAt: now, lastReportAt: now, expiresAt: new Date(now.getTime() + 3_600_000) };
		state.rows = [{ ...base, _id: 'rev', taskId: 'review:d1', kind: 'review', draftId: 'd1' }, { ...base, _id: 'job', taskId: 't1', kind: 'task' }];
		expect(await reportSession('r1', { sessionId: 'rev', status: 'ended', receipt: { summary: 'Wrote 3 instructions.', endedReason: 'finished' } }, now)).toMatchObject({ ok: true, status: 'ended' });
		expect(state.reviewItems).toEqual([]);
		await reportSession('r1', { sessionId: 'job', status: 'ended', receipt: { summary: 'Done.', endedReason: 'finished' } }, now);
		expect(state.reviewItems.map((s) => s._id)).toEqual(['job']);
	});
});
