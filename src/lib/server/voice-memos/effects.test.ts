import { beforeEach, describe, expect, it, vi } from 'vitest';

// runEffects / refile / re-run against in-memory stand-ins; the list service and the memo parser are mocked.
const state = vi.hoisted(() => ({
	memos: [] as any[],
	tasks: [] as any[],
	users: [] as any[],
	audits: [] as any[],
	notes: [] as any[],
	created: [] as any[],
	llm: null as null | ((input?: any) => Promise<any>),
	/** The meeting parser's stand-in (PRD 14 C2), and the drafts it was asked to make. */
	meeting: null as null | ((input?: any) => Promise<any>),
	drafts: [] as any[],
	plan: null as any,
	applied: [] as any[],
	kmemos: [] as any[],
	activity: [] as any[],
	decided: [] as any[],
	followed: [] as any[],
	n: 0
}));

function setPath(doc: any, path: string, v: any) {
	const parts = path.split('.');
	let o = doc;
	for (const p of parts.slice(0, -1)) o = o[p] ??= {};
	o[parts.at(-1)!] = v;
}
function applyUpdate(doc: any, u: any) {
	for (const [k, v] of Object.entries(u.$set ?? {})) setPath(doc, k, v);
	for (const [k, v] of Object.entries(u.$inc ?? {})) {
		const parts = k.split('.');
		const cur = parts.reduce((o: any, p) => o?.[p], doc) ?? 0;
		setPath(doc, k, cur + (v as number));
	}
	for (const [k, v] of Object.entries(u.$addToSet ?? {})) {
		const list: any[] = (doc[k] ??= []);
		for (const x of (v as any)?.$each ?? [v]) if (!list.includes(x)) list.push(x);
	}
}
const lean = <T>(v: T) => ({ lean: async () => v, select: () => lean(v) });

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `id${++state.n}`,
	AuditLog: { create: async (row: any) => state.audits.push(row) },
	VoiceMemo: {
		findById: (id: string) => lean(state.memos.find((m) => m._id === id) ?? null),
		findOneAndUpdate: (q: any, u: any) => {
			const m = state.memos.find((x) => x._id === q._id && x.effects?.status === q['effects.status']);
			if (m) applyUpdate(m, u);
			return lean(m ? structuredClone(m) : null);
		},
		updateOne: async (q: any, u: any) => {
			const m = state.memos.find((x) => x._id === q._id);
			if (m) applyUpdate(m, u);
		}
	},
	KanbanMemo: { findById: (id: string) => lean(state.kmemos.find((k) => k._id === id) ?? null) },
	KanbanTask: {
		updateOne: async (q: any, u: any) => state.activity.push({ taskId: q._id, entry: u.$push?.activityLog }),
		find: (q: any) =>
			lean(
				state.tasks.filter((t) =>
					q['assignee._id']
						? t.assignee?._id === q['assignee._id'] && !q.status.$nin.includes(t.status)
						: q.sourceRef
							? t.sourceRef === q.sourceRef && t.source === q.source
							: (q._id?.$in ?? []).includes(t._id)
				)
			)
	},
	User: {
		find: () => lean(state.users),
		findOne: (q: any) => lean(state.users.find((u) => u._id === q._id) ?? null)
	}
}));
vi.mock('$lib/server/list/service', () => ({
	createListItem: vi.fn(async (input: any, actor: any) => {
		const t = { _id: `t${state.tasks.length + 1}`, ...input };
		state.tasks.push(t);
		state.created.push({ input, actor });
		return { id: t._id, title: input.title };
	}),
	// PRD 14 B: stands in for the real function (tested in list/service.test.ts).
	finishWithFollowUp: vi.fn(async (taskId: string, next: any, actor: any) => {
		if (taskId === 'refuses') throw new Error('That item is archived. Reopen it first.');
		const t = { _id: `f${state.tasks.length + 1}`, title: next.title, followsTaskId: taskId };
		state.tasks.push(t);
		state.followed.push({ taskId, next, actor });
		return { done: { id: taskId, listStatus: 'done' }, next: { id: t._id, title: next.title, trackingNumber: 'TASK-9', assignee: null } };
	})
}));
vi.mock('$lib/server/kanban/people-board', () => ({
	addProgressNote: vi.fn(async (taskId: string, text: string, actor: any) => state.notes.push({ taskId, text, actor }))
}));
// Stand-in for kanban/memo.ts (its own rules are tested in kanban/memo.test.ts): a plan is stored as a
// KanbanMemo, updates to items the speaker does not own are held as pending results on it.
vi.mock('$lib/server/kanban/memo', () => ({
	parseMemo: vi.fn(async (input: any) => {
		state.kmemos.push({ _id: 'km1', status: 'parsed', voiceMemoId: input.voice?.memoId, origin: input.voice?.origin, speaker: input.submitter, plan: state.plan, results: [] });
		return { memoId: 'km1', plan: state.plan };
	}),
	applyMemo: vi.fn(async (memoId: string, actor: any, _plan: any, opts: any) => {
		state.applied.push({ memoId, actor, opts });
		const km = state.kmemos.find((k) => k._id === memoId);
		const p = km.plan;
		km.results = [
			...p.newTasks.map((n: any, i: number) => ({ kind: 'create', taskId: `new${i + 1}`, title: n.title, ok: true, done: ['Created'], problems: [], state: 'applied' })),
			...p.updates.map((u: any) => {
				const t = state.tasks.find((x) => x._id === u.taskId);
				const held = t?.assignee && t.assignee._id !== opts?.confirmOthersFor?._id;
				return held
					? { kind: 'update', taskId: u.taskId, title: t.title, ok: true, done: [], problems: [], state: 'pending', ownerId: t.assignee._id, ownerUsername: t.assignee.username, op: u }
					: { kind: 'update', taskId: u.taskId, title: t?.title ?? u.taskId, ok: true, done: ['Status done'], problems: [], state: 'applied' };
			})
		];
		km.status = km.results.some((r: any) => r.state === 'pending') ? 'partly_applied' : 'applied';
		return { memoId, status: km.status, results: km.results, unresolved: p.unresolved ?? [] };
	}),
	decideMemoOperations: vi.fn(async (memoId: string, decisions: any[], user: any) => {
		state.decided.push({ memoId, decisions, user });
		const km = state.kmemos.find((k) => k._id === memoId);
		const results = decisions.map((d) => {
			const r = km.results[d.index];
			r.state = d.decision === 'confirm' ? 'confirmed' : 'rejected';
			r.done = d.decision === 'confirm' ? ['Status waiting'] : [];
			return { index: d.index, state: r.state, taskId: r.taskId, done: r.done };
		});
		km.status = 'applied';
		return { results, status: km.status, voiceMemoId: km.voiceMemoId, speaker: km.speaker.username };
	})
}));
vi.mock('./llm', () => ({
	hasLlmKey: () => !!state.llm,
	MAX_LLM_TRANSCRIPT_CHARS: 20000,
	MAX_PROCESSABLE_CHARS: 120000,
	splitTranscript: (t: string) => t.match(/[\s\S]{1,18000}/g) ?? [],
	extractItems: vi.fn(async (input: any) => state.llm!(input)),
	// The spike call: a stand-in that returns a bare list means "items only, no follow-ups".
	extractSpike: vi.fn(async (input: any) => {
		const out = await state.llm!(input);
		return Array.isArray(out) ? { items: out, followUps: [] } : out;
	})
}));

// PRD 14 C2: the meeting branch. The LLM call and the plan service are stand-ins; meeting-parts.ts itself is real.
vi.mock('./meeting-llm', async (orig) => ({
	...(await orig<typeof import('./meeting-llm')>()),
	parseMeetingChunk: vi.fn(async (input: any) => state.meeting!(input))
}));
vi.mock('$lib/server/plans/service', () => ({
	replaceMemoDrafts: vi.fn(async (m: any, plans: any[], actor: any) => {
		state.drafts.push({ memoId: m._id, plans, actor });
		return { planIds: plans.map((_, i) => `draft${i + 1}`), drafts: plans.length };
	})
}));

import { runEffects, refileMemo, rerunMemo, decideProposals, eodMessage, defaultOwnerId, actorFor } from './effects';

const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
const nick = { _id: 'u3', username: 'nick' };
const svc = { _id: 'system', username: 'voicenotes' };

function memo(over: any = {}) {
	const m = {
		_id: `m${state.memos.length + 1}`,
		kind: 'spike',
		matchedBy: 'title',
		speaker: jacob,
		needsPerson: false,
		title: 'JQ spike order 200 uL tips',
		restTitle: 'order 200 uL tips',
		transcript: 'We are almost out of the 200 microliter tips.',
		recordedAt: new Date('2026-12-29T18:00:00Z'),
		ownerHint: null,
		ownerHintHolding: false,
		createdTaskIds: [] as string[],
		linkedKanbanIds: [] as string[],
		tasksCreated: 0,
		effects: { status: 'pending', kind: 'spike', attempts: 0 } as any,
		staleAfterEffects: false,
		...over
	};
	state.memos.push(m);
	return m;
}

beforeEach(() =>
	Object.assign(state, {
		memos: [],
		tasks: [],
		users: [
			{ ...jacob, firstName: 'Jacob', lastName: 'Quick' },
			{ ...ale, firstName: 'Alejandro', lastName: 'Valdez' },
			{ ...nick, firstName: 'Nicholas', lastName: 'Cox' }
		],
		audits: [],
		notes: [],
		created: [],
		llm: null,
		meeting: null,
		drafts: [],
		plan: null,
		applied: [],
		kmemos: [],
		activity: [],
		decided: [],
		followed: [],
		n: 0
	})
);

describe('owner rule (R20) and actor (R19)', () => {
	it('for XX → that person; holding → holding; else the speaker; nobody → holding', () => {
		expect(defaultOwnerId({ speaker: jacob, ownerHint: ale, ownerHintHolding: true })).toBe('u2');
		expect(defaultOwnerId({ speaker: jacob, ownerHintHolding: true })).toBeNull();
		expect(defaultOwnerId({ speaker: jacob })).toBe('u1');
		expect(defaultOwnerId({ speaker: svc, needsPerson: true })).toBeNull();
		expect(defaultOwnerId({ speaker: svc, needsPerson: true, ownerHint: nick })).toBe('u3');
	});
	it('the speaker acts; a note with no person acts as the service user', () => {
		expect(actorFor({ speaker: jacob })).toEqual(jacob);
		expect(actorFor({ speaker: svc, needsPerson: true })).toEqual({ _id: 'system', username: 'voicenotes' });
	});
});

describe('spike, no LLM key', () => {
	it('makes exactly one item for the speaker and records it on the memo', async () => {
		const m = memo();
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 1 item' });
		expect(state.created).toHaveLength(1);
		expect(state.created[0].actor).toEqual(jacob);
		expect(state.created[0].input).toMatchObject({ title: 'order 200 uL tips', assigneeId: 'u1', source: 'voice:spike', sourceRef: 'm1' });
		expect(state.created[0].input.description).toContain('We are almost out of the 200 microliter tips.');
		expect(state.created[0].input.description).toContain('Voice note m1, recorded');
		expect(m).toMatchObject({ createdTaskIds: ['t1'], linkedKanbanIds: ['t1'], tasksCreated: 1 });
		expect(m.effects).toMatchObject({ status: 'ok', attempts: 1, llmUsed: false, message: 'Created 1 item' });
	});

	it('runs once: a second call claims nothing and creates nothing', async () => {
		const m = memo();
		await runEffects(m._id);
		expect(await runEffects(m._id)).toBeNull();
		expect(state.created).toHaveLength(1);
	});

	it('owner hint → that person, with the speaker as actor; holding → no assignee', async () => {
		const a = memo({ ownerHint: ale, restTitle: 'recalibrate deck 3' });
		const b = memo({ ownerHintHolding: true, restTitle: 'decide on freezer' });
		await runEffects(a._id);
		await runEffects(b._id);
		expect(state.created[0]).toMatchObject({ input: { assigneeId: 'u2' }, actor: jacob });
		expect(state.created[1].input.assigneeId).toBeNull();
	});

	it('a tagged spike nobody is named on goes to holding as the service user', async () => {
		const m = memo({ speaker: svc, needsPerson: true, title: 'Untitled', restTitle: null, matchedBy: 'tag' });
		await runEffects(m._id);
		expect(state.created[0]).toMatchObject({ input: { assigneeId: null, title: 'We are almost out of the 200 microliter tips' }, actor: svc });
	});

	it('a spike that already made items makes no more, whatever its status says', async () => {
		const m = memo({ createdTaskIds: ['t9'], tasksCreated: 1 });
		expect((await runEffects(m._id))?.status).toBe('ok');
		expect(state.created).toHaveLength(0);
	});

	it('a retry after a crash adopts the item that was already created', async () => {
		const m = memo();
		state.tasks.push({ _id: 'tx', title: 'order 200 uL tips', source: 'voice:spike', sourceRef: m._id });
		await runEffects(m._id);
		expect(state.created).toHaveLength(0);
		expect(m).toMatchObject({ createdTaskIds: ['tx'], tasksCreated: 1 });
	});

	it('a failure is recorded and can be retried', async () => {
		const { createListItem } = await import('$lib/server/list/service');
		(createListItem as any).mockRejectedValueOnce(new Error('database went away'));
		const m = memo();
		expect(await runEffects(m._id)).toEqual({ status: 'failed', message: 'database went away' });
		expect(m.effects).toMatchObject({ status: 'failed', error: 'database went away' });
		const again = await rerunMemo(m._id, jacob);
		expect(again.effect?.status).toBe('ok');
		expect(state.created).toHaveLength(1);
	});
});

describe('spike, task standard (PRD 14 A3)', () => {
	it('no key: the title is the first sentence capped at nine words and the description is the whole transcript', async () => {
		const transcript = 'Cut the aluminum shim on the cricut and try one layer on three devices. Use the 0.5 mm stock.';
		const m = memo({ restTitle: null, transcript });
		await runEffects(m._id);
		const { title, description, doneWhen } = state.created[0].input;
		expect(title).toBe('Cut the aluminum shim on the cricut and try');
		expect(description).toContain(transcript);
		// Nothing is invented: the flag asks for the done criteria later.
		expect(doneWhen).toBeUndefined();
	});

	it('with a key: the done-when sentence from the model is stored on the item, and an empty one is left out', async () => {
		state.llm = async () => [
			{ title: 'Cut aluminum shim on the Cricut', description: 'One layer first.', doneWhen: 'Three shims cut and one fitted.', owner: null, dueDate: null, tags: [] },
			{ title: 'Try one shim layer on three devices', description: null, doneWhen: null, owner: null, dueDate: null, tags: [] }
		];
		const m = memo();
		await runEffects(m._id);
		expect(state.created.map((c) => c.input.doneWhen)).toEqual(['Three shims cut and one fitted.', undefined]);
	});
});

describe('spike, with an LLM key', () => {
	it('splits into several items; unknown owners fall back to the owner rule', async () => {
		state.llm = async () => [
			{ title: 'Order 200 uL tips', description: 'Two boxes.', owner: null, dueDate: null, tags: ['supplies'] },
			{ title: 'Recalibrate deck 3', description: null, owner: 'alejandro', dueDate: '2027-01-04', tags: [] },
			{ title: 'Decide on the freezer', description: null, owner: 'holding', dueDate: null, tags: [] }
		];
		const m = memo();
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 3 items' });
		expect(state.created.map((c) => c.input.assigneeId)).toEqual(['u1', 'u2', null]);
		expect(state.created[1].input.dueDate).toBe('2027-01-04');
		expect(m.effects.llmUsed).toBe(true);
		expect(m.tasksCreated).toBe(3);
	});

	it('an LLM failure, or no items, falls back to the one item', async () => {
		state.llm = async () => {
			throw new Error('overloaded');
		};
		const a = memo();
		await runEffects(a._id);
		state.llm = async () => [];
		const b = memo({ restTitle: 'second one' });
		await runEffects(b._id);
		expect(state.created.map((c) => c.input.title)).toEqual(['order 200 uL tips', 'second one']);
		expect(a.effects).toMatchObject({ status: 'ok', llmUsed: false });
	});
});

describe('meeting (PRD 14 C2: parsed into parts; the parser itself is tested in meeting-parts.test.ts)', () => {
	const parts = (over: any = {}) => ({ plans: [], looseTasks: [], decisions: [], openQuestions: [], ...over });
	const loose = (title: string, over: any = {}) => ({ title, description: '', doneWhen: '', ownerUsername: null, ...over });
	const aPlan = { title: 'Task standard', context: '', goal: 'A goal', deliverable: '', steps: [loose('Write the task standard document')] };

	it('without a key it is stored with empty parts and says it is not parsed yet', async () => {
		const m = memo({ kind: 'meeting' });
		expect(await runEffects(m._id)).toEqual({ status: 'skipped', message: 'Not parsed yet. No LLM key is set, so the meeting was only stored.' });
		expect(m.parts).toEqual({ decisions: [], openQuestions: [], looseTasks: [], planIds: [], parsedAt: null });
		expect(state.created).toHaveLength(0);
		expect(state.drafts).toHaveLength(0);
	});

	it('with a key: plans become drafts as the speaker, loose tasks land in holding with the suggested owner first, the rest is stored on the memo', async () => {
		state.llm = async () => [];
		state.meeting = async () =>
			parts({
				plans: [aPlan],
				looseTasks: [loose('Chase the supplier', { description: 'Lead time slipped.', doneWhen: 'A date is confirmed.', ownerUsername: 'alejandro' })],
				decisions: ['A task is a short line plus a description.'],
				openQuestions: ['Is email an input?']
			});
		const m = memo({ kind: 'meeting', restTitle: 'ops weekly' });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: '1 draft plan, 1 loose task in holding, 1 decision, 1 open question' });
		expect(state.drafts).toEqual([{ memoId: m._id, plans: [aPlan], actor: jacob }]);
		expect(state.created[0].input).toMatchObject({ assigneeId: null, source: 'voice:meeting', sourceRef: m._id, project: 'ops weekly', doneWhen: 'A date is confirmed.' });
		expect(state.created[0].input.description.startsWith('Suggested owner: alejandro\n\nLead time slipped.')).toBe(true);
		expect(m.parts).toMatchObject({ decisions: ['A task is a short line plus a description.'], openQuestions: ['Is email an input?'], planIds: ['draft1'] });
		expect(m.parts.parsedAt).toBeInstanceOf(Date);
		expect(m.effects).toMatchObject({ status: 'ok', llmUsed: true });
		expect(m.tasksCreated).toBe(1);
	});

	it('a long transcript is read in chunks; a loose task repeated across chunks is proposed once', async () => {
		state.llm = async () => [];
		state.meeting = async (input) => parts({ looseTasks: [loose('Order Tips'), loose(`Item from part ${input.part.index}`)] });
		const m = memo({ kind: 'meeting', transcript: 'x'.repeat(40000) });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: '0 draft plans, 4 loose tasks in holding, 0 decisions, 0 open questions' });
		expect(state.created.map((c) => c.input.title)).toEqual(['Order Tips', 'Item from part 1', 'Item from part 2', 'Item from part 3']);
		expect(m.effects).toMatchObject({ chunksTotal: 3, chunksDone: 3 });
	});

	it('a parser failure fails the effect, keeps the note, and a retry proposes each loose task once', async () => {
		let fail = true;
		state.llm = async () => [];
		state.meeting = async () => {
			if (fail) throw new Error('overloaded');
			return parts({ looseTasks: [loose('Order Tips')] });
		};
		const m = memo({ kind: 'meeting' });
		expect(await runEffects(m._id)).toEqual({ status: 'failed', message: 'overloaded' });
		expect(m.effects).toMatchObject({ status: 'failed', error: 'overloaded' });
		expect(state.created).toHaveLength(0);
		fail = false;
		expect((await rerunMemo(m._id, jacob)).effect).toEqual({ status: 'ok', message: '0 draft plans, 1 loose task in holding, 0 decisions, 0 open questions' });
		// Queued again (the meeting page's Re-run): drafts are replaced, the loose task is not proposed twice.
		m.effects.status = 'pending';
		await runEffects(m._id);
		expect(state.created.map((c) => c.input.title)).toEqual(['Order Tips']);
		expect(state.drafts).toHaveLength(2);
	});

	it('R27: past 120 000 characters it is stored and not processed, key or no key', async () => {
		const message = 'Transcript too long to process (120001 characters). Split the recording.';
		const a = memo({ kind: 'meeting', transcript: 'x'.repeat(120001) });
		expect(await runEffects(a._id)).toEqual({ status: 'failed', message });
		state.llm = async () => [];
		state.meeting = async () => parts({ looseTasks: [loose('Never')] });
		const b = memo({ kind: 'meeting', transcript: 'x'.repeat(120001) });
		expect(await runEffects(b._id)).toEqual({ status: 'failed', message });
		expect(b.effects.error).toBe(message);
		expect(state.created).toHaveLength(0);
	});
});

describe('end of day', () => {
	const update = (taskId: string) => ({ taskId, note: null, status: 'done' as const, blockedReason: null, dueDate: null, deliverableUpdates: [], addDeliverables: [], addTags: [], assignee: null, title: null });

	it('without a key, or without a person, it is only stored', async () => {
		const a = memo({ kind: 'eod' });
		expect((await runEffects(a._id))?.status).toBe('skipped');
		state.llm = async () => [];
		const b = memo({ kind: 'eod', speaker: svc, needsPerson: true });
		expect(await runEffects(b._id)).toEqual({ status: 'skipped', message: 'Whose end of day is this?' });
		expect(state.applied).toHaveLength(0);
	});

	it('eodMessage counts what applied, what waits and for whom', () => {
		const r = (state: any, ownerUsername?: string) => ({ state, ownerUsername, problems: [] });
		expect(eodMessage([r('applied'), r('applied'), r('pending', 'alejandro')])).toBe('2 changes applied, 1 waiting for alejandro');
		expect(eodMessage([r('applied'), r('confirmed'), r('rejected')])).toBe('2 changes applied, 1 rejected');
		expect(eodMessage([])).toBe('0 changes applied');
	});

	it('with a key: own changes apply as the speaker, the rest wait on the KanbanMemo, and then the owner confirms', async () => {
		state.llm = async () => [];
		state.tasks.push({ _id: 'mine', title: 'Tip order', assignee: jacob }, { _id: 'theirs', title: 'Deck calibration', assignee: ale });
		state.plan = { speaker: 'nick', memoDate: null, summary: 's', newTasks: [{ title: 'New thing' }], updates: [update('mine'), update('theirs')], unresolved: ['Which bracket?'] };
		const m = memo({ kind: 'eod', title: 'JQ EOD' });
		const r = await runEffects(m._id);
		expect(r).toEqual({ status: 'ok', message: '2 changes applied, 1 waiting for alejandro' });
		// R29: the plan is tied to the note and to the speaker the title named.
		expect(state.kmemos[0]).toMatchObject({ voiceMemoId: m._id, origin: 'eod', speaker: jacob, status: 'partly_applied' });
		// R31: applied as the speaker, with other people's items held back.
		expect(state.applied[0]).toMatchObject({ memoId: 'km1', actor: { ...jacob, via: 'system' }, opts: { confirmOthersFor: jacob } });
		expect(m.effects).toMatchObject({ kanbanMemoId: 'km1', unresolved: ['Which bracket?'], reason: `Voice eod ${m._id}` });
		expect((m.effects as any).pending).toBeUndefined(); // pending operations live on the KanbanMemo
		expect(m).toMatchObject({ createdTaskIds: ['new1'], tasksCreated: 1 });
		// §9: each applied write is labelled with the note and the speaker; the held one is not.
		const writes = state.audits.filter((a) => a.tableName === 'kanban_tasks');
		expect(writes.map((a) => a.recordId)).toEqual(['new1', 'mine']);
		expect(writes[1]).toMatchObject({ changedBy: 'jacob', reason: `Voice eod ${m._id}: Status done`, newData: { memoId: m._id, speaker: 'jacob' } });
		expect(state.activity.map((a) => a.taskId)).toEqual(['new1', 'mine']);
		expect(state.activity[1].entry).toMatchObject({ action: 'voice.note', createdBy: 'jacob', details: { memoId: m._id, speaker: 'jacob' } });

		// R34: decided by the KanbanMemo id (the voice memo id is followed to it).
		const yes = await decideProposals(m._id, [{ index: 2, decision: 'confirm' }], { ...ale, isAdmin: false });
		expect(yes).toEqual({ results: [{ index: 2, state: 'confirmed' }], status: 'applied' });
		expect(state.decided[0]).toMatchObject({ memoId: 'km1', user: { ...ale, isAdmin: false } });
		// A10: the audit names the speaker and the person who confirmed.
		const confirmed = state.audits.at(-1);
		expect(confirmed).toMatchObject({ tableName: 'kanban_tasks', recordId: 'theirs', changedBy: 'alejandro', newData: { event: 'voice.confirmed', speaker: 'jacob', confirmedBy: 'alejandro' } });
		expect(confirmed.reason).toBe(`Voice eod ${m._id}: Status waiting (speaker jacob, confirmed by alejandro)`);
		expect(m.effects.message).toBe('3 changes applied');
		expect(m.linkedKanbanIds).toContain('theirs');

		await expect(decideProposals('nope', [], { ...ale, isAdmin: false })).rejects.toMatchObject({ status: 404 });
	});

	it('a plan is never parsed twice for one note; one that was parsed but not applied is applied', async () => {
		state.llm = async () => [];
		const { parseMemo } = await import('$lib/server/kanban/memo');
		(parseMemo as any).mockClear();
		state.kmemos.push({ _id: 'km0', status: 'applied', results: [{ state: 'applied', problems: [] }] });
		const m = memo({ kind: 'eod', effects: { status: 'pending', kind: 'eod', attempts: 1, kanbanMemoId: 'km0' } });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: '1 change applied' });
		expect(state.applied).toHaveLength(0);

		// Crash between parse and apply: the stored plan is applied on the retry, not parsed again.
		state.kmemos.push({ _id: 'km9', status: 'parsed', speaker: jacob, plan: { newTasks: [{ title: 'New thing' }], updates: [], unresolved: [] }, results: [] });
		const b = memo({ kind: 'eod', effects: { status: 'pending', kind: 'eod', attempts: 1, kanbanMemoId: 'km9' } });
		expect(await runEffects(b._id)).toEqual({ status: 'ok', message: '1 change applied' });
		expect(state.applied).toHaveLength(1);
		expect(parseMemo).not.toHaveBeenCalled();
	});

	it('a parser failure (no key on the server, refusal, timeout) fails the effect and can be retried', async () => {
		state.llm = async () => [];
		const { parseMemo } = await import('$lib/server/kanban/memo');
		(parseMemo as any).mockRejectedValueOnce(new Error('The parser declined this memo. Reword it and send it again.'));
		const m = memo({ kind: 'eod' });
		expect(await runEffects(m._id)).toEqual({ status: 'failed', message: 'The parser declined this memo. Reword it and send it again.' });
		expect(m.effects).toMatchObject({ status: 'failed', attempts: 1 });
		state.plan = { newTasks: [], updates: [], unresolved: [] };
		expect((await rerunMemo(m._id, jacob)).effect).toEqual({ status: 'ok', message: '0 changes applied' });
	});
});

describe('unsorted and experiment', () => {
	it('have no effect', async () => {
		const m = memo({ kind: 'unsorted' });
		expect(await runEffects(m._id)).toEqual({ status: 'skipped', message: 'Stored' });
	});
});

describe('re-file (R37)', () => {
	it('an unsorted note re-filed as a spike for Nicholas makes one item on his list', async () => {
		const m = memo({ kind: 'unsorted', matchedBy: 'none', speaker: svc, needsPerson: true, title: 'Spike in temperature readings', restTitle: null, effects: { status: 'skipped', kind: 'unsorted', attempts: 0 } });
		const r = await refileMemo(m._id, { kind: 'spike', speakerId: 'u3' }, jacob);
		expect(r.effect).toEqual({ status: 'ok', message: 'Created 1 item' });
		expect(m).toMatchObject({ kind: 'spike', matchedBy: 'refiled', speaker: nick, needsPerson: false });
		expect(state.created[0]).toMatchObject({ input: { assigneeId: 'u3', title: 'Spike in temperature readings' }, actor: nick });
		expect(state.audits[0]).toMatchObject({ tableName: 'voice_memos', changedBy: 'jacob', newData: { kind: 'spike', matchedBy: 'refiled', speaker: 'nick' } });
	});

	it('after effects ran, only the kind and speaker change', async () => {
		const m = memo();
		await runEffects(m._id);
		await refileMemo(m._id, { kind: 'meeting', speakerId: 'u2' }, jacob);
		expect(m).toMatchObject({ kind: 'meeting', speaker: ale });
		expect(m.effects.status).toBe('ok');
		expect(state.created).toHaveLength(1);
	});

	it('re-filing to unsorted ignores the note; bad input is refused', async () => {
		const m = memo({ kind: 'meeting', effects: { status: 'failed', kind: 'meeting', attempts: 3 } });
		await refileMemo(m._id, { kind: 'unsorted' }, jacob);
		expect(m.effects.status).toBe('skipped');
		await expect(refileMemo(m._id, { kind: 'experiment' }, jacob)).rejects.toMatchObject({ message: 'Unknown kind', status: 400 });
		await expect(refileMemo(m._id, { kind: 'spike', speakerId: 'nobody' }, jacob)).rejects.toMatchObject({ status: 400 });
		await expect(refileMemo('missing', { kind: 'spike' }, jacob)).rejects.toMatchObject({ status: 404 });
	});
});

describe('re-run (R24)', () => {
	it('an edited spike gets a note on each item and creates nothing', async () => {
		const m = memo();
		await runEffects(m._id);
		Object.assign(m, { staleAfterEffects: true, transcript: 'Make it three boxes. Not two.' });
		const r = await rerunMemo(m._id, ale);
		expect(r.effect).toEqual({ status: 'ok', message: 'Noted on 1 item' });
		expect(state.notes).toEqual([{ taskId: 't1', text: 'Voice note edited: Make it three boxes.', actor: { ...ale, via: 'ui' } }]);
		expect(state.created).toHaveLength(1);
		expect(m.staleAfterEffects).toBe(false);
	});

	it('refuses while the effect is running', async () => {
		const m = memo({ effects: { status: 'running', kind: 'spike', attempts: 1, startedAt: new Date() } });
		await expect(rerunMemo(m._id, jacob)).rejects.toMatchObject({ message: 'Already running', status: 409 });
	});
});

describe('follow-ups from speech (hub PRD 14 B)', () => {
	const draft = (title: string) => ({ title, description: null, doneWhen: null, owner: null, dueDate: null, tags: [] });

	it('spike: "finished X, next is Y" goes through the follow-up service as the speaker, and is the only item made', async () => {
		state.tasks.push(
			{ _id: 'shim', trackingNumber: 'TASK-301', title: 'Cut aluminum shim on the Cricut', status: 'wip', assignee: jacob },
			{ _id: 'closed', trackingNumber: 'TASK-200', title: 'Old thing', status: 'done', assignee: jacob },
			{ _id: 'theirs', trackingNumber: 'TASK-302', title: 'Deck calibration', status: 'ready', assignee: ale }
		);
		let seen: any = null;
		state.llm = async (input) => {
			seen = input;
			return { items: [], followUps: [{ taskId: 'shim', title: 'Try one shim layer on three devices', description: 'One layer first.' }] };
		};
		const m = memo({ transcript: 'Finished cutting the shim, next is trying one layer on three devices.' });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 1 item' });

		// The model is shown the speaker's open items only.
		expect(seen.openTasks).toEqual([{ taskId: 'shim', number: 'TASK-301', title: 'Cut aluminum shim on the Cricut' }]);
		expect(state.followed).toHaveLength(1);
		expect(state.followed[0]).toMatchObject({ taskId: 'shim', actor: jacob, next: { title: 'Try one shim layer on three devices' } });
		expect(state.followed[0].next.description).toMatch(/^One layer first\.\n\nVoice note m1, recorded /);
		// No whole-transcript fallback item beside it.
		expect(state.created).toHaveLength(0);
		const newId = state.tasks.find((t) => t.followsTaskId === 'shim')._id;
		expect(m).toMatchObject({ createdTaskIds: [newId], tasksCreated: 1 });
		expect(m.linkedKanbanIds).toEqual(expect.arrayContaining([newId, 'shim']));
		expect(m.effects).toMatchObject({ status: 'ok', llmUsed: true });
		// Both items carry the note in their record.
		expect(state.audits.filter((a) => a.tableName === 'kanban_tasks').map((a) => a.recordId)).toEqual(['shim', newId]);

		// R24 still holds: a second run makes nothing more.
		m.effects.status = 'pending';
		await runEffects(m._id);
		expect(state.followed).toHaveLength(1);
	});

	it('spike: follow-ups and plain items in one note are all made and counted', async () => {
		state.tasks.push({ _id: 'shim', title: 'Cut aluminum shim on the Cricut', status: 'ready', assignee: jacob });
		state.llm = async () => ({ items: [draft('Order 200 uL tips')], followUps: [{ taskId: 'shim', title: 'Try one shim layer on three devices', description: null }] });
		const m = memo();
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 2 items' });
		expect(state.created.map((c) => c.input.title)).toEqual(['Order 200 uL tips']);
		expect(state.followed.map((f) => f.next.title)).toEqual(['Try one shim layer on three devices']);
		expect(m.tasksCreated).toBe(2);
		expect(m.createdTaskIds).toHaveLength(2);
	});

	it('spike: a follow-up the service refuses is kept as a plain item for the speaker', async () => {
		state.llm = async () => ({ items: [], followUps: [{ taskId: 'refuses', title: 'Try one shim layer on three devices', description: null }] });
		const m = memo();
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 1 item' });
		expect(state.followed).toHaveLength(0);
		expect(state.created).toHaveLength(1);
		expect(state.created[0].input).toMatchObject({ title: 'Try one shim layer on three devices', assigneeId: 'u1', source: 'voice:spike' });
	});

	it('spike, no key: the one-item path runs and no follow-up is attempted', async () => {
		state.tasks.push({ _id: 'shim', title: 'Cut aluminum shim on the Cricut', status: 'ready', assignee: jacob });
		const m = memo({ transcript: 'Finished cutting the shim, next is trying one layer on three devices.' });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: 'Created 1 item' });
		expect(state.followed).toHaveLength(0);
		expect(state.created).toHaveLength(1);
	});

	it('spike nobody is named on: no open tasks are offered, so nothing can be followed', async () => {
		let seen: any = null;
		state.llm = async (input) => ((seen = input), [draft('Order 200 uL tips')]);
		const m = memo({ speaker: svc, needsPerson: true });
		await runEffects(m._id);
		expect(seen.openTasks).toEqual([]);
	});

	it('end of day: the item a follow-up made is recorded on the note next to created tasks', async () => {
		const { applyMemo } = await import('$lib/server/kanban/memo');
		(applyMemo as any).mockImplementationOnce(async (memoId: string) => ({
			memoId,
			status: 'applied',
			unresolved: [],
			results: [
				{ kind: 'create', taskId: 'new1', title: 'New thing', ok: true, done: ['Created'], problems: [], state: 'applied' },
				{ kind: 'update', taskId: 'mine', title: 'Tip order', ok: true, done: ['Status done', "Next: TASK-9 'Check the tip delivery'"], problems: [], state: 'applied', newTaskId: 'next1' },
				{ kind: 'update', taskId: 'other', title: 'Plain update', ok: true, done: ['Note added'], problems: [], state: 'applied' }
			]
		}));
		state.llm = async () => [];
		state.plan = { speaker: 'jacob', memoDate: null, summary: 's', newTasks: [], updates: [], unresolved: [] };
		const m = memo({ kind: 'eod', title: 'JQ EOD' });
		expect(await runEffects(m._id)).toEqual({ status: 'ok', message: '3 changes applied' });
		expect(m.createdTaskIds).toEqual(['new1', 'next1']);
		expect(m.tasksCreated).toBe(2);
		expect(m.linkedKanbanIds).toEqual(expect.arrayContaining(['new1', 'next1', 'mine', 'other']));
	});
});
