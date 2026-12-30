/**
 * Nightly synthesis (hub PRD 18 R10): the checks on what the model returns, and
 * on what a reviewer types into Edit. Pure. Nothing the model names is trusted:
 * a proposal about a username or task id that was not in the input is dropped
 * and counted, text is cut to its limit, and there are at most 60 proposals.
 *
 * Hub PRD 25 R6 adds the goal-aware types: a proposal naming a goal that is not
 * an open goal of the input is dropped, and so is a pull that would take a
 * person above their cap. `planProposals` is the draft with no model (R8).
 */
import { GOAL_CHECK_ANSWERS, PROPOSAL_TYPES_V2 as PROPOSAL_TYPES, type ProposalType } from './prompt.js';
import type { DaySummary, Known } from './gather.js';
import { DEFAULT_NOW_CAP, GOAL_TITLE_MAX } from '$lib/shared/goals';

export const CHECK_LIMITS = {
	proposals: 60,
	headline: 300,
	line: 240,
	lines: 8,
	people: 40,
	decisions: 30,
	risks: 20,
	reason: 300,
	title: 120,
	description: 1000,
	doneWhen: 300,
	waitingOn: 120,
	missing: 300,
	order: 10,
	sources: 8,
	output: 600,
	parts: 5,
	goalTasks: 20,
	goals: 40,
	minDays: 0.25,
	maxDays: 10
};

export type SplitPart = { title: string; description?: string; doneWhen?: string };
export type GoalAnswer = (typeof GOAL_CHECK_ANSWERS)[number];
export type ProposalPayload = {
	title?: string;
	description?: string;
	doneWhen?: string;
	waitingOn?: string;
	order?: string[];
	missing?: string;
	username?: string | null;
	// PRD 25.
	/** size: working days, 0.25 to 10. */
	estimateDays?: number;
	/** split: the 2 to 5 tasks that replace the task. */
	parts?: SplitPart[];
	/** pair: the hands-on or routine task that goes with the agent task in `taskId`. */
	otherTaskId?: string;
	/** goal_check: what the night thinks; absent when the plan raised it with no model. */
	outcome?: GoalAnswer;
	/** suggest_goal: what would exist when the goal is done. */
	output?: string;
	/** suggest_goal: the loose tasks that point at it. */
	taskIds?: string[];
	/** add_task under a goal (PRD 25 R21): the task goes first in the goal's queue. */
	front?: boolean;
	/** pull_to_now: true when the pull is the Now plan's own, unchanged (R12 "Accept All Pulls"). */
	fromPlan?: boolean;
	/** assign: true when the task is queued under a goal, so accepting plans it for the person and does not move it. */
	queued?: boolean;
};
export interface Proposal {
	id: string;
	type: ProposalType;
	taskId: string | null;
	username: string | null;
	/** PRD 25: the goal the proposal serves or is about. */
	goalId?: string | null;
	payload: ProposalPayload;
	reason: string;
	sources: string[];
	decision: 'pending' | 'accepted' | 'rejected';
	editedPayload?: ProposalPayload | null;
	appliedAt?: Date | string | null;
	applyError?: string | null;
}

export class MalformedSynthesis extends Error {}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const body = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const lines = (v: unknown) => list(v).map((s) => text(s, CHECK_LIMITS.line)).filter(Boolean).slice(0, CHECK_LIMITS.lines);

/** Which proposal types are about an existing task. */
const NEEDS_TASK: ProposalType[] = ['mark_done', 'follow_up', 'assign', 'move_to_holding', 'set_waiting', 'needs_detail', 'attach_to_goal', 'pull_to_now', 'hold_back', 'size', 'split', 'pair'];
/** Which keep the person they name. */
const KEEPS_USER: ProposalType[] = ['assign', 'reorder', 'add_task', 'pull_to_now', 'hold_back', 'pair'];
/** Which keep the goal they name. */
const KEEPS_GOAL: ProposalType[] = ['add_task', 'attach_to_goal', 'pull_to_now', 'hold_back', 'goal_check'];

function resolver(known: Known) {
	const users = new Map(known.usernames.map((u) => [u.toLowerCase(), u]));
	const tasks = new Set(known.taskIds);
	const goals = new Set(known.goalIds ?? []);
	return {
		/** A goal id as given, or the id behind a GOAL number; null when it is not an open goal of the input. */
		goal: (v: unknown) => {
			const s = text(v, 100);
			if (goals.has(s)) return s;
			const viaNumber = known.goalByNumber?.[s.toUpperCase()];
			return viaNumber && goals.has(viaNumber) ? viaNumber : null;
		},
		user: (v: unknown) => users.get(text(v, 100).toLowerCase()) ?? null,
		/** A task id as given, or the id behind a TASK number. */
		task: (v: unknown) => {
			const s = text(v, 100);
			if (tasks.has(s)) return s;
			const viaNumber = known.byNumber[s.toUpperCase()];
			return viaNumber && tasks.has(viaNumber) ? viaNumber : null;
		}
	};
}

/**
 * Coerce the model's answer into a summary and proposals. Throws
 * MalformedSynthesis when the answer is not the object asked for (the caller
 * retries once, then falls back).
 */
export function checkSynthesis(raw: unknown, known: Known): { summary: DaySummary; proposals: Proposal[]; dropped: number } {
	const r = raw as any;
	if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.headline !== 'string' || !Array.isArray(r.proposals) || !Array.isArray(r.byPerson)) {
		throw new MalformedSynthesis('The answer is not the object the schema describes.');
	}
	const { user, task, goal } = resolver(known);
	const sourceIds = new Set(known.sourceIds);
	const sources = (v: unknown) => [...new Set(list(v).filter((s): s is string => typeof s === 'string' && sourceIds.has(s)))].slice(0, CHECK_LIMITS.sources);

	const seen = new Set<string>();
	const summary: DaySummary = {
		headline: text(r.headline, CHECK_LIMITS.headline),
		byPerson: list(r.byPerson)
			.map((p) => ({ username: user(p?.username), did: lines(p?.did), doing: lines(p?.doing), blocked: lines(p?.blocked), reported: p?.reported !== false }))
			.filter((p): p is DaySummary['byPerson'][number] => !!p.username && !seen.has(p.username) && !!seen.add(p.username))
			.slice(0, CHECK_LIMITS.people),
		decisions: list(r.decisions)
			.map((d) => ({ text: text(d?.text, 400), by: user(d?.by), source: sourceIds.has(d?.source) ? (d.source as string) : null }))
			.filter((d) => d.text)
			.slice(0, CHECK_LIMITS.decisions),
		risks: list(r.risks).map((s) => text(s, 400)).filter(Boolean).slice(0, CHECK_LIMITS.risks)
	};

	// PRD 25 §3: byGoal, for goals in Now only; the number and title are the input's, never the model's.
	const nowGoals = new Set(known.nowGoalIds ?? []);
	const seenGoals = new Set<string>();
	summary.byGoal = list(r.byGoal)
		.map((g) => ({ goalId: goal(g?.goalId), moved: lines(g?.moved), next: lines(g?.next), blocked: lines(g?.blocked) }))
		.filter((g): g is { goalId: string; moved: string[]; next: string[]; blocked: string[] } => !!g.goalId && nowGoals.has(g.goalId) && !seenGoals.has(g.goalId) && !!seenGoals.add(g.goalId))
		.slice(0, CHECK_LIMITS.goals)
		.map((g) => ({ goalId: g.goalId, number: known.goalLabel?.[g.goalId]?.number ?? null, title: known.goalLabel?.[g.goalId]?.title ?? '', moved: g.moved, next: g.next, blocked: g.blocked }));

	let dropped = 0;
	const proposals: Proposal[] = [];
	const goalOf = known.goalOf ?? {};
	const planPulls = known.planPulls ?? [];
	/** Each person's load as the kept pulls add to it. */
	const loads = new Map<string, number>();
	const loadOf = (u: string) => loads.get(u) ?? known.loadOf?.[u]?.load ?? 0;
	const capOf = (u: string) => known.loadOf?.[u]?.cap ?? DEFAULT_NOW_CAP;
	const pulled = new Set<string>();
	for (const p of list(r.proposals)) {
		const type = (PROPOSAL_TYPES as readonly string[]).includes(p?.type) ? (p.type as ProposalType) : null;
		const givenUser = text(p?.username, 100);
		let username = user(givenUser);
		const taskId = task(p?.taskId);
		const givenGoal = text(p?.goalId, 100);
		let goalId = goal(givenGoal);
		const payload: ProposalPayload = {};
		// R6: an unknown person, task or goal drops the proposal.
		let ok = !!type && !(givenUser && !username) && !(givenGoal && !goalId);
		if (ok && NEEDS_TASK.includes(type!) && !taskId) ok = false;
		if (ok) {
			switch (type) {
				case 'follow_up':
					payload.title = text(p.title, CHECK_LIMITS.title);
					if (body(p.description, 1)) payload.description = body(p.description, CHECK_LIMITS.description);
					ok = !!payload.title;
					break;
				case 'add_task':
					payload.title = text(p.title, CHECK_LIMITS.title);
					if (body(p.description, 1)) payload.description = body(p.description, CHECK_LIMITS.description);
					if (text(p.doneWhen, 1)) payload.doneWhen = text(p.doneWhen, CHECK_LIMITS.doneWhen);
					// R21: only under a goal; with no goal there is no queue to be first in.
					if (p.front === true && goalId) payload.front = true;
					ok = !!payload.title;
					break;
				case 'assign':
					ok = !!username && known.ownerOf[taskId!] !== username;
					if (known.ownerOf[taskId!] === null && goalOf[taskId!]) payload.queued = true;
					break;
				case 'attach_to_goal':
					// A loose task only: one that has no goal yet.
					ok = !!goalId && !goalOf[taskId!];
					break;
				case 'pull_to_now': {
					// A queued task (on nobody's list), once, and never above the person's cap.
					ok = !!username && known.ownerOf[taskId!] === null && !pulled.has(taskId!) && loadOf(username!) < capOf(username!);
					if (!ok) break;
					pulled.add(taskId!);
					loads.set(username!, loadOf(username!) + 1);
					goalId = goalOf[taskId!] ?? null;
					if (planPulls.some((x) => x.taskId === taskId && x.username === username)) payload.fromPlan = true;
					break;
				}
				case 'hold_back': {
					// Only a pull the plan holds can be held back; the person is the plan's.
					const planned = planPulls.find((x) => x.taskId === taskId);
					ok = !!planned;
					username = planned?.username ?? null;
					goalId = goalOf[taskId!] ?? null;
					break;
				}
				case 'size': {
					const days = Math.round(Number(p.days) * 4) / 4;
					ok = Number.isFinite(days) && days >= CHECK_LIMITS.minDays && days <= CHECK_LIMITS.maxDays && !(known.sized ?? []).includes(taskId!);
					if (ok) payload.estimateDays = days;
					break;
				}
				case 'split': {
					const parts: SplitPart[] = list(p.parts)
						.map((x) => ({
							title: text(x?.title, CHECK_LIMITS.title),
							...(body(x?.description, 1) ? { description: body(x.description, CHECK_LIMITS.description) } : {}),
							...(text(x?.doneWhen, 1) ? { doneWhen: text(x.doneWhen, CHECK_LIMITS.doneWhen) } : {})
						}))
						.filter((x) => x.title)
						.slice(0, CHECK_LIMITS.parts);
					payload.parts = parts;
					ok = parts.length >= 2;
					break;
				}
				case 'pair': {
					// An agent task and a task that is not agent work, both known, for one person.
					const other = task(p.otherTaskId);
					username = username ?? known.ownerOf[taskId!] ?? null;
					const modes = known.workModeOf ?? {};
					ok = !!other && other !== taskId && !!username && modes[taskId!] === 'agent' && modes[other] !== 'agent';
					if (ok) payload.otherTaskId = other!;
					break;
				}
				case 'goal_check':
					ok = !!goalId && nowGoals.has(goalId) && (GOAL_CHECK_ANSWERS as readonly string[]).includes(p.outcome);
					if (ok) payload.outcome = p.outcome as GoalAnswer;
					break;
				case 'suggest_goal':
					payload.title = text(p.title, GOAL_TITLE_MAX);
					if (text(p.output, 1)) payload.output = text(p.output, CHECK_LIMITS.output);
					// Loose tasks only; the ones the input does not hold are left out.
					payload.taskIds = [...new Set(list(p.taskIds).map(task).filter((t): t is string => !!t && !goalOf[t]))].slice(0, CHECK_LIMITS.goalTasks);
					ok = !!payload.title;
					break;
				case 'move_to_holding':
					ok = known.ownerOf[taskId!] != null;
					break;
				case 'set_waiting':
					payload.waitingOn = text(p.waitingOn, CHECK_LIMITS.waitingOn);
					ok = !!payload.waitingOn;
					break;
				case 'reorder': {
					// Only that person's own open items, in the order given.
					const order = [...new Set(list(p.order).map(task).filter((t): t is string => !!t && known.ownerOf[t] === username))].slice(0, CHECK_LIMITS.order);
					payload.order = order;
					ok = !!username && order.length > 0;
					break;
				}
				case 'needs_detail':
					payload.missing = text(p.missing, CHECK_LIMITS.missing);
					ok = !!payload.missing;
					break;
			}
		}
		if (!ok || proposals.length >= CHECK_LIMITS.proposals) {
			dropped++;
			continue;
		}
		proposals.push({
			id: `p${proposals.length + 1}`,
			type: type!,
			taskId: NEEDS_TASK.includes(type!) ? taskId : null,
			username: KEEPS_USER.includes(type!) ? username : null,
			goalId: KEEPS_GOAL.includes(type!) ? goalId : null,
			payload,
			reason: text(p.reason, CHECK_LIMITS.reason),
			sources: sources(p.sources),
			decision: 'pending'
		});
	}
	return { summary, proposals, dropped };
}

/**
 * R8: the draft's proposals when no model writes them: exactly the Now plan's
 * pulls, then one goal_check per goal the plan says needs one. Nothing else.
 */
export function planProposals(known: Pick<Known, 'planPulls' | 'goalLabel'>, needsCheck: string[] = []): Proposal[] {
	const out: Proposal[] = [];
	const add = (p: Omit<Proposal, 'id' | 'sources' | 'decision'>) => out.length < CHECK_LIMITS.proposals && out.push({ ...p, id: `p${out.length + 1}`, sources: [], decision: 'pending' });
	for (const pull of known.planPulls ?? []) {
		add({ type: 'pull_to_now', taskId: pull.taskId, username: pull.username, goalId: pull.goalId ?? null, payload: { fromPlan: true }, reason: text(pull.reason, CHECK_LIMITS.reason) });
	}
	for (const goalId of [...new Set(needsCheck)]) {
		if (!known.goalLabel?.[goalId]) continue;
		add({ type: 'goal_check', taskId: null, username: null, goalId, payload: {}, reason: 'Nothing is queued under this goal and nothing from it is on a list.' });
	}
	return out;
}

/** The fields a reviewer may change on each type (R19: short line, description, done-when, owner, order). */
export const EDITABLE: Record<ProposalType, (keyof ProposalPayload)[]> = {
	mark_done: [],
	follow_up: ['title', 'description'],
	add_task: ['title', 'description', 'doneWhen', 'username'],
	assign: ['username'],
	move_to_holding: [],
	set_waiting: ['waitingOn'],
	reorder: ['order'],
	needs_detail: ['title', 'description'],
	attach_to_goal: [],
	pull_to_now: ['username'],
	hold_back: [],
	size: ['estimateDays'],
	split: [],
	pair: [],
	goal_check: [],
	suggest_goal: ['title', 'output']
};

/**
 * A reviewer's edit, cut to the fields its type allows. Returns null when
 * nothing usable was sent, and an error string when an owner or task is not
 * one the list knows.
 */
export function checkEdit(type: ProposalType, raw: unknown, known: Pick<Known, 'usernames' | 'taskIds'>): { payload: ProposalPayload | null } | { error: string } {
	if (raw == null) return { payload: null };
	if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Send the edit as an object.' };
	const r = raw as Record<string, unknown>;
	const out: ProposalPayload = {};
	for (const key of EDITABLE[type]) {
		if (r[key] === undefined) continue;
		if (key === 'username') {
			const given = text(r.username, 100);
			if (!given) {
				if (type === 'assign' || type === 'pull_to_now') return { error: 'Pick a person.' };
				out.username = null; // add_task: no owner = holding
				continue;
			}
			const hit = known.usernames.find((u) => u.toLowerCase() === given.toLowerCase());
			if (!hit) return { error: `"${given}" is not an active person.` };
			out.username = hit;
		} else if (key === 'order') {
			const ids = [...new Set(list(r.order).filter((x): x is string => typeof x === 'string' && known.taskIds.includes(x)))].slice(0, CHECK_LIMITS.order);
			if (!ids.length) return { error: 'The order needs at least one open item.' };
			out.order = ids;
		} else if (key === 'estimateDays') {
			const days = Math.round(Number(r.estimateDays) * 4) / 4;
			if (!Number.isFinite(days) || days < CHECK_LIMITS.minDays || days > CHECK_LIMITS.maxDays) return { error: 'Days must be between 0.25 and 10.' };
			out.estimateDays = days;
		} else if (key === 'parts' || key === 'otherTaskId' || key === 'outcome' || key === 'taskIds' || key === 'fromPlan' || key === 'queued' || key === 'front') {
			continue; // never editable
		} else if (key === 'description') {
			out.description = body(r.description, CHECK_LIMITS.description);
		} else {
			const v = text(r[key], type === 'suggest_goal' && key === 'title' ? GOAL_TITLE_MAX : CHECK_LIMITS[key]);
			if (!v && (key === 'title' || key === 'waitingOn') && type !== 'needs_detail') return { error: key === 'title' ? 'The short line cannot be empty.' : 'Say what it is waiting on.' };
			out[key] = v;
		}
	}
	return { payload: Object.keys(out).length ? out : null };
}
