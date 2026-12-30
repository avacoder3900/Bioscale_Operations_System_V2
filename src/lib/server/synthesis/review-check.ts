/**
 * Morning review by voice (hub PRD 30 R8 to R11): the checks on what the model
 * understood, the plain words each instruction is shown back in, the order
 * instructions are applied in, and the list each person would have after
 * Apply. Pure: no database, no model.
 *
 * Nothing the model names is trusted. An instruction about a proposal, task,
 * goal or person that is not in `known` is dropped and counted, text is cut to
 * its limit, and `stillValid` asks the same questions again right before Apply.
 */
import { isHorizon, type Horizon } from '$lib/shared/goals';
import { INSTRUCTION_TYPES, type InstructionType } from './review-prompt.js';

export const REVIEW_LIMITS = { instructions: 60, said: 300, title: 120, description: 1000, doneWhen: 300, dictation: 8000, maxRank: 200 };

export type ReviewProposal = { id: string; type: string; taskId: string | null; username: string | null; goalId?: string | null; decision: 'pending' | 'accepted' | 'rejected'; applied: boolean; title?: string | null };

/** What an answer is checked against: only what was in the model's input. */
export interface ReviewKnown {
	usernames: string[];
	/** A first name (lower case) → username, where exactly one person has it. */
	byFirstName?: Record<string, string>;
	proposals: ReviewProposal[];
	/** Open tasks: on a list, queued under a goal, or loose. */
	taskIds: string[];
	/** 'TASK-123' → task id. */
	byNumber: Record<string, string>;
	/** task id → owner's username; null when it is on nobody's list. */
	ownerOf: Record<string, string | null>;
	/** Open goals. */
	goalIds: string[];
	/** 'GOAL-011' → goal id. */
	goalByNumber: Record<string, string>;
	/** username → Now load and cap. */
	loadOf: Record<string, { load: number; cap: number }>;
}

export type InstructionPayload = { title?: string; description?: string; doneWhen?: string; horizon?: Horizon; rank?: number };
export interface Instruction {
	/** 'i1' …, stable inside one draft. */
	id: string;
	type: InstructionType;
	/** The reviewer's words it came from. */
	said: string;
	proposalId: string | null;
	taskId: string | null;
	username: string | null;
	goalId: string | null;
	payload: InstructionPayload;
	/** The reviewer goes over this person's cap on purpose (R7), or the check found that it does. */
	overCap: boolean;
	removedAt?: string | Date | null;
	removedBy?: string | null;
	appliedAt?: string | Date | null;
	applyError?: string | null;
	/** One short line saying what Apply did. */
	result?: string | null;
}

export class MalformedReview extends Error {}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const body = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

/** What each type must name. */
const NEEDS: Record<InstructionType, ('proposal' | 'task' | 'user' | 'goal')[]> = {
	accept: ['proposal'],
	reject: ['proposal'],
	accept_all_for: ['user'],
	accept_all_pulls: [],
	give: ['task', 'user'],
	plan_for: ['task', 'user'],
	new_task: [],
	hold: ['user'],
	goal_move: ['goal'],
	goal_owner: ['goal', 'user'],
	drop_task: ['task'],
	mark_done: ['task'],
	unclear: []
};

function resolver(known: ReviewKnown) {
	const users = new Map(known.usernames.map((u) => [u.toLowerCase(), u]));
	const tasks = new Set(known.taskIds);
	const goals = new Set(known.goalIds);
	const proposals = new Map(known.proposals.map((p) => [p.id, p]));
	return {
		user: (v: unknown) => {
			const s = text(v, 100).toLowerCase();
			return users.get(s) ?? (known.byFirstName?.[s] && users.get(known.byFirstName[s].toLowerCase())) ?? null;
		},
		task: (v: unknown) => {
			const s = text(v, 100);
			if (tasks.has(s)) return s;
			const viaNumber = known.byNumber[s.toUpperCase()];
			return viaNumber && tasks.has(viaNumber) ? viaNumber : null;
		},
		goal: (v: unknown) => {
			const s = text(v, 100);
			if (goals.has(s)) return s;
			const viaNumber = known.goalByNumber[s.toUpperCase()];
			return viaNumber && goals.has(viaNumber) ? viaNumber : null;
		},
		/** A proposal of the draft that is still open to a decision. */
		proposal: (v: unknown) => {
			const p = proposals.get(text(v, 40));
			return p && !p.applied ? p.id : null;
		}
	};
}

/**
 * R8: coerce the model's answer into instructions. One that names an unknown
 * proposal, task, goal or person, or lacks what its type needs, is dropped and
 * counted. `unclear` sentences are kept as they are. Ids continue from
 * `startAt` (the instructions the draft already holds). Throws MalformedReview
 * when the answer is not the object asked for.
 */
export function checkReview(raw: unknown, known: ReviewKnown, startAt = 0): { instructions: Instruction[]; dropped: number } {
	const r = raw as any;
	if (!r || typeof r !== 'object' || Array.isArray(r) || !Array.isArray(r.instructions)) throw new MalformedReview('The answer is not the object the schema describes.');
	const res = resolver(known);
	const out: Instruction[] = [];
	const seen = new Set<string>();
	let dropped = 0;
	for (const x of r.instructions) {
		const type = (INSTRUCTION_TYPES as readonly string[]).includes(x?.type) ? (x.type as InstructionType) : null;
		const said = text(x?.said, REVIEW_LIMITS.said);
		const needs = type ? NEEDS[type] : [];
		const proposalId = needs.includes('proposal') ? res.proposal(x?.proposalId) : null;
		const taskId = needs.includes('task') ? res.task(x?.taskId) : null;
		// A new task may name a person and a goal; when it names one that is not known, it is dropped, not quietly made loose.
		const optional = type === 'new_task';
		const givenUser = text(x?.username, 100);
		const givenGoal = text(x?.goalId, 100);
		const username = needs.includes('user') || (optional && givenUser) ? res.user(givenUser) : null;
		const goalId = needs.includes('goal') || (optional && givenGoal) ? res.goal(givenGoal) : null;
		const payload: InstructionPayload = {};
		let ok = !!type;
		if (ok && needs.includes('proposal') && !proposalId) ok = false;
		if (ok && needs.includes('task') && !taskId) ok = false;
		if (ok && (needs.includes('user') || (optional && givenUser)) && !username) ok = false;
		if (ok && (needs.includes('goal') || (optional && givenGoal)) && !goalId) ok = false;
		if (ok) {
			switch (type) {
				case 'new_task':
					payload.title = text(x.title, REVIEW_LIMITS.title);
					if (body(x.description, 1)) payload.description = body(x.description, REVIEW_LIMITS.description);
					if (text(x.doneWhen, 1)) payload.doneWhen = text(x.doneWhen, REVIEW_LIMITS.doneWhen);
					ok = !!payload.title;
					break;
				case 'goal_move': {
					if (isHorizon(x.horizon)) payload.horizon = x.horizon;
					const rank = Math.round(Number(x.rank));
					if (Number.isFinite(rank) && rank >= 1 && rank <= REVIEW_LIMITS.maxRank) payload.rank = rank;
					ok = !!payload.horizon || !!payload.rank;
					break;
				}
				case 'give':
					ok = known.ownerOf[taskId!] !== username; // already theirs: nothing to do
					break;
				case 'plan_for':
					ok = known.ownerOf[taskId!] == null; // only a task on nobody's list waits for a person
					break;
				case 'unclear':
					ok = !!said;
					break;
			}
		}
		const key = JSON.stringify([type, proposalId, taskId, username, goalId, payload, type === 'unclear' ? said : '']);
		if (!ok || seen.has(key) || out.length >= REVIEW_LIMITS.instructions) {
			if (!ok || out.length >= REVIEW_LIMITS.instructions) dropped++;
			continue;
		}
		seen.add(key);
		const load = username ? known.loadOf[username] : undefined;
		out.push({
			id: `i${startAt + out.length + 1}`,
			type: type!,
			said,
			proposalId,
			taskId,
			username,
			goalId,
			payload,
			overCap: (type === 'give' || (type === 'new_task' && !!username)) && (x.overCap === true || (!!load && load.load + 1 > load.cap))
		});
	}
	return { instructions: out, dropped };
}

/**
 * The second check, right before Apply: null when the instruction still names
 * only things that exist, else why it cannot be applied.
 */
export function stillValid(i: Instruction, known: ReviewKnown): string | null {
	const res = resolver(known);
	if (!(INSTRUCTION_TYPES as readonly string[]).includes(i.type) || i.type === 'unclear') return 'This is not an instruction.';
	const needs = NEEDS[i.type];
	if (needs.includes('proposal') && (!i.proposalId || res.proposal(i.proposalId) !== i.proposalId)) return 'That proposal is no longer open.';
	if (needs.includes('task') && (!i.taskId || res.task(i.taskId) !== i.taskId)) return 'That task is no longer open.';
	if ((needs.includes('user') || i.username) && (!i.username || res.user(i.username) !== i.username)) return 'That person is not active.';
	if ((needs.includes('goal') || i.goalId) && (!i.goalId || res.goal(i.goalId) !== i.goalId)) return 'That goal is no longer open.';
	if (i.type === 'new_task' && !text(i.payload?.title, REVIEW_LIMITS.title)) return 'The task has no short line.';
	if (i.type === 'goal_move' && !isHorizon(i.payload?.horizon) && !(Number(i.payload?.rank) >= 1)) return 'It does not say where the goal goes.';
	return null;
}

/** An instruction that still counts: not unclear, not removed. */
export const isLive = (i: Instruction) => i.type !== 'unclear' && !i.removedAt;

/** R11: goal changes, new tasks, plan_for, accepts and gives, holds, the rest. */
const STAGE: Record<InstructionType, number> = {
	goal_move: 0,
	goal_owner: 0,
	new_task: 1,
	plan_for: 2,
	accept: 3,
	accept_all_for: 3,
	accept_all_pulls: 3,
	give: 3,
	hold: 4,
	reject: 5,
	drop_task: 5,
	mark_done: 5,
	unclear: 9
};

/** The live instructions that are not applied yet, in the fixed order of R11; inside a stage, in the order said. */
export function applyOrder(instructions: Instruction[]): Instruction[] {
	return instructions
		.map((i, at) => ({ i, at }))
		.filter(({ i }) => isLive(i) && !i.appliedAt)
		.sort((a, b) => STAGE[a.i.type] - STAGE[b.i.type] || a.at - b.at)
		.map(({ i }) => i);
}

export type Decisions = {
	/** proposal id → the instruction that accepts it. */
	accept: Map<string, string>;
	/** proposal id → the instruction that rejects it. */
	reject: Map<string, string>;
	/** proposal id (a pull) → the hold that keeps it off the list. */
	held: Map<string, string>;
	/** usernames who get nothing new today. */
	holding: Set<string>;
};

/**
 * What the live instructions decide about the draft's proposals. One proposal
 * named on its own beats a general remark; of two that name the same proposal
 * the later one counts. A hold keeps every pull for that person off their list
 * unless that one pull was accepted by name.
 */
export function decide(proposals: ReviewProposal[], instructions: Instruction[]): Decisions {
	const open = proposals.filter((p) => !p.applied);
	const live = instructions.filter(isLive);
	const accept = new Map<string, string>();
	const reject = new Map<string, string>();
	const named = new Set<string>();
	for (const i of live) {
		if (i.type === 'accept_all_pulls') for (const p of open) if (p.type === 'pull_to_now' && p.decision === 'pending') accept.set(p.id, i.id);
		if (i.type === 'accept_all_for') for (const p of open) if (p.username === i.username && p.decision === 'pending') accept.set(p.id, i.id);
	}
	for (const i of live) {
		if (!i.proposalId || !open.some((p) => p.id === i.proposalId)) continue;
		if (i.type === 'accept') {
			accept.set(i.proposalId, i.id);
			reject.delete(i.proposalId);
			named.add(i.proposalId);
		} else if (i.type === 'reject') {
			reject.set(i.proposalId, i.id);
			accept.delete(i.proposalId);
			named.delete(i.proposalId);
		}
	}
	const holding = new Set<string>();
	const held = new Map<string, string>();
	for (const i of live) {
		if (i.type !== 'hold' || !i.username) continue;
		holding.add(i.username);
		for (const p of open) {
			if (p.type !== 'pull_to_now' || p.username !== i.username || named.has(p.id) || p.decision === 'rejected' || reject.has(p.id)) continue;
			if (p.decision === 'accepted' || accept.has(p.id)) {
				held.set(p.id, i.id);
				accept.delete(p.id);
			}
		}
	}
	return { accept, reject, held, holding };
}

export type PersonAfter = { username: string; now: number; cap: number; after: number; room: number; over: boolean; held: boolean; adds: { taskId: string | null; title: string | null; from: 'pull' | 'give' | 'new' }[] };

/**
 * R10: the list each person would have after Apply: what counts on it now, plus
 * the pulls that are accepted (by a button or by what was said) and not held,
 * the tasks given to them and the new tasks made for them.
 */
export function projectLists(people: { username: string; load: number; cap: number }[], proposals: ReviewProposal[], instructions: Instruction[], heldBackTaskIds: string[] = []): PersonAfter[] {
	const d = decide(proposals, instructions);
	const heldBack = new Set(heldBackTaskIds);
	return people.map((person) => {
		const adds: PersonAfter['adds'] = [];
		for (const p of proposals) {
			if (p.type !== 'pull_to_now' || p.applied || p.username !== person.username || !p.taskId) continue;
			if (d.reject.has(p.id) || d.held.has(p.id) || heldBack.has(p.taskId)) continue;
			if (p.decision === 'accepted' || d.accept.has(p.id)) adds.push({ taskId: p.taskId, title: null, from: 'pull' });
		}
		for (const i of instructions.filter((x) => isLive(x) && !x.appliedAt && x.username === person.username)) {
			if (i.type === 'give' && i.taskId && !adds.some((a) => a.taskId === i.taskId)) adds.push({ taskId: i.taskId, title: null, from: 'give' });
			if (i.type === 'new_task') adds.push({ taskId: null, title: i.payload.title ?? '', from: 'new' });
		}
		const after = person.load + adds.length;
		return { username: person.username, now: person.load, cap: person.cap, after, room: Math.max(0, person.cap - after), over: after > person.cap, held: d.holding.has(person.username), adds };
	});
}

/** What the plain words are built from: handles a person would say (R2). */
export type ReviewLabels = {
	/** task id → 'TASK-123' (or its title when it has no number). */
	task: Record<string, string>;
	/** goal id → 'GOAL-011'. */
	goal: Record<string, string>;
	/** username → first name. */
	person: Record<string, string>;
	proposal: Record<string, { type: string; taskId: string | null; username: string | null; goalId?: string | null; title?: string | null }>;
};

const HORIZON_WORD: Record<string, string> = { now: 'Now', next: 'Next', later: 'Later' };

/** R9: one instruction in plain words ("Put TASK-123 on Rachel's list"). */
export function instructionWords(i: Pick<Instruction, 'type' | 'said' | 'proposalId' | 'taskId' | 'username' | 'goalId' | 'payload'>, labels: ReviewLabels): string {
	const task = (id: string | null | undefined) => (id && labels.task[id]) || 'a task';
	const goal = (id: string | null | undefined) => (id && labels.goal[id]) || 'a goal';
	const person = (u: string | null | undefined) => (u && (labels.person[u] || u)) || 'someone';
	const own = (u: string | null | undefined) => `${person(u)}'s`;
	const proposal = (id: string | null) => {
		const p = id ? labels.proposal[id] : null;
		if (!p) return 'a proposal';
		switch (p.type) {
			case 'pull_to_now':
				return `the pull of ${task(p.taskId)} for ${person(p.username)}`;
			case 'mark_done':
				return `marking ${task(p.taskId)} done`;
			case 'follow_up':
				return `the follow-up to ${task(p.taskId)}`;
			case 'add_task':
				return `the new task "${p.title ?? ''}"`;
			case 'assign':
				return `${task(p.taskId)} for ${person(p.username)}`;
			case 'move_to_holding':
				return `moving ${task(p.taskId)} to holding`;
			case 'set_waiting':
				return `setting ${task(p.taskId)} waiting`;
			case 'reorder':
				return `the new order of ${own(p.username)} list`;
			case 'needs_detail':
				return `the note on ${task(p.taskId)}`;
			case 'attach_to_goal':
				return `${task(p.taskId)} under ${goal(p.goalId)}`;
			case 'hold_back':
				return `holding back ${task(p.taskId)}`;
			case 'size':
				return `the size of ${task(p.taskId)}`;
			case 'split':
				return `the split of ${task(p.taskId)}`;
			case 'pair':
				return `the pair with ${task(p.taskId)}`;
			case 'goal_check':
				return `the check of ${goal(p.goalId)}`;
			case 'suggest_goal':
				return `the suggested goal "${p.title ?? ''}"`;
			default:
				return 'a proposal';
		}
	};
	switch (i.type) {
		case 'accept':
			return `Accept ${proposal(i.proposalId)}`;
		case 'reject':
			return `Reject ${proposal(i.proposalId)}`;
		case 'accept_all_for':
			return `Accept everything proposed for ${person(i.username)}`;
		case 'accept_all_pulls':
			return 'Accept every pull';
		case 'give':
			return `Put ${task(i.taskId)} on ${own(i.username)} list`;
		case 'plan_for':
			return `Plan ${task(i.taskId)} for ${person(i.username)}`;
		case 'new_task':
			return `New task "${i.payload?.title ?? ''}"${i.goalId ? ` under ${goal(i.goalId)}` : ''}${i.username ? ` for ${person(i.username)}` : ''}`;
		case 'hold':
			return `Hold everything new for ${person(i.username)} today`;
		case 'goal_move': {
			const to = [i.payload?.horizon ? HORIZON_WORD[i.payload.horizon] : '', i.payload?.rank ? `rank ${i.payload.rank}` : ''].filter(Boolean).join(', ');
			return `Move ${goal(i.goalId)} to ${to || 'a new place'}`;
		}
		case 'goal_owner':
			return `Make ${person(i.username)} the owner of ${goal(i.goalId)}`;
		case 'drop_task':
			return `Drop ${task(i.taskId)}`;
		case 'mark_done':
			return `Mark ${task(i.taskId)} done`;
		case 'unclear':
			return i.said;
	}
}

/** What was said, made safe to sit inside a <dictation> block: no angle brackets, one run of text, cut to the limit. */
export function cleanDictation(v: unknown): string {
	return (typeof v === 'string' ? v : '')
		.replace(/[<>]/g, ' ')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
		.replace(/[ \t]+/g, ' ')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
		.slice(0, REVIEW_LIMITS.dictation);
}
