/**
 * Nightly synthesis (hub PRD 18 §2): turning one lab day's records into the
 * input of the nightly call, and the plain summary used when no model writes
 * it. Pure — no database, no model call. Tested in gather.test.ts.
 *
 * Inputs are lean rows from voice_memos, planning_documents (draft plan
 * titles), agent_sessions, hub_session_notes, audit_log (list changes only) and
 * kanban_tasks. Every item that goes in gets a short id ('n1', 'h3', 'c12') the
 * model cites in `sources`.
 *
 * Hub PRD 25 §2 adds what the night needs to know about goals: the open goals
 * in Now and Next with their queued tasks (`<goals>`), tomorrow's Now plan
 * (`<now_plan>`), holding tasks with no goal (`<loose>`, in place of the old
 * `<holding>`), the caps and each person's load (`<caps>`), and the goal number
 * on every list line. With no goal data the blocks are there and empty.
 */
import type { GoalCounts, GoalTask, GoalView, NowPlan } from '$lib/shared/goals';
import { DEFAULT_ACTIVE_GOAL_CAP, DEFAULT_LATER_FLAG_DAYS, DEFAULT_NOW_CAP } from '$lib/shared/goals';
import { labDay } from '../voice-memos/checkin.js';
import { parseCommit } from '../list/activity-logic.js';

/** R8: the whole user message is at most this many bytes. */
export const MAX_INPUT_BYTES = 120 * 1024;
export const LIMITS = {
	holding: 80, // R5; PRD 25 R3: loose tasks sent, flagged first
	goals: 40, // PRD 25 R1: open goals in Now and Next
	goalTasks: 30, // queued tasks sent per goal
	planLines: 80, // PRD 25 R2: pulls and skipped tasks sent
	listItems: 60, // open items sent per person
	meetings: 20,
	trail: 120,
	trailChars: 2000,
	listChanges: 300,
	commits: 200,
	cutFloor: 400 // a transcript is never cut below this many characters
};

export type Person = { _id: string; username: string };

export interface RawDay {
	day: string;
	people: Person[];
	/** voice_memos recorded around the day (the function keeps the ones on it). */
	memos: any[];
	/** { _id, title } of the draft plans the day's meetings produced. */
	plans: any[];
	/** agent_sessions that ended on the day, with their receipt. */
	sessions: any[];
	/** hub_session_notes rows of the day (PRD 17); [] when the collection does not exist. */
	sessionNotes: any[];
	/** audit_log rows of the day for list changes (tableName kanban_tasks, via list). */
	audits: any[];
	/** Each person's open items in list order (ListItem rows from the list service). */
	lists: { username: string; items: any[] }[];
	/** Holding items, newest first (ListItem rows). */
	holding: any[];
	/** Titles for tasks the audit rows or sessions name that are not open any more. */
	otherTasks?: any[];
	/** PRD 25 R1: every open goal with its tasks (the function keeps Now and Next). */
	goals?: GoalInput[];
	/** PRD 25 R2: the deterministic plan for tomorrow (`buildNowPlan`); null when there are no goals. */
	nowPlan?: NightPlan | null;
	/** PRD 25 R4: the three settings (`goalCaps()`). */
	caps?: Caps | null;
	/** When the night runs: for a loose task's age and its flag. */
	now?: Date | string | null;
	/** PRD 25 R19: how estimates have held up (`sizeAccuracy`, PRD 23 R20) and the recent finished tasks that had both numbers. */
	sizeHistory?: SizeHistoryRaw | null;
}

/** PRD 23 R20: the median of actual over estimate, and how many tasks it is from. Above 1 = work runs longer than estimated. */
export type SizeAccuracy = { ratio: number | null; count: number };
export type SizeHistoryRaw = {
	team?: SizeAccuracy | null;
	people?: ({ username: string } & SizeAccuracy)[];
	/** Finished tasks, newest first. */
	recent?: { number?: string | null; trackingNumber?: string | null; title?: string | null; owner?: string | null; estimateDays?: unknown; actualDays?: unknown }[];
};
export type SizeHistory = {
	team: SizeAccuracy;
	people: ({ username: string } & SizeAccuracy)[];
	recent: { number: string | null; title: string; owner: string | null; estimateDays: number; actualDays: number }[];
};
export const SIZE_HISTORY_TASKS = 20;
const NO_ACCURACY: SizeAccuracy = { ratio: null, count: 0 };
const accuracy = (a: Partial<SizeAccuracy> | null | undefined): SizeAccuracy => {
	const count = typeof a?.count === 'number' && a.count > 0 ? Math.floor(a.count) : 0;
	const ratio = count && typeof a?.ratio === 'number' && Number.isFinite(a.ratio) && a.ratio > 0 ? Math.round(a.ratio * 100) / 100 : null;
	return ratio === null ? { ...NO_ACCURACY } : { ratio, count };
};
/** R19: the block as the model sees it. People with no finished, sized task are left out; at most 20 tasks. */
export function sizeHistoryOf(raw: SizeHistoryRaw | null | undefined, usernames: readonly string[]): SizeHistory {
	const known = new Map(usernames.map((u) => [u.toLowerCase(), u]));
	const days = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0);
	return {
		team: accuracy(raw?.team),
		people: (raw?.people ?? [])
			.map((p) => ({ username: known.get(String(p?.username ?? '').toLowerCase()) ?? '', ...accuracy(p) }))
			.filter((p) => p.username && p.count > 0),
		recent: (raw?.recent ?? [])
			.map((t) => ({ number: (t?.number ?? t?.trackingNumber ?? null) as string | null, title: clip(oneLine(t?.title), 140), owner: known.get(String(t?.owner ?? '').toLowerCase()) ?? null, estimateDays: days(t?.estimateDays), actualDays: days(t?.actualDays) }))
			.filter((t) => t.title && t.estimateDays > 0 && t.actualDays > 0)
			.slice(0, SIZE_HISTORY_TASKS)
	};
}

export type GoalInput = { goal: GoalView; tasks: GoalTask[] };
/** The contract's NowPlan; `skipped` is carried when the plan gives it (PRD 23 R6). */
export type NightPlan = NowPlan & { skipped?: { taskId: string; reason: string; goalId?: string | null }[] };
export type Caps = { now: number; activeGoals: number; laterFlagDays: number };
const NO_COUNTS: GoalCounts = { queued: 0, onLists: 0, doing: 0, waiting: 0, done: 0, dropped: 0 };
export const DEFAULT_CAPS: Caps = { now: DEFAULT_NOW_CAP, activeGoals: DEFAULT_ACTIVE_GOAL_CAP, laterFlagDays: DEFAULT_LATER_FLAG_DAYS };

export type ListLine = { taskId: string; number: string | null; title: string; status: string; doneWhen: string | null; waitingOn: string | null; waitingReason: string | null; goal: string | null };
export type GoalLine = {
	goalId: string;
	number: string | null;
	title: string;
	output: string | null;
	owner: string | null;
	horizon: 'now' | 'next';
	rank: number;
	cycle: number;
	counts: GoalCounts;
	queued: { taskId: string; number: string | null; title: string; plannedFor: string | null; workMode: string; estimateDays: number | null; missing: string[] }[];
};
export type LooseLine = { taskId: string; number: string | null; title: string; distance: 'next' | 'later'; ageDays: number | null; flagged: boolean; pendingFor: string | null };
export type PlanInput = {
	day: string;
	pulls: { taskId: string; task: string | null; username: string; goalId: string | null; reason: string }[];
	skipped: { taskId: string; task: string | null; reason: string }[];
	overCap: { username: string; open: number; cap: number }[];
	needsCheck: string[];
};
export type CapsInput = { nowCap: number; activeGoalCap: number; laterFlagDays: number; people: { username: string; load: number; activeGoals: number; overCap: boolean }[] };

export interface DayInput {
	day: string;
	eodNotes: { id: string; speaker: string | null; text: string }[];
	spikes: { id: string; speaker: string | null; title: string | null; text: string }[];
	meetings: { id: string; title: string; decisions: string[]; openQuestions: string[]; looseTasks: { title: string; owner: string | null }[]; draftPlans: string[] }[];
	sessionTrail: { id: string; kind: string; session: string | null; task: string | null; taskId: string | null; by: string | null; text: string }[];
	listChanges: { id: string; change: string; task: string | null; taskId: string; by: string | null; detail: string | null }[];
	commits: { id: string; session: string | null; task: string | null; taskId: string | null; by: string | null; hash: string | null; subject: string }[];
	lists: { username: string; items: ListLine[] }[];
	goals: GoalLine[];
	nowPlan: PlanInput;
	/** PRD 23 R21 (rule 19): queued tasks under Now goals that no person is named for. They wait for the morning review. */
	unassigned?: { taskId: string; task: string | null; goalId: string }[];
	loose: LooseLine[];
	caps: CapsInput;
	/** PRD 25 R19. */
	sizeHistory: SizeHistory;
	noNoteFrom: string[];
	inputCut: boolean;
}

/** What the model's answer is checked against. */
export interface Known {
	usernames: string[];
	/** Open and holding task ids. */
	taskIds: string[];
	/** 'TASK-123' → task id, for an answer that names the number in place of the id. */
	byNumber: Record<string, string>;
	/** task id → owner's username (null in holding). */
	ownerOf: Record<string, string | null>;
	sourceIds: string[];
	/** PRD 25. Open goal ids (any distance): the only goals a proposal may name. */
	goalIds?: string[];
	/** 'GOAL-001' → goal id. */
	goalByNumber?: Record<string, string>;
	/** goal id → number and title, for the stored summary. */
	goalLabel?: Record<string, { number: string | null; title: string }>;
	/** Goals in Now. */
	nowGoalIds?: string[];
	/** task id → its goal's id; absent or null = no goal. */
	goalOf?: Record<string, string | null>;
	/** username → Now load today and the cap (PRD 23 R2). */
	loadOf?: Record<string, { load: number; cap: number }>;
	/** The Now plan's pulls. */
	planPulls?: { taskId: string; username: string; goalId: string | null; reason: string }[];
	/** task id → work mode. */
	workModeOf?: Record<string, string>;
	/** Tasks that already have an estimate. */
	sized?: string[];
}

/** PRD 23 R2: what counts toward the cap: on the list or being done; not routine, not a review item, not waiting. */
export function nowLoadOf(items: any[]): number {
	return (items ?? []).filter((t) => t && ['on_list', 'doing'].includes(String(t.listStatus ?? 'on_list')) && !t.routine && !t.review).length;
}

const oneLine = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`);
const orNull = (s: unknown) => oneLine(s) || null;
const strings = (v: unknown, max = 40): string[] => (Array.isArray(v) ? v.map(oneLine).filter(Boolean).slice(0, max) : []);
const within = (d: unknown, day: string) => !!d && !isNaN(new Date(d as any).getTime()) && labDay(new Date(d as any)) === day;
const time = (d: unknown) => (d ? new Date(d as any).getTime() || 0 : 0);
const label = (t: any) => (t ? `${t.trackingNumber ? `${t.trackingNumber} ` : ''}${oneLine(t.title)}`.trim() || null : null);

const idOf = (t: any) => String(t?.id ?? t?._id ?? '');
/** Routine chores and the system's own reminders (review items) are not work the model should propose on. */
const isWork = (t: any) => !!t && !!idOf(t) && !!oneLine(t.title) && !t.routine && !String(t.source ?? '').startsWith('system:');

/** A list change worth telling the model about, in a word; null for the rest (edits, reorders, notes). */
export function changeOf(row: any): { change: string; detail: string | null } | null {
	const d = row?.newData ?? {};
	switch (d.event) {
		case 'list.create':
			return { change: 'created', detail: d.assignee ? `on ${d.assignee}'s list` : 'in holding' };
		case 'list.status':
			if (d.to === 'done') return { change: 'done', detail: orNull(d.reason) };
			if (d.to === 'dropped') return { change: 'dropped', detail: orNull(d.reason) };
			if (d.to === 'waiting') return { change: 'set_waiting', detail: orNull([d.waitingOn && `on ${d.waitingOn}`, d.reason].filter(Boolean).join(': ')) };
			if (d.to === 'doing') return { change: 'started', detail: null };
			return null;
		case 'list.assign':
			if (d.kind === 'holding' || !d.to) return { change: 'moved_to_holding', detail: d.from ? `from ${d.from}` : null };
			return { change: 'reassigned', detail: `${d.from ?? 'holding'} to ${d.to}` };
		case 'list.follow_up':
			return { change: 'followed_up', detail: orNull(d.followedBy?.title) };
		default:
			return null;
	}
}

/**
 * Sort one lab day's records into the input for the nightly call. Deleted notes
 * and notes with no words are left out. A meeting contributes its parsed parts,
 * never its transcript (R1).
 */
export function buildInput(raw: RawDay): { input: DayInput; known: Known; sourceLines: { id: string; label: string; text: string }[] } {
	const day = raw.day;
	const people = (raw.people ?? []).filter((p) => p?.username);
	const usernames = people.map((p) => p.username);
	const isPerson = new Set(usernames.map((u) => u.toLowerCase()));
	const sourceLines: { id: string; label: string; text: string }[] = [];
	const counters: Record<string, number> = {};
	const id = (prefix: string, lbl: string, text: string) => {
		counters[prefix] = (counters[prefix] ?? 0) + 1;
		const ref = `${prefix}${counters[prefix]}`;
		sourceLines.push({ id: ref, label: clip(oneLine(lbl), 120), text: clip(oneLine(text), 400) });
		return ref;
	};

	const taskById = new Map<string, any>();
	const rawLoose = new Map<string, any>();
	for (const t of [...(raw.otherTasks ?? []), ...(raw.holding ?? []), ...(raw.lists ?? []).flatMap((l) => l.items ?? [])]) if (idOf(t)) taskById.set(idOf(t), t);
	for (const g of raw.goals ?? []) for (const t of g?.tasks ?? []) if (idOf(t) && !taskById.has(idOf(t))) taskById.set(idOf(t), t);

	const caps: Caps = { ...DEFAULT_CAPS, ...(raw.caps ?? {}) };
	const input: DayInput = {
		day,
		eodNotes: [],
		spikes: [],
		meetings: [],
		sessionTrail: [],
		listChanges: [],
		commits: [],
		lists: [],
		goals: [],
		nowPlan: { day, pulls: [], skipped: [], overCap: [], needsCheck: [] },
		loose: [],
		caps: { nowCap: caps.now, activeGoalCap: caps.activeGoals, laterFlagDays: caps.laterFlagDays, people: [] },
		sizeHistory: { team: { ...NO_ACCURACY }, people: [], recent: [] },
		noNoteFrom: [],
		inputCut: false
	};

	// R1: voice notes.
	const planTitle = new Map((raw.plans ?? []).map((p: any) => [String(p._id), oneLine(p.title)]));
	const memos = (raw.memos ?? []).filter((m) => m && !m.sourceDeletedAt && within(m.recordedAt, day)).sort((a, b) => time(a.recordedAt) - time(b.recordedAt));
	const reported = new Set<string>();
	for (const m of memos) {
		const speaker = m.needsPerson ? null : orNull(m.speaker?.username);
		const text = oneLine(m.transcript);
		if (m.kind === 'eod') {
			if (!text) continue;
			if (speaker) reported.add(speaker.toLowerCase());
			input.eodNotes.push({ id: id('n', `End-of-day note, ${speaker ?? 'no person named'}`, text), speaker, text });
		} else if (m.kind === 'spike') {
			if (!text) continue;
			const title = orNull(m.restTitle) ?? orNull(m.title);
			input.spikes.push({ id: id('s', `Spike${title ? `: ${title}` : ''}, ${speaker ?? 'no person named'}`, text), speaker, title, text });
		} else if (m.kind === 'meeting' && input.meetings.length < LIMITS.meetings) {
			const title = orNull(m.restTitle) ?? orNull(m.title) ?? `Meeting ${day}`;
			const decisions = strings(m.parts?.decisions).map((t) => clip(t, 400));
			const openQuestions = strings(m.parts?.openQuestions).map((t) => clip(t, 400));
			const looseTasks = (Array.isArray(m.parts?.looseTasks) ? m.parts.looseTasks : [])
				.map((t: any) => ({ title: clip(oneLine(t?.title), 200), owner: orNull(t?.ownerUsername) }))
				.filter((t: any) => t.title)
				.slice(0, 40);
			const draftPlans = strings(m.parts?.planIds).map((p) => planTitle.get(p) ?? '').filter(Boolean);
			if (!decisions.length && !openQuestions.length && !looseTasks.length && !draftPlans.length) continue;
			input.meetings.push({ id: id('m', `Meeting: ${title}`, decisions.concat(openQuestions).join(' · ') || draftPlans.join(' · ')), title, decisions, openQuestions, looseTasks, draftPlans });
		}
	}

	// R2 and R4: the session trail (handoff notes, then session notes) and the commits sessions reported.
	const sessions = (raw.sessions ?? []).filter((s) => s && within(s.endedAt, day)).sort((a, b) => time(a.endedAt) - time(b.endedAt));
	const trail: { at: number; kind: string; session: string | null; taskId: string | null; by: string | null; text: string }[] = [];
	for (const s of sessions) {
		const taskId = s.taskId ? String(s.taskId) : null;
		const by = orNull(s.requestedBy?.username);
		const summary = typeof s.receipt?.summary === 'string' ? s.receipt.summary.trim() : '';
		if (summary) trail.push({ at: time(s.endedAt), kind: 'handoff', session: orNull(s.sessionName), taskId, by, text: summary });
		for (const line of Array.isArray(s.receipt?.commits) ? s.receipt.commits : []) {
			const c = parseCommit(line);
			if (!c || input.commits.length >= LIMITS.commits) continue;
			const task = label(taskById.get(taskId ?? '')) ?? label({ trackingNumber: s.trackingNumber, title: s.taskTitle });
			input.commits.push({ id: id('c', `Commit${task ? ` on ${task}` : ''}`, c.subject), session: orNull(s.sessionName), task, taskId, by, hash: c.hash, subject: clip(oneLine(c.subject), 200) });
		}
	}
	for (const n of raw.sessionNotes ?? []) {
		const text = typeof n?.text === 'string' ? n.text.trim() : '';
		if (!text || !within(n.createdAt, day)) continue;
		const kind = ['progress', 'question', 'answer', 'start'].includes(n.kind) ? n.kind : 'progress';
		trail.push({ at: time(n.createdAt), kind, session: orNull(n.sessionName), taskId: n.taskId ? String(n.taskId) : null, by: null, text });
	}
	trail.sort((a, b) => a.at - b.at);
	// The latest entries are kept when a day has more than the cap.
	for (const t of trail.slice(-LIMITS.trail)) {
		const task = label(taskById.get(t.taskId ?? ''));
		const text = clip(t.text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n'), LIMITS.trailChars);
		input.sessionTrail.push({ id: id('h', `${t.kind === 'handoff' ? 'Handoff' : `Session ${t.kind}`}${t.session ? `, ${t.session}` : ''}${task ? `, ${task}` : ''}`, text), kind: t.kind, session: t.session, task, taskId: t.taskId, by: t.by, text });
	}

	// R3: list changes, oldest first.
	const active = new Set<string>();
	const audits = (raw.audits ?? []).filter((a) => a && within(a.changedAt, day)).sort((a, b) => time(a.changedAt) - time(b.changedAt));
	for (const a of audits) {
		const c = changeOf(a);
		const by = orNull(a.changedBy);
		if (by && isPerson.has(by.toLowerCase())) active.add(by.toLowerCase());
		if (!c || input.listChanges.length >= LIMITS.listChanges) continue;
		const taskId = String(a.recordId ?? '');
		const task = label(taskById.get(taskId)) ?? orNull(a.newData?.title);
		input.listChanges.push({ id: id('l', `List change by ${by ?? 'unknown'}`, `${c.change}: ${task ?? taskId}${c.detail ? ` (${c.detail})` : ''}`), change: c.change, task, taskId, by, detail: c.detail ? clip(c.detail, 200) : null });
	}

	// R5: each person's open list in order (PRD 25 R5: each line with its goal number).
	const ownerOf: Record<string, string | null> = {};
	const byNumber: Record<string, string> = {};
	const goalOf: Record<string, string | null> = {};
	const workModeOf: Record<string, string> = {};
	const sized = new Set<string>();
	const note = (t: any, owner: string | null, goalId: string | null) => {
		const tid = idOf(t);
		ownerOf[tid] = owner;
		goalOf[tid] = goalId;
		if (t.trackingNumber) byNumber[String(t.trackingNumber).toUpperCase()] = tid;
		if (t.workMode) workModeOf[tid] = String(t.workMode);
		if (Number(t.estimateDays) > 0) sized.add(tid);
	};
	const openGoals = (raw.goals ?? []).filter((g) => g?.goal?.id && (g.goal.status ?? 'open') === 'open');
	const goalById = new Map(openGoals.map((g) => [String(g.goal.id), g.goal]));
	const goalIdOfItem = (t: any) => {
		const gid = String(t?.goal?.id ?? t?.goalId ?? '');
		return gid && goalById.has(gid) ? gid : null;
	};
	const hasList = new Set<string>();
	const loadOf: Record<string, { load: number; cap: number }> = {};
	const goalsOnList = new Map<string, Set<string>>();
	for (const l of raw.lists ?? []) {
		const username = usernames.find((u) => u.toLowerCase() === String(l?.username ?? '').toLowerCase());
		if (!username || hasList.has(username)) continue;
		// The cap counts every item on the list, the ones the model is not shown (reminders) included; routine and review items never count.
		loadOf[username] = { load: nowLoadOf(l?.items ?? []), cap: caps.now };
		goalsOnList.set(username, new Set((l?.items ?? []).map(goalIdOfItem).filter((g): g is string => !!g && goalById.get(g)?.horizon === 'now')));
		const tasks = (l?.items ?? []).filter(isWork);
		if (!tasks.length) continue;
		hasList.add(username);
		const items: ListLine[] = tasks.slice(0, LIMITS.listItems).map((t: any) => {
			const gid = goalIdOfItem(t);
			note(t, username, gid);
			return {
				taskId: idOf(t),
				number: orNull(t.trackingNumber),
				title: clip(oneLine(t.title), 200),
				status: oneLine(t.listStatus) || 'on_list',
				doneWhen: orNull(t.doneWhen) ? clip(oneLine(t.doneWhen), 300) : null,
				waitingOn: orNull(t.waitingOn),
				waitingReason: orNull(t.waitingReason) ? clip(oneLine(t.waitingReason), 200) : null,
				goal: gid ? (goalById.get(gid)?.number ?? null) : null
			};
		});
		input.lists.push({ username, items });
	}

	// PRD 25 R1: open goals in Now and Next, by distance then rank, each with its queued tasks in goal order.
	const horizonRank = { now: 0, next: 1, later: 2 } as const;
	const sent = openGoals
		.filter((g) => g.goal.horizon === 'now' || g.goal.horizon === 'next')
		.sort((a, b) => horizonRank[a.goal.horizon] - horizonRank[b.goal.horizon] || (a.goal.rank ?? 0) - (b.goal.rank ?? 0))
		.slice(0, LIMITS.goals);
	for (const { goal, tasks } of sent) {
		const queued = (tasks ?? []).filter((t) => t && idOf(t) && t.listStatus === 'holding').sort((a, b) => (a.goalOrder ?? 0) - (b.goalOrder ?? 0));
		input.goals.push({
			goalId: String(goal.id),
			number: orNull(goal.number),
			title: clip(oneLine(goal.title), 120),
			output: orNull(goal.output) ? clip(oneLine(goal.output), 600) : null,
			owner: orNull(goal.owner?.username),
			horizon: goal.horizon as 'now' | 'next',
			rank: Number(goal.rank) || 0,
			cycle: Number(goal.cycle) || 1,
			counts: { ...NO_COUNTS, ...((goal.counts ?? {}) as Partial<GoalCounts>) },
			queued: queued.slice(0, LIMITS.goalTasks).map((t) => {
				note(t, null, String(goal.id));
				return {
					taskId: idOf(t),
					number: orNull(t.trackingNumber),
					title: clip(oneLine(t.title), 200),
					plannedFor: orNull(t.plannedFor?.username),
					workMode: oneLine(t.workMode) || 'hands_on',
					estimateDays: Number(t.estimateDays) > 0 ? Number(t.estimateDays) : null,
					missing: strings(t.needs, 8)
				};
			})
		});
	}
	// A queued task under any open goal is never loose, whether or not its goal was sent.
	const underGoal = new Set(openGoals.flatMap((g) => (g.tasks ?? []).map(idOf)));

	// PRD 25 R3: holding tasks with no goal, flagged first, cap 80.
	const nowMs = time(raw.now) || Date.now();
	const DAY_MS = 86_400_000;
	const loose: LooseLine[] = [];
	for (const t of (raw.holding ?? []).filter(isWork)) {
		if (goalIdOfItem(t) || underGoal.has(idOf(t)) || idOf(t) in ownerOf) continue;
		// PRD 22 R3: a loose task with no distance set reads as Later (an on-ice tag changes nothing there).
		const distance: 'next' | 'later' = t.horizon === 'next' ? 'next' : 'later';
		const made = time(t.createdAt) || time(t.updatedAt);
		const touched = Math.max(time(t.updatedAt), time(t.laterReviewedAt)) || made;
		loose.push({
			taskId: idOf(t),
			number: orNull(t.trackingNumber),
			title: clip(oneLine(t.title), 200),
			distance,
			ageDays: made ? Math.max(0, Math.floor((nowMs - made) / DAY_MS)) : null,
			flagged: t.flagged === true || (distance === 'later' && !!touched && nowMs - touched > caps.laterFlagDays * DAY_MS),
			pendingFor: t.pendingPlacement ? orNull(t.plannedFor?.username) : null
		});
		rawLoose.set(idOf(t), t);
	}
	// Flagged first; a task waiting to be placed tonight is always sent.
	loose.sort((a, b) => Number(!!b.pendingFor) - Number(!!a.pendingFor) || Number(b.flagged) - Number(a.flagged));
	for (const l of loose.slice(0, LIMITS.holding)) {
		note(rawLoose.get(l.taskId), null, null);
		input.loose.push(l);
	}

	// PRD 25 R2: tomorrow's Now plan. Only pulls of tasks and people the input holds are kept.
	const plan = raw.nowPlan ?? null;
	const planPulls: NonNullable<Known['planPulls']> = [];
	if (plan) {
		input.nowPlan.day = oneLine(plan.day) || day;
		for (const p of (plan.pulls ?? []).slice(0, LIMITS.planLines)) {
			const username = usernames.find((u) => u.toLowerCase() === String(p?.username ?? '').toLowerCase());
			const taskId = String(p?.taskId ?? '');
			if (!username || !taskId) continue;
			if (!(taskId in ownerOf) && taskById.has(taskId)) note(taskById.get(taskId), null, p.goalId && goalById.has(String(p.goalId)) ? String(p.goalId) : null);
			if (!(taskId in ownerOf)) continue;
			const goalId = p.goalId && goalById.has(String(p.goalId)) ? String(p.goalId) : null;
			const reason = clip(oneLine(p.reason), 240);
			input.nowPlan.pulls.push({ taskId, task: label(taskById.get(taskId)), username, goalId, reason });
			planPulls.push({ taskId, username, goalId, reason });
		}
		input.nowPlan.skipped = (plan.skipped ?? []).slice(0, LIMITS.planLines).map((x) => ({ taskId: String(x?.taskId ?? ''), task: label(taskById.get(String(x?.taskId ?? ''))), reason: clip(oneLine(x?.reason), 240) })).filter((x) => x.taskId);
		input.nowPlan.overCap = (plan.overCap ?? []).filter((x) => x && isPerson.has(String(x.username).toLowerCase())).map((x) => ({ username: String(x.username), open: Number(x.open) || 0, cap: Number(x.cap) || caps.now }));
		input.nowPlan.needsCheck = (plan.needsCheck ?? []).map(String).filter((g) => goalById.has(g));
		input.unassigned = (plan.unassigned ?? [])
			.slice(0, LIMITS.planLines)
			.map((x) => ({ taskId: String(x?.taskId ?? ''), task: label(taskById.get(String(x?.taskId ?? ''))), goalId: String(x?.goalId ?? '') }))
			.filter((x) => x.taskId && goalById.has(x.goalId));
	}

	// PRD 25 R4: each person's load against the cap, and how many Now goals they are in (PRD 23 R3).
	for (const u of usernames) {
		const mine = new Set(goalsOnList.get(u) ?? []);
		for (const g of openGoals) if (g.goal.horizon === 'now' && String(g.goal.owner?.username ?? '').toLowerCase() === u.toLowerCase()) mine.add(String(g.goal.id));
		const load = loadOf[u]?.load ?? 0;
		if (!loadOf[u]) loadOf[u] = { load: 0, cap: caps.now };
		if (load || mine.size) input.caps.people.push({ username: u, load, activeGoals: mine.size, overCap: load > caps.now });
	}

	// R6: people with open items or activity today who sent no end-of-day note.
	for (const s of sessions) for (const u of [s.requestedBy?.username, s.forUser?.username]) if (u && isPerson.has(String(u).toLowerCase())) active.add(String(u).toLowerCase());
	for (const s of input.spikes) if (s.speaker) active.add(s.speaker.toLowerCase());
	input.sizeHistory = sizeHistoryOf(raw.sizeHistory, usernames);
	input.noNoteFrom = usernames.filter((u) => !reported.has(u.toLowerCase()) && (hasList.has(u) || active.has(u.toLowerCase())));

	const goalByNumber: Record<string, string> = {};
	const goalLabel: Record<string, { number: string | null; title: string }> = {};
	for (const [gid, g] of goalById) {
		if (g.number) goalByNumber[String(g.number).toUpperCase()] = gid;
		goalLabel[gid] = { number: orNull(g.number), title: clip(oneLine(g.title), 120) };
	}
	return {
		input,
		known: {
			usernames,
			taskIds: Object.keys(ownerOf),
			byNumber,
			ownerOf,
			sourceIds: sourceLines.map((s) => s.id),
			goalIds: [...goalById.keys()],
			goalByNumber,
			goalLabel,
			nowGoalIds: [...goalById.values()].filter((g) => g.horizon === 'now').map((g) => String(g.id)),
			goalOf,
			loadOf,
			planPulls,
			workModeOf,
			sized: [...sized]
		},
		sourceLines
	};
}

/** D7: a day with no notes, no handoffs and no list changes is skipped. */
export function isQuietDay(i: DayInput): boolean {
	return !i.eodNotes.length && !i.spikes.length && !i.meetings.length && !i.sessionTrail.length && !i.listChanges.length;
}

const block = (name: string, rows: unknown[]) => `<${name}>\n${rows.map((r) => JSON.stringify(r)).join('\n')}\n</${name}>`;

/** R9 (and PRD 25 §2): the user message, as labelled blocks. `<spikes>` sits beside `<eod_notes>` so a spike is never read as someone's end-of-day report. */
export function renderInput(i: DayInput): string {
	return [
		`Lab day: ${i.day}`,
		block('eod_notes', i.eodNotes),
		block('spikes', i.spikes),
		block('meetings', i.meetings),
		block('session_trail', i.sessionTrail),
		block('list_changes', i.listChanges),
		block('commits', i.commits),
		block('lists', i.lists),
		block('goals', i.goals),
		block('now_plan', [i.nowPlan]),
		block('unassigned', i.unassigned ?? []),
		block('loose', i.loose),
		block('caps', [i.caps]),
		block('size_history', [{ team: i.sizeHistory.team, people: i.sizeHistory.people }, ...i.sizeHistory.recent]),
		block('no_note_from', i.noNoteFrom)
	].join('\n\n');
}

export const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * R8: keep the message under `max` bytes. Transcripts are cut from the longest
 * first (end-of-day notes and spikes, then the session trail); only if that is
 * not enough are the oldest commits and list changes left out. Sets `inputCut`
 * when anything was cut. Returns a copy.
 */
export function capInput(i: DayInput, max = MAX_INPUT_BYTES): DayInput {
	const out: DayInput = JSON.parse(JSON.stringify(i));
	if (byteLength(renderInput(out)) <= max) return out;
	out.inputCut = true;
	const pools: { text: string }[][] = [[...out.eodNotes, ...out.spikes], out.sessionTrail];
	for (const pool of pools) {
		for (let guard = 0; guard < 2000; guard++) {
			const over = byteLength(renderInput(out)) - max;
			if (over <= 0) return out;
			const longest = pool.reduce<{ text: string } | null>((a, b) => (b.text.length > (a?.text.length ?? LIMITS.cutFloor) ? b : a), null);
			if (!longest) break;
			// Take what is needed off the longest, but no more than half of it at a time, so the cut is shared.
			const keep = Math.max(LIMITS.cutFloor, longest.text.length - Math.max(over, 1), Math.floor(longest.text.length / 2));
			longest.text = `${longest.text.slice(0, keep - 1)}…`;
		}
	}
	for (const key of ['commits', 'listChanges', 'sessionTrail', 'loose'] as const) {
		while (out[key].length && byteLength(renderInput(out)) > max) out[key].splice(0, Math.max(1, Math.floor(out[key].length / 4)));
	}
	while (out.lists.some((l) => l.items.length > 5) && byteLength(renderInput(out)) > max) for (const l of out.lists) l.items.splice(Math.max(5, Math.floor(l.items.length / 2)));
	// PRD 25: then the plan's skipped tasks, and the far end of each goal's queue. The plan's pulls are never cut: the check needs them.
	while (out.nowPlan.skipped.length && byteLength(renderInput(out)) > max) out.nowPlan.skipped.splice(Math.floor(out.nowPlan.skipped.length / 2));
	while (out.goals.some((g) => g.queued.length > 3) && byteLength(renderInput(out)) > max) for (const g of out.goals) g.queued.splice(Math.max(3, Math.floor(g.queued.length / 2)));
	return out;
}

export type DaySummary = {
	headline: string;
	byPerson: { username: string; did: string[]; doing: string[]; blocked: string[]; reported: boolean }[];
	decisions: { text: string; by: string | null; source: string | null }[];
	risks: string[];
	/** PRD 25 §3: each goal in Now: what moved today, what is next, what blocks it. Absent on a v1 draft. */
	byGoal?: GoalDay[];
};
export type GoalDay = { goalId: string; number: string | null; title: string; moved: string[]; next: string[]; blocked: string[] };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * R12: the summary when no model writes it. Counts per person from the list
 * changes (R3) and who sent no note (R6); the open list as it stands for Doing
 * and Blocked. Nothing is interpreted and there are no proposals.
 */
export function fallbackSummary(i: DayInput): DaySummary {
	const noNote = new Set(i.noNoteFrom.map((u) => u.toLowerCase()));
	const names = new Set<string>([...i.lists.map((l) => l.username), ...i.noNoteFrom, ...(i.eodNotes.map((n) => n.speaker).filter(Boolean) as string[])]);
	const changes = new Map<string, Record<string, number>>();
	for (const c of i.listChanges) {
		if (!c.by) continue;
		const row = changes.get(c.by.toLowerCase()) ?? {};
		row[c.change] = (row[c.change] ?? 0) + 1;
		changes.set(c.by.toLowerCase(), row);
	}
	const byPerson = [...names].map((username) => {
		const n = changes.get(username.toLowerCase()) ?? {};
		const did: string[] = [];
		if (n.done) did.push(`${plural(n.done, 'task')} marked done`);
		if (n.created) did.push(`${plural(n.created, 'task')} created`);
		if (n.dropped) did.push(`${plural(n.dropped, 'task')} dropped`);
		if (n.reassigned || n.moved_to_holding) did.push(`${plural((n.reassigned ?? 0) + (n.moved_to_holding ?? 0), 'task')} reassigned`);
		if (n.set_waiting) did.push(`${plural(n.set_waiting, 'task')} set waiting`);
		const list = i.lists.find((l) => l.username === username)?.items ?? [];
		return {
			username,
			did,
			doing: list.filter((t) => t.status === 'doing').slice(0, 8).map((t) => `${t.number ? `${t.number} ` : ''}${t.title}`),
			blocked: list.filter((t) => t.status === 'waiting').slice(0, 8).map((t) => `${t.number ? `${t.number} ` : ''}${t.title}${t.waitingOn ? ` (waiting on ${t.waitingOn})` : ''}`),
			reported: !noNote.has(username.toLowerCase())
		};
	});
	const done = i.listChanges.filter((c) => c.change === 'done').length;
	const headline = `${plural(i.eodNotes.length, 'end-of-day note')}, ${plural(done, 'task')} marked done, ${plural(i.listChanges.length, 'list change')}. No summary was written.`;
	// PRD 25: per Now goal, what the plan shows: tomorrow's pulls, and whether nothing is left. Nothing is interpreted.
	const byGoal: GoalDay[] = i.goals
		.filter((g) => g.horizon === 'now')
		.map((g) => ({
			goalId: g.goalId,
			number: g.number,
			title: g.title,
			moved: [],
			next: i.nowPlan.pulls.filter((p) => p.goalId === g.goalId).slice(0, 8).map((p) => `${p.task ?? p.taskId} → ${p.username}`),
			blocked: i.nowPlan.needsCheck.includes(g.goalId) ? ['No work left under this goal.'] : []
		}));
	const risks = i.nowPlan.overCap.map((o) => `${o.username} has ${o.open} on their list; the cap is ${o.cap}.`).slice(0, 20);
	return { headline, byPerson, decisions: i.meetings.flatMap((m) => m.decisions.map((text) => ({ text, by: null, source: m.id }))).slice(0, 30), risks, byGoal };
}
