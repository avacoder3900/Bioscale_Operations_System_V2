/**
 * Nightly synthesis (hub PRD 18): reading one lab day from the database,
 * writing the draft, and the morning review (decide, apply, skip). The only
 * writer of `daily_syntheses`.
 *
 * Reads voice_memos, planning_documents (titles), agent_sessions,
 * hub_session_notes, audit_log (list changes), kanban_tasks and users
 * (usernames). It never reads subjects, app users, sign-in sessions,
 * integrations or keys (R7).
 *
 * One model call a night when a key is set. Without a key, or when the call
 * fails, the draft is the plain summary from gather.ts with no proposals and
 * the reason is kept (`llmError`). A draft changes nothing on anyone's list:
 * every list write happens in applyAccepted, through the list service, with
 * the reviewer as the actor.
 *
 * Hub PRD 25: the night knows goals. loadDay adds the open goals, tomorrow's
 * Now plan and the caps (through goals-adapter.ts); with no model the draft's
 * proposals are the plan's pulls and one goal check per goal that needs one;
 * applyAccepted carries out the goal-aware types.
 */
import { connectDB, mongoose, generateId, AgentSession, AuditLog, DailySynthesis, KanbanTask, PlanningDocument, User, VoiceMemo } from '$lib/server/db';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { labDayRange } from '$lib/server/list/activity-logic';
import {
	addManagerNote,
	assignItem,
	createListItem,
	finishWithFollowUp,
	loadHolding,
	loadPersonList,
	reorderList,
	setItemStatus,
	updateItem,
	SYSTEM_ACTOR,
	type Actor,
	type ListItem
} from '$lib/server/list/service';
import { deriveListStatus } from '$lib/shared/list-status';
import { isDay } from '$lib/server/voice-memos/checkin';
import { notifyNewTasks, notifyReviewReady } from '$lib/server/push/notify';
import { reviewerPeople } from './reviewers';
import { ApplyError, effectivePayload, pairNote, planApply, proposalLink, spliceGoalOrder, splitReason, type ApplyCall } from './apply';
import { checkEdit, EDITABLE, planProposals, type Proposal } from './check';
import { buildInput, capInput, fallbackSummary, isQuietDay, nowLoadOf, SIZE_HISTORY_TASKS, type DayInput, type DaySummary, type Known, type RawDay, type SizeHistoryRaw } from './gather';
import * as goalsDoor from './goals-adapter';
import { costUsd, writeSynthesis, type Tokens } from './llm';
import { CURRENT_PROMPT_VERSION } from './prompt';
import { attachReviewNotes } from './review-notes';

export type { Actor };
export type SynthesisErrorCode = 'NOT_FOUND' | 'REVIEWED' | 'INVALID_INPUT' | 'BUSY';
export class SynthesisError extends Error {
	status: number;
	constructor(
		public code: SynthesisErrorCode,
		message: string
	) {
		super(message);
		this.name = 'SynthesisError';
		this.status = code === 'NOT_FOUND' ? 404 : code === 'INVALID_INPUT' ? 400 : 409;
	}
}

/** The review item's markers. `system:` keeps the task standard off it and keeps it out of the next night's input. */
export const MORNING_REVIEW_SOURCE = 'system:morning-review';
export const synthesisRef = (id: string) => `synthesis:${id}`;
const SERVICE_USERNAME = 'voicenotes';
const SESSION_NOTES = 'hub_session_notes';
const LIST_EVENTS = ['list.create', 'list.status', 'list.assign', 'list.follow_up'];
const APPLY_LOCK_MS = 2 * 60_000;
/** Holding is read whole (up to this many), so the loose tasks can be sent flagged first (PRD 25 R3). */
const HOLDING_READ = 500;

/** PRD 25 R19: the team's and each person's size accuracy, and the last finished tasks that had an estimate and an actual. */
async function loadSizeHistory(team: { _id: string; username: string }[]): Promise<SizeHistoryRaw> {
	const [teamAccuracy, each, recent] = await Promise.all([
		goalsDoor.sizeAccuracy(null),
		Promise.all(team.map(async (p) => ({ username: p.username, ...(await goalsDoor.sizeAccuracy(p._id)) }))),
		KanbanTask.find({ status: 'done', estimateDays: { $gt: 0 }, actualDays: { $gt: 0 } }).select('_id trackingNumber title assignee estimateDays actualDays completedDate').sort({ completedDate: -1 }).limit(SIZE_HISTORY_TASKS).lean()
	]);
	return { team: teamAccuracy, people: each, recent: (recent as any[]).map((t) => ({ number: t.trackingNumber ?? null, title: t.title ?? '', owner: t.assignee?.username ?? null, estimateDays: t.estimateDays, actualDays: t.actualDays })) };
}

/** The day after a lab day: the day the Now plan is for. */
export const dayAfter = (day: string) => new Date(new Date(`${day}T12:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);

async function audit(recordId: string, actor: Actor, action: string, newData: Record<string, unknown>) {
	await AuditLog.create({ _id: generateId(), tableName: 'daily_syntheses', recordId, action, newData: { ...newData, actorId: actor._id }, changedBy: actor.username, changedAt: new Date() });
}

async function people(): Promise<{ _id: string; username: string }[]> {
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('_id username').sort({ username: 1 }).lean();
	return users.filter((u) => u.username && u.username !== SERVICE_USERNAME).map((u) => ({ _id: String(u._id), username: String(u.username) }));
}

/** PRD 17's notes, read by collection name: another package owns the model, and the collection may not exist yet. */
async function sessionNotes(start: Date, end: Date): Promise<any[]> {
	try {
		const db = mongoose.connection.db;
		if (!db) return [];
		const there = await db.listCollections({ name: SESSION_NOTES }, { nameOnly: true }).toArray();
		if (!there.length) return [];
		return await db
			.collection(SESSION_NOTES)
			.find({ createdAt: { $gte: start, $lt: end } }, { projection: { sessionName: 1, taskId: 1, kind: 1, text: 1, createdAt: 1 } })
			.sort({ createdAt: 1 })
			.limit(500)
			.toArray();
	} catch (e) {
		console.error('[SYNTHESIS] session notes unavailable', (e as Error)?.message);
		return [];
	}
}

/** One lab day's records (R1–R6; PRD 25 R1–R4), as the rows gather.ts sorts. */
export async function loadDay(day: string, now: Date = new Date()): Promise<RawDay> {
	await connectDB();
	const { start, end } = labDayRange(day);
	// Voice notes use a 4 a.m. cutoff (a note at 12:30 a.m. belongs to the day that ended); buildInput keeps exactly the day.
	const wide = { $gte: new Date(start.getTime() - 6 * 3_600_000), $lt: new Date(end.getTime() + 6 * 3_600_000) };
	const team = await people();
	const [memos, sessions, audits, notes, holdingItems, lists, night] = await Promise.all([
		VoiceMemo.find({ recordedAt: wide, kind: { $in: ['eod', 'spike', 'meeting'] }, sourceDeletedAt: null })
			.select('_id kind speaker needsPerson title restTitle transcript recordedAt sourceDeletedAt parts')
			.lean(),
		AgentSession.find({ endedAt: wide, receipt: { $ne: null } })
			.select('_id taskId taskTitle trackingNumber sessionName requestedBy forUser endedAt receipt')
			.sort({ endedAt: 1 })
			.limit(200)
			.lean(),
		AuditLog.find({ tableName: 'kanban_tasks', changedAt: wide, 'newData.via': 'list', 'newData.event': { $in: LIST_EVENTS } })
			.select('recordId newData changedBy changedAt')
			.sort({ changedAt: 1 })
			.limit(2000)
			.lean(),
		sessionNotes(wide.$gte, wide.$lt),
		loadHolding({ limit: HOLDING_READ }),
		Promise.all(team.map(async (p) => ({ username: p.username, items: await loadPersonList(p._id) }))),
		goalsDoor.nightGoals(dayAfter(day))
	]);
	const sizeHistory = await loadSizeHistory(team);
	// A loose task's age needs the day it was made, which a list item does not carry.
	const born: any[] = holdingItems.length ? await KanbanTask.find({ _id: { $in: holdingItems.map((t: any) => String(t.id)) } }).select('_id createdAt').lean() : [];
	const bornAt = new Map(born.map((t) => [String(t._id), t.createdAt]));
	const holding = holdingItems.map((t: any) => ({ ...t, createdAt: bornAt.get(String(t.id)) ?? null }));
	const planIds = [...new Set((memos as any[]).flatMap((m) => (Array.isArray(m.parts?.planIds) ? m.parts.planIds : [])))];
	const plans = planIds.length ? await PlanningDocument.find({ _id: { $in: planIds } }).select('_id title').lean() : [];
	// Titles for tasks the day's records name that are no longer on an open list.
	const open = new Set([...holding, ...lists.flatMap((l) => l.items)].map((t: any) => String(t.id)));
	const named = [...new Set([...(audits as any[]).map((a) => String(a.recordId)), ...(sessions as any[]).map((s) => String(s.taskId ?? '')), ...notes.map((n) => String(n.taskId ?? ''))])].filter((id) => id && !open.has(id));
	const otherTasks = named.length ? await KanbanTask.find({ _id: { $in: named.slice(0, 500) } }).select('_id trackingNumber title').lean() : [];
	return { day, people: team, memos, plans, sessions, sessionNotes: notes, audits, lists, holding, otherTasks, goals: night.goals, nowPlan: night.nowPlan, caps: night.caps, now, sizeHistory };
}

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null);

/** A stored synthesis as the page and API see it. */
export function serialize(d: any) {
	return {
		id: String(d._id),
		day: d.day as string,
		status: d.status as 'draft' | 'reviewed' | 'skipped',
		mode: d.mode as 'ai' | 'fallback',
		promptVersion: d.promptVersion ?? null,
		summary: {
			headline: d.summary?.headline ?? '',
			byPerson: (d.summary?.byPerson ?? []).map((p: any) => ({ username: p.username, did: p.did ?? [], doing: p.doing ?? [], blocked: p.blocked ?? [], reported: p.reported !== false })),
			decisions: (d.summary?.decisions ?? []).map((x: any) => ({ text: x.text, by: x.by ?? null, source: x.source ?? null })),
			risks: d.summary?.risks ?? [],
			byGoal: (d.summary?.byGoal ?? []).map((g: any) => ({ goalId: g.goalId, number: g.number ?? null, title: g.title ?? '', moved: g.moved ?? [], next: g.next ?? [], blocked: g.blocked ?? [] }))
		} as DaySummary & { byGoal: NonNullable<DaySummary['byGoal']> },
		proposals: (d.proposals ?? []).map((p: any) => ({
			id: p.id,
			type: p.type,
			taskId: p.taskId ?? null,
			username: p.username ?? null,
			goalId: p.goalId ?? null,
			/** Where accepting a goal-level proposal sends the reviewer (PRD 25 R7); null for the rest. */
			link: proposalLink({ type: p.type, goalId: p.goalId ?? null, payload: p.payload ?? {}, editedPayload: p.editedPayload ?? null, username: p.username ?? null }),
			payload: p.payload ?? {},
			reason: p.reason ?? '',
			sources: p.sources ?? [],
			decision: p.decision ?? 'pending',
			editedPayload: p.editedPayload ?? null,
			appliedAt: iso(p.appliedAt),
			applyError: p.applyError ?? null
		})) as (Omit<Proposal, 'appliedAt'> & { appliedAt: string | null; goalId: string | null; link: string | null })[],
		sourceLines: (d.sourceLines ?? []).map((s: any) => ({ id: s.id, label: s.label, text: s.text })) as { id: string; label: string; text: string }[],
		inputCut: !!d.inputCut,
		dropped: d.dropped ?? 0,
		model: d.model ?? null,
		costUsd: d.costUsd ?? null,
		tokens: d.tokens ?? null,
		llmError: d.llmError ?? null,
		reviewTaskId: d.reviewTaskId ?? null,
		/** Hub PRD 30: the review voice notes attached to the draft, and the spoken review as review-voice.ts stores it. */
		reviewNoteIds: ((d.reviewNoteIds ?? []) as unknown[]).map(String),
		review: (d.review ?? null) as import('./review-voice').StoredReview | null,
		/** Hub PRD 30 R19: the session the review is being talked through in (the latest one asked for). */
		reviewSession: d.reviewSession?.id ? { id: String(d.reviewSession.id), name: d.reviewSession.name ?? null, requestedBy: d.reviewSession.requestedBy ?? null, at: iso(d.reviewSession.at) } : null,
		createdAt: iso(d.createdAt),
		reviewedBy: d.reviewedBy ?? null,
		reviewedAt: iso(d.reviewedAt),
		/** Hub PRD 30 R12: who was told their list changed, and by how many tasks. */
		notified: ((d.notified ?? []) as any[]).map((n) => ({ username: String(n.username), count: Number(n.count) || 0 }))
	};
}
export type Synthesis = ReturnType<typeof serialize>;

async function isOpenItem(taskId: string): Promise<boolean> {
	const t: any = await KanbanTask.findById(taskId).select('status listStatus assignee archived').lean();
	if (!t || t.archived) return false;
	const s = deriveListStatus(t);
	return s !== 'done' && s !== 'dropped';
}

/** R16: "Review the morning draft for <day>" on the reviewer's list, once per day. Soft: a draft with no reviewer is still a draft. */
async function openReviewItem(id: string, day: string, existingTaskId: string | null): Promise<string | null> {
	try {
		if (existingTaskId && (await isOpenItem(existingTaskId))) return existingTaskId;
		const before: any = await KanbanTask.findOne({ source: MORNING_REVIEW_SOURCE, sourceRef: synthesisRef(id) }).select('_id').sort({ createdAt: -1 }).lean();
		if (before) return String(before._id); // made already for this day (open or closed): never a second one
		// Hub PRD 30 R14: the item goes only to a reviewer (hub_settings.reviewers), never to a manager who is not one.
		const reviewer = (await reviewerPeople())[0] ?? null;
		if (!reviewer) return null;
		const item = await createListItem(
			{
				title: `Review the morning draft for ${day}`,
				description: `The nightly synthesis for ${day} is waiting. Say or type what you think, or accept, edit or reject each proposal, then Apply or Skip This Day. This item closes on its own when you do.\n\n/app/review?day=${day}\n/list/morning?day=${day}`,
				assigneeId: reviewer._id,
				source: MORNING_REVIEW_SOURCE,
				sourceRef: synthesisRef(id),
				workMode: 'hands_on',
				tags: ['morning-review']
			},
			SYSTEM_ACTOR
		);
		// PRD 19 R15 `review_ready`: once, when the item is made. Never throws.
		await notifyReviewReady(item, `/app/review?day=${day}`);
		return item.id;
	} catch (e) {
		console.error('[SYNTHESIS] could not create the review item', { id, error: (e as Error)?.message });
		return null;
	}
}

/** Close the review item if it is still open. Never throws: a review must not fail on its reminder. */
async function closeReviewItem(taskId: string | null | undefined, actor: Actor, reason: string) {
	if (!taskId) return;
	try {
		if (await isOpenItem(taskId)) await setItemStatus(taskId, 'done', actor, { reason });
	} catch (e) {
		console.error('[SYNTHESIS] could not close the review item', { taskId, error: (e as Error)?.message });
	}
}

export type RunResult =
	| { outcome: 'kept'; reason: 'reviewed'; id: string; day: string }
	| { outcome: 'skipped'; reason: 'quiet'; id: string; day: string }
	| { outcome: 'draft'; id: string; day: string; mode: 'ai' | 'fallback'; proposals: number; dropped: number; inputCut: boolean; llmError: string | null; reviewTaskId: string | null };

/**
 * Write (or rewrite) the draft for a lab day (default: today in lab time; the
 * job runs at 11:30 p.m. Central, for the day that is ending). R14: a draft or
 * a skipped day is replaced; a reviewed day is never touched.
 */
export async function runNightly(input: { day?: string | null; actor?: Actor; trigger: 'cron' | 'manual'; now?: Date } = { trigger: 'cron' }): Promise<RunResult> {
	if (input.day != null && input.day !== '' && !isDay(input.day)) throw new SynthesisError('INVALID_INPUT', 'Day must be a date like 2026-12-30.');
	await connectDB();
	const actor = input.actor ?? { _id: 'system', username: 'cron' };
	const day = input.day || dateKey(input.now ?? new Date());
	const existing: any = await DailySynthesis.findOne({ day }).select('_id status reviewTaskId').lean();
	if (existing?.status === 'reviewed') return { outcome: 'kept', reason: 'reviewed', id: String(existing._id), day };

	const built = buildInput(await loadDay(day, input.now ?? new Date()));
	const id = existing?._id ? String(existing._id) : generateId();
	const save = async (fields: Record<string, unknown>) => {
		const doc = await DailySynthesis.findOneAndUpdate(
			{ _id: id, status: { $ne: 'reviewed' } },
			{ $set: { day, trigger: input.trigger, applyingAt: null, reviewedBy: null, reviewedAt: null, ...fields }, $setOnInsert: { _id: id } },
			{ upsert: !existing, new: true }
		).lean();
		return doc as any;
	};

	if (isQuietDay(built.input)) {
		const doc = await save({ status: 'skipped', mode: 'fallback', promptVersion: null, summary: { headline: '', byPerson: [], decisions: [], risks: [] }, proposals: [], sourceLines: [], inputCut: false, dropped: 0, model: null, costUsd: null, tokens: null, llmError: null });
		if (!doc) return { outcome: 'kept', reason: 'reviewed', id, day };
		await closeReviewItem(existing?.reviewTaskId, SYSTEM_ACTOR, 'Nothing was recorded that day');
		await audit(id, actor, existing ? 'UPDATE' : 'INSERT', { day, status: 'skipped', trigger: input.trigger });
		return { outcome: 'skipped', reason: 'quiet', id, day };
	}

	const capped: DayInput = capInput(built.input);
	let summary: DaySummary;
	let proposals: Proposal[] = [];
	let mode: 'ai' | 'fallback' = 'fallback';
	let dropped = 0;
	let model: string | null = null;
	let tokens: Tokens | null = null;
	let llmError: string | null = null;
	// PRD 25 R8: with no model the proposals are exactly the Now plan's pulls and one goal check per goal that needs one.
	const fromPlan = () => planProposals(built.known, capped.nowPlan.needsCheck);
	if (!process.env.ANTHROPIC_API_KEY) {
		llmError = 'No model key is set, so no summary was written.';
		summary = fallbackSummary(capped);
		proposals = fromPlan();
	} else {
		try {
			const w = await writeSynthesis(capped, built.known);
			({ summary, proposals, dropped, model, tokens } = w);
			mode = 'ai';
		} catch (e) {
			llmError = (e instanceof Error ? e.message : String(e)).slice(0, 500);
			console.error(`[SYNTHESIS] ${day} model call failed: ${llmError}`);
			summary = fallbackSummary(capped);
			proposals = fromPlan();
		}
	}

	// Keep the input lines the answer cites, so the review page can quote them.
	const cited = new Set<string>([...proposals.flatMap((p) => p.sources), ...summary.decisions.map((d) => d.source).filter((s): s is string => !!s)]);
	const doc = await save({
		status: 'draft',
		mode,
		promptVersion: mode === 'ai' ? CURRENT_PROMPT_VERSION : null,
		summary,
		proposals,
		sourceLines: built.sourceLines.filter((s) => cited.has(s.id)),
		inputCut: capped.inputCut,
		dropped,
		model,
		costUsd: tokens ? costUsd(tokens) : null,
		tokens,
		llmError
	});
	if (!doc) return { outcome: 'kept', reason: 'reviewed', id, day };
	// Hub PRD 30 R5: review notes recorded while there was no draft are offered to this one. Soft.
	await attachReviewNotes(id).catch((e) => console.error('[SYNTHESIS] review notes not attached', (e as Error)?.message));
	const reviewTaskId = await openReviewItem(id, day, existing?.reviewTaskId ?? null);
	if (reviewTaskId !== (doc.reviewTaskId ?? null)) await DailySynthesis.updateOne({ _id: id }, { $set: { reviewTaskId } });
	await audit(id, actor, existing ? 'UPDATE' : 'INSERT', { day, status: 'draft', mode, trigger: input.trigger, proposals: proposals.length, dropped, inputCut: capped.inputCut, llmError, reviewTaskId });
	return { outcome: 'draft', id, day, mode, proposals: proposals.length, dropped, inputCut: capped.inputCut, llmError, reviewTaskId };
}

/** The days that have something to review or read, newest first. */
export async function listDays(limit = 60): Promise<{ day: string; status: string }[]> {
	await connectDB();
	const docs: any[] = await DailySynthesis.find({ status: { $ne: 'skipped' } }).select('day status').sort({ day: -1 }).limit(limit).lean();
	return docs.map((d) => ({ day: d.day, status: d.status }));
}

/** One day's synthesis; with no day, the newest draft, else the newest reviewed one. Null when there is none. */
export async function getMorning(day?: string | null): Promise<Synthesis | null> {
	await connectDB();
	if (day && !isDay(day)) return null;
	const doc: any = day
		? await DailySynthesis.findOne({ day, status: { $ne: 'skipped' } }).lean()
		: ((await DailySynthesis.findOne({ status: 'draft' }).sort({ day: -1 }).lean()) ?? (await DailySynthesis.findOne({ status: 'reviewed' }).sort({ day: -1 }).lean()));
	return doc ? serialize(doc) : null;
}

/**
 * What the review page needs beside the draft: the tasks the proposals name as
 * they stand now, the people an item can go to, and each named person's open
 * list (for the order editor).
 */
export async function reviewContext(s: Synthesis) {
	await connectDB();
	const team = await people();
	const ids = [...new Set(s.proposals.flatMap((p) => [p.taskId, p.payload?.otherTaskId, ...(p.payload?.taskIds ?? []), ...(p.payload?.order ?? []), ...(p.editedPayload?.order ?? [])]).filter((x): x is string => !!x))];
	const rows: any[] = ids.length ? await KanbanTask.find({ _id: { $in: ids } }).select('_id trackingNumber title description assignee status listStatus dor.deliverable estimateDays').lean() : [];
	const tasks: Record<string, { id: string; number: string | null; title: string; description: string | null; doneWhen: string | null; owner: string | null; status: string; estimateDays: number | null }> = {};
	for (const t of rows) {
		tasks[String(t._id)] = { id: String(t._id), number: t.trackingNumber ?? null, title: t.title ?? '', description: t.description ?? null, doneWhen: t.dor?.deliverable ?? null, owner: t.assignee?.username ?? null, status: deriveListStatus(t), estimateDays: typeof t.estimateDays === 'number' && t.estimateDays > 0 ? t.estimateDays : null };
	}
	const lists: Record<string, { id: string; number: string | null; title: string }[]> = {};
	for (const p of s.proposals.filter((x) => x.type === 'reorder')) {
		const username = effectivePayload(p).username;
		const person = team.find((u) => u.username === username);
		if (!person || lists[person.username]) continue;
		lists[person.username] = (await loadPersonList(person._id)).map((i) => ({ id: i.id, number: i.trackingNumber, title: i.title }));
	}
	// PRD 25 R10, R11: the goals the draft names, and tomorrow's load of each person a pull names.
	const goals: Record<string, { id: string; number: string | null; title: string; horizon: string; owner: string | null }> = {};
	const loads: Record<string, { now: number; cap: number }> = {};
	const goalIds = new Set([...s.proposals.map((p) => p.goalId), ...(s.summary.byGoal ?? []).map((g) => g.goalId)].filter((x): x is string => !!x));
	const pullers = [...new Set(s.proposals.filter((p) => p.type === 'pull_to_now').map((p) => effectivePayload(p).username).filter((u): u is string => !!u))];
	if (goalIds.size || pullers.length) {
		try {
			for (const g of goalIds.size ? await goalsDoor.openGoals() : []) {
				if (goalIds.has(g.id)) goals[g.id] = { id: g.id, number: g.number, title: g.title, horizon: g.horizon, owner: g.owner?.username ?? null };
			}
			const cap = pullers.length ? (await goalsDoor.caps()).now : 0;
			for (const username of pullers) {
				const person = team.find((u) => u.username === username);
				if (person) loads[username] = { now: nowLoadOf(await loadPersonList(person._id)), cap };
			}
		} catch (e) {
			console.error('[SYNTHESIS] goals for the review page unavailable', (e as Error)?.message);
		}
	}
	// PRD 25 R22: beside a size proposal, how the task's owner's estimates have held up ("Usually 2.1x").
	const accuracy: Record<string, { ratio: number; count: number }> = {};
	const sizers = [...new Set(s.proposals.filter((p) => p.type === 'size' && p.taskId).map((p) => tasks[p.taskId!]?.owner).filter((u): u is string => !!u))];
	for (const username of sizers) {
		const person = team.find((u) => u.username === username);
		const a = person ? await goalsDoor.sizeAccuracy(person._id) : null;
		if (a && a.ratio !== null && a.count > 0) accuracy[username] = { ratio: a.ratio, count: a.count };
	}
	return { tasks, people: team.map((p) => p.username), lists, goals, loads, accuracy };
}

async function draftOrThrow(id: string): Promise<any> {
	const doc: any = await DailySynthesis.findById(id).lean();
	if (!doc || doc.status === 'skipped') throw new SynthesisError('NOT_FOUND', 'That day has no morning draft.');
	if (doc.status === 'reviewed') throw new SynthesisError('REVIEWED', 'This day is already reviewed.');
	return doc;
}

/** R19: accept, reject or reset one proposal, and keep the reviewer's edit. Drafts only. Changes nothing on any list. */
export async function decideProposal(id: string, proposalId: string, change: { decision?: unknown; editedPayload?: unknown }, actor: Actor): Promise<Synthesis> {
	await connectDB();
	const doc = await draftOrThrow(id);
	const p = (doc.proposals ?? []).find((x: any) => x.id === proposalId);
	if (!p) throw new SynthesisError('NOT_FOUND', 'That proposal is not in this draft.');
	const $set: Record<string, unknown> = {};
	if (change.decision !== undefined) {
		if (!['pending', 'accepted', 'rejected'].includes(change.decision as string)) throw new SynthesisError('INVALID_INPUT', 'Decision must be accepted, rejected or pending.');
		$set['proposals.$[p].decision'] = change.decision;
	}
	if (change.editedPayload !== undefined) {
		if (change.editedPayload !== null && !EDITABLE[p.type as Proposal['type']].length) throw new SynthesisError('INVALID_INPUT', 'This proposal has nothing to edit.');
		const order = (change.editedPayload as any)?.order;
		const taskIds = Array.isArray(order) ? ((await KanbanTask.find({ _id: { $in: order.filter((x: unknown) => typeof x === 'string').slice(0, 50) } }).select('_id').lean()) as any[]).map((t) => String(t._id)) : [];
		const checked = checkEdit(p.type, change.editedPayload, { usernames: (await people()).map((u) => u.username), taskIds });
		if ('error' in checked) throw new SynthesisError('INVALID_INPUT', checked.error);
		$set['proposals.$[p].editedPayload'] = checked.payload;
	}
	if (!Object.keys($set).length) return serialize(doc);
	const next: any = await DailySynthesis.findOneAndUpdate({ _id: id, status: 'draft', applyingAt: null }, { $set }, { arrayFilters: [{ 'p.id': proposalId }], new: true }).lean();
	if (!next) throw new SynthesisError('REVIEWED', 'This day is already reviewed.');
	await audit(id, actor, 'UPDATE', { proposal: proposalId, ...(change.decision !== undefined ? { decision: change.decision } : {}), ...(change.editedPayload !== undefined ? { edited: true } : {}) });
	return serialize(next);
}

/** The items put on each person's list by one Apply, so each person is told once (hub PRD 30 R12). */
export type Given = Map<string, ListItem[]>;
const bucket = (given: Given | undefined, userId: string | null | undefined) => {
	if (!given || !userId) return undefined;
	if (!given.has(userId)) given.set(userId, []);
	return given.get(userId)!;
};

/**
 * Run one planned call through the list service. Returns the id of the item it
 * made, when it made one. The reviewer applying the morning draft puts work on
 * other people's lists on purpose, so "waits for night" does not hold it (hub
 * PRD 25 R9): `manager: true`. With `given`, the people are told once at the end.
 */
export async function runCall(call: ApplyCall, actor: Actor, given?: Given): Promise<string | null> {
	switch (call.fn) {
		case 'setItemStatus':
			await setItemStatus(call.taskId, call.to, actor, call.opts);
			return null;
		case 'finishWithFollowUp':
			return (await finishWithFollowUp(call.taskId, call.next, actor)).next.id;
		case 'createListItem': {
			const item = await createListItem(call.input, actor, { manager: true });
			if (call.input.assigneeId && call.input.assigneeId !== actor._id) bucket(given, call.input.assigneeId)?.push(item);
			return item.id;
		}
		case 'assignItem':
			await assignItem(call.taskId, call.userId, actor, { manager: true, ...(bucket(given, call.userId) ? { given: bucket(given, call.userId) } : {}) });
			return null;
		case 'reorderList':
			await reorderList(call.userId, call.order, actor);
			return null;
		case 'updateItem':
			await updateItem(call.taskId, call.patch, actor);
			return null;
		case 'addManagerNote':
			await addManagerNote(call.taskId, call.note, actor);
			return null;
		case 'attachTasks':
			await goalsDoor.attachTasks(call.goalId, call.taskIds, actor);
			return null;
		case 'setPlannedFor':
			await goalsDoor.setPlannedFor(call.taskId, call.userId, actor);
			return null;
		case 'split':
			return splitTask(call, actor);
		case 'pairNotes': {
			const rows: any[] = await KanbanTask.find({ _id: { $in: call.notes.map((n) => n.otherTaskId) } }).select('_id trackingNumber title').lean();
			const byId = new Map(rows.map((t) => [String(t._id), t]));
			for (const n of call.notes) {
				const other = byId.get(n.otherTaskId);
				if (!other) throw new ApplyError('One task of the pair is gone.');
				await addManagerNote(n.taskId, pairNote(n.kind, other), actor);
			}
			return null;
		}
		case 'none':
			return null; // hold_back, goal_check, suggest_goal: accepting changes nothing (PRD 25 R7)
	}
}

/**
 * PRD 25 R7 `split`: the new tasks are made under the old task's goal, each
 * with a `follows` link to it, and take its place in the goal order; then the
 * old task is dropped with "Split into …". They go to whoever had the old task
 * (on that person's list, or planned for them while queued). Asking again after
 * an interruption makes no second copy: tasks already made for this proposal
 * are found by its ref.
 */
async function splitTask(call: Extract<ApplyCall, { fn: 'split' }>, actor: Actor): Promise<string | null> {
	const old: any = await KanbanTask.findById(call.taskId).select('_id goalId assignee plannedFor project tags workArea').lean();
	if (!old) throw new ApplyError('The task to split is gone.');
	const goalId: string | null = old.goalId ? String(old.goalId) : null;
	const before: any[] = await KanbanTask.find({ sourceRef: call.sourceRef, source: call.source }).select('_id trackingNumber title').lean();
	const made: { id: string; trackingNumber: string | null; title: string }[] = before.map((t) => ({ id: String(t._id), trackingNumber: t.trackingNumber ?? null, title: t.title ?? '' }));
	for (const part of call.parts.slice(made.length)) {
		const item = await createListItem(
			{
				title: part.title,
				...(part.description ? { description: part.description } : {}),
				...(part.doneWhen ? { doneWhen: part.doneWhen } : {}),
				assigneeId: old.assignee?._id ? String(old.assignee._id) : null,
				...(old.project ? { project: old.project } : {}),
				...(Array.isArray(old.tags) && old.tags.length ? { tags: old.tags } : {}),
				...(old.workArea ? { workArea: old.workArea } : {}),
				source: call.source,
				sourceRef: call.sourceRef,
				links: [{ taskId: call.taskId, type: 'follows' }],
				...(goalId ? { goalId } : {}),
				...(!old.assignee?._id && old.plannedFor?._id ? { plannedForId: String(old.plannedFor._id) } : {})
			},
			actor
		);
		made.push({ id: item.id, trackingNumber: item.trackingNumber, title: item.title });
	}
	if (goalId) {
		const goal = await goalsDoor.goalWithTasks(goalId);
		if (goal) {
			const order = [...goal.tasks].filter((t) => !['done', 'dropped'].includes(t.listStatus)).sort((a, b) => (a.goalOrder ?? 0) - (b.goalOrder ?? 0)).map((t) => t.id);
			await goalsDoor.reorderGoalTasks(goalId, spliceGoalOrder(order, call.taskId, made.map((t) => t.id)), actor);
		}
	}
	if (await isOpenItem(call.taskId)) await setItemStatus(call.taskId, 'dropped', actor, { reason: splitReason(made) });
	return made[0]?.id ?? null;
}

export type ApplyResult = { synthesis: Synthesis; applied: number; failed: number; alreadyReviewed: boolean; notified: { username: string; count: number }[] };
export const HELD_BACK = 'Held back: not pulled.';

/** What a step that runs before the proposals (the spoken review, hub PRD 30) is handed. */
export type ApplyTools = {
	id: string;
	day: string;
	actor: Actor;
	/** The draft as it was when Apply began. */
	doc: any;
	team: { _id: string; username: string }[];
	userIdOf: (username: string) => string | null;
	given: Given;
	/** Accept or reject one proposal on the draft. Changes no list. */
	setDecision: (proposalId: string, decision: 'accepted' | 'rejected') => Promise<void>;
	/** Apply one proposal now, as the proposal loop would. Returns its error, or null. */
	applyProposal: (proposalId: string) => Promise<string | null>;
	/** A task made outside the proposals, for the audit row. */
	created: (taskId: string) => void;
};

/**
 * R20: apply the accepted proposals through the list service with the reviewer
 * as the actor, record `appliedAt` or `applyError` on each, mark the day
 * reviewed and close the review item. A day that is already reviewed is left
 * alone (a second Apply does nothing). The caller has checked that a signed-in
 * reviewer is asking.
 *
 * Hub PRD 30: `opts.before` runs first, under the same lock (the spoken review's
 * instructions); the proposals it accepted and did not apply itself are applied
 * by the loop after it. Each person whose list changed is told once (R12).
 */
export async function applyAccepted(id: string, actor: Actor, opts: { before?: (tools: ApplyTools) => Promise<void> } = {}): Promise<ApplyResult> {
	await connectDB();
	const now = new Date();
	const doc: any = await DailySynthesis.findOneAndUpdate(
		{ _id: id, status: 'draft', $or: [{ applyingAt: null }, { applyingAt: { $lt: new Date(now.getTime() - APPLY_LOCK_MS) } }] },
		{ $set: { applyingAt: now } },
		{ new: true }
	).lean();
	if (!doc) {
		const there: any = await DailySynthesis.findById(id).lean();
		if (!there || there.status === 'skipped') throw new SynthesisError('NOT_FOUND', 'That day has no morning draft.');
		if (there.status === 'reviewed') return { synthesis: serialize(there), applied: 0, failed: 0, alreadyReviewed: true, notified: [] };
		throw new SynthesisError('BUSY', 'This draft is being applied. Try again in a moment.');
	}

	const team = await people();
	const userIdOf = (username: string) => team.find((u) => u.username.toLowerCase() === String(username).toLowerCase())?._id ?? null;
	let applied = 0;
	let failed = 0;
	const createdTaskIds: string[] = [];
	const given: Given = new Map();
	let proposals = (doc.proposals ?? []) as Proposal[];
	const setDecision = async (proposalId: string, decision: 'accepted' | 'rejected') => {
		await DailySynthesis.updateOne({ _id: id }, { $set: { 'proposals.$[p].decision': decision } }, { arrayFilters: [{ 'p.id': proposalId }] });
		proposals = proposals.map((p) => (p.id === proposalId ? { ...p, decision } : p));
	};
	/** One accepted proposal. Recorded at once, so an interrupted run never applies the same proposal twice. */
	const tried = new Set<string>();
	const applyOne = async (p: Proposal): Promise<string | null> => {
		tried.add(p.id);
		// PRD 25 R7 `hold_back`: an accepted one leaves the pull of the same task out.
		const heldBack = p.type === 'pull_to_now' && !!p.taskId && proposals.some((x) => x.type === 'hold_back' && x.decision === 'accepted' && x.taskId === p.taskId);
		let set: Record<string, unknown>;
		let error: string | null = null;
		const at = new Date();
		if (heldBack) {
			error = HELD_BACK;
			set = { 'proposals.$[p].applyError': HELD_BACK };
			failed++;
		} else {
			try {
				const made = await runCall(planApply(p, { synthesisId: id, day: doc.day, userIdOf }), actor, given);
				if (made) createdTaskIds.push(made);
				set = { 'proposals.$[p].appliedAt': at, 'proposals.$[p].applyError': null };
				applied++;
			} catch (e) {
				if (!(e instanceof ApplyError) && !['ListError', 'GoalError'].includes((e as any)?.name)) console.error('[SYNTHESIS] apply failed', { id, proposal: p.id, error: e });
				error = ((e as Error)?.message || 'Something went wrong.').slice(0, 300);
				set = { 'proposals.$[p].applyError': error };
				failed++;
			}
		}
		await DailySynthesis.updateOne({ _id: id }, { $set: set }, { arrayFilters: [{ 'p.id': p.id }] });
		proposals = proposals.map((x) => (x.id === p.id ? { ...x, ...(error ? { applyError: error } : { appliedAt: at, applyError: null }) } : x));
		return error;
	};

	if (opts.before) {
		try {
			await opts.before({
				id,
				day: doc.day,
				actor,
				doc,
				team,
				userIdOf,
				given,
				setDecision,
				created: (taskId) => void createdTaskIds.push(taskId),
				applyProposal: async (proposalId) => {
					const p = proposals.find((x) => x.id === proposalId);
					if (!p) return 'That proposal is not in this draft.';
					if (p.appliedAt) return null;
					return applyOne(p);
				}
			});
		} catch (e) {
			// The spoken review must never leave the draft locked or stop the accepted proposals.
			console.error('[SYNTHESIS] review step failed', { id, error: (e as Error)?.message });
		}
	}

	for (const p of [...proposals]) {
		const now = proposals.find((x) => x.id === p.id)!;
		if (now.decision !== 'accepted' || now.appliedAt || tried.has(now.id)) continue;
		await applyOne(now);
	}

	// Hub PRD 30 R12: one notification for each person whose list changed. Never throws.
	const notified: { username: string; count: number }[] = [];
	for (const [userId, items] of given) {
		if (!items.length || userId === actor._id) continue;
		await notifyNewTasks(userId, items, actor._id);
		notified.push({ username: team.find((u) => u._id === userId)?.username ?? userId, count: items.length });
	}

	const done: any = await DailySynthesis.findOneAndUpdate({ _id: id }, { $set: { status: 'reviewed', reviewedBy: actor.username, reviewedAt: new Date(), applyingAt: null, notified } }, { new: true }).lean();
	await closeReviewItem(doc.reviewTaskId, actor, 'Morning draft reviewed');
	await audit(id, actor, 'UPDATE', { day: doc.day, status: 'reviewed', applied, failed, createdTaskIds, notified });
	return { synthesis: serialize(done), applied, failed, alreadyReviewed: false, notified };
}

/**
 * PRD 25 R12 "Accept All Pulls": accept every pending pull that came unchanged
 * from the Now plan (the model kept it, or there was no model) and that the
 * reviewer has not edited. Changes nothing on any list.
 */
export async function acceptPlanPulls(id: string, actor: Actor): Promise<{ synthesis: Synthesis; accepted: number }> {
	await connectDB();
	const doc = await draftOrThrow(id);
	const ids = ((doc.proposals ?? []) as Proposal[]).filter((p) => p.type === 'pull_to_now' && p.payload?.fromPlan === true && !p.editedPayload && p.decision === 'pending' && !p.appliedAt).map((p) => p.id);
	if (!ids.length) return { synthesis: serialize(doc), accepted: 0 };
	const next: any = await DailySynthesis.findOneAndUpdate({ _id: id, status: 'draft', applyingAt: null }, { $set: { 'proposals.$[p].decision': 'accepted' } }, { arrayFilters: [{ 'p.id': { $in: ids } }], new: true }).lean();
	if (!next) throw new SynthesisError('BUSY', 'This draft is being applied. Try again in a moment.');
	await audit(id, actor, 'UPDATE', { acceptedPlanPulls: ids });
	return { synthesis: serialize(next), accepted: ids.length };
}

/** R21: mark the day reviewed with nothing applied, and close the review item. */
export async function skipDay(id: string, actor: Actor): Promise<Synthesis> {
	await connectDB();
	const doc: any = await DailySynthesis.findOneAndUpdate({ _id: id, status: 'draft', applyingAt: null }, { $set: { status: 'reviewed', reviewedBy: actor.username, reviewedAt: new Date() } }, { new: true }).lean();
	if (!doc) {
		await draftOrThrow(id);
		throw new SynthesisError('BUSY', 'This draft is being applied. Try again in a moment.');
	}
	await closeReviewItem(doc.reviewTaskId, actor, 'Morning draft skipped');
	await audit(id, actor, 'UPDATE', { day: doc.day, status: 'reviewed', skipped: true });
	return serialize(doc);
}
