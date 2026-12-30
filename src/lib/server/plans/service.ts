/**
 * Draft plans (hub PRD 14 §4, Package C): create, edit, finalize, discard, and
 * the "Review plan: …" item that sits on the reviewer's list while a draft
 * waits (C4).
 *
 *   draft     editable; `content` is re-rendered from the fields on every save.
 *   active    Finalize: content frozen, one list item per step with
 *             sourceRef 'plan:<id>' (owner applied, else Holding). Immutable
 *             from then on, exactly like a plan filed with kanban_file_plan.
 *   discarded the draft is deleted; the audit log keeps what it said.
 *
 * Every list write goes through the list service. Nothing here calls an LLM.
 */
import { notifyReviewReady } from '$lib/server/push/notify';
import { connectDB, PlanningDocument, KanbanTask, VoiceMemo, HubSetting, User, AuditLog, generateId } from '$lib/server/db';
import { createListItem, setItemStatus, updateItem, type Actor } from '$lib/server/list/service';
import { TITLE_MAX } from '$lib/server/list/logic';
import { deriveListStatus } from '$lib/shared/list-status';
import { cleanPlanFields, finalizeProblems, pickReviewer, planGaps, renderPlanMarkdown, sameTitle, type PlanFields, type PlanStep } from './logic';

export class PlanError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = 'PlanError';
		this.status = status;
	}
}

/** The review item's markers. `system:` keeps the task standard off it; the ref is not 'plan:<id>', so it is never counted as one of the plan's own items. */
export const PLAN_REVIEW_SOURCE = 'system:plan-review';
export const planReviewRef = (planId: string) => `plan-review:${planId}`;
export const planRef = (planId: string) => `plan:${planId}`;
const FINALIZE_LOCK_MS = 2 * 60_000;
const SERVICE_USERNAME = 'voicenotes';

type Person = { _id: string; username: string };

async function people(): Promise<Person[]> {
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('_id username').lean();
	return users.filter((u) => u.username !== SERVICE_USERNAME).map((u) => ({ _id: String(u._id), username: String(u.username) }));
}

/**
 * Who reviews a new draft. hub_settings.planReviewer (a username) when set;
 * else the speaker's manager when the user record names one; else Jacob.
 * The setting is read straight off the document: it has no screen yet.
 * TODO(PRD 14 C4): put planReviewer on the hub settings page once it has one.
 */
export async function resolveReviewer(speakerId?: string | null, team?: Person[]): Promise<Person | null> {
	const list = team ?? (await people());
	const settings: any = await HubSetting.findById('hub').lean();
	let managerUsername: string | null = null;
	if (speakerId) {
		// No manager field exists on users today; read one if it is ever added.
		const u: any = await User.findById(String(speakerId)).lean();
		const m = u?.manager?.username ?? u?.managerUsername ?? null;
		managerUsername = typeof m === 'string' ? m : null;
	}
	return pickReviewer(list, { configured: typeof settings?.planReviewer === 'string' ? settings.planReviewer : null, managerUsername });
}

const fieldsOf = (doc: any): PlanFields => ({
	title: doc.title ?? '',
	context: doc.context ?? '',
	goal: doc.goal ?? '',
	deliverable: doc.deliverable ?? '',
	steps: (doc.steps ?? []).map((s: any) => ({
		title: s.title ?? '',
		description: s.description ?? '',
		doneWhen: s.doneWhen ?? '',
		ownerUsername: s.ownerUsername ?? null,
		...(s.taskId ? { taskId: String(s.taskId) } : {})
	}))
});

async function meetingLabel(memoId?: string | null): Promise<string | null> {
	if (!memoId) return null;
	const m: any = await VoiceMemo.findById(memoId).select('title restTitle recordedAt').lean();
	if (!m) return null;
	const day = new Date(m.recordedAt).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
	return `${m.restTitle || m.title || 'Meeting'} (${day})`;
}

async function audit(planId: string, action: 'INSERT' | 'UPDATE' | 'DELETE', actor: Actor, data: { oldData?: unknown; newData?: unknown; reason?: string }) {
	await AuditLog.create({ _id: generateId(), tableName: 'planning_documents', recordId: planId, action, ...data, changedBy: actor.username, changedAt: new Date() });
}

/** Close the review item if it is still open. Never throws: a plan action must not fail on its reminder. */
async function closeReviewItem(plan: any, actor: Actor, to: 'done' | 'dropped', reason: string) {
	if (!plan?.reviewTaskId) return;
	try {
		const t: any = await KanbanTask.findById(plan.reviewTaskId).select('status listStatus assignee archived').lean();
		if (!t || t.archived) return;
		const now = deriveListStatus(t);
		if (now === 'done' || now === 'dropped') return;
		await setItemStatus(String(plan.reviewTaskId), to, actor, { reason });
	} catch (e) {
		console.error('[plans] could not close the review item', { planId: plan._id, error: (e as Error)?.message });
	}
}

/** C4: put "Review plan: <title>" on the reviewer's list. Soft: a draft with no reviewer is still a draft. */
async function openReviewItem(plan: any, reviewer: Person | null, actor: Actor, meeting: string | null): Promise<string | null> {
	if (!reviewer) return null;
	try {
		const item = await createListItem(
			{
				title: `Review plan: ${plan.title || 'Untitled plan'}`.slice(0, TITLE_MAX),
				description:
					`A draft plan is waiting for you${meeting ? `, from the meeting ${meeting}` : ''}. ` +
					`Read it, fix what is unclear, then Finalize or Discard it. This item closes on its own when you do.\n\n/list/plans/${plan._id}`,
				assigneeId: reviewer._id,
				source: PLAN_REVIEW_SOURCE,
				sourceRef: planReviewRef(String(plan._id)),
				workMode: 'hands_on',
				tags: ['plan-review']
			},
			actor
		);
		// PRD 19 R15 `review_ready`: tell the reviewer's phone. Never throws; not awaited past a failure.
		await notifyReviewReady(item);
		return item.id;
	} catch (e) {
		console.error('[plans] could not create the review item', { planId: plan._id, error: (e as Error)?.message });
		return null;
	}
}

/**
 * Create a draft plan and its review item. `sourceMemoId` links it to the
 * meeting it came from and records it on the memo (parts.planIds).
 */
export async function createDraftPlan(
	input: unknown,
	actor: Actor,
	opts: { sourceMemoId?: string | null; filedVia?: 'ui' | 'voice'; speakerId?: string | null; team?: Person[] } = {}
) {
	await connectDB();
	const team = opts.team ?? (await people());
	const f = cleanPlanFields(input, team.map((p) => p.username));
	if (!f.title) throw new PlanError('Give the plan a title.');
	const meeting = await meetingLabel(opts.sourceMemoId);
	const reviewer = await resolveReviewer(opts.speakerId ?? (actor._id === 'system' ? null : actor._id), team);
	const _id = generateId();
	await PlanningDocument.create({
		_id,
		title: f.title,
		content: renderPlanMarkdown({ ...f, meeting }),
		context: f.context || undefined,
		goal: f.goal || undefined,
		deliverable: f.deliverable || undefined,
		steps: f.steps,
		status: 'draft',
		authoredBy: actor.username,
		filedVia: opts.filedVia ?? 'ui',
		sourceMemoId: opts.sourceMemoId || undefined,
		reviewer: reviewer ?? undefined
	});
	const reviewTaskId = await openReviewItem({ _id, title: f.title }, reviewer, actor, meeting);
	if (reviewTaskId) await PlanningDocument.updateOne({ _id }, { $set: { reviewTaskId } });
	if (opts.sourceMemoId) await VoiceMemo.updateOne({ _id: opts.sourceMemoId }, { $addToSet: { 'parts.planIds': _id } });
	await audit(_id, 'INSERT', actor, {
		newData: { title: f.title, status: 'draft', steps: f.steps.length, sourceMemoId: opts.sourceMemoId ?? null, reviewer: reviewer?.username ?? null, reviewTaskId },
		reason: opts.sourceMemoId ? 'Draft plan proposed from a meeting note' : 'Draft plan started'
	});
	return getPlan(_id);
}

async function loadDraft(planId: string) {
	const plan: any = await PlanningDocument.findById(String(planId ?? '')).lean();
	if (!plan) throw new PlanError('Plan not found.', 404);
	if (plan.status !== 'draft') throw new PlanError('This plan is final. It can no longer be changed here; file a new version to replace it.', 409);
	return plan;
}

/** Save a draft's fields. Only the fields present in `patch` change. */
export async function updateDraftPlan(planId: string, patch: unknown, actor: Actor) {
	await connectDB();
	const plan = await loadDraft(planId);
	const team = await people();
	const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
	const before = fieldsOf(plan);
	const merged = cleanPlanFields({ ...before, ...Object.fromEntries(Object.entries(p).filter(([k]) => ['title', 'context', 'goal', 'deliverable', 'steps'].includes(k))) }, team.map((u) => u.username));
	if (!merged.title) throw new PlanError('Give the plan a title.');
	const meeting = await meetingLabel(plan.sourceMemoId);
	const res = await PlanningDocument.updateOne(
		{ _id: plan._id, status: 'draft' },
		{
			$set: {
				title: merged.title,
				context: merged.context,
				goal: merged.goal,
				deliverable: merged.deliverable,
				steps: merged.steps,
				content: renderPlanMarkdown({ ...merged, meeting })
			}
		}
	);
	if (!res.matchedCount) throw new PlanError('This plan is final. It can no longer be changed here.', 409);
	if (merged.title !== before.title && plan.reviewTaskId) {
		// Keep the reminder's name in step with the plan. Soft.
		await updateItem(String(plan.reviewTaskId), { title: `Review plan: ${merged.title}`.slice(0, TITLE_MAX) }, actor).catch(() => null);
	}
	await audit(String(plan._id), 'UPDATE', actor, {
		oldData: { title: before.title, steps: before.steps.length },
		newData: { title: merged.title, steps: merged.steps.length },
		reason: 'Draft plan edited'
	});
	return getPlan(String(plan._id));
}

/**
 * Finalize (PRD 14 C3): freeze the content, create one list item per step with
 * sourceRef 'plan:<id>', close the review item. The caller has already checked
 * that a signed-in person is asking. A step that already became an item (an
 * earlier try that stopped part-way) is not created twice.
 */
export async function finalizePlan(planId: string, actor: Actor) {
	await connectDB();
	const draft = await loadDraft(planId);
	const problems = finalizeProblems(fieldsOf(draft));
	if (problems.length) throw new PlanError(problems.join(' '));
	const tooLong = fieldsOf(draft).steps.findIndex((s) => s.title.length > TITLE_MAX);
	if (tooLong >= 0) throw new PlanError(`Step ${tooLong + 1}: the short line is too long.`);

	const now = new Date();
	const plan: any = await PlanningDocument.findOneAndUpdate(
		{ _id: draft._id, status: 'draft', $or: [{ finalizingAt: null }, { finalizingAt: { $lt: new Date(now.getTime() - FINALIZE_LOCK_MS) } }] },
		{ $set: { finalizingAt: now } },
		{ returnDocument: 'after' }
	).lean();
	if (!plan) throw new PlanError('This plan is being finalized already.', 409);

	const f = fieldsOf(plan);
	const byName = new Map((await people()).map((p) => [p.username.toLowerCase(), p._id]));
	const ref = planRef(String(plan._id));
	const taskIds: string[] = [];
	try {
		for (let i = 0; i < f.steps.length; i++) {
			const s = f.steps[i];
			if (s.taskId) {
				taskIds.push(s.taskId);
				continue;
			}
			const item = await createListItem(
				{
					title: s.title,
					description: s.description || undefined,
					doneWhen: s.doneWhen || null,
					assigneeId: s.ownerUsername ? (byName.get(s.ownerUsername.toLowerCase()) ?? null) : null,
					project: f.title.slice(0, 80),
					source: 'plan',
					sourceRef: ref
				},
				actor
			);
			f.steps[i] = { ...s, taskId: item.id };
			taskIds.push(item.id);
			await PlanningDocument.updateOne({ _id: plan._id }, { $set: { [`steps.${i}.taskId`]: item.id } });
		}
	} catch (e) {
		await PlanningDocument.updateOne({ _id: plan._id }, { $unset: { finalizingAt: 1 } });
		throw e;
	}

	const meeting = await meetingLabel(plan.sourceMemoId);
	await PlanningDocument.updateOne(
		{ _id: plan._id, status: 'draft' },
		{
			$set: { status: 'active', content: renderPlanMarkdown({ ...f, meeting }), finalizedAt: new Date(), finalizedBy: { _id: actor._id, username: actor.username } },
			$unset: { finalizingAt: 1 }
		}
	);
	await closeReviewItem(plan, actor, 'done', 'Plan finalized');
	await audit(String(plan._id), 'UPDATE', actor, {
		oldData: { status: 'draft' },
		newData: { status: 'active', finalizedBy: actor.username, taskIds },
		reason: `Plan finalized: ${taskIds.length} list ${taskIds.length === 1 ? 'item' : 'items'} created`
	});
	return { plan: await getPlan(String(plan._id)), taskIds };
}

/** Discard a draft: the document goes, the audit log keeps it, the review item closes. A final plan cannot be discarded. */
export async function discardPlan(planId: string, actor: Actor, opts: { reason?: string; reviewItem?: 'done' | 'dropped' } = {}) {
	await connectDB();
	const plan = await loadDraft(planId);
	if (fieldsOf(plan).steps.some((s) => s.taskId)) throw new PlanError('Some steps already became list items. Finalize this plan instead.', 409);
	const res = await PlanningDocument.deleteOne({ _id: plan._id, status: 'draft' });
	if (!res.deletedCount) throw new PlanError('This plan is final. It can no longer be discarded.', 409);
	if (plan.sourceMemoId) await VoiceMemo.updateOne({ _id: plan.sourceMemoId }, { $pull: { 'parts.planIds': String(plan._id) } });
	await closeReviewItem(plan, actor, opts.reviewItem ?? 'done', opts.reason ?? 'Plan discarded');
	await audit(String(plan._id), 'DELETE', actor, {
		oldData: { title: plan.title, context: plan.context ?? null, goal: plan.goal ?? null, deliverable: plan.deliverable ?? null, steps: plan.steps ?? [], sourceMemoId: plan.sourceMemoId ?? null, content: plan.content },
		reason: opts.reason ?? 'Draft plan discarded'
	});
	return { discarded: String(plan._id) };
}

/**
 * Re-run of a meeting (PRD 14 C2): the memo's drafts that are still drafts are
 * replaced by `plans`; a finalized plan is never touched, and a proposal with
 * the same title as one is skipped. Returns every plan id the memo has now.
 */
export async function replaceMemoDrafts(memo: { _id: string; speaker?: { _id?: string } | null; needsPerson?: boolean }, plans: unknown[], actor: Actor): Promise<{ planIds: string[]; drafts: number }> {
	await connectDB();
	const memoId = String(memo._id);
	const existing: any[] = await PlanningDocument.find({ sourceMemoId: memoId }).select('_id title status steps filedVia').lean();
	// Only the parser's own drafts are replaced: a draft a person started by hand for this meeting stays.
	const kept = existing.filter((p) => p.status !== 'draft' || p.filedVia !== 'voice' || (p.steps ?? []).some((s: any) => s.taskId));
	for (const old of existing.filter((p) => !kept.includes(p))) {
		await discardPlan(String(old._id), actor, { reason: 'Replaced by a re-run of the meeting', reviewItem: 'dropped' });
	}
	const team = await people();
	const ids = kept.map((p) => String(p._id));
	const titles = kept.map((p) => String(p.title ?? ''));
	let drafts = 0;
	for (const raw of plans) {
		const title = cleanPlanFields(raw).title;
		if (!title || titles.some((t) => sameTitle(t, title))) continue;
		titles.push(title);
		const made = await createDraftPlan(raw, actor, { sourceMemoId: memoId, filedVia: 'voice', speakerId: memo.needsPerson ? null : (memo.speaker?._id ?? null), team });
		ids.push(made.id);
		drafts++;
	}
	return { planIds: ids, drafts };
}

export interface PlanView extends PlanFields {
	id: string;
	status: 'draft' | 'active' | 'superseded';
	version: string | null;
	content: string;
	authoredBy: string | null;
	filedVia: string | null;
	sourceMemoId: string | null;
	reviewer: Person | null;
	reviewTaskId: string | null;
	finalizedAt: string | null;
	finalizedBy: string | null;
	createdAt: string | null;
	updatedAt: string | null;
	gaps: ReturnType<typeof planGaps>;
}

const iso = (d: unknown): string | null => (d ? new Date(d as string).toISOString() : null);

export function planView(doc: any): PlanView {
	const f = fieldsOf(doc);
	return {
		id: String(doc._id),
		...f,
		status: doc.status ?? 'active',
		version: doc.version ?? null,
		content: doc.content ?? '',
		authoredBy: doc.authoredBy ?? null,
		filedVia: doc.filedVia ?? null,
		sourceMemoId: doc.sourceMemoId ?? null,
		reviewer: doc.reviewer?._id ? { _id: String(doc.reviewer._id), username: String(doc.reviewer.username) } : null,
		reviewTaskId: doc.reviewTaskId ?? null,
		finalizedAt: iso(doc.finalizedAt),
		finalizedBy: doc.finalizedBy?.username ?? null,
		createdAt: iso(doc.createdAt),
		updatedAt: iso(doc.updatedAt),
		gaps: doc.status === 'draft' ? planGaps(f) : []
	};
}

export async function getPlan(planId: string): Promise<PlanView> {
	await connectDB();
	const doc: any = await PlanningDocument.findById(String(planId ?? '')).lean();
	if (!doc) throw new PlanError('Plan not found.', 404);
	return planView(doc);
}

export type { PlanStep };
