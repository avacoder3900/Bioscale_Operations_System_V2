import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ kmemos: [] as any[], memos: [] as any[], roster: [] as string[], queries: [] as any[], updates: [] as any[] }));
const chain = <T>(v: T): any => ({ select: () => chain(v), sort: () => chain(v), limit: () => chain(v), lean: async () => v });

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	KanbanMemo: { find: (q: any) => (state.queries.push(q), chain(state.kmemos.filter((k) => k.status === q.status && k.voiceMemoId))) },
	VoiceMemo: {
		find: (q: any) => {
			state.queries.push(q);
			if (q['speaker._id']) return chain(state.memos.filter((m) => m.speaker._id === q['speaker._id'] && m.effects?.unresolved?.length && !m.effects.unresolvedDismissedAt));
			return chain(state.memos.filter((m) => m.kind === 'eod' && m.speaker.username === q['speaker.username']));
		},
		findById: (id: string) => chain(state.memos.find((m) => m._id === id) ?? null),
		updateOne: async (q: any, u: any) => {
			state.updates.push({ q, u });
			const m = state.memos.find((x) => x._id === q._id);
			if (m) m.effects.unresolvedDismissedAt = u.$set['effects.unresolvedDismissedAt'];
		}
	}
}));
vi.mock('$lib/server/kanban/policy', () => ({ getKanbanPolicy: async () => ({ eodRoster: state.roster }) }));
vi.mock('$lib/server/kanban/memo', () => ({ MemoError: class extends Error {} }));
vi.mock('$lib/server/list/service', () => ({ ListError: class extends Error {} }));
vi.mock('./effects', () => ({
	VoiceError: class extends Error {
		status: number;
		constructor(m: string, status = 400) {
			super(m);
			this.status = status;
		}
	}
}));

import { dismissUnresolved, eodReminder, loadWaiting, previousWorkday, weekdayName } from './waiting';

const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
const nick = { _id: 'u3', username: 'nick' };
const op = { taskId: 'theirs', status: 'blocked', blockedReason: 'blocked on the fixture', note: null };
const now = new Date('2026-12-29T20:00:00Z'); // Tuesday afternoon, lab time

beforeEach(() => {
	Object.assign(state, {
		kmemos: [
			{
				_id: 'km1',
				status: 'partly_applied',
				voiceMemoId: 'vm1',
				speaker: jacob,
				appliedAt: new Date('2026-12-29T19:00:00Z'),
				results: [
					{ kind: 'update', taskId: 'mine', title: 'Tip order', state: 'applied', done: ['Status done'], problems: [] },
					{ kind: 'update', taskId: 'theirs', title: 'Deck calibration', state: 'pending', ownerId: 'u2', ownerUsername: 'alejandro', op, problems: [] },
					{ kind: 'update', taskId: 'other', title: 'Rejected one', state: 'rejected', ownerId: 'u2', ownerUsername: 'alejandro', op, problems: [] }
				]
			},
			{ _id: 'km2', status: 'applied', voiceMemoId: 'vm2', speaker: jacob, results: [] }
		],
		memos: [{ _id: 'vm1', kind: 'eod', title: 'JQ EOD', speaker: jacob, recordedAt: new Date('2026-12-29T23:30:00Z'), effects: { unresolved: ['Could not tell which bracket.'] } }],
		roster: ['jacob', 'alejandro'],
		queries: [],
		updates: []
	});
});

describe('loadWaiting — the "Waiting for you" strip', () => {
	it('A9: the pending change shows for the speaker and for the owner, and for nobody else', async () => {
		const forJacob = await loadWaiting(jacob, now);
		expect(forJacob.pending).toEqual([
			expect.objectContaining({ kanbanMemoId: 'km1', voiceMemoId: 'vm1', index: 1, taskId: 'theirs', title: 'Deck calibration', ownerUsername: 'alejandro', speaker: 'jacob', mine: true, state: 'pending', stale: false, change: '→ Waiting: blocked on the fixture' })
		]);
		const forAle = await loadWaiting(ale, now);
		expect(forAle.pending).toHaveLength(1);
		expect(forAle.pending[0]).toMatchObject({ index: 1, mine: false, speaker: 'jacob' });
		expect((await loadWaiting(nick, now)).pending).toEqual([]);
	});

	it('R35: after seven days it is marked stale, and is still listed', async () => {
		const later = new Date('2027-01-06T20:00:00Z');
		expect((await loadWaiting(ale, later)).pending[0]).toMatchObject({ stale: true, state: 'pending' });
	});

	it('R36: the speaker sees what the parser could not place until it is dismissed', async () => {
		expect((await loadWaiting(jacob, now)).unresolved).toEqual([{ memoId: 'vm1', title: 'JQ EOD', recordedAt: state.memos[0].recordedAt, lines: ['Could not tell which bracket.'] }]);
		expect((await loadWaiting(ale, now)).unresolved).toEqual([]);
		await expect(dismissUnresolved('vm1', ale)).rejects.toMatchObject({ status: 403 });
		await expect(dismissUnresolved('nope', jacob)).rejects.toMatchObject({ status: 404 });
		expect(await dismissUnresolved('vm1', jacob)).toEqual({ ok: true });
		expect(state.updates[0].u.$set['effects.unresolvedDismissedBy']).toBe('jacob');
		expect((await loadWaiting(jacob, now)).unresolved).toEqual([]);
	});
});

describe('eodReminder (R46)', () => {
	it('previousWorkday skips the weekend', () => {
		expect(previousWorkday('2026-12-29')).toBe('2026-12-28'); // Tuesday → Monday
		expect(previousWorkday('2026-12-28')).toBe('2026-12-25'); // Monday → Friday
		expect(previousWorkday('2026-12-27')).toBe('2026-12-25'); // Sunday → Friday
		expect(weekdayName('2026-12-28')).toBe('Monday');
	});

	it('on the roster with no note for the previous working day: one line', async () => {
		expect(await eodReminder(ale, now)).toEqual({ show: true, day: '2026-12-28', weekday: 'Monday', message: 'No end-of-day note for Monday.' });
	});

	it('a note on that lab day (even one sent after midnight) clears it; today’s note does not', async () => {
		state.memos.push({ _id: 'vm9', kind: 'eod', speaker: ale, recordedAt: new Date('2026-12-29T23:00:00Z') });
		expect((await eodReminder(ale, now)).show).toBe(true);
		state.memos.push({ _id: 'vm8', kind: 'eod', speaker: ale, recordedAt: new Date('2026-12-29T07:30:00Z') }); // 1:30 a.m. Tuesday = Monday's lab day
		expect(await eodReminder(ale, now)).toEqual({ show: false, day: '2026-12-28', weekday: 'Monday', message: null });
	});

	it('nobody off the roster is reminded, and never the service user', async () => {
		expect((await eodReminder(nick, now)).show).toBe(false);
		state.roster.push('voicenotes');
		expect((await eodReminder({ _id: 'svc', username: 'voicenotes' }, now)).show).toBe(false);
	});
});
