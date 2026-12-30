import { beforeEach, describe, expect, it, vi } from 'vitest';

// "Add a meeting", Re-run and the meeting page's data, against in-memory stand-ins.
const state = vi.hoisted(() => ({ memos: [] as any[], plans: [] as any[], tasks: [] as any[], audits: [] as any[], ran: [] as string[], key: false, n: 0 }));
const q = <T>(v: T) => {
	const chain: any = { lean: async () => v, select: () => chain, sort: () => chain };
	return chain;
};
vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `id${++state.n}`,
	AuditLog: { create: async (row: any) => state.audits.push(row) },
	VoiceMemo: {
		create: async (doc: any) => state.memos.push(structuredClone(doc)),
		findById: (id: string) => q(state.memos.find((m) => m._id === id) ?? null),
		updateOne: async (f: any, u: any) => {
			const m = state.memos.find((x) => x._id === f._id);
			for (const [k, v] of Object.entries(u.$set ?? {})) {
				const [a, b] = k.split('.');
				if (b) (m[a] ??= {})[b] = v;
				else m[a] = v;
			}
		}
	},
	PlanningDocument: { find: (f: any) => q(state.plans.filter((p) => p.sourceMemoId === f.sourceMemoId)) },
	KanbanTask: { find: (f: any) => q(state.tasks.filter((t) => t.source === f.source && t.sourceRef === f.sourceRef)) }
}));
vi.mock('./effects', () => ({
	VoiceError: class VoiceError extends Error {
		status: number;
		constructor(message: string, status = 400) {
			super(message);
			this.status = status;
		}
	},
	runEffects: vi.fn(async (id: string) => {
		state.ran.push(id);
		return { status: 'skipped', message: 'Not parsed yet.' };
	})
}));
vi.mock('./llm', () => ({ hasLlmKey: () => state.key, MAX_PROCESSABLE_CHARS: 120000 }));
vi.mock('$lib/server/plans/service', async () => {
	const { planGaps } = await import('$lib/server/plans/logic');
	return {
		planView: (p: any) => ({
			id: p._id,
			title: p.title,
			status: p.status,
			goal: p.goal ?? '',
			steps: p.steps ?? [],
			gaps: p.status === 'draft' ? planGaps(p) : [],
			reviewer: p.reviewer ?? null,
			createdAt: p.createdAt,
			finalizedBy: p.finalizedBy?.username ?? null
		})
	};
});

import { addPastedMeeting, checkPastedMeeting, loadMeeting, meetingState, queueMeetingRerun, runMeetingEffect } from './meeting-service';

const jacob = { _id: 'u1', username: 'jacob' };
const now = new Date('2026-12-29T20:00:00Z');

beforeEach(() => Object.assign(state, { memos: [], plans: [], tasks: [], audits: [], ran: [], key: false, n: 0 }));

describe('checkPastedMeeting', () => {
	const ok = { title: '  Task  system ', date: '2026-12-28', transcript: 'Speaker 1: hello\r\nSpeaker 2: hi ' };
	it('cleans the title and the transcript and stores the day as midday', () => {
		expect(checkPastedMeeting(ok, '2026-12-29')).toEqual({ title: 'Task system', recordedAt: new Date('2026-12-28T18:00:00Z'), transcript: 'Speaker 1: hello\nSpeaker 2: hi' });
	});
	it('no date means today', () => {
		expect(checkPastedMeeting({ ...ok, date: '' }, '2026-12-29').recordedAt).toEqual(new Date('2026-12-29T18:00:00Z'));
	});
	it('refuses a missing title or transcript, a bad or future date, and a transcript past the limit', () => {
		expect(() => checkPastedMeeting({ ...ok, title: ' ' }, '2026-12-29')).toThrow('Give the meeting a title.');
		expect(() => checkPastedMeeting({ ...ok, transcript: '' }, '2026-12-29')).toThrow('Paste the transcript.');
		expect(() => checkPastedMeeting({ ...ok, date: '12/28/2026' }, '2026-12-29')).toThrow('YYYY-MM-DD');
		expect(() => checkPastedMeeting({ ...ok, date: '2026-12-30' }, '2026-12-29')).toThrow('future');
		expect(() => checkPastedMeeting({ ...ok, transcript: 'x'.repeat(120001) }, '2026-12-29')).toThrow('too long');
		expect(() => checkPastedMeeting({ ...ok, title: 'x'.repeat(161) }, '2026-12-29')).toThrow('under 160');
	});
});

describe('addPastedMeeting', () => {
	it('stores a meeting note that takes the normal effect path: pending, empty parts, the person who pasted it as speaker', async () => {
		const { memoId } = await addPastedMeeting({ title: 'Task system', date: '2026-12-29', transcript: 'one two three' }, jacob, now);
		expect(state.memos[0]).toMatchObject({
			_id: memoId,
			source: 'paste',
			sourceNoteId: `paste-${memoId}`,
			kind: 'meeting',
			matchedBy: 'refiled',
			speaker: jacob,
			deliveredBy: 'jacob',
			needsPerson: false,
			title: 'Task system',
			restTitle: 'Task system',
			wordCount: 3,
			effects: { status: 'pending', kind: 'meeting', attempts: 0 },
			parts: { decisions: [], openQuestions: [], looseTasks: [], planIds: [], parsedAt: null }
		});
		expect(state.audits[0]).toMatchObject({ tableName: 'voice_memos', action: 'INSERT', changedBy: 'jacob' });
		expect(state.ran).toEqual([]);
	});
});

describe('runMeetingEffect', () => {
	it('without a key it waits for the (quick) effect; with one it hands the promise back', async () => {
		expect(await runMeetingEffect('m1')).toEqual({ effect: { status: 'skipped', message: 'Not parsed yet.' }, pending: null });
		state.key = true;
		const out = await runMeetingEffect('m2');
		expect(out.effect).toBeNull();
		await out.pending;
		expect(state.ran).toEqual(['m1', 'm2']);
	});
});

describe('queueMeetingRerun', () => {
	it('queues a meeting again whatever its last result, and refuses other notes and one that is running', async () => {
		state.memos.push({ _id: 'm1', kind: 'meeting', effects: { status: 'ok', attempts: 2 }, staleAfterEffects: true });
		await queueMeetingRerun('m1', jacob);
		expect(state.memos[0]).toMatchObject({ effects: { status: 'pending', attempts: 0 }, staleAfterEffects: false });
		state.memos.push({ _id: 'm2', kind: 'spike', effects: { status: 'ok' } }, { _id: 'm3', kind: 'meeting', effects: { status: 'running', startedAt: new Date() } });
		await expect(queueMeetingRerun('m2', jacob)).rejects.toMatchObject({ status: 400 });
		await expect(queueMeetingRerun('m3', jacob)).rejects.toMatchObject({ status: 409 });
		await expect(queueMeetingRerun('nope', jacob)).rejects.toMatchObject({ status: 404 });
	});
});

describe('meetingState', () => {
	it('working, failed, not parsed yet, parsed', () => {
		expect(meetingState({ effects: { status: 'running' } })).toBe('working');
		expect(meetingState({ effects: { status: 'pending' } })).toBe('working');
		expect(meetingState({ effects: { status: 'failed' }, parts: { parsedAt: new Date() } })).toBe('failed');
		expect(meetingState({ effects: { status: 'skipped' }, parts: { parsedAt: null } })).toBe('not_parsed');
		expect(meetingState({ effects: { status: 'ok' } })).toBe('not_parsed');
		expect(meetingState({ effects: { status: 'ok' }, parts: { parsedAt: new Date() } })).toBe('parsed');
	});
});

describe('loadMeeting', () => {
	it('gives the parts, the plans (drafts with their age and reviewer, and final ones) and the loose tasks', async () => {
		state.memos.push({
			_id: 'm1',
			kind: 'meeting',
			source: 'paste',
			title: 'Task system',
			transcript: 'one two',
			recordedAt: new Date('2026-12-29T18:00:00Z'),
			speaker: jacob,
			effects: { status: 'ok', message: '1 draft plan' },
			parts: { decisions: ['D1'], openQuestions: ['Q1'], planIds: ['p1', 'p2'], parsedAt: now }
		});
		state.plans.push(
			{ _id: 'p1', sourceMemoId: 'm1', title: 'Task standard', status: 'draft', goal: '', steps: [{ title: 'Write the task standard document' }], reviewer: jacob, createdAt: new Date('2026-12-26T19:00:00Z') },
			{ _id: 'p2', sourceMemoId: 'm1', title: 'Onboarding', status: 'active', steps: [], finalizedBy: jacob, createdAt: now },
			{ _id: 'p3', sourceMemoId: 'other', title: 'Elsewhere', status: 'draft' }
		);
		state.tasks.push({ _id: 't1', source: 'voice:meeting', sourceRef: 'm1', title: 'Order 200 uL tips', listStatus: 'holding', trackingNumber: 'TASK-9' });
		const out = (await loadMeeting('m1', now))!;
		expect(out.meeting).toMatchObject({ id: 'm1', title: 'Task system', state: 'parsed', source: 'paste', speaker: 'jacob', decisions: ['D1'], openQuestions: ['Q1'], transcript: 'one two', wordCount: 2 });
		expect(out.plans).toMatchObject([
			{ id: 'p1', status: 'draft', steps: 1, reviewer: 'jacob', waitingDays: 3 },
			{ id: 'p2', status: 'active', waitingDays: 0, finalizedBy: 'jacob' }
		]);
		expect(out.plans[0].gaps).toBeGreaterThan(0);
		expect(out.looseTasks).toEqual([{ id: 't1', trackingNumber: 'TASK-9', title: 'Order 200 uL tips', listStatus: 'holding', assignee: null, archived: false }]);
	});

	it('is null for a note that is not a meeting', async () => {
		state.memos.push({ _id: 'm2', kind: 'spike' });
		expect(await loadMeeting('m2')).toBeNull();
		expect(await loadMeeting('nope')).toBeNull();
	});
});
