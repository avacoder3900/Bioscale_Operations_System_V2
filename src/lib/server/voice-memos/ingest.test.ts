import { beforeEach, describe, expect, it, vi } from 'vitest';

// ingestVoicenote against an in-memory voice_memos stand-in.
const state = vi.hoisted(() => ({ memos: [] as any[], audits: [] as any[], n: 0 }));

function applyUpdate(doc: any, u: any) {
	Object.assign(doc, u.$set ?? {});
	for (const [k, v] of Object.entries(u.$push ?? {})) (doc[k] ??= []).push(v);
}

vi.mock('$lib/server/db', () => ({
	VoiceMemo: {
		findOne: (q: any) => ({ lean: async () => state.memos.find((m) => m.sourceNoteId === q.sourceNoteId) ?? null }),
		updateOne: vi.fn(async (q: any, u: any) => applyUpdate(state.memos.find((m) => m._id === q._id), u)),
		create: vi.fn(async (row: any) => {
			if (state.memos.some((m) => m.sourceNoteId === row.sourceNoteId)) throw Object.assign(new Error('dup'), { code: 11000 });
			state.memos.push({ revisions: [], processed: false, ...structuredClone(row) });
		})
	},
	AuditLog: { create: vi.fn(async (row: any) => state.audits.push(row)) },
	generateId: () => `id${++state.n}`
}));

import { ingestVoicenote } from './ingest';
import { parseVoicenotesPayload, DEFAULT_ALLOWLIST } from './parse';

const jacob = { _id: 'u1', username: 'jacobq' };
const send = (body: any, speaker = jacob) =>
	ingestVoicenote({ parsed: parseVoicenotesPayload(body), speaker, raw: body, allowlist: DEFAULT_ALLOWLIST });
const note = (event: string, data: any) => ({ event, timestamp: '2026-10-19T22:00:00Z', data: { id: 'n1', ...data } });

beforeEach(() => Object.assign(state, { memos: [], audits: [], n: 0 }));

describe('ingestVoicenote', () => {
	it('stores an EOD note once; a redelivery is a no-op', async () => {
		const body = note('recording.created', { title: 'EOD Oct 19', transcript: 'EOD. Re-fit 358.' });
		expect(await send(body)).toEqual({ outcome: 'created', memoId: 'id1', effectsQueued: true });
		expect(await send(body)).toMatchObject({ outcome: 'unchanged' });
		expect(state.memos).toHaveLength(1);
		expect(state.memos[0]).toMatchObject({ kind: 'eod', matchedBy: 'title', speaker: jacob, transcript: 'EOD. Re-fit 358.' });
		expect(state.audits.map((a) => a.action)).toEqual(['INSERT']);
	});

	it('exp-ABC123 tag → experiment ABC123', async () => {
		await send(note('recording.created', { title: 'Run', transcript: 'beads', tags: ['exp-ABC123'] }));
		expect(state.memos[0]).toMatchObject({ kind: 'experiment', experimentRef: 'ABC123', matchedBy: 'tag' });
	});

	it('never drops a note: one that matches nothing is stored as unsorted, with no effect', async () => {
		expect(await send(note('recording.created', { title: 'Groceries', transcript: 'eggs, milk' }))).toEqual({
			outcome: 'created',
			memoId: 'id1',
			effectsQueued: false
		});
		expect(state.memos[0]).toMatchObject({ kind: 'unsorted', matchedBy: 'none', wordCount: 2, durationSec: null, tasksCreated: 0 });
		expect(state.memos[0].effects).toMatchObject({ status: 'skipped', kind: 'unsorted' });
	});

	it('a note tagged after recording changes kind when the update arrives, and its effect is queued', async () => {
		expect((await send(note('recording.created', { title: 'Monday', transcript: 'stuff' }))).outcome).toBe('created');
		const r = await send(note('recording.updated', { title: 'Monday', transcript: 'stuff', tags: ['eod'] }));
		expect(r).toMatchObject({ outcome: 'updated', effectsQueued: true });
		expect(state.memos[0].kind).toBe('eod');
		expect(state.memos[0]['effects.status']).toBe('pending');
	});

	describe('spikes, people and effects (hub PRD 06)', () => {
		const people = [
			{ _id: 'u1', username: 'jacobq', initials: 'JQ' },
			{ _id: 'u4', username: 'alejandro', initials: 'AV' }
		];
		const resolve = (c: string[]) => {
			const p = people.find((x) => c.map((s) => s.toUpperCase()).includes(x.initials));
			return p ? { user: { _id: p._id, username: p.username }, initials: p.initials } : null;
		};
		const shared = { _id: 'svc', username: 'voicenotes' };
		const viaShared = (body: any) =>
			ingestVoicenote({ parsed: parseVoicenotesPayload(body), speaker: shared, resolve, raw: body, allowlist: DEFAULT_ALLOWLIST });

		it('files a spike under the initials, with the owner hint, words and duration', async () => {
			const r = await viaShared(
				note('recording.created', { title: 'JQ spike for AV recalibrate deck 3', transcript: 'The deck is off by a millimetre.', duration: 90 })
			);
			expect(r).toMatchObject({ outcome: 'created', effectsQueued: true });
			expect(state.memos[0]).toMatchObject({
				kind: 'spike',
				matchedBy: 'title',
				speaker: { _id: 'u1', username: 'jacobq' },
				initials: 'JQ',
				speakerSource: 'initials',
				deliveredBy: 'voicenotes',
				ownerHint: { _id: 'u4', username: 'alejandro' },
				ownerHintHolding: false,
				restTitle: 'recalibrate deck 3',
				needsPerson: false,
				wordCount: 7,
				durationSec: 90
			});
			expect(state.memos[0].effects).toMatchObject({ status: 'pending', kind: 'spike' });
		});

		it('no initials on the shared key → needs a person', async () => {
			await viaShared(note('recording.created', { title: 'EOD on magnets', transcript: 'x' }));
			expect(state.memos[0]).toMatchObject({ kind: 'eod', speaker: shared, needsPerson: true });
		});

		it('an edit after effects ran marks the memo stale and queues nothing', async () => {
			await viaShared(note('recording.created', { title: 'JQ spike order tips', transcript: 'one two' }));
			state.memos[0].effects.status = 'ok';
			const r = await viaShared(note('recording.updated', { transcript: 'one two three' }));
			expect(r).toMatchObject({ outcome: 'updated', effectsQueued: false });
			expect(state.memos[0]).toMatchObject({ staleAfterEffects: true, wordCount: 3, kind: 'spike' });
			expect(state.memos[0].effects.status).toBe('ok');
		});

		it('a redelivery that only adds a duration stays unchanged but records it', async () => {
			const data = { title: 'JQ spike order tips', transcript: 'one two' };
			await viaShared(note('recording.created', data));
			expect((await viaShared(note('recording.created', { ...data, duration: 12 }))).outcome).toBe('unchanged');
			expect(state.memos[0].durationSec).toBe(12);
		});

		it('a kind a person set by re-filing survives an edit', async () => {
			await viaShared(note('recording.created', { title: 'Groceries', transcript: 'x' }));
			Object.assign(state.memos[0], { kind: 'spike', matchedBy: 'refiled' });
			await viaShared(note('recording.updated', { transcript: 'y' }));
			expect(state.memos[0]).toMatchObject({ kind: 'spike', matchedBy: 'refiled' });
		});
	});

	it('an edit keeps the old transcript in revisions and reopens a processed memo', async () => {
		await send(note('recording.created', { title: 'EOD', transcript: 'EOD. 385 lot.' }));
		state.memos[0].processed = true;
		expect((await send(note('recording.updated', { transcript: 'EOD. 358 lot.' }))).outcome).toBe('updated');
		const m = state.memos[0];
		expect(m.transcript).toBe('EOD. 358 lot.');
		expect(m.title).toBe('EOD'); // omitted field keeps its value
		expect(m.revisions).toEqual([expect.objectContaining({ transcript: 'EOD. 385 lot.', title: 'EOD' })]);
		expect(m.processed).toBe(false);
	});

	it('a delete flags the memo and keeps it', async () => {
		await send(note('recording.created', { title: 'EOD', transcript: 'EOD.' }));
		expect((await send(note('recording.deleted', {}))).outcome).toBe('flagged-deleted');
		expect(state.memos[0].sourceDeletedAt).toBeInstanceOf(Date);
		expect(state.memos[0].transcript).toBe('EOD.');
		expect((await send(note('recording.deleted', {}))).outcome).toBe('unchanged');
	});

	it("another speaker's key cannot rewrite a memo", async () => {
		await send(note('recording.created', { title: 'EOD', transcript: 'EOD.' }));
		const other = { _id: 'u2', username: 'other' };
		expect((await send(note('recording.updated', { transcript: 'EOD. changed' }), other)).outcome).toBe('conflict');
		expect(state.memos[0].transcript).toBe('EOD.');
	});

	describe('initials in the title', () => {
		const gio = { _id: 'u3', username: 'gio' };
		const viaJacobsKey = (body: any, speaker: any, initials: string | null) =>
			ingestVoicenote({
				parsed: parseVoicenotesPayload(body),
				speaker,
				deliveredBy: jacob.username,
				initials,
				raw: body,
				allowlist: DEFAULT_ALLOWLIST
			});

		it("files the note under the named person, and keeps whose key delivered it", async () => {
			await viaJacobsKey(note('recording.created', { title: 'EOD GV', transcript: 'arm PID' }), gio, 'GV');
			expect(state.memos[0]).toMatchObject({ speaker: gio, initials: 'GV', speakerSource: 'initials', deliveredBy: 'jacobq' });
		});

		it('no initials → the key owner, as before', async () => {
			await send(note('recording.created', { title: 'EOD', transcript: 'x' }));
			expect(state.memos[0]).toMatchObject({ speaker: jacob, initials: null, speakerSource: 'key', deliveredBy: 'jacobq' });
		});

		it('the same key can still update a note filed under someone else', async () => {
			await viaJacobsKey(note('recording.created', { title: 'EOD GV', transcript: 'arm' }), gio, 'GV');
			const r = await viaJacobsKey(note('recording.updated', { title: 'EOD GV', transcript: 'arm PID' }), gio, 'GV');
			expect(r.outcome).toBe('updated');
			expect(state.memos[0].transcript).toBe('arm PID');
		});

		it('retitling with initials moves the note; dropping them leaves it', async () => {
			await send(note('recording.created', { title: 'EOD', transcript: 'arm' }));
			expect((await viaJacobsKey(note('recording.updated', { title: 'EOD GV' }), gio, 'GV')).outcome).toBe('updated');
			expect(state.memos[0]).toMatchObject({ speaker: gio, initials: 'GV', speakerSource: 'initials' });
			expect(state.audits.at(-1).reason).toContain('moved to gio');

			await viaJacobsKey(note('recording.updated', { title: 'EOD Tuesday' }), jacob, null);
			expect(state.memos[0].speaker).toEqual(gio);
		});

		it('a memo stored before deliveredBy existed still belongs to its speaker’s key', async () => {
			state.memos.push({ _id: 'old', sourceNoteId: 'n1', speaker: jacob, title: 'EOD', transcript: 'x', tags: [], revisions: [] });
			expect((await send(note('recording.updated', { transcript: 'y' }))).outcome).toBe('updated');
			expect((await send(note('recording.updated', { transcript: 'z' }), gio)).outcome).toBe('conflict');
		});
	});

	it('R3: initials that match two people are recorded on the note, and cleared once the title names one person', async () => {
		const resolve: any = (c: string[]) => (c.includes('AV') ? { user: { _id: 'u2', username: 'alejandro' }, initials: 'AV' } : null);
		resolve.ambiguous = (c: string[]) => (c.includes('JQ') ? 'JQ' : null);
		const svc = { _id: 'svc', username: 'voicenotes' };
		const go = (body: any) => ingestVoicenote({ parsed: parseVoicenotesPayload(body), speaker: svc, raw: body, allowlist: DEFAULT_ALLOWLIST, resolve });
		await go(note('recording.created', { title: 'JQ spike order tips', transcript: 'tips' }));
		expect(state.memos[0]).toMatchObject({ kind: 'unsorted', ambiguousInitials: 'JQ', needsPerson: true, speaker: svc });
		await go(note('recording.updated', { title: 'AV spike order tips' }));
		expect(state.memos[0]).toMatchObject({ kind: 'spike', ambiguousInitials: null, speaker: { username: 'alejandro' }, needsPerson: false });
	});

	it('a note with nothing ambiguous has no ambiguousInitials', async () => {
		await send(note('recording.created', { title: 'Groceries', transcript: 'eggs' }));
		expect(state.memos[0].ambiguousInitials).toBeNull();
	});

	it('ignores AI creations and payloads without a note id', async () => {
		expect((await send({ event: 'creation.summary', data: { id: 's1', content: 'x' } })).outcome).toBe('ignored');
		expect((await send({ event: 'recording.created', data: { title: 'EOD' } })).outcome).toBe('invalid');
	});
});

describe('review notes (hub PRD 30 R4, D5, R14)', () => {
	const svc = { _id: 'svc', username: 'voicenotes' };
	const resolve: any = (c: string[]) => (c.includes('JQ') ? { user: { _id: 'u1', username: 'jacob' }, initials: 'JQ' } : c.includes('AV') ? { user: { _id: 'u2', username: 'alejandro' }, initials: 'AV' } : null);
	const go = (body: any, isReviewer?: (id: string) => boolean) => ingestVoicenote({ parsed: parseVoicenotesPayload(body), speaker: svc, raw: body, allowlist: DEFAULT_ALLOWLIST, resolve, isReviewer });
	const onlyJacob = (id: string) => id === 'u1';

	it('a reviewer\u2019s "JQ Review" is stored as a review and its effect is queued', async () => {
		expect(await go(note('recording.created', { title: 'JQ Review', transcript: 'Give one twenty three to Rachel.' }), onlyJacob)).toMatchObject({ outcome: 'created', effectsQueued: true });
		expect(state.memos[0]).toMatchObject({ kind: 'review', speaker: { username: 'jacob' }, effects: { status: 'pending', kind: 'review' }, createdTaskIds: [], tasksCreated: 0 });
	});

	it('the same title from someone who is not a reviewer is unsorted and does nothing, admin or not', async () => {
		expect(await go(note('recording.created', { title: 'AV Review', transcript: 'Accept everything.' }), onlyJacob)).toMatchObject({ outcome: 'created', effectsQueued: false });
		expect(state.memos[0]).toMatchObject({ kind: 'unsorted', matchedBy: 'none', speaker: { username: 'alejandro' }, effects: { status: 'skipped' } });
	});

	it('with no way to tell who reviews, nobody does', async () => {
		await go(note('recording.created', { title: 'JQ Review', transcript: 'x' }));
		expect(state.memos[0].kind).toBe('unsorted');
	});

	it('retitling a note to a review makes it one, for a reviewer only', async () => {
		await go(note('recording.created', { title: 'Thoughts', transcript: 'x' }), onlyJacob);
		expect(state.memos[0].kind).toBe('unsorted');
		expect(await go(note('recording.updated', { title: 'JQ review' }), onlyJacob)).toMatchObject({ outcome: 'updated', effectsQueued: true });
		expect(state.memos[0]).toMatchObject({ kind: 'review', 'effects.status': 'pending' });
	});
});
