/**
 * Morning review by voice (hub PRD 30 §4, §5, Amendment 2): the instruction
 * list the review session proposes, showing it back, and applying it.
 *
 * The reviewer talks the draft through in a spawned session; that session
 * writes one proposed instruction list to the draft (proposeInstructions).
 * What it sends is untrusted: every instruction is checked against the ids
 * the board holds (checkReview) before it is stored, and again (stillValid)
 * right before Apply.
 *
 * Proposing and removing write only to the day's draft
 * (`daily_syntheses.review`). Nothing here changes a list until a reviewer
 * presses Apply: applyReview runs the instructions in the fixed order of R11,
 * through the same list and goals service functions the buttons use, with the
 * reviewer as the actor, inside applyAccepted's lock. One failure does not stop
 * the others.
 */
import { connectDB, AuditLog, DailySynthesis, generateId, KanbanTask, User } from '$lib/server/db';
import { assignItem, createListItem, loadHolding, loadPersonList, setItemStatus, type Actor } from '$lib/server/list/service';
import { deriveListStatus } from '$lib/shared/list-status';
import { effectivePayload, SYNTHESIS_SOURCE } from './apply';
import { nowLoadOf } from './gather';
import * as goalsDoor from './goals-adapter';
import type { Tokens } from './llm';
import {
	applyOrder,
	checkReview,
	decide,
	instructionWords,
	isLive,
	projectLists,
	stillValid,
	type Instruction,
	type PersonAfter,
	type ReviewKnown,
	type ReviewLabels,
	type ReviewProposal
} from './review-check';
import { applyAccepted, dayAfter, serialize, SynthesisError, type ApplyResult, type ApplyTools, type Synthesis } from './service';

const SERVICE_USERNAME = 'voicenotes';
const HOLDING_READ = 300;
const QUEUED_PER_GOAL = 30;

export type Dictation = {
	id: string;
	text: string;
	source: 'typed' | 'notes';
	noteIds: string[];
	by: string;
	at: string;
	/** false: no model read it (no key, or the call failed). */
	read: boolean;
	error: string | null;
	promptVersion: string | null;
	model: string | null;
	tokens: Tokens | null;
	/** Instructions the check dropped because they named something unknown. */
	dropped: number;
};
/** Amendment 2, R21: which session wrote the list that is on the draft now. */
export type Proposed = { sessionId: string; sessionName: string | null; at: string; count: number; dropped: number };
/**
 * R13: `daily_syntheses.review`. `dictations` and `readNoteIds` are the record of reviews typed
 * into the page before Amendment 2; nothing writes them now. `seq` is the highest instruction
 * number handed out, so a replaced list never reuses an id.
 */
export type StoredReview = { dictations: Dictation[]; instructions: Instruction[]; readNoteIds: string[]; seq?: number; proposed?: Proposed | null; appliedAt?: string | null; appliedBy?: string | null };

const emptyReview = (): StoredReview => ({ dictations: [], instructions: [], readNoteIds: [] });
const reviewOf = (doc: any): StoredReview => ({ ...emptyReview(), ...(doc?.review ?? {}) });

type TaskLine = { id: string; number: string | null; title: string };
type BoardPerson = { _id: string; username: string; firstName: string; name: string; load: number; cap: number; items: (TaskLine & { status: string })[] };
type BoardGoal = { id: string; number: string | null; title: string; horizon: string; owner: string | null; queued: (TaskLine & { plannedFor: string | null })[] };
export type Board = {
	day: string;
	people: BoardPerson[];
	goals: BoardGoal[];
	unassigned: { goalId: string; goal: string; tasks: TaskLine[] }[];
	proposals: ReviewProposal[];
	heldBack: string[];
	known: ReviewKnown;
	labels: ReviewLabels;
};

const line = (t: any): TaskLine => ({ id: String(t.id ?? t._id), number: t.trackingNumber ?? t.number ?? null, title: String(t.title ?? '') });

/** Everything the review is checked against and worded with, read fresh: the draft's proposals, the people and their lists, the open goals and their queues. */
export async function loadBoard(doc: any): Promise<Board> {
	await connectDB();
	const users: any[] = await User.find({ isActive: { $ne: false } }).select('_id username firstName lastName').sort({ username: 1 }).lean();
	const team = users.filter((u) => u.username && u.username !== SERVICE_USERNAME);
	const plan = await goalsDoor.reviewPlan(dayAfter(doc.day));
	const people: BoardPerson[] = [];
	for (const u of team) {
		const items = await loadPersonList(String(u._id));
		people.push({
			_id: String(u._id),
			username: String(u.username),
			firstName: String(u.firstName ?? '').trim() || String(u.username),
			name: [u.firstName, u.lastName].filter(Boolean).join(' '),
			load: nowLoadOf(items),
			cap: plan.cap,
			items: items.map((i) => ({ ...line(i), status: i.listStatus }))
		});
	}

	const goals: BoardGoal[] = [];
	const allGoals: { id: string; number: string | null; title: string }[] = [];
	try {
		for (const g of await goalsDoor.openGoals()) {
			allGoals.push({ id: g.id, number: g.number, title: g.title });
			if (g.horizon !== 'now') continue;
			const one = await goalsDoor.goalWithTasks(g.id);
			const queued = (one?.tasks ?? []).filter((t) => !t.assignee && !['done', 'dropped'].includes(t.listStatus)).slice(0, QUEUED_PER_GOAL);
			goals.push({ id: g.id, number: g.number, title: g.title, horizon: g.horizon, owner: g.owner?.username ?? null, queued: queued.map((t) => ({ ...line(t), plannedFor: t.plannedFor?.username ?? null })) });
		}
	} catch (e) {
		console.error('[SYNTHESIS] goals for the review unavailable', (e as Error)?.message);
	}

	const proposals: ReviewProposal[] = ((doc.proposals ?? []) as any[]).map((p) => {
		const f = effectivePayload(p);
		return { id: p.id, type: p.type, taskId: p.taskId ?? null, username: f.username ?? null, goalId: p.goalId ?? null, decision: p.decision ?? 'pending', applied: !!p.appliedAt, title: f.title ?? null };
	});
	const heldBack = ((doc.proposals ?? []) as any[]).filter((p) => p.type === 'hold_back' && p.decision === 'accepted' && p.taskId).map((p) => String(p.taskId));

	// Every open task a reviewer could name: on a list, queued under a Now goal, loose, or named by a proposal.
	const tasks = new Map<string, TaskLine>();
	const ownerOf: Record<string, string | null> = {};
	for (const p of people) for (const i of p.items) (tasks.set(i.id, i), (ownerOf[i.id] = p.username));
	for (const g of goals) for (const t of g.queued) (tasks.set(t.id, t), (ownerOf[t.id] = null));
	for (const t of await loadHolding({ limit: HOLDING_READ })) if (!tasks.has(t.id)) (tasks.set(t.id, line(t)), (ownerOf[t.id] = null));
	const missing = [...new Set([...proposals.map((p) => p.taskId), ...plan.unassigned.map((u) => u.taskId)].filter((id): id is string => !!id && !tasks.has(id)))];
	const rows: any[] = missing.length ? await KanbanTask.find({ _id: { $in: missing } }).select('_id trackingNumber title assignee status listStatus archived').lean() : [];
	const labelOnly = new Map<string, TaskLine>();
	for (const t of rows) {
		const status = deriveListStatus(t);
		if (t.archived || status === 'done' || status === 'dropped') labelOnly.set(String(t._id), line(t));
		else (tasks.set(String(t._id), line(t)), (ownerOf[String(t._id)] = t.assignee?.username ?? null));
	}

	const goalById = new Map(allGoals.map((g) => [g.id, g]));
	const groups = new Map<string, TaskLine[]>();
	for (const u of plan.unassigned) {
		const t = tasks.get(u.taskId);
		if (t && goalById.has(u.goalId)) groups.set(u.goalId, [...(groups.get(u.goalId) ?? []), t]);
	}
	const goalWords = (id: string) => `${goalById.get(id)?.number ? `${goalById.get(id)!.number} ` : ''}${goalById.get(id)?.title ?? ''}`.trim();

	const firstNames = new Map<string, string[]>();
	for (const p of people) firstNames.set(p.firstName.toLowerCase(), [...(firstNames.get(p.firstName.toLowerCase()) ?? []), p.username]);
	const byNumber: Record<string, string> = {};
	for (const t of tasks.values()) if (t.number) byNumber[t.number.toUpperCase()] = t.id;
	const known: ReviewKnown = {
		usernames: people.map((p) => p.username),
		byFirstName: Object.fromEntries([...firstNames].filter(([, us]) => us.length === 1).map(([n, us]) => [n, us[0]])),
		proposals,
		taskIds: [...tasks.keys()],
		byNumber,
		ownerOf,
		goalIds: allGoals.map((g) => g.id),
		goalByNumber: Object.fromEntries(allGoals.filter((g) => g.number).map((g) => [g.number!.toUpperCase(), g.id])),
		loadOf: Object.fromEntries(people.map((p) => [p.username, { load: p.load, cap: p.cap }]))
	};
	const labels: ReviewLabels = {
		task: Object.fromEntries([...tasks.values(), ...labelOnly.values()].map((t) => [t.id, t.number || `"${t.title}"`])),
		goal: Object.fromEntries(allGoals.map((g) => [g.id, g.number || `"${g.title}"`])),
		person: Object.fromEntries(people.map((p) => [p.username, p.firstName])),
		proposal: Object.fromEntries(proposals.map((p) => [p.id, p]))
	};
	return { day: doc.day, people, goals, unassigned: [...groups].map(([goalId, list]) => ({ goalId, goal: goalWords(goalId), tasks: list })), proposals, heldBack, known, labels };
}

async function audit(recordId: string, actor: Actor, newData: Record<string, unknown>) {
	await AuditLog.create({ _id: generateId(), tableName: 'daily_syntheses', recordId, action: 'UPDATE', newData: { ...newData, actorId: actor._id }, changedBy: actor.username, changedAt: new Date() });
}

async function openDraft(id: string): Promise<any> {
	const doc: any = await DailySynthesis.findById(id).lean();
	if (!doc || doc.status === 'skipped') throw new SynthesisError('NOT_FOUND', 'That day has no morning draft.');
	if (doc.status === 'reviewed') throw new SynthesisError('REVIEWED', 'This day is already reviewed.');
	if (doc.applyingAt) throw new SynthesisError('BUSY', 'This draft is being applied. Try again in a moment.');
	return doc;
}

/** `sessionId`: the write also requires that this is still the draft's review session. */
async function saveReview(id: string, review: StoredReview, sessionId?: string): Promise<any> {
	const next: any = await DailySynthesis.findOneAndUpdate({ _id: id, status: 'draft', applyingAt: null, ...(sessionId ? { 'reviewSession.id': sessionId } : {}) }, { $set: { review } }, { new: true }).lean();
	if (!next) throw new SynthesisError('BUSY', 'This draft is being applied. Try again in a moment.');
	return next;
}

const seqOf = (review: StoredReview) => Math.max(review.seq ?? 0, ...review.instructions.map((i) => Number(/^i(\d+)$/.exec(i.id)?.[1]) || 0));

/**
 * Amendment 2, R21: the review session's proposed instruction list replaces the one on the draft.
 * Every instruction is checked against the board (checkReview); one that names something unknown
 * is dropped and counted. Lines the reviewer removed stay for the record (R13); ids are never
 * reused. Changes no list and decides no proposal. The caller has checked that `session` is the
 * session recorded on this draft as its review session. Throws MalformedReview when the body is
 * not `{ instructions: [...] }`.
 */
export async function proposeInstructions(id: string, session: { id: string; name: string | null }, raw: unknown): Promise<{ synthesis: Synthesis; taken: (Instruction & { words: string })[]; dropped: number }> {
	await connectDB();
	const doc = await openDraft(id);
	const review = reviewOf(doc);
	const board = await loadBoard(doc);
	const seq = seqOf(review);
	const out = checkReview(raw, board.known, seq);
	const kept = review.instructions.filter((i) => !!i.removedAt || !!i.appliedAt);
	const proposed: Proposed = { sessionId: session.id, sessionName: session.name, at: new Date().toISOString(), count: out.instructions.length, dropped: out.dropped };
	const next = await saveReview(id, { ...review, instructions: [...kept, ...out.instructions], seq: seq + out.instructions.length, proposed }, session.id);
	await audit(id, { _id: `session:${session.id}`, username: `session:${session.name ?? session.id}` }, { event: 'review.propose', sessionId: session.id, instructions: out.instructions.length, dropped: out.dropped });
	return { synthesis: serialize(next), taken: out.instructions.map((i) => ({ ...i, words: instructionWords(i, board.labels) })), dropped: out.dropped };
}

/** R9 "Remove" and "Say It Again": take one instruction (or one unclear sentence) out. It stays on the draft, marked removed (R13). */
export async function removeInstruction(id: string, instructionId: string, actor: Actor): Promise<Synthesis> {
	await connectDB();
	const doc = await openDraft(id);
	const review = reviewOf(doc);
	const hit = review.instructions.find((i) => i.id === instructionId);
	if (!hit) throw new SynthesisError('NOT_FOUND', 'That instruction is not in this draft.');
	if (hit.removedAt || hit.appliedAt) return serialize(doc);
	const at = new Date().toISOString();
	const next = await saveReview(id, { ...review, instructions: review.instructions.map((i) => (i.id === instructionId ? { ...i, removedAt: at, removedBy: actor.username } : i)) });
	await audit(id, actor, { event: 'review.remove', instruction: instructionId, type: hit.type });
	return serialize(next);
}

const reasonOf = (day: string, said: string) => `Morning review ${day}${said ? `: ${said}` : ''}`.slice(0, 500);
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * R11: the instructions, in the fixed order, each through the same service
 * function its button uses. Runs inside applyAccepted's lock. Each result is
 * written to the draft as it happens; a failure is recorded and the next one
 * still runs.
 */
export async function runInstructions(tools: ApplyTools): Promise<void> {
	const { id, day, actor } = tools;
	const fresh: any = await DailySynthesis.findById(id).lean();
	const review = reviewOf(fresh);
	if (!review.instructions.some((i) => isLive(i) && !i.appliedAt)) return;
	const board = await loadBoard(fresh);
	const decisions = decide(board.proposals, review.instructions);
	let instructions = review.instructions;
	const record = async (instructionId: string, patch: Partial<Instruction>) => {
		instructions = instructions.map((i) => (i.id === instructionId ? { ...i, ...patch } : i));
		await DailySynthesis.updateOne({ _id: id }, { $set: { 'review.instructions': instructions } });
	};

	for (const i of applyOrder(review.instructions)) {
		try {
			const bad = stillValid(i, board.known);
			if (bad) throw new SynthesisError('INVALID_INPUT', bad);
			const userId = i.username ? tools.userIdOf(i.username) : null;
			if (i.username && !userId) throw new SynthesisError('INVALID_INPUT', 'That person is not active.');
			let result: string | null = null;
			switch (i.type) {
				case 'goal_move':
					await goalsDoor.moveGoal(i.goalId!, i.payload, actor);
					break;
				case 'goal_owner':
					await goalsDoor.setGoalOwner(i.goalId!, userId!, actor);
					break;
				case 'new_task': {
					const sourceRef = `synthesis:${id}:review:${i.id}`;
					// Asking again after an interruption makes no second task.
					const before: any = await KanbanTask.findOne({ source: SYNTHESIS_SOURCE, sourceRef }).select('_id trackingNumber').lean();
					if (before) {
						result = before.trackingNumber ?? null;
						break;
					}
					const item = await createListItem(
						{ title: i.payload.title!, ...(i.payload.description ? { description: i.payload.description } : {}), ...(i.payload.doneWhen ? { doneWhen: i.payload.doneWhen } : {}), assigneeId: userId, ...(i.goalId ? { goalId: i.goalId } : {}), source: SYNTHESIS_SOURCE, sourceRef },
						actor,
						{ manager: true }
					);
					tools.created(item.id);
					if (userId && userId !== actor._id) tools.given.set(userId, [...(tools.given.get(userId) ?? []), item]);
					result = item.trackingNumber ?? null;
					break;
				}
				case 'plan_for':
					await goalsDoor.setPlannedFor(i.taskId!, userId!, actor);
					break;
				case 'accept':
				case 'accept_all_for':
				case 'accept_all_pulls': {
					const mine = [...decisions.accept].filter(([, by]) => by === i.id).map(([proposalId]) => proposalId);
					const errors: string[] = [];
					for (const proposalId of mine) {
						await tools.setDecision(proposalId, 'accepted');
						const error = await tools.applyProposal(proposalId);
						if (error) errors.push(error);
					}
					if (i.type === 'accept' && !mine.length) result = decisions.held.has(i.proposalId!) ? 'Held' : 'Replaced by a later instruction';
					else if (i.type === 'accept' && errors.length) throw new SynthesisError('INVALID_INPUT', errors[0]);
					else if (i.type !== 'accept') result = `${count(mine.length - errors.length, 'proposal')} applied${errors.length ? `, ${errors.length} failed` : ''}`;
					break;
				}
				case 'give': {
					if (!tools.given.has(userId!)) tools.given.set(userId!, []);
					await assignItem(i.taskId!, userId, actor, { manager: true, given: tools.given.get(userId!) });
					break;
				}
				case 'hold': {
					const pulls = [...decisions.held].filter(([, by]) => by === i.id).map(([proposalId]) => proposalId);
					for (const proposalId of pulls) await tools.setDecision(proposalId, 'rejected');
					result = `${count(pulls.length, 'pull')} held`;
					break;
				}
				case 'reject':
					if (decisions.reject.get(i.proposalId!) === i.id) await tools.setDecision(i.proposalId!, 'rejected');
					else result = 'Replaced by a later instruction';
					break;
				case 'drop_task':
					await setItemStatus(i.taskId!, 'dropped', actor, { reason: reasonOf(day, i.said) });
					break;
				case 'mark_done':
					await setItemStatus(i.taskId!, 'done', actor, { reason: reasonOf(day, i.said) });
					break;
			}
			await record(i.id, { appliedAt: new Date().toISOString(), applyError: null, result });
		} catch (e) {
			if (!['SynthesisError', 'ListError', 'GoalError'].includes((e as any)?.name)) console.error('[SYNTHESIS] review instruction failed', { id, instruction: i.id, error: e });
			const known = ['SynthesisError', 'ListError', 'GoalError'].includes((e as any)?.name);
			await record(i.id, { applyError: (known ? (e as Error).message : 'Something went wrong.').slice(0, 300) });
		}
	}
	await DailySynthesis.updateOne({ _id: id }, { $set: { 'review.appliedAt': new Date().toISOString(), 'review.appliedBy': actor.username } });
}

export type ReviewApplyResult = ApplyResult & { instructions: { applied: number; failed: number } };

/**
 * R11, R12: Apply. The spoken instructions first, then every proposal accepted
 * with a button; the day is marked reviewed and each person whose list changed
 * is told once. Human-only: the route refuses a key caller before this runs.
 */
export async function applyReview(id: string, actor: Actor): Promise<ReviewApplyResult> {
	const out = await applyAccepted(id, actor, { before: runInstructions });
	const done = (out.synthesis.review?.instructions ?? []).filter(isLive);
	return { ...out, instructions: out.alreadyReviewed ? { applied: 0, failed: 0 } : { applied: done.filter((i) => i.appliedAt).length, failed: done.filter((i) => i.applyError && !i.appliedAt).length } };
}

export type ReviewView = {
	/** R1 "By Person", R10: each person's load now and the list they would have after Apply. */
	people: (PersonAfter & { firstName: string; adds: (PersonAfter['adds'][number] & { label: string })[] })[];
	/** R1 "Needs A Person": unassigned queued tasks, grouped by goal. */
	unassigned: { goalId: string; goal: string; tasks: { id: string; number: string | null; title: string }[] }[];
	/** R9: one line per live instruction, in plain words. */
	understood: (Instruction & { words: string })[];
	unclear: Instruction[];
	removed: (Instruction & { words: string })[];
	dictations: Dictation[];
	/** Amendment 2: which session wrote the list shown, and when. */
	proposed: Proposed | null;
	firstNames: Record<string, string>;
};

/** What the review screens show beside the draft. Read only. */
export async function reviewView(s: Synthesis): Promise<ReviewView> {
	await connectDB();
	const doc = { day: s.day, proposals: s.proposals, review: s.review, reviewNoteIds: s.reviewNoteIds };
	const board = await loadBoard(doc);
	const review = reviewOf(doc);
	const after = projectLists(board.people.map((p) => ({ username: p.username, load: p.load, cap: p.cap })), board.proposals, s.status === 'draft' ? review.instructions : [], board.heldBack);
	const worded = (i: Instruction) => ({ ...i, words: instructionWords(i, board.labels) });
	const titleOf = new Map(board.people.flatMap((p) => p.items).map((t) => [t.id, t.title] as const));
	for (const g of board.goals) for (const t of g.queued) titleOf.set(t.id, t.title);
	return {
		people: after.map((a) => ({
			...a,
			firstName: board.labels.person[a.username] ?? a.username,
			adds: a.adds.map((x) => ({ ...x, label: x.taskId ? `${board.labels.task[x.taskId] ?? ''}${titleOf.get(x.taskId) ? ` ${titleOf.get(x.taskId)}` : ''}`.trim() : (x.title ?? '') }))
		})),
		unassigned: board.unassigned,
		understood: review.instructions.filter(isLive).map(worded),
		unclear: review.instructions.filter((i) => i.type === 'unclear' && !i.removedAt),
		removed: review.instructions.filter((i) => i.type !== 'unclear' && !!i.removedAt).map(worded),
		dictations: review.dictations,
		proposed: review.proposed ?? null,
		firstNames: board.labels.person
	};
}
