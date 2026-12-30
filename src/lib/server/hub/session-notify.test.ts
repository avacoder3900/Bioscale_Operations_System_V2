/**
 * Hub PRD 19 R15/R16, wired in hub PRD 25's work: a session that ends or needs a person tells the
 * requester's phone, once. The rule is pure (`sessionEventFor`); `reportSession` is run with the
 * database and the push sender replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ session: null as any, events: [] as any[] }));

vi.mock('$lib/server/push/notify', () => ({ notifySessionEvent: async (session: any, event: any) => void state.events.push({ id: String(session._id), requestedBy: session.requestedBy?._id, event }) }));
vi.mock('$lib/server/db', () => {
	const chain = (v: any) => {
		const q: any = { select: () => q, sort: () => q, lean: async () => (v ? structuredClone(v) : v) };
		return q;
	};
	return {
		connectDB: async () => {},
		generateId: () => 'id',
		AuditLog: { create: async () => {} },
		HubSetting: {},
		KanbanTask: { updateOne: async () => ({}) },
		AgentSession: {
			find: () => chain([]), // nothing for the lazy sweep
			findById: () => chain(state.session),
			findOneAndUpdate: (f: any, u: any) => {
				if (!state.session || f.status !== state.session.status) return chain(null);
				Object.assign(state.session, u.$set);
				return chain(state.session);
			},
			updateOne: async () => ({ modifiedCount: 0 })
		}
	};
});
vi.mock('./handoff.js', () => ({ applyHandoff: async () => {} }));
vi.mock('./team-brief.js', () => ({ buildTeamBrief: async () => null }));
vi.mock('$lib/server/list/review', () => ({ createReviewItem: async () => {} }));

import { reportSession, sessionEventFor } from './sessions';

const NOW = new Date('2026-12-30T18:00:00Z');
const session = (over: Record<string, unknown> = {}) => ({
	_id: 's1',
	taskId: 't1',
	trackingNumber: 'TASK-1',
	taskTitle: 'Wire the pump',
	runnerId: 'r1',
	status: 'running',
	requestedBy: { _id: 'u1', username: 'jacob' },
	startedAt: new Date('2026-12-30T17:00:00Z'),
	expiresAt: new Date('2026-12-31T17:00:00Z'),
	claimedAt: new Date('2026-12-30T16:59:00Z'),
	lastReportAt: new Date('2026-12-30T17:59:30Z'),
	lastNote: null,
	...over
});
const TRUST = 'waiting: folder trust prompt — trust /sessions once (see README)';

beforeEach(() => Object.assign(state, { session: session(), events: [] }));

describe('sessionEventFor', () => {
	it('ended and expired are "ended"; a failure after it ran is "ended" too', () => {
		expect(sessionEventFor({ startedAt: NOW }, { changed: true, status: 'ended' })).toEqual({ type: 'ended' });
		expect(sessionEventFor({ startedAt: NOW }, { changed: true, status: 'expired' })).toEqual({ type: 'ended' });
		expect(sessionEventFor({ startedAt: NOW }, { changed: true, status: 'failed', error: 'crashed' })).toEqual({ type: 'ended' });
	});
	it('a failure before it ever ran needs a person: sign-in when the runner says so, else a failed start', () => {
		expect(sessionEventFor({}, { changed: true, status: 'failed', error: 'Claude is not signed in on the Mini for this user.' })).toEqual({ type: 'stuck', reason: 'sign_in' });
		expect(sessionEventFor({}, { changed: true, status: 'failed', error: 'worktree could not be made' })).toEqual({ type: 'stuck', reason: 'failed_start' });
	});
	it('the trust prompt is told once: when the note first says it, not while it stays', () => {
		expect(sessionEventFor({ lastNote: null }, { changed: false, status: 'starting', note: TRUST })).toEqual({ type: 'stuck', reason: 'trust_prompt' });
		expect(sessionEventFor({ lastNote: TRUST }, { changed: false, status: 'starting', note: TRUST })).toBeNull();
	});
	it('nothing for an ordinary report, a move to running, or a session a person cancelled', () => {
		expect(sessionEventFor({}, { changed: false, status: 'running', note: 'working' })).toBeNull();
		expect(sessionEventFor({}, { changed: true, status: 'running' })).toBeNull();
		expect(sessionEventFor({}, { changed: true, status: 'cancelled' })).toBeNull();
	});
});

describe('reportSession calls notifySessionEvent once', () => {
	it('when the session ends; a late second report does not tell again', async () => {
		const r = await reportSession('r1', { sessionId: 's1', status: 'ended', receipt: { summary: '# Handoff', endedReason: 'finished' } }, NOW);
		expect(r).toMatchObject({ ok: true, status: 'ended' });
		expect(state.events).toEqual([{ id: 's1', requestedBy: 'u1', event: { type: 'ended' } }]);
		await reportSession('r1', { sessionId: 's1', status: 'ended', receipt: { summary: '# Handoff', endedReason: 'finished' } }, NOW);
		expect(state.events).toHaveLength(1);
	});
	it('when a start fails because Claude is not signed in', async () => {
		state.session = session({ status: 'starting', startedAt: null, expiresAt: null });
		await reportSession('r1', { sessionId: 's1', status: 'failed', error: 'Claude is not signed in on the Mini for this user.' }, NOW);
		expect(state.events).toEqual([{ id: 's1', requestedBy: 'u1', event: { type: 'stuck', reason: 'sign_in' } }]);
	});
	it('when a starting session first reports the trust prompt, and not on the next report of the same', async () => {
		state.session = session({ status: 'starting', startedAt: null, expiresAt: null });
		await reportSession('r1', { sessionId: 's1', status: 'starting', note: TRUST }, NOW);
		await reportSession('r1', { sessionId: 's1', status: 'starting', note: TRUST }, NOW);
		expect(state.events).toEqual([{ id: 's1', requestedBy: 'u1', event: { type: 'stuck', reason: 'trust_prompt' } }]);
	});
	it('not on an ordinary running report', async () => {
		await reportSession('r1', { sessionId: 's1', status: 'running', note: 'editing files' }, NOW);
		expect(state.events).toEqual([]);
	});
});
