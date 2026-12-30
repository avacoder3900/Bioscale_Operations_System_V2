/**
 * The team brief (hub PRD 16 § 2): what a spawned session is told about the rest of the team.
 * Built once, when the session is requested, and frozen inside the start package.
 *
 *   loadTeamBriefInputs  reads the database (and the deployments list)
 *   shapeTeamBrief       pure: same inputs → same brief; this is what the unit tests cover
 *   buildTeamBrief       the two together
 *
 * Nothing here is bounded by date (D2): caps are counts and bytes. Every string goes through
 * `sanitizeText`, so brief text can never close a fence in START.md.
 *
 * Hub PRD 25 § 6: the brief knows goals. Each person's item carries its goal, `goal` is the goal
 * of the session's task with the other tasks under it, `goals` is every open goal in Now, and a
 * task under the same goal is related work.
 */
import type { GoalCounts, GoalTask, GoalView } from '$lib/shared/goals';
import { deriveListStatus } from '$lib/shared/list-status';
import { compareListOrder, listOrderMode, mapListItem } from '$lib/server/list/logic';
import { sanitizeText } from './start-package.js';
import { MAP_TEXT, MAP_MAX_BYTES } from './map.js';
import { fetchDeployments, type DeploymentsBrief } from './deployments.js';

export const BRIEF_CAPS = {
	itemsPerPerson: 12,
	holding: 30,
	onIce: 30,
	trailBytes: 24 * 1024,
	related: 10,
	others: 40,
	otherNoteChars: 300,
	nowGoals: 20, // PRD 25 R16
	goalTasks: 40
} as const;

export const ON_ICE_TAG = 'on-ice';
const HANDOFF_PREFIX = 'Agent session ';
const HANDOFF_HEAD = /^Agent session (\S+) — requested by ([^,\s]+)/;

export type RelationWhy = 'linked' | 'same goal' | 'same plan' | 'same repo';

export type BriefGoalRef = { number: string | null; title: string };
/** `goal` is absent on an item with no goal (PRD 25 R14: the runner groups a person's items by it, "No Goal" last). */
export type BriefItem = { trackingNumber: string | null; title: string; listStatus: string; waitingOn?: string; workMode: string; goal?: BriefGoalRef };
/** PRD 25 R15: the goal of the session's task, and the other tasks under it. */
export type BriefGoal = {
	number: string | null;
	title: string;
	output: string | null;
	owner: string | null;
	horizon: string;
	cycle: number;
	plan: string | null;
	tasks: { trackingNumber: string | null; title: string; status: string; owner: string | null }[];
	tasksCut: number;
};
/** PRD 25 R16: one open goal in Now. */
export type BriefNowGoal = { number: string | null; title: string; owner: string | null; counts: GoalCounts };
export type TrailEntry = {
	at: string | null;
	kind: 'handoff' | 'progress' | 'question' | 'answer' | 'start';
	sessionName: string | null;
	requestedBy: string | null;
	/** A question names the session it was put to. */
	toSessionName?: string;
	text: string;
	/** True when an older note was replaced by its first sentence to fit the 24 KB cap. */
	folded: boolean;
};
export type BriefSession = {
	sessionName: string | null;
	trackingNumber: string | null;
	title: string;
	requestedBy: string | null;
	startedAt: string | null;
	workArea: string;
	status: string;
	latestNote: { at: string | null; text: string } | null;
	/** PRD 17 Amendment 1: the session's latest `start` note, what it said it was going to do. Absent when it wrote none. */
	start?: { at: string | null; text: string };
	related: boolean;
	why: RelationWhy | null;
};
export type BriefRelated = {
	trackingNumber: string | null;
	title: string;
	status: string;
	owner: string | null;
	why: 'linked' | 'same goal' | 'same plan' | 'parent' | 'child';
	description: string | null;
	doneWhen: string | null;
	latestHandoff: { at: string | null; sessionName: string | null; text: string } | null;
};
export type BriefOther = { trackingNumber: string | null; title: string; owner: string | null; at: string | null; note: string };

export type TeamBrief = {
	generatedAt: string;
	people: { username: string; items: BriefItem[]; cut: number }[];
	holding: {
		count: number;
		items: { trackingNumber: string | null; title: string }[];
		onIceCount: number;
		onIce: { trackingNumber: string | null; title: string }[];
	};
	sessions: BriefSession[];
	trail: TrailEntry[];
	related: BriefRelated[];
	relatedCut: number;
	others: BriefOther[];
	othersCut: number;
	map: string;
	deployments: DeploymentsBrief;
	/** PRD 25 R15; null when the task has no goal. Absent on a brief built before goals. */
	goal?: BriefGoal | null;
	/** PRD 25 R16: open goals in Now, in rank order, at most 20. */
	goals?: BriefNowGoal[];
	goalsCut?: number;
};

/** A stored session note, as the loader hands it over (requester joined from its session). */
export type NoteRow = {
	_id?: string;
	sessionId?: string | null;
	sessionName?: string | null;
	taskId: string;
	kind: 'progress' | 'question' | 'answer' | 'start';
	text: string;
	toSessionName?: string | null;
	toTaskId?: string | null;
	createdAt: Date | string | null;
	requestedBy?: string | null;
};

export type BriefInputs = {
	/** The task the session is for: needs `_id links sourceRef parentTaskId comments`. */
	task: any;
	/** The area the session will get (the spawn override, else the task's). */
	workArea: string;
	/** Active people: `{ _id, username }`. */
	people: { _id: string; username: string }[];
	/** Every task that is not archived, done or dropped (comments included). */
	openTasks: any[];
	/** Tasks tied to this one by link, plan, parent or child, whatever their status. */
	relatedTasks: any[];
	/** Sessions in `starting` or `running`, without their start package. */
	sessions: any[];
	/** Tasks of those sessions: `_id title trackingNumber links sourceRef parentTaskId`. */
	sessionTasks: any[];
	/** Every note on this task, or put to a session on it. */
	taskNotes: NoteRow[];
	/** The newest note of each other task, any kind. */
	latestNoteByTask: Record<string, NoteRow>;
	/** The newest progress note of each live session. */
	latestProgressBySession: Record<string, NoteRow>;
	/** The newest start note of each live session (PRD 17 Amendment 1). */
	latestStartBySession?: Record<string, NoteRow>;
	map: string;
	deployments: DeploymentsBrief;
	/** PRD 25: every open goal (any distance), for the goal on each item and the Now list. Absent = no goal data. */
	goals?: GoalView[];
	/** PRD 25 R15: the task's own goal with its tasks; null when it has none. */
	goal?: { goal: GoalView; tasks: GoalTask[] } | null;
};

const iso = (v: unknown): string | null => {
	if (!v) return null;
	const d = new Date(v as string);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const ms = (v: unknown): number => {
	const t = v ? new Date(v as string).getTime() : NaN;
	return Number.isNaN(t) ? 0 : t;
};
const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');
const idOf = (t: any): string => String(t?._id ?? t?.id ?? '');
const linkIds = (t: any): string[] => (Array.isArray(t?.links) ? t.links : []).map((l: any) => String(l?.taskId ?? '')).filter(Boolean);
const planOf = (t: any): string | null => (typeof t?.sourceRef === 'string' && /^plan:\S+/.test(t.sourceRef) ? t.sourceRef : null);
const goalIdOf = (t: any): string | null => (typeof t?.goalId === 'string' && t.goalId ? t.goalId : null);
const areaOf = (t: any): string => (typeof t?.workArea === 'string' && t.workArea ? t.workArea : 'none');

/**
 * PRD 17 R16: how task `b` is tied to task `a`, or null. A link in either direction (a parent
 * or child counts as a link), then the same goal (PRD 25 R15), then the same plan, then the same
 * work area other than `none`.
 * Pass each task with the work area its session actually has.
 */
export function relationBetween(a: any, b: any): RelationWhy | null {
	const ai = idOf(a);
	const bi = idOf(b);
	if (!ai || !bi || ai === bi) return null;
	if (linkIds(a).includes(bi) || linkIds(b).includes(ai)) return 'linked';
	if ((a?.parentTaskId && String(a.parentTaskId) === bi) || (b?.parentTaskId && String(b.parentTaskId) === ai)) return 'linked';
	const goal = goalIdOf(a);
	if (goal && goal === goalIdOf(b)) return 'same goal';
	const plan = planOf(a);
	if (plan && plan === planOf(b)) return 'same plan';
	const area = areaOf(a);
	if (area !== 'none' && area === areaOf(b)) return 'same repo';
	return null;
}

/** PRD 16 R5: is `other` related work for `task`? Work area alone does not make a task related. */
export function taskRelation(task: any, other: any): BriefRelated['why'] | null {
	const ti = idOf(task);
	const oi = idOf(other);
	if (!ti || !oi || ti === oi) return null;
	if (linkIds(task).includes(oi) || linkIds(other).includes(ti)) return 'linked';
	if (task?.parentTaskId && String(task.parentTaskId) === oi) return 'parent';
	if (other?.parentTaskId && String(other.parentTaskId) === ti) return 'child';
	const goal = goalIdOf(task);
	if (goal && goal === goalIdOf(other)) return 'same goal';
	const plan = planOf(task);
	if (plan && plan === planOf(other)) return 'same plan';
	return null;
}

/** The handoff comments on a task (PRD 09 R17), oldest first. */
export function handoffsOf(task: any): TrailEntry[] {
	const out: TrailEntry[] = [];
	for (const c of Array.isArray(task?.comments) ? task.comments : []) {
		const content = String(c?.content ?? '');
		if (c?.createdBy?.username !== 'system' || !content.startsWith(HANDOFF_PREFIX)) continue;
		const head = HANDOFF_HEAD.exec(content);
		out.push({
			at: iso(c?.createdAt),
			kind: 'handoff',
			sessionName: head ? sanitizeText(head[1], 120) : null,
			requestedBy: head ? sanitizeText(head[2], 80) : null,
			text: sanitizeText(content, 6000),
			folded: false
		});
	}
	return out.sort((a, b) => ms(a.at) - ms(b.at));
}

const noteEntry = (n: NoteRow): TrailEntry => ({
	at: iso(n.createdAt),
	kind: n.kind,
	sessionName: n.sessionName ? sanitizeText(n.sessionName, 120) : null,
	requestedBy: n.requestedBy ? sanitizeText(n.requestedBy, 80) : null,
	...(n.kind === 'question' && n.toSessionName ? { toSessionName: sanitizeText(n.toSessionName, 120) } : {}),
	text: sanitizeText(n.text, 1500),
	folded: false
});

/** First sentence of a note, for a folded trail line. Skips the fixed first line of a handoff comment. */
export function firstSentence(text: string, max = 200): string {
	const lines = String(text ?? '')
		.split('\n')
		.map((l) => l.replace(/^#+\s*/, '').trim())
		.filter(Boolean);
	const body = lines.find((l) => !l.startsWith(HANDOFF_PREFIX) && !/^commits: \d+/.test(l)) ?? lines[0] ?? '';
	const cut = /^(.*?[.!?])(\s|$)/.exec(body)?.[1] ?? body;
	return cut.length > max ? `${cut.slice(0, max - 1)}…` : cut;
}

/**
 * PRD 16 R4: handoffs and notes together, oldest first, with no limit by age. Over `maxBytes`
 * the newest whole notes are kept and each older one becomes its first sentence.
 */
export function buildTrail(task: any, notes: NoteRow[], maxBytes: number = BRIEF_CAPS.trailBytes): TrailEntry[] {
	const all = [...handoffsOf(task), ...(notes ?? []).map(noteEntry)]
		.map((e, i) => ({ e, i }))
		.sort((a, b) => ms(a.e.at) - ms(b.e.at) || a.i - b.i)
		.map((x) => x.e);
	const total = all.reduce((n, e) => n + bytesOf(e.text), 0);
	if (total <= maxBytes) return all;
	let kept = 0;
	let folding = false;
	for (let i = all.length - 1; i >= 0; i--) {
		const size = bytesOf(all[i].text);
		if (!folding && kept + size <= maxBytes) {
			kept += size;
			continue;
		}
		folding = true; // everything older than the first note that does not fit is folded
		all[i] = { ...all[i], text: firstSentence(all[i].text), folded: true };
	}
	return all;
}

const short = (t: any) => ({ trackingNumber: t?.trackingNumber ? sanitizeText(t.trackingNumber, 40) : null, title: sanitizeText(t?.title, 300) });
const ownerOf = (t: any): string | null => (t?.assignee?.username ? sanitizeText(t.assignee.username, 80) : null);

/** Pure: the brief from its loaded inputs. */
export function shapeTeamBrief(input: BriefInputs, now: Date): TeamBrief {
	const task = input.task ?? {};
	const taskId = idOf(task);
	const me = { ...task, workArea: input.workArea || areaOf(task) };
	const open = (input.openTasks ?? []).filter((t) => t && t.archived !== true);

	// PRD 25 R14: the goal of each item, from the open goals.
	const goalRef = new Map<string, BriefGoalRef>();
	for (const g of input.goals ?? []) if (g?.id) goalRef.set(String(g.id), { number: g.number ? sanitizeText(g.number, 40) : null, title: sanitizeText(g.title, 120) });
	const goalOfTask = new Map<string, BriefGoalRef>();
	for (const t of open) {
		const ref = goalRef.get(goalIdOf(t) ?? '');
		if (ref) goalOfTask.set(idOf(t), ref);
	}

	// R1: each active person's open items, in their list order.
	const byPerson = new Map<string, any[]>();
	const holding: any[] = [];
	for (const t of open) {
		const status = deriveListStatus(t);
		if (status === 'holding') holding.push(t);
		else if (['on_list', 'doing', 'waiting'].includes(status) && t.assignee?._id) {
			const key = String(t.assignee._id);
			if (!byPerson.has(key)) byPerson.set(key, []);
			byPerson.get(key)!.push(t);
		}
	}
	const people: TeamBrief['people'] = [];
	for (const p of [...(input.people ?? [])].sort((a, b) => String(a.username).localeCompare(String(b.username)))) {
		const mine = (byPerson.get(String(p._id)) ?? []).map((t) => mapListItem(t, now));
		if (!mine.length) continue;
		const order = listOrderMode(mine);
		mine.sort((a, b) => compareListOrder(a, b, order));
		people.push({
			username: sanitizeText(p.username, 80),
			items: mine.slice(0, BRIEF_CAPS.itemsPerPerson).map((i) => ({
				trackingNumber: i.trackingNumber ? sanitizeText(i.trackingNumber, 40) : null,
				title: sanitizeText(i.title, 300),
				listStatus: i.listStatus,
				...(i.waitingOn ? { waitingOn: sanitizeText(i.waitingOn, 200) } : {}),
				workMode: i.workMode,
				...(goalOfTask.has(i.id) ? { goal: goalOfTask.get(i.id)! } : {})
			})),
			cut: Math.max(0, mine.length - BRIEF_CAPS.itemsPerPerson)
		});
	}

	// R2: holding, newest first; on ice apart.
	const newest = (a: any, b: any) => ms(b.createdAt) - ms(a.createdAt) || (idOf(a) < idOf(b) ? -1 : 1);
	const isIce = (t: any) => (Array.isArray(t.tags) ? t.tags : []).some((x: unknown) => String(x).trim().toLowerCase() === ON_ICE_TAG);
	const ice = holding.filter(isIce).sort(newest);
	const plain = holding.filter((t) => !isIce(t)).sort(newest);

	// R3 (and PRD 17 R17): live sessions, each marked related or not.
	const sessionTask = new Map((input.sessionTasks ?? []).map((t) => [idOf(t), t]));
	const sessions: BriefSession[] = (input.sessions ?? [])
		.filter((s) => s && String(s.taskId) !== taskId)
		.sort((a, b) => ms(a.startedAt ?? a.requestedAt) - ms(b.startedAt ?? b.requestedAt))
		.map((s) => {
			const theirs = sessionTask.get(String(s.taskId)) ?? { _id: s.taskId };
			const why = relationBetween(me, { ...theirs, workArea: s.workArea ?? 'none' });
			const note = input.latestProgressBySession?.[String(s._id)] ?? null;
			const start = input.latestStartBySession?.[String(s._id)] ?? null;
			return {
				sessionName: s.sessionName ? sanitizeText(s.sessionName, 120) : null,
				trackingNumber: s.trackingNumber ? sanitizeText(s.trackingNumber, 40) : null,
				title: sanitizeText(s.taskTitle ?? theirs.title, 300),
				requestedBy: s.requestedBy?.username ? sanitizeText(s.requestedBy.username, 80) : null,
				startedAt: iso(s.startedAt),
				workArea: sanitizeText(s.workArea ?? 'none', 20) || 'none',
				status: sanitizeText(s.status, 20),
				latestNote: note ? { at: iso(note.createdAt), text: sanitizeText(note.text, 1500) } : null,
				...(start ? { start: { at: iso(start.createdAt), text: sanitizeText(start.text, 1500) } } : {}),
				related: why !== null,
				why
			};
		});

	// R5: related work, links first.
	const WHY_ORDER = { linked: 0, parent: 1, child: 2, 'same goal': 3, 'same plan': 4 } as const;
	const relatedAll = (input.relatedTasks ?? [])
		.map((t) => ({ t, why: taskRelation(task, t) }))
		// A review item only repeats its session's handoff, which the trail already holds.
		.filter((x): x is { t: any; why: BriefRelated['why'] } => x.why !== null && x.t.archived !== true && !x.t.review?.sessionId)
		.sort((a, b) => WHY_ORDER[a.why] - WHY_ORDER[b.why] || String(a.t.trackingNumber ?? '').localeCompare(String(b.t.trackingNumber ?? ''), undefined, { numeric: true }));
	const related: BriefRelated[] = relatedAll.slice(0, BRIEF_CAPS.related).map(({ t, why }) => {
		const last = handoffsOf(t).at(-1) ?? null;
		const done = sanitizeText(t.dor?.deliverable, 2000);
		const description = sanitizeText(t.description, 6000);
		return {
			...short(t),
			status: deriveListStatus(t),
			owner: ownerOf(t),
			why,
			description: description.trim() ? description : null,
			doneWhen: done.trim() ? done : null,
			latestHandoff: last ? { at: last.at, sessionName: last.sessionName, text: last.text } : null
		};
	});
	const relatedIds = new Set(relatedAll.map((x) => idOf(x.t)));

	// R6: the latest handoff or note on every other open task, newest first.
	const othersAll: BriefOther[] = [];
	for (const t of open) {
		const id = idOf(t);
		if (id === taskId || relatedIds.has(id)) continue;
		const handoff = handoffsOf(t).at(-1) ?? null;
		const note = input.latestNoteByTask?.[id] ?? null;
		const useNote = note && (!handoff || ms(note.createdAt) >= ms(handoff.at));
		const latest = useNote ? { at: iso(note!.createdAt), text: sanitizeText(note!.text, 1500) } : handoff ? { at: handoff.at, text: handoff.text } : null;
		if (!latest) continue;
		const text = latest.text.length > BRIEF_CAPS.otherNoteChars ? `${latest.text.slice(0, BRIEF_CAPS.otherNoteChars)}…` : latest.text;
		othersAll.push({ ...short(t), owner: ownerOf(t), at: latest.at, note: text });
	}
	othersAll.sort((a, b) => ms(b.at) - ms(a.at) || String(a.trackingNumber ?? '').localeCompare(String(b.trackingNumber ?? '')));

	// PRD 25 R15: this task's goal and the other tasks under it, in the order the goals service gives.
	const mine = input.goal?.goal ? input.goal : null;
	const goalTasks = (mine?.tasks ?? []).filter((t) => t && String(t.id) !== taskId);
	const goal: BriefGoal | null = mine
		? {
				number: mine.goal.number ? sanitizeText(mine.goal.number, 40) : null,
				title: sanitizeText(mine.goal.title, 120),
				output: sanitizeText(mine.goal.output, 800).trim() ? sanitizeText(mine.goal.output, 800) : null,
				owner: mine.goal.owner?.username ? sanitizeText(mine.goal.owner.username, 80) : null,
				horizon: sanitizeText(mine.goal.horizon, 10),
				cycle: Number(mine.goal.cycle) || 1,
				plan: mine.goal.plan?.title ? sanitizeText(mine.goal.plan.title, 200) : null,
				tasks: goalTasks.slice(0, BRIEF_CAPS.goalTasks).map((t) => ({
					trackingNumber: t.trackingNumber ? sanitizeText(t.trackingNumber, 40) : null,
					title: sanitizeText(t.title, 300),
					status: sanitizeText(t.listStatus, 20),
					owner: t.assignee?.username ? sanitizeText(t.assignee.username, 80) : null
				})),
				tasksCut: Math.max(0, goalTasks.length - BRIEF_CAPS.goalTasks)
			}
		: null;

	// PRD 25 R16: open goals in Now, in rank order.
	const nowGoals = (input.goals ?? []).filter((g) => g && (g.status ?? 'open') === 'open' && g.horizon === 'now').sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
	const zero: GoalCounts = { queued: 0, onLists: 0, doing: 0, waiting: 0, done: 0, dropped: 0 };
	const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

	// R7: the map, cut at 8 KB.
	let map = sanitizeText(input.map ?? '', 20_000);
	while (bytesOf(map) > MAP_MAX_BYTES) map = map.slice(0, Math.max(0, map.length - 200));

	return {
		generatedAt: now.toISOString(),
		people,
		holding: {
			count: plain.length,
			items: plain.slice(0, BRIEF_CAPS.holding).map(short),
			onIceCount: ice.length,
			onIce: ice.slice(0, BRIEF_CAPS.onIce).map(short)
		},
		sessions,
		trail: buildTrail(task, input.taskNotes ?? []),
		related,
		relatedCut: Math.max(0, relatedAll.length - related.length),
		others: othersAll.slice(0, BRIEF_CAPS.others),
		othersCut: Math.max(0, othersAll.length - BRIEF_CAPS.others),
		map,
		deployments: input.deployments,
		goal,
		goals: nowGoals.slice(0, BRIEF_CAPS.nowGoals).map((g) => ({
			number: g.number ? sanitizeText(g.number, 40) : null,
			title: sanitizeText(g.title, 120),
			owner: g.owner?.username ? sanitizeText(g.owner.username, 80) : null,
			counts: Object.fromEntries(Object.keys(zero).map((k) => [k, num((g.counts as any)?.[k])])) as GoalCounts
		})),
		goalsCut: Math.max(0, nowGoals.length - BRIEF_CAPS.nowGoals)
	};
}

const OPEN_FIELDS =
	'trackingNumber title status listStatus assignee tags workMode workArea waitingOn personRank listPriority managerPinned pinnedAt onListSince handOrderedOn statusChangedAt createdAt updatedAt sourceRef parentTaskId links comments archived review goalId';
const RELATED_FIELDS = `${OPEN_FIELDS} description dor.deliverable`;
const LIVE = ['starting', 'running'];

/** Join each note's requester from its session. */
async function withRequesters(notes: any[]): Promise<NoteRow[]> {
	const { AgentSession } = await import('$lib/server/db');
	const ids = [...new Set(notes.map((n) => String(n.sessionId)).filter(Boolean))];
	const rows = ids.length ? ((await AgentSession.find({ _id: { $in: ids } }).select('requestedBy').lean()) as any[]) : [];
	const by = new Map(rows.map((r) => [String(r._id), r.requestedBy?.username ?? null]));
	return notes.map((n) => ({ ...n, _id: String(n._id), requestedBy: by.get(String(n.sessionId)) ?? null }));
}

/** Every note on a task, or put to a session on it, oldest first, each with who requested its session. */
export async function loadTaskNotes(taskId: string): Promise<NoteRow[]> {
	const { connectDB, HubSessionNote } = await import('$lib/server/db');
	await connectDB();
	const notes = (await HubSessionNote.find({ $or: [{ taskId }, { toTaskId: taskId }] }).sort({ createdAt: 1, _id: 1 }).lean()) as any[];
	return withRequesters(notes);
}

/** PRD 25: the open goals and the task's own goal. A failure here leaves the brief without goals, never without the rest. */
async function loadBriefGoals(goalId: string | null): Promise<{ goals: GoalView[]; goal: { goal: GoalView; tasks: GoalTask[] } | null }> {
	try {
		const { openGoals, goalWithTasks } = await import('$lib/server/synthesis/goals-adapter');
		const [goals, goal] = await Promise.all([openGoals(), goalId ? goalWithTasks(goalId) : Promise.resolve(null)]);
		return { goals, goal };
	} catch (e) {
		console.warn('[hub] goals for the brief unavailable:', e instanceof Error ? e.message : e);
		return { goals: [], goal: null };
	}
}

/** Reads for the brief. `workArea` is the area the session will get. */
export async function loadTeamBriefInputs(taskId: string, opts: { workArea?: string | null } = {}): Promise<BriefInputs> {
	const { connectDB, KanbanTask, AgentSession, HubSessionNote, User } = await import('$lib/server/db');
	await connectDB();
	const task = (await KanbanTask.findById(taskId).select(RELATED_FIELDS).lean()) as any;
	if (!task) throw new Error('task not found');

	const [users, openTasks, sessions] = await Promise.all([
		User.find({ isActive: { $ne: false } }).select('_id username').lean() as Promise<any[]>,
		KanbanTask.find({ archived: { $ne: true }, status: { $nin: ['done', 'declined'] }, listStatus: { $nin: ['done', 'dropped'] } })
			.select(OPEN_FIELDS)
			.lean() as Promise<any[]>,
		AgentSession.find({ status: { $in: LIVE } }).select('-startPackage').lean() as Promise<any[]>
	]);

	const plan = planOf(task);
	const or: Record<string, unknown>[] = [{ 'links.taskId': taskId }, { parentTaskId: taskId }];
	const direct = [...linkIds(task), ...(task.parentTaskId ? [String(task.parentTaskId)] : [])];
	if (direct.length) or.push({ _id: { $in: direct } });
	if (plan) or.push({ sourceRef: plan });
	if (goalIdOf(task)) or.push({ goalId: goalIdOf(task) }); // PRD 25 R15: tasks under the same goal
	const relatedTasks = (await KanbanTask.find({ _id: { $ne: taskId }, archived: { $ne: true }, $or: or }).select(RELATED_FIELDS).limit(200).lean()) as any[];

	const sessionTaskIds = [...new Set(sessions.map((s) => String(s.taskId)))];
	const sessionTasks = sessionTaskIds.length
		? ((await KanbanTask.find({ _id: { $in: sessionTaskIds } }).select('title trackingNumber links sourceRef parentTaskId goalId').lean()) as any[])
		: [];

	const latestBy = async (match: Record<string, unknown>, key: string): Promise<Record<string, NoteRow>> => {
		const rows = (await HubSessionNote.aggregate([
			{ $match: match },
			{ $sort: { createdAt: -1, _id: -1 } },
			{ $group: { _id: `$${key}`, note: { $first: '$$ROOT' } } }
		])) as any[];
		return Object.fromEntries(rows.map((r) => [String(r._id), r.note as NoteRow]));
	};
	const openIds = openTasks.map((t) => String(t._id)).filter((id) => id !== taskId);
	const liveIds = sessions.map((s) => String(s._id));
	const [taskNotes, latestNoteByTask, latestProgressBySession, latestStartBySession, deployments, goalData] = await Promise.all([
		loadTaskNotes(taskId),
		openIds.length ? latestBy({ taskId: { $in: openIds } }, 'taskId') : Promise.resolve({}),
		liveIds.length ? latestBy({ sessionId: { $in: liveIds }, kind: 'progress' }, 'sessionId') : Promise.resolve({}),
		liveIds.length ? latestBy({ sessionId: { $in: liveIds }, kind: 'start' }, 'sessionId') : Promise.resolve({}),
		fetchDeployments(),
		loadBriefGoals(goalIdOf(task))
	]);

	return {
		task,
		workArea: opts.workArea || areaOf(task),
		people: users.map((u) => ({ _id: String(u._id), username: String(u.username) })),
		openTasks,
		relatedTasks,
		sessions,
		sessionTasks,
		taskNotes,
		latestNoteByTask,
		latestProgressBySession,
		latestStartBySession,
		map: MAP_TEXT,
		deployments,
		goals: goalData.goals,
		goal: goalData.goal
	};
}

/** PRD 16 § 2. */
export async function buildTeamBrief(taskId: string, now: Date = new Date(), opts: { workArea?: string | null } = {}): Promise<TeamBrief> {
	return shapeTeamBrief(await loadTeamBriefInputs(taskId, opts), now);
}

export type RelatedSession = { sessionId: string; sessionName: string | null; taskId: string; workArea: string; why: RelationWhy };

/**
 * PRD 17 R16: the running sessions doing related work for this task. `workArea` is the area of
 * this task's own session when it differs from the task's (a spawn override).
 */
export async function relatedSessions(taskId: string, opts: { workArea?: string | null } = {}): Promise<RelatedSession[]> {
	const { connectDB, KanbanTask, AgentSession } = await import('$lib/server/db');
	await connectDB();
	const fields = 'links sourceRef parentTaskId workArea goalId';
	const task = (await KanbanTask.findById(taskId).select(fields).lean()) as any;
	if (!task) return [];
	const sessions = (await AgentSession.find({ status: 'running', taskId: { $ne: taskId } }).select('taskId sessionName workArea').lean()) as any[];
	if (!sessions.length) return [];
	const tasks = (await KanbanTask.find({ _id: { $in: sessions.map((s) => String(s.taskId)) } }).select(fields).lean()) as any[];
	const byId = new Map(tasks.map((t) => [idOf(t), t]));
	const me = { ...task, workArea: opts.workArea || areaOf(task) };
	const out: RelatedSession[] = [];
	for (const s of sessions) {
		const why = relationBetween(me, { ...(byId.get(String(s.taskId)) ?? { _id: s.taskId }), workArea: s.workArea ?? 'none' });
		if (why) out.push({ sessionId: String(s._id), sessionName: s.sessionName ?? null, taskId: String(s.taskId), workArea: s.workArea ?? 'none', why });
	}
	return out;
}
