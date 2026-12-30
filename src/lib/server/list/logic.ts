/**
 * Pure parts of the daily list (no database): mapping a kanban_tasks document
 * to a ListItem, lab-time day counting, ordering, and the plan for a status or
 * assignee change. service.ts does the reads and writes around these.
 */
import {
	deriveListStatus,
	LEGACY_STATUS_FOR,
	OPEN_LIST_STATUSES,
	type ListStatus
} from '$lib/shared/list-status';
import { STATUS_DATE_FIELD, type KanbanStatus } from '$lib/shared/kanban-status';
import { dateKey, LAB_TIMEZONE } from '$lib/server/cleaning/recurrence';
import { checkTask, descriptionLead, needsChip, type MissingKind } from './task-standard.js';
import { taskDistance } from '$lib/server/goals/logic';
import type { GoalRef, Horizon } from '$lib/shared/goals';

export type Actor = { _id: string; username: string };
export const SYSTEM_ACTOR: Actor = { _id: 'system', username: 'system' };

export const WORK_MODES = ['agent', 'hands_on', 'either'] as const;
export type WorkMode = (typeof WORK_MODES)[number];
export const WORK_AREAS = ['none', 'bims', 'firmware', 'analysis', 'docs'] as const;
export const ROUTINE_KINDS = ['cleaning', 'pm', 'supply'] as const;

export type ListItem = {
	id: string;
	trackingNumber: string | null;
	title: string;
	description: string | null;
	listStatus: ListStatus;
	assignee: { _id: string; username: string } | null;
	project: string | null;
	tags: string[];
	dueDate: string | null;
	workMode: WorkMode;
	workArea: string;
	onListSince: string | null;
	daysOnList: number;
	personRank: number;
	listPriority: number | null;
	priorityReason: string | null;
	managerPinned: boolean;
	routine: { kind: string; scheduleId: string; occurrenceDate: string } | null;
	source: string | null;
	sourceRef: string | null;
	waitingOn: string | null;
	waitingReason: string | null;
	deliverables: { id: string; title: string; status: string; note: string | null }[];
	activeSession: { id: string; status: string; sessionName: string | null } | null;
	updatedAt: string;
	// Hub PRD 13 (additive).
	rankedAt: string | null;
	rankedBy: string | null;
	/** Lab day the owner last arranged this list by hand; today = hand order wins (R14.2). */
	handOrderedOn: string | null;
	pinnedBy: string | null;
	pinnedAt: string | null;
	reviewerId: string | null;
	/** Present only on review items. `ofTitle` / `ofStatus` / `ofArchived` describe the original item (filled by the service). */
	review: { ofTaskId: string; sessionId: string; ofTitle: string | null; ofStatus: ListStatus | null; ofArchived: boolean } | null;
	/** An agent session on this item ended and its review item is still open (filled by the service). */
	reviewPending: boolean;
	/** A manager's one-line note from a give, shown until the item's status changes (R26). */
	managerNote: string | null;
	/** PRD 04 R31: set on an ownerless legacy item that sits in holding but was Doing or Waiting on the old board. */
	derivedStatus: ListStatus | null;
	// Hub PRD 14 Package A (additive). Worked out on read, never stored.
	/** "Done when": one sentence a second person could check (stored in dor.deliverable). */
	doneWhen: string | null;
	/** First sentence of the description, for the muted line under the title; null when there is nothing to add. */
	summary: string | null;
	/** What the task standard says is missing; empty on closed, routine and review items. */
	needs: MissingKind[];
	/** The chip: "Needs: Done Criteria"; null when nothing is missing. */
	needsText: string | null;
	// Hub PRD 14 Package E (additive): the existing estimate fields, for the suggested order.
	/** Duration in working days; for agent work, how long the agent is expected to run. */
	estimateDays: number | null;
	/** Hands-on effort in working days, when it differs from the duration. */
	effortDays: number | null;
	// Goals (hub PRD 22 R4, PRD 23; additive).
	/** The goal this item sits under (filled by the service); null = no goal. */
	goal: GoalRef | null;
	goalId: string | null;
	/** Who it goes to when it is pulled onto a list; null = the goal's owner. */
	plannedFor: { _id: string; username: string } | null;
	/** Now (on a list), or where it waits: its goal's distance, or its own when it has no goal. null on closed items. */
	horizon: Horizon | null;
	/** In Later and untouched for longer than the limit (filled by the service). Never removed automatically. */
	flagged: boolean;
	/** Asked for another person during the day; the night's plan places it (PRD 23 R9). */
	pendingPlacement: { by: string; at: string } | null;
	/** PRD 23 R20: working days it spent in doing, written when it was marked done. */
	actualDays: number | null;
	/** "Keep" on a flagged Later item: when a person last said it stays. */
	laterReviewedAt: string | null;
	/** Only on the answer to a create that waits for the night (PRD 23 R9). */
	placed?: 'tonight';
};

export type ListErrorCode =
	| 'NOT_FOUND'
	| 'TITLE_REQUIRED'
	| 'ASSIGNEE_INVALID'
	| 'ASSIGNEE_REQUIRED'
	| 'INVALID_STATUS'
	| 'DUPLICATE_ROUTINE'
	| 'INVALID_INPUT'
	| 'FORBIDDEN'
	| 'WAITS_FOR_NIGHT';

/** `code` is for callers to branch on; `status` is the HTTP status the API answers with. */
export class ListError extends Error {
	code: ListErrorCode;
	status: number;
	constructor(code: ListErrorCode, message: string) {
		super(message);
		this.name = 'ListError';
		this.code = code;
		this.status = code === 'NOT_FOUND' ? 404 : code === 'FORBIDDEN' ? 403 : code === 'WAITS_FOR_NIGHT' ? 409 : 400;
	}
}

export const TITLE_MAX = 200;
export const TITLE_MESSAGE = 'Give the item a title (1–200 characters).';

/** Trimmed title, or a ListError when it is empty or too long. */
export function cleanTitle(raw: unknown): string {
	const t = typeof raw === 'string' ? raw.trim() : '';
	if (!t || t.length > TITLE_MAX) throw new ListError('TITLE_REQUIRED', TITLE_MESSAGE);
	return t;
}

export const TAG_MAX = 12;
export const TAG_LENGTH_MAX = 40;

/**
 * PRD 04 R13: tags are trimmed (inner whitespace collapsed), lower-cased and
 * de-duplicated; a tag over 40 characters and any tag past the twelfth are
 * dropped without an error. Accepts an array or a comma-separated string.
 */
export function normalizeListTags(raw: unknown): string[] {
	const list: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const v of list) {
		if (typeof v !== 'string') continue;
		const t = v.trim().replace(/\s+/g, ' ').toLowerCase();
		if (!t || t.length > TAG_LENGTH_MAX || seen.has(t)) continue;
		seen.add(t);
		out.push(t);
		if (out.length === TAG_MAX) break;
	}
	return out;
}

/** At most 12 tags of at most 40 characters; extras are dropped. */
export function capTags(tags: string[]): string[] {
	return tags.filter((t) => t.length <= 40).slice(0, 12);
}

export function isOpenStatus(s: ListStatus): boolean {
	return (OPEN_LIST_STATUSES as readonly string[]).includes(s);
}

/**
 * The status the list shows. deriveListStatus, plus the invariant
 * holding ⇔ no assignee for open items: an old document that is open but has
 * nobody on it is in holding, and one marked holding that has an owner is on
 * that person's list.
 */
export function effectiveListStatus(t: any): ListStatus {
	const s = deriveListStatus(t);
	const hasAssignee = !!t?.assignee?._id;
	if (!hasAssignee && isOpenStatus(s)) return 'holding';
	if (hasAssignee && s === 'holding') return 'on_list';
	return s;
}

const iso = (v: unknown): string | null => {
	if (!v) return null;
	const d = v instanceof Date ? v : new Date(v as any);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Whole calendar days from `from` to `now` as seen in the lab's timezone. 0 = same day. Never negative. */
export function labDaysBetween(from: Date | string | null | undefined, now: Date = new Date(), timeZone: string = LAB_TIMEZONE): number {
	if (!from) return 0;
	const start = from instanceof Date ? from : new Date(from);
	if (Number.isNaN(start.getTime())) return 0;
	const a = Date.parse(`${dateKey(start, timeZone)}T00:00:00Z`);
	const b = Date.parse(`${dateKey(now, timeZone)}T00:00:00Z`);
	return Math.max(0, Math.round((b - a) / 86400000));
}

/** When the item landed where it is now; documents with no onListSince fall back to their last status change, then creation. */
export function listSince(t: any): Date | null {
	const v = t?.onListSince ?? t?.statusChangedAt ?? t?.createdAt ?? null;
	if (!v) return null;
	const d = v instanceof Date ? v : new Date(v);
	return Number.isNaN(d.getTime()) ? null : d;
}

const positiveDays = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

export function mapListItem(t: any, now: Date = new Date()): ListItem {
	const since = listSince(t);
	const shown = effectiveListStatus(t);
	const raw = deriveListStatus(t);
	const routine =
		t.routine && t.routine.scheduleId
			? {
					kind: String(t.routine.kind ?? 'cleaning'),
					scheduleId: String(t.routine.scheduleId),
					occurrenceDate: String(t.routine.occurrenceDate ?? '')
				}
			: null;
	const doneWhen = typeof t.dor?.deliverable === 'string' && t.dor.deliverable.trim() ? t.dor.deliverable.trim() : null;
	// Closed items are history: nothing to ask for.
	const needs = isOpenStatus(shown) || shown === 'holding' ? checkTask(t).missing : [];
	return {
		id: String(t._id),
		trackingNumber: t.trackingNumber ?? null,
		title: String(t.title ?? ''),
		description: t.description ?? null,
		listStatus: shown,
		assignee: t.assignee?._id ? { _id: String(t.assignee._id), username: String(t.assignee.username ?? '') } : null,
		project: t.project ?? null,
		tags: Array.isArray(t.tags) ? t.tags.map(String) : [],
		dueDate: iso(t.dueDate),
		workMode: (WORK_MODES as readonly string[]).includes(t.workMode) ? t.workMode : 'either',
		workArea: typeof t.workArea === 'string' && t.workArea ? t.workArea : 'none',
		onListSince: iso(since),
		daysOnList: labDaysBetween(since, now),
		personRank: typeof t.personRank === 'number' ? t.personRank : 0,
		listPriority: typeof t.listPriority === 'number' ? t.listPriority : null,
		priorityReason: t.priorityReason ?? null,
		managerPinned: t.managerPinned === true,
		routine,
		source: t.source ?? null,
		sourceRef: t.sourceRef ?? null,
		waitingOn: t.waitingOn ?? null,
		waitingReason: t.waitingReason ?? t.blockedReason ?? null,
		deliverables: (t.deliverables ?? []).map((d: any) => ({
			id: String(d._id),
			title: String(d.title ?? ''),
			status: String(d.status ?? 'pending'),
			note: d.note ?? null
		})),
		activeSession: null,
		updatedAt: iso(t.updatedAt) ?? iso(t.createdAt) ?? new Date(0).toISOString(),
		rankedAt: iso(t.rankedAt),
		rankedBy: t.rankedBy ?? null,
		handOrderedOn: typeof t.handOrderedOn === 'string' && t.handOrderedOn ? t.handOrderedOn : null,
		pinnedBy: t.pinnedBy ?? null,
		pinnedAt: iso(t.pinnedAt),
		reviewerId: t.reviewerId ?? null,
		review: t.review?.sessionId
			? { ofTaskId: String(t.review.ofTaskId ?? ''), sessionId: String(t.review.sessionId), ofTitle: null, ofStatus: null, ofArchived: false }
			: null,
		reviewPending: false,
		managerNote: managerNoteOf(t),
		derivedStatus: shown === 'holding' && raw !== 'holding' ? raw : null,
		doneWhen,
		summary: descriptionLead(t.description, t.title),
		needs,
		needsText: needsChip(needs),
		estimateDays: positiveDays(t.estimateDays),
		effortDays: positiveDays(t.effortDays),
		goal: null,
		goalId: typeof t.goalId === 'string' && t.goalId ? t.goalId : null,
		plannedFor: t.plannedFor?._id ? { _id: String(t.plannedFor._id), username: String(t.plannedFor.username ?? '') } : null,
		horizon: taskDistance(shown, null, t.horizon),
		flagged: false,
		actualDays: positiveDays(t.actualDays),
		laterReviewedAt: iso(t.laterReviewedAt),
		pendingPlacement: t.pendingPlacement?.at ? { by: String(t.pendingPlacement.by ?? ''), at: iso(t.pendingPlacement.at) ?? '' } : null
	};
}

export const MANAGER_NOTE_MAX = 200;
const MANAGER_NOTE_RE = /^From [^\s:]+: /;

/** The latest "From <username>: …" comment written since the item's last status change (R26), or null. */
export function managerNoteOf(t: any): string | null {
	const comments: any[] = Array.isArray(t?.comments) ? t.comments : [];
	const since = t?.statusChangedAt ? new Date(t.statusChangedAt).getTime() : 0;
	for (let i = comments.length - 1; i >= 0; i--) {
		const c = comments[i];
		if (typeof c?.content !== 'string' || !MANAGER_NOTE_RE.test(c.content)) continue;
		const at = c.createdAt ? new Date(c.createdAt).getTime() : 0;
		return at >= since ? c.content : null;
	}
	return null;
}

export type ListOrder = 'ai' | 'hand';

/** Rollback switch (PRD 13 §10.4): LIST_RANK_ENABLED=0 turns ranked order (R14.3) and the model pass off. */
export function rankingEnabled(): boolean {
	const v = (process.env.LIST_RANK_ENABLED ?? '').trim().toLowerCase();
	return !(v === '0' || v === 'false' || v === 'off');
}

/**
 * Which order a person's list is shown in (PRD 13 R14): 'hand' when its owner
 * arranged it by hand today (lab day) or ranking is switched off, else 'ai'.
 */
export function listOrderMode(items: Pick<ListItem, 'handOrderedOn' | 'listStatus'>[], today: string = dateKey(new Date())): ListOrder {
	if (!rankingEnabled()) return 'hand';
	return items.some((i) => isOpenStatus(i.listStatus) && i.handOrderedOn === today) ? 'hand' : 'ai';
}

/**
 * Order inside a person's list (PRD 13 R14, replaces PRD 04 R1):
 * pinned first, oldest pin on top; then by hand order (personRank ascending,
 * 0 = unranked → last) or by listPriority descending with unranked last and
 * ties by personRank; then by onListSince.
 */
export function compareListOrder(a: ListItem, b: ListItem, order: ListOrder = 'hand'): number {
	if (a.managerPinned !== b.managerPinned) return a.managerPinned ? -1 : 1;
	if (a.managerPinned) {
		const ap = a.pinnedAt ? Date.parse(a.pinnedAt) : 0;
		const bp = b.pinnedAt ? Date.parse(b.pinnedAt) : 0;
		if (ap !== bp) return ap - bp;
	}
	if (order === 'ai') {
		const as = a.listPriority ?? -1;
		const bs = b.listPriority ?? -1;
		if (as !== bs) return bs - as;
	}
	const ar = a.personRank > 0 ? a.personRank : Number.MAX_SAFE_INTEGER;
	const br = b.personRank > 0 ? b.personRank : Number.MAX_SAFE_INTEGER;
	if (ar !== br) return ar - br;
	const at = a.onListSince ? Date.parse(a.onListSince) : 0;
	const bt = b.onListSince ? Date.parse(b.onListSince) : 0;
	if (at !== bt) return at - bt;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type TaskChange = {
	$set: Record<string, unknown>;
	$unset: Record<string, ''>;
	transition: { fromStatus: string; toStatus: string } | null;
};

/**
 * Fields to write when an item moves to list status `to`. Dual-writes the
 * legacy status, stamps statusChangedAt and the legacy date field, sets
 * committedAt the first time an item leaves holding for real work, and keeps
 * the waiting fields in step, and restarts the days-on-list clock on a reopen.
 * Does not touch the assignee or the rank.
 */
export function planStatusChange(
	task: any,
	to: ListStatus,
	now: Date,
	opts: { reason?: string; waitingOn?: string } = {}
): TaskChange {
	const from = effectiveListStatus(task);
	const legacy = LEGACY_STATUS_FOR[to];
	const $set: Record<string, unknown> = { listStatus: to, status: legacy };
	const $unset: Record<string, ''> = {};
	if (from !== to) {
		$set.statusChangedAt = now;
		const dateField = STATUS_DATE_FIELD[legacy as KanbanStatus];
		if (dateField) $set[dateField] = now;
		if (to !== 'holding' && to !== 'dropped' && !task.committedAt) $set.committedAt = now;
	}
	const reason = opts.reason?.trim().slice(0, 500);
	const waitingOn = opts.waitingOn?.trim().slice(0, 120);
	if (to === 'waiting') {
		if (reason) $set.waitingReason = reason;
		if (waitingOn) $set.waitingOn = waitingOn;
	} else if (from === 'waiting') {
		$unset.waitingReason = '';
		$unset.waitingOn = '';
		$unset.waitingUntil = '';
		$unset.blockedReason = '';
	}
	if (to === 'dropped' && reason) $set.declineReason = reason;
	const wasClosed = from === 'done' || from === 'dropped';
	if (wasClosed && to !== 'done' && to !== 'dropped') {
		// Reopened: a fresh arrival, and never left archived.
		$set.archived = false;
		$unset.archivedAt = '';
		if (to !== 'holding') $set.onListSince = now;
	}
	if (to === 'holding') $unset.onListSince = '';
	return {
		$set,
		$unset,
		transition: from !== to || task.status !== legacy ? { fromStatus: String(task.status ?? ''), toStatus: legacy } : null
	};
}

/** Suggested work mode for a new item (PRD 13 R32). Stored only when the creator left the field untouched. */
export { suggestWorkMode } from '$lib/shared/list-pairing';

export type PairingHint = {
	kind: 'start_agent' | 'start_hands_on' | 'start_both';
	text: string;
	button: string;
	agentItemId: string | null;
	handsOnItemId: string | null;
};
export type Pairing = { agentDoing: number; handsOnDoing: number; hint: PairingHint | null };

/** One agent item + one hands-on item at a time is the aim, never a rule (PRD 13 R33). `items` must be in list order. */
export function computePairing(items: ListItem[]): Pairing {
	const doing = items.filter((i) => i.listStatus === 'doing');
	const agentDoing = doing.filter((i) => i.workMode === 'agent').length;
	const handsOnDoing = doing.filter((i) => i.workMode === 'hands_on').length;
	const onList = items.filter((i) => i.listStatus === 'on_list');
	const agent = onList.find((i) => i.workMode === 'agent') ?? null;
	const hands = onList.find((i) => i.workMode === 'hands_on') ?? null;
	let hint: PairingHint | null = null;
	if (handsOnDoing >= 1 && agentDoing === 0 && agent) {
		hint = {
			kind: 'start_agent',
			text: `You have hands-on work going. Start an agent on “${agent.title}” alongside it?`,
			button: 'Start',
			agentItemId: agent.id,
			handsOnItemId: null
		};
	} else if (agentDoing >= 1 && handsOnDoing === 0 && hands) {
		hint = {
			kind: 'start_hands_on',
			text: `An agent is working. Pick up “${hands.title}” while it runs?`,
			button: 'Start',
			agentItemId: null,
			handsOnItemId: hands.id
		};
	} else if (agentDoing === 0 && handsOnDoing === 0 && agent && hands) {
		hint = {
			kind: 'start_both',
			text: `Suggested pair: “${agent.title}” + “${hands.title}”.`,
			button: 'Start Both',
			agentItemId: agent.id,
			handsOnItemId: hands.id
		};
	}
	return { agentDoing, handsOnDoing, hint };
}

/** Final order for a reorder request: the ids asked for (known ones, once each), then the rest in their current order. */
export function mergeOrder(current: string[], requested: string[]): string[] {
	const known = new Set(current);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of requested) {
		if (known.has(id) && !seen.has(id)) {
			out.push(id);
			seen.add(id);
		}
	}
	for (const id of current) if (!seen.has(id)) out.push(id);
	return out;
}
