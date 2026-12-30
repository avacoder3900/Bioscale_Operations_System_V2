import { beforeEach, describe, expect, it, vi } from 'vitest';

// Draft plans against in-memory stand-ins; the list service is mocked (its own rules are tested beside it).
const state = vi.hoisted(() => ({
	plans: [] as any[],
	memos: [] as any[],
	tasks: [] as any[],
	users: [] as any[],
	settings: null as any,
	audits: [] as any[],
	created: [] as any[],
	statusCalls: [] as any[],
	titleCalls: [] as any[],
	failCreateAt: -1,
	n: 0
}));

function setPath(doc: any, path: string, v: any) {
	const parts = path.split('.');
	let o = doc;
	for (const p of parts.slice(0, -1)) o = o[p] ??= {};
	o[parts.at(-1)!] = v;
}
function apply(doc: any, u: any) {
	for (const [k, v] of Object.entries(u.$set ?? {})) setPath(doc, k, structuredClone(v));
	for (const k of Object.keys(u.$unset ?? {})) delete doc[k];
	for (const [k, v] of Object.entries(u.$addToSet ?? {})) {
		const parts = k.split('.');
		const holder = parts.slice(0, -1).reduce((o: any, p) => (o[p] ??= {}), doc);
		const list: any[] = (holder[parts.at(-1)!] ??= []);
		if (!list.includes(v)) list.push(v);
	}
	for (const [k, v] of Object.entries(u.$pull ?? {})) {
		const parts = k.split('.');
		const holder = parts.slice(0, -1).reduce((o: any, p) => o?.[p], doc);
		if (holder?.[parts.at(-1)!]) holder[parts.at(-1)!] = holder[parts.at(-1)!].filter((x: any) => x !== v);
	}
}
const q = <T>(v: T) => {
	const chain: any = { lean: async () => (v === null || v === undefined ? v : structuredClone(v)), select: () => chain, sort: () => chain };
	return chain;
};
const matches = (p: any, f: any) => (f._id === undefined || p._id === f._id) && (f.status === undefined || p.status === f.status) && (f.sourceMemoId === undefined || p.sourceMemoId === f.sourceMemoId);

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => `id${++state.n}`,
	AuditLog: { create: async (row: any) => state.audits.push(row) },
	HubSetting: { findById: () => q(state.settings) },
	User: {
		find: () => q(state.users),
		findById: (id: string) => q(state.users.find((u) => u._id === id) ?? null)
	},
	VoiceMemo: {
		findById: (id: string) => q(state.memos.find((m) => m._id === id) ?? null),
		updateOne: async (f: any, u: any) => {
			const m = state.memos.find((x) => x._id === f._id);
			if (m) apply(m, u);
		}
	},
	KanbanTask: { findById: (id: string) => q(state.tasks.find((t) => t._id === id) ?? null) },
	PlanningDocument: {
		create: async (doc: any) => {
			state.plans.push({ createdAt: new Date('2026-12-29T18:00:00Z'), ...structuredClone(doc) });
		},
		findById: (id: string) => q(state.plans.find((p) => p._id === id) ?? null),
		find: (f: any) => q(state.plans.filter((p) => matches(p, f))),
		updateOne: async (f: any, u: any) => {
			const p = state.plans.find((x) => matches(x, f));
			if (p) apply(p, u);
			return { matchedCount: p ? 1 : 0 };
		},
		findOneAndUpdate: (f: any, u: any) => {
			const p = state.plans.find((x) => matches(x, f) && !x.finalizingAt);
			if (p) apply(p, u);
			return q(p ?? null);
		},
		deleteOne: async (f: any) => {
			const i = state.plans.findIndex((x) => matches(x, f));
			if (i >= 0) state.plans.splice(i, 1);
			return { deletedCount: i >= 0 ? 1 : 0 };
		}
	}
}));
vi.mock('$lib/server/list/service', () => ({
	createListItem: vi.fn(async (input: any, actor: any) => {
		if (state.created.length === state.failCreateAt) {
			state.failCreateAt = -1;
			throw new Error('database went away');
		}
		const assignee = input.assigneeId ? state.users.find((u) => u._id === input.assigneeId) : null;
		const t = { _id: `t${state.tasks.length + 1}`, ...input, listStatus: assignee ? 'on_list' : 'holding', assignee };
		state.tasks.push(t);
		state.created.push({ input, actor });
		return { id: t._id, title: input.title };
	}),
	setItemStatus: vi.fn(async (id: string, to: string, actor: any, opts: any) => {
		state.statusCalls.push({ id, to, actor, opts });
		const t = state.tasks.find((x) => x._id === id);
		if (t) t.listStatus = to;
	}),
	updateItem: vi.fn(async (id: string, patch: any) => {
		state.titleCalls.push({ id, patch });
		const t = state.tasks.find((x) => x._id === id);
		if (t) Object.assign(t, patch);
	})
}));

// Hub PRD 19 R15 `review_ready`: the notification is counted here, not sent.
const pushed = vi.hoisted(() => ({ items: [] as any[] }));
vi.mock('$lib/server/push/notify', () => ({ notifyReviewReady: async (item: any) => void pushed.items.push(item) }));

import { createDraftPlan, discardPlan, finalizePlan, getPlan, replaceMemoDrafts, resolveReviewer, updateDraftPlan, PlanError, PLAN_REVIEW_SOURCE } from './service';

const jacob = { _id: 'u1', username: 'jacob' };
const ale = { _id: 'u2', username: 'alejandro' };
const andres = { _id: 'u3', username: 'andres' };
const steps = [
	{ title: 'Measure 3 structure bottoms at the rail seat', description: 'Baseline.', doneWhen: 'Three heights are written down.', ownerUsername: 'andres' },
	{ title: 'Cut aluminum shim on the Cricut', description: '', doneWhen: '', ownerUsername: null }
];
const draftInput = (over: any = {}) => ({ title: 'Shim trial', context: 'The rail seat is low.', goal: 'Know whether one layer fixes it', deliverable: 'A table of 3 devices', steps, ...over });
const reviewItems = () => state.tasks.filter((t) => t.source === PLAN_REVIEW_SOURCE);

beforeEach(() =>
	Object.assign(state, {
		plans: [],
		memos: [{ _id: 'm1', title: 'Task system and onboarding', recordedAt: new Date('2026-12-29T18:00:00Z'), speaker: andres, parts: { planIds: [] } }],
		tasks: [],
		users: [jacob, ale, andres, { _id: 'svc', username: 'voicenotes' }],
		settings: null,
		audits: [],
		created: [],
		statusCalls: [],
		titleCalls: [],
		failCreateAt: -1,
		n: 0
	})
);

describe('resolveReviewer (C4)', () => {
	it('is Jacob by default, the configured person when hub_settings.planReviewer names one', async () => {
		expect(await resolveReviewer('u3')).toEqual(jacob);
		state.settings = { _id: 'hub', planReviewer: 'alejandro' };
		expect(await resolveReviewer('u3')).toEqual(ale);
	});
	it("the speaker's manager, when the user record names one", async () => {
		state.users[2] = { ...andres, manager: { username: 'alejandro' } };
		expect(await resolveReviewer('u3')).toMatchObject(ale);
	});
});

describe('createDraftPlan', () => {
	it('stores a draft with rendered content and puts "Review plan: …" on the reviewer\'s list', async () => {
		const plan = await createDraftPlan(draftInput(), andres);
		expect(plan).toMatchObject({ status: 'draft', title: 'Shim trial', authoredBy: 'andres', filedVia: 'ui', reviewer: jacob, sourceMemoId: null });
		expect(plan.content).toContain('## Goal\n\nKnow whether one layer fixes it');
		expect(plan.steps.map((s) => s.ownerUsername)).toEqual(['andres', null]);
		const [review] = reviewItems();
		expect(review).toMatchObject({ title: 'Review plan: Shim trial', assigneeId: 'u1', sourceRef: `plan-review:${plan.id}` });
		expect(review.description).toContain(`/list/plans/${plan.id}`);
		expect(plan.reviewTaskId).toBe(review._id);
		expect(state.audits.at(-1)).toMatchObject({ tableName: 'planning_documents', action: 'INSERT', changedBy: 'andres' });
	});

	it('a draft from a meeting is linked both ways and names the meeting', async () => {
		const plan = await createDraftPlan(draftInput(), andres, { sourceMemoId: 'm1', filedVia: 'voice' });
		expect(plan).toMatchObject({ sourceMemoId: 'm1', filedVia: 'voice' });
		expect(plan.content).toContain('From the meeting: Task system and onboarding (2026-12-29)');
		expect(state.memos[0].parts.planIds).toEqual([plan.id]);
	});

	it('needs a title; an unknown owner goes to Holding', async () => {
		await expect(createDraftPlan({ title: '  ' }, andres)).rejects.toBeInstanceOf(PlanError);
		const plan = await createDraftPlan(draftInput({ steps: [{ ...steps[0], ownerUsername: 'mallory' }] }), andres);
		expect(plan.steps[0].ownerUsername).toBeNull();
	});

	it('tells the reviewer’s phone once, when the review item is made, and not when there is no reviewer', async () => {
		pushed.items.length = 0;
		const plan = await createDraftPlan(draftInput(), andres);
		expect(pushed.items).toHaveLength(1);
		expect(pushed.items[0]).toMatchObject({ id: plan.reviewTaskId, title: 'Review plan: Shim trial' });
		await updateDraftPlan(plan.id, { title: 'Shim trial two' }, andres);
		expect(pushed.items).toHaveLength(1);
		pushed.items.length = 0;
		state.users = [andres];
		await createDraftPlan(draftInput(), andres);
		expect(pushed.items).toEqual([]);
	});

	it('with nobody to review, the draft is still made', async () => {
		state.users = [andres];
		const plan = await createDraftPlan(draftInput(), andres);
		expect(plan.reviewer).toBeNull();
		expect(reviewItems()).toHaveLength(0);
	});
});

describe('updateDraftPlan', () => {
	it('changes only the fields sent, re-renders the content, and renames the review item with the plan', async () => {
		const plan = await createDraftPlan(draftInput(), andres);
		const next = await updateDraftPlan(plan.id, { title: 'Shim trial on three devices', steps: [steps[1], steps[0]] }, jacob);
		expect(next.title).toBe('Shim trial on three devices');
		expect(next.goal).toBe('Know whether one layer fixes it');
		expect(next.steps.map((s) => s.title)).toEqual([steps[1].title, steps[0].title]);
		expect(next.content.startsWith('# Shim trial on three devices')).toBe(true);
		expect(state.titleCalls).toEqual([{ id: plan.reviewTaskId, patch: { title: 'Review plan: Shim trial on three devices' } }]);
	});

	it('lists what is missing as gaps', async () => {
		const plan = await createDraftPlan(draftInput({ goal: '' }), andres);
		expect(plan.gaps.map((g) => g.field)).toEqual(['goal', 'description', 'done_when', 'owner']);
	});

	it('refuses a final plan and a plan that is not there', async () => {
		state.plans.push({ _id: 'filed', title: 'Roadmap v4', content: '# verbatim', status: 'active' });
		await expect(updateDraftPlan('filed', { title: 'x' }, jacob)).rejects.toMatchObject({ status: 409 });
		expect(state.plans.find((p) => p._id === 'filed').content).toBe('# verbatim');
		await expect(updateDraftPlan('nope', { title: 'x' }, jacob)).rejects.toMatchObject({ status: 404 });
	});
});

describe('finalizePlan', () => {
	it('freezes the content, makes one item per step with sourceRef plan:<id>, applies owners, and closes the review item', async () => {
		const plan = await createDraftPlan(draftInput(), andres, { sourceMemoId: 'm1', filedVia: 'voice' });
		const out = await finalizePlan(plan.id, jacob);
		expect(out.plan).toMatchObject({ status: 'active', finalizedBy: 'jacob', gaps: [] });
		expect(out.plan.finalizedAt).toBeTruthy();
		const made = state.created.filter((c) => c.input.source === 'plan');
		expect(made.map((c) => c.input)).toMatchObject([
			{ title: steps[0].title, description: 'Baseline.', doneWhen: 'Three heights are written down.', assigneeId: 'u3', sourceRef: `plan:${plan.id}`, project: 'Shim trial' },
			{ title: steps[1].title, assigneeId: null, sourceRef: `plan:${plan.id}` }
		]);
		expect(made.every((c) => c.actor === jacob)).toBe(true);
		expect(out.taskIds).toEqual(out.plan.steps.map((s) => s.taskId));
		expect(state.statusCalls).toEqual([{ id: plan.reviewTaskId, to: 'done', actor: jacob, opts: { reason: 'Plan finalized' } }]);
		expect(state.plans[0].finalizingAt).toBeUndefined();
		// Immutable from here on.
		await expect(updateDraftPlan(plan.id, { title: 'x' }, jacob)).rejects.toMatchObject({ status: 409 });
		await expect(finalizePlan(plan.id, jacob)).rejects.toMatchObject({ status: 409 });
		await expect(discardPlan(plan.id, jacob)).rejects.toMatchObject({ status: 409 });
	});

	it('needs a title-bearing step; gaps alone do not block', async () => {
		const empty = await createDraftPlan({ title: 'No steps yet' }, andres);
		await expect(finalizePlan(empty.id, jacob)).rejects.toThrow('Add at least one step.');
		expect(state.plans.find((p) => p._id === empty.id).status).toBe('draft');
		const gappy = await createDraftPlan({ title: 'Gappy', steps: [{ title: 'Cut aluminum shim on the Cricut' }] }, andres);
		expect((await finalizePlan(gappy.id, jacob)).taskIds).toHaveLength(1);
	});

	it('a try that stops part-way leaves a draft; the next try creates only the steps that are missing', async () => {
		const plan = await createDraftPlan(draftInput(), andres);
		state.failCreateAt = state.created.length + 1; // the second step
		await expect(finalizePlan(plan.id, jacob)).rejects.toThrow('database went away');
		expect(state.plans[0]).toMatchObject({ status: 'draft' });
		expect(state.plans[0].finalizingAt).toBeUndefined();
		expect(state.created.filter((c) => c.input.source === 'plan')).toHaveLength(1);
		// A step that already became an item cannot be thrown away with the draft.
		await expect(discardPlan(plan.id, jacob)).rejects.toMatchObject({ status: 409 });
		const out = await finalizePlan(plan.id, jacob);
		expect(state.created.filter((c) => c.input.source === 'plan').map((c) => c.input.title)).toEqual([steps[0].title, steps[1].title]);
		expect(out.taskIds).toHaveLength(2);
	});

	it('two clicks: the second is refused while the first is creating items', async () => {
		const plan = await createDraftPlan(draftInput(), andres);
		state.plans[0].finalizingAt = new Date();
		await expect(finalizePlan(plan.id, jacob)).rejects.toMatchObject({ status: 409, message: 'This plan is being finalized already.' });
	});
});

describe('discardPlan', () => {
	it('removes the draft, keeps what it said in the audit log, unlinks the meeting and closes the review item', async () => {
		const plan = await createDraftPlan(draftInput(), andres, { sourceMemoId: 'm1', filedVia: 'voice' });
		expect(await discardPlan(plan.id, jacob)).toEqual({ discarded: plan.id });
		expect(state.plans).toHaveLength(0);
		expect(state.memos[0].parts.planIds).toEqual([]);
		expect(state.statusCalls).toEqual([{ id: plan.reviewTaskId, to: 'done', actor: jacob, opts: { reason: 'Plan discarded' } }]);
		expect(state.audits.at(-1)).toMatchObject({ action: 'DELETE', oldData: { title: 'Shim trial', goal: 'Know whether one layer fixes it' } });
		await expect(getPlan(plan.id)).rejects.toMatchObject({ status: 404 });
	});

	it('a review item a person already closed is left alone', async () => {
		const plan = await createDraftPlan(draftInput(), andres);
		state.tasks.find((t) => t._id === plan.reviewTaskId).listStatus = 'dropped';
		await discardPlan(plan.id, jacob);
		expect(state.statusCalls).toEqual([]);
	});
});

describe('replaceMemoDrafts (re-run of a meeting)', () => {
	const memo = { _id: 'm1', speaker: andres };

	it('replaces drafts that are still drafts and never touches a finalized plan', async () => {
		const first = await replaceMemoDrafts(memo, [draftInput(), draftInput({ title: 'Onboarding goals' })], andres);
		expect(first.drafts).toBe(2);
		const [shim, onboarding] = first.planIds;
		await finalizePlan(shim, jacob);
		const frozen = structuredClone(state.plans.find((p) => p._id === shim));

		const second = await replaceMemoDrafts(memo, [draftInput({ goal: 'A different goal' }), draftInput({ title: 'Onboarding goals v2' }), draftInput({ title: 'Label the finished-goods area' })], andres);
		// The finalized plan is exactly as it was, and its title is not proposed again.
		expect(state.plans.find((p) => p._id === shim)).toEqual(frozen);
		expect(second.drafts).toBe(2);
		expect(second.planIds[0]).toBe(shim);
		expect(state.plans.find((p) => p._id === onboarding)).toBeUndefined();
		expect(state.plans.filter((p) => p.status === 'draft').map((p) => p.title)).toEqual(['Onboarding goals v2', 'Label the finished-goods area']);
		expect(state.memos[0].parts.planIds).toEqual(second.planIds);
		// The replaced draft's review item is dropped, not done: nobody reviewed it.
		expect(state.statusCalls.filter((c) => c.to === 'dropped')).toHaveLength(1);
		expect(reviewItems().filter((t) => t.listStatus === 'on_list')).toHaveLength(2);
	});

	it('a draft a person started by hand for the meeting stays', async () => {
		const hand = await createDraftPlan(draftInput({ title: 'Hand-made' }), jacob, { sourceMemoId: 'm1', filedVia: 'ui' });
		const out = await replaceMemoDrafts(memo, [draftInput()], andres);
		expect(out.planIds).toEqual([hand.id, expect.any(String)]);
		expect(state.plans.map((p) => p.title)).toEqual(['Hand-made', 'Shim trial']);
	});

	it('no plans in the meeting clears the old drafts', async () => {
		await replaceMemoDrafts(memo, [draftInput()], andres);
		expect(await replaceMemoDrafts(memo, [], andres)).toEqual({ planIds: [], drafts: 0 });
		expect(state.plans).toHaveLength(0);
	});
});
