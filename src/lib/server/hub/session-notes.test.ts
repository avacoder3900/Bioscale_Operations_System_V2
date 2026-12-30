/**
 * Session notes and questions between sessions (hub PRD 17). Unit tests over a small in-memory
 * stand-in for the three collections the service touches: no database, no server.
 * Run: npm run test:unit
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

type Row = Record<string, any>;
const store: { sessions: Row[]; notes: Row[]; tasks: Row[] } = { sessions: [], notes: [], tasks: [] };

const matches = (row: Row, filter: Row): boolean =>
	Object.entries(filter).every(([key, want]) => {
		if (key === '$or') return (want as Row[]).some((f) => matches(row, f));
		const have = row[key] ?? null;
		if (want && typeof want === 'object' && !(want instanceof Date)) {
			if ('$ne' in want) return have !== want.$ne;
			if ('$in' in want) return (want.$in as unknown[]).includes(have);
		}
		return have === (want ?? null);
	});

function collection(rows: () => Row[]) {
	const query = (pick: () => Row[] | Row | null) => {
		let sort: Row | null = null;
		let limit = Infinity;
		const q: any = {
			select: () => q,
			sort: (s: Row) => ((sort = s), q),
			limit: (n: number) => ((limit = n), q),
			lean: () => q,
			then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => {
				try {
					let out = pick();
					if (Array.isArray(out)) {
						if (sort) {
							const keys = Object.entries(sort);
							out = [...out].sort((a, b) => {
								for (const [k, dir] of keys) {
									const x = a[k] instanceof Date ? a[k].getTime() : a[k];
									const y = b[k] instanceof Date ? b[k].getTime() : b[k];
									if (x !== y) return (x < y ? -1 : 1) * (dir as number);
								}
								return 0;
							});
						}
						out = out.slice(0, limit).map((r: Row) => ({ ...r }));
					} else if (out) out = { ...out };
					return Promise.resolve(out).then(ok, bad);
				} catch (e) {
					return Promise.reject(e).then(ok, bad);
				}
			}
		};
		return q;
	};
	return {
		find: (f: Row = {}) => query(() => rows().filter((r) => matches(r, f))),
		findOne: (f: Row = {}) => query(() => rows().find((r) => matches(r, f)) ?? null),
		findById: (id: string) => query(() => rows().find((r) => r._id === id) ?? null),
		countDocuments: async (f: Row) => rows().filter((r) => matches(r, f)).length,
		exists: async (f: Row) => (rows().some((r) => matches(r, f)) ? { _id: 1 } : null),
		updateOne: async (f: Row, u: { $set: Row }) => {
			const row = rows().find((r) => matches(r, f));
			if (!row) return { modifiedCount: 0 };
			Object.assign(row, u.$set);
			return { modifiedCount: 1 };
		},
		create: async (doc: Row) => {
			rows().push({ ...doc });
			return { toObject: () => ({ ...doc }) };
		}
	};
}

let nextId = 0;
vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `note${++nextId}`,
	AgentSession: collection(() => store.sessions),
	HubSessionNote: collection(() => store.notes),
	KanbanTask: collection(() => store.tasks)
}));

import { validateNote, secretSuspected, postNote, inboxFor, markDelivered, taskTrail, lacksStartNote, NoteError, NOTE_KINDS, NOTE_MAX, QUESTIONS_PER_SESSION } from './session-notes';

const code = async (p: Promise<unknown>) => {
	try {
		await p;
		return 'ok';
	} catch (e) {
		if (e instanceof NoteError) return `${e.status} ${e.code}`;
		throw e;
	}
};
const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 12, minute));
const A = 'jacob-task-1-form';
const B = 'andres-task-2-api';
const C = 'andres-task-3-apart';

beforeEach(() => {
	nextId = 0;
	store.notes = [];
	store.tasks = [
		{ _id: 't1', trackingNumber: 'TASK-1', title: 'Form', links: [{ taskId: 't2' }], comments: [{ content: `Agent session jacob-task-1-old — requested by jacob, ended Dec 1.\n\n# Handoff`, createdAt: new Date('2026-12-01T12:00:00Z'), createdBy: { username: 'system' } }] },
		{ _id: 't2', trackingNumber: 'TASK-2', title: 'API', links: [], comments: [] },
		{ _id: 't3', trackingNumber: 'TASK-3', title: 'Apart', links: [], comments: [] }
	];
	store.sessions = [
		{ _id: 'sA', sessionName: A, taskId: 't1', runnerId: 'mini-1', status: 'running', workArea: 'none', requestedBy: { username: 'jacob' } },
		{ _id: 'sB', sessionName: B, taskId: 't2', runnerId: 'mini-1', status: 'running', workArea: 'none', requestedBy: { username: 'andres' } },
		{ _id: 'sC', sessionName: C, taskId: 't3', runnerId: 'mini-1', status: 'running', workArea: 'none', requestedBy: { username: 'andres' } },
		{ _id: 'sD', sessionName: 'ended-one', taskId: 't2', runnerId: 'mini-1', status: 'ended', workArea: 'none' },
		{ _id: 'sE', sessionName: 'other-runner', taskId: 't3', runnerId: 'mini-2', status: 'running', workArea: 'none' }
	];
});

describe('validateNote (R1–R3)', () => {
	it('needs a session, a known kind and text', () => {
		const bad = (b: unknown) => {
			try {
				validateNote(b);
				return 'ok';
			} catch (e) {
				return (e as NoteError).code;
			}
		};
		expect(bad(null)).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'progress' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'progress', text: '   ' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'edit', text: 'x' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: '../x', kind: 'progress', text: 'x' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'question', text: 'x' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'question', text: 'x', toSessionName: 'has space' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'answer', text: 'x' })).toBe('BAD_REQUEST');
		expect(bad({ sessionId: 'sA', kind: 'progress', text: 'x' })).toBe('ok');
	});

	it('cleans the text: control characters out, fence lines defused, 1500 at most', () => {
		const n = validateNote({ sessionId: 'sA', kind: 'progress', text: `  did it\u0007\r\n~~~~~~\n${'x'.repeat(3000)}` });
		expect(n.text.startsWith('did it\n~\u200b~~~~~\n')).toBe(true);
		expect(n.text).toHaveLength(NOTE_MAX);
		expect(n.text.endsWith('…[cut]')).toBe(true);
		expect(n).toMatchObject({ kind: 'progress', toSessionName: null, inReplyTo: null });
	});

	it('refuses text that looks like a key (SECRET_SUSPECTED) and lets ordinary text through', () => {
		const token = ['q7Zp', '2LmX', '9vBn', '4KdR', '8sTw', '1HcY', '6fGj', '3NaE'].join('');
		const leaks = [
			`set HUB_RUNNER_KEY=${token}`,
			`const apiToken = "${token}"`,
			['mongodb+srv://', 'app', ':', 'hunter2secret', '@', 'cluster0.example.net/db'].join(''),
			`Authorization: Bearer ${token}`,
			`sk-${token}`,
			['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('')
		];
		for (const text of leaks) {
			expect(secretSuspected(text), text.slice(0, 12)).toBe(true);
			expect(() => validateNote({ sessionId: 'sA', kind: 'progress', text })).toThrowError(NoteError);
		}
		try {
			validateNote({ sessionId: 'sA', kind: 'progress', text: leaks[0] });
		} catch (e) {
			expect((e as NoteError).code).toBe('SECRET_SUSPECTED');
			expect((e as NoteError).status).toBe(422);
			expect((e as NoteError).message).not.toContain(token);
		}
		for (const fine of ['- renamed the key file check; next: tests', 'commit 3d7aabbd9c1e on hub/jacob/TASK-1', 'see src/lib/server/hub/session-notes.ts']) expect(secretSuspected(fine)).toBe(false);
	});
});

describe('postNote (R13, R16, R12)', () => {
	it('stores a progress note for a running session of that runner only', async () => {
		const n = await postNote('mini-1', { sessionId: 'sA', kind: 'progress', text: '- wired the form; next: tests' }, at(1));
		expect(n).toMatchObject({ sessionId: 'sA', sessionName: A, taskId: 't1', kind: 'progress', toSessionId: null, deliveredAt: null, createdAt: at(1).toISOString() });
		expect(await code(postNote('mini-1', { sessionId: 'nope', kind: 'progress', text: 'x' }))).toBe('404 NOT_FOUND');
		expect(await code(postNote('mini-1', { sessionId: 'sE', kind: 'progress', text: 'x' }))).toBe('409 NOT_YOURS');
		expect(await code(postNote('mini-1', { sessionId: 'sD', kind: 'progress', text: 'x' }))).toBe('409 NOT_RUNNING');
		expect(store.notes).toHaveLength(1);
	});

	it('a question goes only to a running, related session', async () => {
		const q = await postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Which branch holds the API change?', toSessionName: B }, at(2));
		expect(q).toMatchObject({ kind: 'question', toSessionId: 'sB', toSessionName: B });
		expect(store.notes[0].toTaskId).toBe('t2');
		expect(await code(postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'hello?', toSessionName: C }))).toBe('409 NOT_RELATED');
		expect(await code(postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'hello?', toSessionName: 'ended-one' }))).toBe('404 TARGET_NOT_FOUND');
		expect(await code(postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'hello?', toSessionName: A }))).toBe('404 TARGET_NOT_FOUND');
		expect(store.notes).toHaveLength(1);
	});

	it('the same work area makes two sessions related; `none` does not', async () => {
		expect(await code(postNote('mini-1', { sessionId: 'sB', kind: 'question', text: 'q', toSessionName: C }))).toBe('409 NOT_RELATED');
		store.sessions[1].workArea = 'bims';
		store.sessions[2].workArea = 'bims';
		expect(await code(postNote('mini-1', { sessionId: 'sB', kind: 'question', text: 'q', toSessionName: C }))).toBe('ok');
	});

	it('one open question per target, five questions a session', async () => {
		const ask = (minute: number) => postNote('mini-1', { sessionId: 'sA', kind: 'question', text: `q${minute}`, toSessionName: B }, at(minute));
		const first = await ask(1);
		expect(await code(ask(2))).toBe('409 QUESTION_OPEN');
		await postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'a', inReplyTo: first.id }, at(3));
		for (let i = 2; i <= QUESTIONS_PER_SESSION; i++) {
			const q = await ask(10 * i);
			await postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'a', inReplyTo: q.id }, at(10 * i + 1));
		}
		expect(await code(ask(59))).toBe('429 QUESTION_LIMIT');
		expect(store.notes.filter((n) => n.kind === 'question')).toHaveLength(QUESTIONS_PER_SESSION);
	});

	it('an answer is tied to its question, once, and only by the session that was asked', async () => {
		const q = await postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Which branch?', toSessionName: B }, at(1));
		expect(await code(postNote('mini-1', { sessionId: 'sC', kind: 'answer', text: 'me', inReplyTo: q.id }))).toBe('404 NOT_FOUND');
		expect(await code(postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'x', inReplyTo: 'nope' }))).toBe('404 NOT_FOUND');
		const a = await postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'hub/andres/TASK-2', inReplyTo: q.id }, at(4));
		expect(a).toMatchObject({ kind: 'answer', sessionId: 'sB', toSessionId: 'sA', toSessionName: A, inReplyTo: q.id });
		expect(store.notes.find((n) => n._id === q.id)!.answeredAt).toEqual(at(4));
		expect(await code(postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'again', inReplyTo: q.id }))).toBe('409 ALREADY_ANSWERED');
	});
});

describe('inbox and delivery state (R14)', () => {
	it('a question waits in the target inbox until delivered; the answer then waits in the asker inbox', async () => {
		await postNote('mini-1', { sessionId: 'sA', kind: 'progress', text: '- step one; next: two' }, at(1));
		const q = await postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Which branch?', toSessionName: B }, at(2));
		expect(await inboxFor('mini-1', 'sA')).toEqual([]);
		const inbox = await inboxFor('mini-1', 'sB');
		expect(inbox).toEqual([
			{ id: q.id, kind: 'question', text: 'Which branch?', fromSessionName: A, fromTask: { trackingNumber: 'TASK-1', title: 'Form' }, inReplyTo: null, createdAt: at(2).toISOString() }
		]);
		expect(await code(inboxFor('mini-2', 'sB'))).toBe('409 NOT_YOURS');
		expect(await code(markDelivered('mini-2', q.id))).toBe('409 NOT_YOURS');

		const delivered = await markDelivered('mini-1', q.id, {}, at(3));
		expect(delivered.deliveredAt).toBe(at(3).toISOString());
		expect(delivered.undeliverableAt).toBeNull();
		expect((await markDelivered('mini-1', q.id, {}, at(9))).deliveredAt).toBe(at(3).toISOString()); // stamped once
		expect(await inboxFor('mini-1', 'sB')).toEqual([]);

		const a = await postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'hub/andres/TASK-2', inReplyTo: q.id }, at(4));
		const back = await inboxFor('mini-1', 'sA');
		expect(back).toHaveLength(1);
		expect(back[0]).toMatchObject({ id: a.id, kind: 'answer', fromSessionName: B, inReplyTo: q.id, fromTask: { trackingNumber: 'TASK-2', title: 'API' } });
		await markDelivered('mini-1', a.id, {}, at(5));
		expect(await inboxFor('mini-1', 'sA')).toEqual([]);
	});

	it('a note the session could not be told about is marked undeliverable and leaves the inbox', async () => {
		const q = await postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Which branch?', toSessionName: B }, at(1));
		const n = await markDelivered('mini-1', q.id, { undeliverable: true }, at(31));
		expect(n.undeliverableAt).toBe(at(31).toISOString());
		expect(await inboxFor('mini-1', 'sB')).toEqual([]);
		// The target never saw it, so the asker may ask again.
		expect(await code(postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Again: which branch?', toSessionName: B }, at(32)))).toBe('ok');
		expect(await code(markDelivered('mini-1', 'nope'))).toBe('404 NOT_FOUND');
	});
});

describe('the task trail (R15, R20)', () => {
	it('shows handoffs and notes together, oldest first, on both tasks of an exchange', async () => {
		await postNote('mini-1', { sessionId: 'sA', kind: 'progress', text: '- step one; next: two' }, at(1));
		await postNote('mini-1', { sessionId: 'sA', kind: 'progress', text: '- step two; next: ask' }, at(2));
		const q = await postNote('mini-1', { sessionId: 'sA', kind: 'question', text: 'Which branch?', toSessionName: B }, at(3));
		await postNote('mini-1', { sessionId: 'sB', kind: 'answer', text: 'hub/andres/TASK-2', inReplyTo: q.id }, at(4));
		const trail = await taskTrail('t1');
		expect(trail.map((t) => [t.kind, t.sessionName, t.requestedBy])).toEqual([
			['handoff', 'jacob-task-1-old', 'jacob'],
			['progress', A, 'jacob'],
			['progress', A, 'jacob'],
			['question', A, 'jacob'],
			['answer', B, 'andres']
		]);
		expect(trail[3].toSessionName).toBe(B);
		expect((await taskTrail('t2')).map((t) => t.kind)).toEqual(['question', 'answer']);
		expect(await taskTrail('t3')).toEqual([]);
		expect(await taskTrail('missing')).toEqual([]);
	});
});

describe('the start note (PRD 17 Amendment 1)', () => {
	const START = '- START: wire the pump form in src/routes/list; expect to touch the list service and its tests';
	it('R-A1: `start` is a note type; it is stored like a progress line and shows in the task trail', async () => {
		expect(NOTE_KINDS).toContain('start');
		expect(validateNote({ sessionId: 'sA', kind: 'start', text: START })).toMatchObject({ kind: 'start', text: START, toSessionName: null, inReplyTo: null });
		const n = await postNote('mini-1', { sessionId: 'sA', kind: 'start', text: START }, at(1));
		expect(n).toMatchObject({ sessionId: 'sA', taskId: 't1', kind: 'start', toSessionId: null });
		expect((await taskTrail('t1')).filter((t) => t.kind === 'start').map((t) => t.text)).toEqual([START]);
	});
	it('R-A2: "No Start Note" is a running session, 10 minutes in, that wrote none', () => {
		const now = new Date('2026-12-30T18:00:00Z');
		const started = (min: number) => new Date(now.getTime() - min * 60_000);
		expect(lacksStartNote({ status: 'running', startedAt: started(10) }, false, now)).toBe(true);
		expect(lacksStartNote({ status: 'running', startedAt: started(9.9) }, false, now)).toBe(false);
		expect(lacksStartNote({ status: 'running', startedAt: started(45) }, true, now)).toBe(false);
		expect(lacksStartNote({ status: 'running', startedAt: started(45).toISOString() }, false, now)).toBe(true);
		for (const status of ['requested', 'starting', 'ended', 'failed', 'expired', 'cancelled']) expect(lacksStartNote({ status, startedAt: started(45) }, false, now)).toBe(false);
		expect(lacksStartNote({ status: 'running', startedAt: null }, false, now)).toBe(false);
	});
});
