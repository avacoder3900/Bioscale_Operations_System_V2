/** Nightly synthesis input (hub PRD 18 §2): shaping, what is left out, the caps and the plain summary. The goal blocks of hub PRD 25 are in gather-goals.test.ts. */
import { describe, it, expect } from 'vitest';
import { buildInput, byteLength, capInput, changeOf, fallbackSummary, isQuietDay, LIMITS, MAX_INPUT_BYTES, renderInput, type RawDay } from './gather';

const DAY = '2026-12-29';
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00-06:00`); // Central, winter
const people = [
	{ _id: 'u1', username: 'jacob' },
	{ _id: 'u2', username: 'alejandro' },
	{ _id: 'u3', username: 'andres' }
];
const item = (id: string, n: number, title: string, extra: Record<string, unknown> = {}) => ({ id, trackingNumber: `TASK-${n}`, title, listStatus: 'on_list', doneWhen: null, waitingOn: null, waitingReason: null, routine: null, source: 'list', ...extra });
const audit = (event: string, recordId: string, by: string, more: Record<string, unknown> = {}, when = '14:00') => ({ recordId, changedBy: by, changedAt: at(when), newData: { event, via: 'list', ...more } });

const raw = (over: Partial<RawDay> = {}): RawDay => ({
	day: DAY,
	people,
	memos: [
		{ _id: 'e1', kind: 'eod', speaker: { username: 'jacob' }, transcript: 'Finished the shim.  Tomorrow the rail first.', recordedAt: at('17:30') },
		{ _id: 'e2', kind: 'eod', speaker: { username: 'alejandro' }, transcript: 'Waiting on the supplier for the rail quote.', recordedAt: at('00:30', '2026-12-30') }, // after midnight: still this lab day
		{ _id: 'e3', kind: 'eod', speaker: { username: 'andres' }, transcript: 'Yesterday note', recordedAt: at('17:00', '2026-12-28') },
		{ _id: 'e4', kind: 'eod', speaker: { username: 'andres' }, transcript: 'Deleted', recordedAt: at('16:00'), sourceDeletedAt: new Date() },
		{ _id: 's1', kind: 'spike', speaker: { username: 'jacob' }, restTitle: 'Rail tolerance', transcript: 'Ask the supplier about tighter tolerance.', recordedAt: at('10:00') },
		{ _id: 'm1', kind: 'meeting', title: 'Hub sync', transcript: 'RAW MEETING TRANSCRIPT', recordedAt: at('11:00'), parts: { decisions: ['Jacob reviews the morning draft'], openQuestions: ['Who owns email?'], looseTasks: [{ title: 'Buy small Wi-Fi scanner', ownerUsername: 'alejandro' }], planIds: ['pl1'] } }
	],
	plans: [{ _id: 'pl1', title: 'Nightly synthesis' }],
	sessions: [{ _id: 'as1', taskId: 't1', sessionName: 'hub-shim', requestedBy: { username: 'jacob' }, endedAt: at('15:00'), receipt: { summary: 'Shim cut file is done.', commits: ['abc1234 feat(shim): cut file', 'not a hash line'] } }],
	sessionNotes: [{ sessionName: 'hub-shim', taskId: 't1', kind: 'progress', text: 'wrote the cut file; next: test', createdAt: at('14:30') }],
	audits: [audit('list.status', 't9', 'jacob', { from: 'doing', to: 'done' }), audit('list.create', 't2', 'alejandro', { title: 'New thing', assignee: 'alejandro' }), audit('list.reorder', 't1', 'jacob'), audit('list.assign', 't3', 'jacob', { from: 'jacob', to: null, kind: 'holding' })],
	lists: [
		{ username: 'jacob', items: [item('t1', 1, 'Cut aluminum shim on the Cricut', { listStatus: 'doing', doneWhen: 'Shim fits' }), item('r1', 50, 'Clean bench', { routine: { kind: 'cleaning' } }), item('rv', 51, 'Review the morning draft for 2026-12-28', { source: 'system:morning-review' })] },
		{ username: 'alejandro', items: [item('t2', 2, 'Ask linear rail supplier about tolerance', { listStatus: 'waiting', waitingOn: 'supplier' })] },
		{ username: 'ghost', items: [item('t8', 8, 'Not a person')] }
	],
	holding: [item('t3', 3, 'Buy small Wi-Fi scanner')],
	otherTasks: [{ _id: 't9', trackingNumber: 'TASK-9', title: 'Measure heater block' }],
	...over
});

describe('buildInput', () => {
	const { input, known, sourceLines } = buildInput(raw());

	it('keeps the notes of the lab day only, with ids', () => {
		expect(input.eodNotes.map((n) => [n.id, n.speaker])).toEqual([
			['n1', 'jacob'],
			['n2', 'alejandro']
		]);
		expect(input.eodNotes[0].text).toBe('Finished the shim. Tomorrow the rail first.');
		expect(input.spikes).toEqual([{ id: 's1', speaker: 'jacob', title: 'Rail tolerance', text: 'Ask the supplier about tighter tolerance.' }]);
	});

	it('a meeting gives its parsed parts, never the transcript', () => {
		expect(input.meetings).toEqual([
			{ id: 'm1', title: 'Hub sync', decisions: ['Jacob reviews the morning draft'], openQuestions: ['Who owns email?'], looseTasks: [{ title: 'Buy small Wi-Fi scanner', owner: 'alejandro' }], draftPlans: ['Nightly synthesis'] }
		]);
		expect(renderInput(input)).not.toContain('RAW MEETING TRANSCRIPT');
	});

	it('session trail: session notes and handoffs, oldest first; commits from receipts', () => {
		expect(input.sessionTrail.map((t) => [t.id, t.kind, t.task])).toEqual([
			['h1', 'progress', 'TASK-1 Cut aluminum shim on the Cricut'],
			['h2', 'handoff', 'TASK-1 Cut aluminum shim on the Cricut']
		]);
		expect(input.commits.map((c) => [c.id, c.hash, c.subject, c.by])).toEqual([
			['c1', 'abc1234', 'feat(shim): cut file', 'jacob'],
			['c2', null, 'not a hash line', 'jacob']
		]);
	});

	it('list changes name who did what; reorders and edits are left out', () => {
		expect(input.listChanges.map((c) => [c.change, c.task, c.by, c.detail])).toEqual([
			['done', 'TASK-9 Measure heater block', 'jacob', null],
			['created', 'TASK-2 Ask linear rail supplier about tolerance', 'alejandro', "on alejandro's list"],
			['moved_to_holding', 'TASK-3 Buy small Wi-Fi scanner', 'jacob', 'from jacob']
		]);
		expect(changeOf({ newData: { event: 'list.update' } })).toBeNull();
		expect(changeOf({ newData: { event: 'list.status', to: 'waiting', waitingOn: 'supplier' } })).toEqual({ change: 'set_waiting', detail: 'on supplier' });
	});

	it('open lists in the order given, without routine chores, system reminders or unknown people', () => {
		expect(input.lists).toEqual([
			{ username: 'jacob', items: [{ taskId: 't1', number: 'TASK-1', title: 'Cut aluminum shim on the Cricut', status: 'doing', doneWhen: 'Shim fits', waitingOn: null, waitingReason: null, goal: null }] },
			{ username: 'alejandro', items: [{ taskId: 't2', number: 'TASK-2', title: 'Ask linear rail supplier about tolerance', status: 'waiting', doneWhen: null, waitingOn: 'supplier', waitingReason: null, goal: null }] }
		]);
		expect(input.loose).toEqual([{ taskId: 't3', number: 'TASK-3', title: 'Buy small Wi-Fi scanner', distance: 'later', ageDays: null, flagged: false, pendingFor: null }]);
	});

	it('names who sent no end-of-day note, among people with open items or activity', () => {
		expect(input.noNoteFrom).toEqual([]);
		const quieter = buildInput(raw({ memos: raw().memos.filter((m) => m._id !== 'e2') })).input;
		expect(quieter.noNoteFrom).toEqual(['alejandro']); // andres has no items and did nothing: not chased
	});

	it('known holds only what was sent: usernames, open and holding task ids, source ids', () => {
		expect(known.usernames).toEqual(['jacob', 'alejandro', 'andres']);
		expect(known.taskIds.sort()).toEqual(['t1', 't2', 't3']);
		expect(known.byNumber).toEqual({ 'TASK-1': 't1', 'TASK-2': 't2', 'TASK-3': 't3' });
		expect(known.ownerOf).toEqual({ t1: 'jacob', t2: 'alejandro', t3: null });
		expect(known.sourceIds).toEqual(sourceLines.map((s) => s.id));
		expect(known.sourceIds).toEqual(expect.arrayContaining(['n1', 'n2', 's1', 'm1', 'h1', 'h2', 'c1', 'l1']));
	});

	it('renders the labelled blocks', () => {
		const text = renderInput(input);
		for (const b of ['eod_notes', 'spikes', 'meetings', 'session_trail', 'list_changes', 'commits', 'lists', 'goals', 'now_plan', 'loose', 'caps', 'no_note_from']) {
			expect(text).toContain(`<${b}>`);
			expect(text).toContain(`</${b}>`);
		}
		expect(text.startsWith(`Lab day: ${DAY}`)).toBe(true);
	});

	it('holding is capped at 80', () => {
		const many = buildInput(raw({ holding: Array.from({ length: 200 }, (_, i) => item(`h${i}`, 1000 + i, `Holding item ${i}`)) })).input;
		expect(many.loose).toHaveLength(LIMITS.holding);
	});

	it('a day with no notes, handoffs or list changes is quiet', () => {
		expect(isQuietDay(input)).toBe(false);
		expect(isQuietDay(buildInput(raw({ memos: [], sessions: [], sessionNotes: [], audits: [] })).input)).toBe(true);
		expect(isQuietDay(buildInput(raw({ memos: [], sessions: [], sessionNotes: [], audits: [audit('list.reorder', 't1', 'jacob')] })).input)).toBe(true);
	});
});

describe('capInput (R8)', () => {
	it('leaves a small day alone', () => {
		const { input } = buildInput(raw());
		const out = capInput(input);
		expect(out.inputCut).toBe(false);
		expect(out).toEqual(input);
	});

	it('cuts transcripts from the longest first and records it', () => {
		const long = (n: number) => 'word '.repeat(n).trim();
		const { input } = buildInput(
			raw({
				memos: [
					{ _id: 'a', kind: 'eod', speaker: { username: 'jacob' }, transcript: long(40000), recordedAt: at('17:00') }, // 200 KB
					{ _id: 'b', kind: 'eod', speaker: { username: 'alejandro' }, transcript: long(2000), recordedAt: at('17:10') }, // 10 KB
					{ _id: 'c', kind: 'eod', speaker: { username: 'andres' }, transcript: 'Short note.', recordedAt: at('17:20') }
				]
			})
		);
		expect(byteLength(renderInput(input))).toBeGreaterThan(MAX_INPUT_BYTES);
		const out = capInput(input);
		expect(out.inputCut).toBe(true);
		expect(byteLength(renderInput(out))).toBeLessThanOrEqual(MAX_INPUT_BYTES);
		expect(out.eodNotes[0].text.length).toBeLessThan(input.eodNotes[0].text.length);
		expect(out.eodNotes[1].text).toBe(input.eodNotes[1].text); // the shorter notes are whole
		expect(out.eodNotes[2].text).toBe('Short note.');
		expect(out.lists).toEqual(input.lists);
		expect(input.inputCut).toBe(false); // a copy
	});

	it('fits even when no transcript is long', () => {
		const { input } = buildInput(raw());
		const out = capInput(input, 600);
		expect(out.inputCut).toBe(true);
		expect(byteLength(renderInput(out))).toBeLessThanOrEqual(1600); // the block labels and the caps line are never cut
	});
});

describe('fallbackSummary (R12)', () => {
	it('counts per person from the list changes and names who sent no note; nothing is interpreted', () => {
		const { input } = buildInput(raw({ memos: raw().memos.filter((m) => m._id !== 'e2') }));
		const s = fallbackSummary(input);
		expect(s.headline).toBe('1 end-of-day note, 1 task marked done, 3 list changes. No summary was written.');
		expect(s.byPerson).toEqual([
			{ username: 'jacob', did: ['1 task marked done', '1 task reassigned'], doing: ['TASK-1 Cut aluminum shim on the Cricut'], blocked: [], reported: true },
			{ username: 'alejandro', did: ['1 task created'], doing: [], blocked: ['TASK-2 Ask linear rail supplier about tolerance (waiting on supplier)'], reported: false }
		]);
		expect(s.decisions).toEqual([{ text: 'Jacob reviews the morning draft', by: null, source: 'm1' }]);
		expect(s.risks).toEqual([]);
	});
});
