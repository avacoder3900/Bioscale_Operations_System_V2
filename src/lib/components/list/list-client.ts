/** Browser-side calls to the list API, and the shapes and classes the list components share. */
import type { ListStatus } from '$lib/shared/list-status';
import type { GoalRef, Horizon } from '$lib/shared/goals';

// Mirrors ListItem in $lib/server/list/logic.ts (server module, so restated for the client).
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
	workMode: 'agent' | 'hands_on' | 'either';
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
	// Hub PRD 13.
	rankedAt: string | null;
	rankedBy: string | null;
	handOrderedOn: string | null;
	pinnedBy: string | null;
	pinnedAt: string | null;
	reviewerId: string | null;
	review: { ofTaskId: string; sessionId: string; ofTitle: string | null; ofStatus: ListStatus | null; ofArchived: boolean } | null;
	reviewPending: boolean;
	managerNote: string | null;
	derivedStatus: ListStatus | null;
	// Hub PRD 14 Package A. Worked out by the server on every read.
	doneWhen: string | null;
	/** First sentence of the description, for the muted line under the title. */
	summary: string | null;
	needs: MissingKind[];
	/** The chip: "Needs: Done Criteria"; null when nothing is missing. */
	needsText: string | null;
	// Hub PRD 14 Package E: estimates in working days.
	estimateDays: number | null;
	effortDays: number | null;
	// Hub PRD 22 R4, PRD 23 R9. Optional: a row built before the goals service sends none of them.
	goal?: GoalRef | null;
	/** Who a queued task goes to when it is pulled onto a list. */
	plannedFor?: { _id: string; username: string } | null;
	/** Now on a list; else where it waits: its goal's distance, or its own when it has no goal. */
	horizon?: Horizon | null;
	/** Created for someone else during the day; the night plan places it. */
	pendingPlacement?: { by: string; at: string } | null;
	/** In Later and untouched past the limit (PRD 23 R13). */
	flagged?: boolean;
};
/** What the task standard can find missing (mirrors $lib/server/list/task-standard.ts). */
export type MissingKind = 'clear_title' | 'description' | 'done_when' | 'steps';
/** The item page, opened on the first missing part. */
export const fixHref = (item: Pick<ListItem, 'id' | 'needs'>) => `/list/item/${encodeURIComponent(item.id)}${item.needs[0] ? `?fix=${item.needs[0]}` : ''}`;
export type ListOrder = 'ai' | 'hand';
/** PRD 14 E1: an agent item and the hands-on item to do while it runs (mirrors rank-logic.ts). */
export type SuggestedPair = { agentId: string; handsOnId: string; text: string; sized: boolean };
export type RowGroup<T> = { key: string; pair: SuggestedPair | null; items: T[] };
/**
 * Rows of one section, with each suggested pair as one group so it can be
 * bracketed. A pair is kept only while its two rows sit next to each other,
 * agent first: after a drag or a status change the bracket goes until the
 * server suggests again.
 */
export function bracketRows<T extends { id: string }>(rows: T[], pairs: readonly SuggestedPair[] | null | undefined): RowGroup<T>[] {
	const byAgent = new Map((pairs ?? []).map((p) => [p.agentId, p] as const));
	const out: RowGroup<T>[] = [];
	for (let i = 0; i < rows.length; i++) {
		const pair = byAgent.get(rows[i].id);
		if (pair && rows[i + 1]?.id === pair.handsOnId) {
			out.push({ key: `pair:${pair.agentId}:${pair.handsOnId}`, pair, items: [rows[i], rows[i + 1]] });
			i++;
		} else {
			out.push({ key: rows[i].id, pair: null, items: [rows[i]] });
		}
	}
	return out;
}
export type PairingHint = {
	kind: 'start_agent' | 'start_hands_on' | 'start_both';
	text: string;
	button: string;
	agentItemId: string | null;
	handsOnItemId: string | null;
};
export type Pairing = { agentDoing: number; handsOnDoing: number; hint: PairingHint | null };
export type Person = { _id: string; username: string; displayName?: string };
export type ItemChange = {
	status?: ListStatus;
	reason?: string;
	waitingOn?: string;
	assigneeId?: string | null;
	patch?: Record<string, unknown>;
	/** A manager's one-line note with a give. */
	note?: string;
	/** With status 'done' on a review item: also close the item it reviews. */
	closeOriginal?: boolean;
	/** "Done, next…" (PRD 14 B): mark the item done and add this as its follow-up. Sent on its own. */
	followUp?: { title: string; description?: string };
};
/** `code` is the server's error code, when it sent one (e.g. OUTPUT_REASON_REQUIRED). */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

export async function listApi<T = unknown>(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<ApiResult<T>> {
	try {
		const res = await fetch(
			path,
			body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
		);
		const data = await res.json().catch(() => ({}));
		if (!res.ok) return { ok: false, error: data?.error ?? data?.message ?? `Request failed (${res.status}).`, ...(typeof data?.code === 'string' ? { code: data.code } : {}) };
		return { ok: true, data: data as T };
	} catch {
		return { ok: false, error: 'Could not reach the server.' };
	}
}

/** `placed: 'tonight'`: made for someone else by a non-manager, so it waits in holding for the night's plan (PRD 23 R9). */
export const createItem = (body: Record<string, unknown>) => listApi<{ item: ListItem; placed?: 'now' | 'tonight' }>('/api/list/items', 'POST', body);
export const changeItem = (id: string, body: ItemChange) =>
	listApi<{ item: ListItem; next?: ListItem }>(`/api/list/items/${encodeURIComponent(id)}`, 'PATCH', body);
export const reorder = (userId: string, orderedTaskIds: string[]) =>
	listApi<{ ok: true }>('/api/list/reorder', 'POST', { userId, orderedTaskIds });

export const rankList = (userId: string) =>
	listApi<{ items: ListItem[]; order: ListOrder; run: { mode: 'ai' | 'rule'; costUsd: number; itemCount: number } }>('/api/list/rank', 'POST', { userId });
export const rankAll = () =>
	listApi<{ people: number; items: number; mode: string; costUsd: number; skipped: number }>('/api/list/rank', 'POST', { all: true });
export const giveMany = (taskIds: string[], assigneeId: string, opts: { pin?: boolean; note?: string } = {}) =>
	listApi<{ items: ListItem[]; failed: { id: string; error: string }[] }>('/api/list/give', 'POST', { taskIds, assigneeId, ...opts });

const itemPath = (id: string, rest = '') => `/api/list/items/${encodeURIComponent(id)}${rest}`;
export type DeliverableChange =
	| { op: 'add'; titles: string[] }
	| { op: 'set'; deliverableId: string; status?: string; note?: string; title?: string }
	| { op: 'remove'; deliverableId: string };
export const changeDeliverables = (id: string, body: DeliverableChange) => listApi<{ item: ListItem }>(itemPath(id, '/deliverables'), 'POST', body);
export const addComment = (id: string, content: string) =>
	listApi<{ comment: { id: string; content: string; createdAt: string | null; author: string | null } }>(itemPath(id, '/comments'), 'POST', { content });
export const addLink = <L = unknown>(id: string, body: { taskId: string; type: string; note?: string }) =>
	listApi<{ links: L[] }>(itemPath(id, '/links'), 'POST', body);
export const removeLink = <L = unknown>(id: string, linkId: string) =>
	listApi<{ links: L[] }>(itemPath(id, `/links/${encodeURIComponent(linkId)}`), 'DELETE');
export const saveItemExtras = (id: string, body: { finalOutput?: string; archive?: boolean }) =>
	listApi<{ item: ListItem }>(itemPath(id), 'PATCH', body);

export const TITLE_MESSAGE = 'Give the item a title (1–200 characters).';
/** The R7 message when a title is empty or over 200 characters, else null. */
export function titleProblem(raw: string): string | null {
	const t = raw.trim();
	return !t || t.length > 200 ? TITLE_MESSAGE : null;
}

/** Which rows a page shows: one person's list (open items and what they closed today) or holding. */
export type ListView = { kind: 'person'; ownerId: string } | { kind: 'holding' } | { kind: 'any' };

const EDITABLE = ['title', 'description', 'project', 'tags', 'dueDate', 'workMode', 'workArea', 'managerPinned', 'reviewerId'] as const;

/**
 * What an item will look like once `change` is saved, so the row can move at
 * once (PRD 04 §8.1). Follows the service's rules: holding ⇔ no owner, a
 * holding or closed item that gets an owner lands On List, Doing and Waiting
 * survive a give, starting an ownerless item takes it. The server's item
 * replaces this guess when the request returns.
 */
export function optimisticItem(item: ListItem, change: ItemChange, ctx: { meId: string; people?: Person[] }): ListItem {
	// "Done, next…": the item itself only goes to Done; the follow-up arrives with the server's answer.
	if (change.followUp) return item.listStatus === 'dropped' ? { ...item } : { ...item, listStatus: 'done', waitingOn: null, waitingReason: null, managerNote: null };
	const next: ListItem = { ...item };
	const open = (s: ListStatus) => s === 'on_list' || s === 'doing' || s === 'waiting';
	const toHolding = () => {
		next.assignee = null;
		next.listStatus = 'holding';
		next.personRank = 0;
		next.managerPinned = false;
	};
	const person = (id: string) => {
		const p = ctx.people?.find((x) => x._id === id);
		return { _id: id, username: p?.username ?? (id === ctx.meId ? 'me' : '') };
	};
	if (change.assigneeId !== undefined) {
		if (change.assigneeId === null || change.assigneeId === '') toHolding();
		else {
			const id = change.assigneeId === 'me' ? ctx.meId : change.assigneeId;
			if (next.assignee?._id !== id || !open(next.listStatus)) {
				next.assignee = person(id);
				if (!(next.listStatus === 'doing' || next.listStatus === 'waiting')) next.listStatus = 'on_list';
				next.daysOnList = 0;
				next.personRank = Number.MAX_SAFE_INTEGER;
			}
		}
	}
	if (change.status !== undefined && change.status !== next.listStatus) {
		const from = next.listStatus;
		if (change.status === 'holding') toHolding();
		else if (open(change.status) && !next.assignee) {
			if (from === 'holding') {
				next.assignee = person(ctx.meId);
				next.listStatus = change.status;
				next.daysOnList = 0;
			} else toHolding(); // reopening a closed item nobody owns
		} else {
			if (!open(from) && open(change.status)) {
				next.daysOnList = 0;
				next.personRank = Number.MAX_SAFE_INTEGER;
			}
			next.listStatus = change.status;
		}
		if (from === 'waiting' && next.listStatus !== 'waiting') next.waitingOn = next.waitingReason = null;
		next.managerNote = null;
	}
	if (change.status === 'waiting' && next.listStatus === 'waiting') {
		if (change.waitingOn?.trim()) next.waitingOn = change.waitingOn.trim();
		if (change.reason?.trim()) next.waitingReason = change.reason.trim();
	}
	if (change.patch) {
		for (const k of EDITABLE) {
			if (change.patch[k] === undefined) continue;
			const v = change.patch[k];
			if (k === 'title') next.title = String(v).trim() || next.title;
			else if (k === 'tags') next.tags = Array.isArray(v) ? v.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : next.tags;
			else if (k === 'dueDate') next.dueDate = v ? (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? `${v}T12:00:00.000Z` : String(v)) : null;
			else if (k === 'managerPinned') next.managerPinned = v === true;
			else if (k === 'description' || k === 'project' || k === 'reviewerId') next[k] = (typeof v === 'string' && v.trim()) || null;
			else (next as Record<string, unknown>)[k] = v;
		}
	}
	return next;
}

/** Does this page still show the item? A person's list drops what left it; holding drops what was taken. */
export function inView(item: ListItem, view: ListView): boolean {
	if (view.kind === 'holding') return item.listStatus === 'holding';
	if (view.kind === 'person') return item.assignee?._id === view.ownerId && item.listStatus !== 'holding' && item.listStatus !== 'dropped';
	return true;
}

/** The rows after `change` to item `id`, before the server answers. */
export function optimisticRows(rows: ListItem[], id: string, change: ItemChange, ctx: { meId: string; people?: Person[]; view: ListView }): ListItem[] {
	return rows.flatMap((r) => {
		if (r.id !== id) return [r];
		const next = optimisticItem(r, change, ctx);
		return inView(next, ctx.view) ? [next] : [];
	});
}

export function personName(p: Person): string {
	return p.displayName || p.username;
}

// Tap targets are at least 44 px high (min-h-11).
export const btn =
	'inline-flex min-h-11 items-center justify-center rounded-lg border border-[var(--color-tron-border)] px-3 text-sm font-medium text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)] disabled:opacity-40';
export const btnPrimary =
	'inline-flex min-h-11 items-center justify-center rounded-lg bg-[var(--color-tron-cyan)] px-4 text-sm font-bold text-[var(--color-tron-bg-primary)] hover:opacity-90 disabled:opacity-40';
export const field =
	'min-h-11 w-full rounded-lg border border-[var(--color-tron-border)] bg-[var(--color-tron-bg-primary)] px-3 text-base text-[var(--color-tron-text-primary)] focus:border-[var(--color-tron-cyan)] focus:outline-none';
export const chip = 'inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none';
/** The quiet needs-detail chip (PRD 14 A2): an outline, no fill. */
export const needsChip = `${chip} border border-dashed border-[var(--color-tron-border)] text-[var(--color-tron-text-secondary)] hover:border-[var(--color-tron-cyan)] hover:text-[var(--color-tron-cyan)]`;
