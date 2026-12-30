/**
 * The daily list — the only writer of list state (hub PRD 00-contracts).
 *
 * The list reuses kanban_tasks. Every change here writes `listStatus` and the
 * matching legacy `status` together, directly: it does NOT go through
 * kanban/transition.ts, because that is where the old gates live and the list
 * has none. Each write still leaves a transitions[] entry (via 'list') when
 * the status moves, one activityLog entry and one AuditLog entry, so who did
 * what stays on record.
 *
 * Invariant: holding ⇔ no assignee. Giving a holding item to someone puts it
 * on their list; taking the owner off any item sends it to holding.
 */
import { connectDB, KanbanTask, KanbanPeopleBoard, User, AuditLog, Goal, generateId, nextTrackingNumber } from '$lib/server/db';
import { dateKey } from '$lib/server/cleaning/recurrence';
import { isListStatus, LEGACY_STATUS_FOR, type ListStatus } from '$lib/shared/list-status';
import {
	ListError,
	ROUTINE_KINDS,
	WORK_AREAS,
	WORK_MODES,
	MANAGER_NOTE_MAX,
	normalizeListTags,
	cleanTitle,
	compareListOrder,
	effectiveListStatus,
	isOpenStatus,
	listOrderMode,
	mapListItem,
	mergeOrder,
	planStatusChange,
	suggestWorkMode,
	type Actor,
	type ListItem,
	type ListOrder,
	type WorkMode
} from './logic.js';
import { checkTask } from './task-standard.js';
import { notifyAssigned } from '$lib/server/push/notify';
import { goalRefsByGoalIds } from '$lib/server/goals/refs';
import { actualDaysOf, canAttachOwnTask, doingIntervals, isFlagged, ordersFor, taskDistance } from '$lib/server/goals/logic';
import { goalCaps } from '$lib/server/hub/settings';
import { DEFAULT_LATER_FLAG_DAYS } from '$lib/shared/goals';

export { ListError, mapListItem, SYSTEM_ACTOR } from './logic.js';
export type { Actor, ListItem } from './logic.js';

/** Legacy statuses that can hold open list work (dual-written, so they index every list item). */
const OPEN_LEGACY = ['captured', 'processed', 'icebox', 'ready', 'wip', 'waiting', 'blocked', 'review'];
export const HOLDING_PAGE = 100;

type ActivityAction = 'list.create' | 'list.status' | 'list.assign' | 'list.update' | 'list.reorder' | 'list.waits';

function activity(action: ActivityAction, details: Record<string, unknown>, actor: Actor, at: Date) {
	return { _id: generateId(), action, details: { ...details, via: 'list' }, createdAt: at, createdBy: actor.username };
}

async function audit(recordId: string, actor: Actor, newData: Record<string, unknown>, action = 'UPDATE', oldData?: Record<string, unknown>) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'kanban_tasks',
		recordId,
		action,
		oldData,
		newData: { ...newData, via: 'list', actorId: actor._id },
		changedBy: actor.username,
		changedAt: new Date()
	});
}

function requireActor(actor: Actor) {
	if (!actor || !actor.username) throw new ListError('INVALID_INPUT', 'An actor is required.');
}

async function resolveUser(userId: string): Promise<{ _id: string; username: string }> {
	const key = String(userId ?? '').trim();
	const user: any = key ? await User.findById(key).select('_id username isActive').lean() : null;
	if (!user || user.isActive === false) throw new ListError('ASSIGNEE_INVALID', 'That person is not an active user.');
	return { _id: String(user._id), username: String(user.username) };
}

const MANAGER_PERMISSIONS = ['list:manage', 'admin:full', 'admin:users'];

/**
 * Is this actor a list manager (list:manage in a role, or an admin; PRD 13 R22)?
 * Read from the user's roles, so every caller of the service gets the same answer.
 * The system actor is not a person and is never a manager.
 */
export async function actorIsManager(actor: Actor): Promise<boolean> {
	if (!actor?._id || actor._id === 'system') return false;
	await connectDB();
	const u: any = await User.findById(String(actor._id)).select('isActive roles.permissions').lean();
	if (!u || u.isActive === false) return false;
	const perms: string[] = (u.roles ?? []).flatMap((r: any) => r.permissions ?? []);
	return MANAGER_PERMISSIONS.some((p) => perms.includes(p));
}

/** Items the list makes for itself (routine work, review items, system items): the daytime rules of PRD 23 do not hold them back. */
function isSystemWork(t: { routine?: any; review?: any; source?: unknown }): boolean {
	return !!t?.routine?.scheduleId || !!t?.review?.sessionId || (typeof t?.source === 'string' && t.source.startsWith('system:'));
}

/** The task, or NOT_FOUND. Archived items can only be reopened (`allowArchived`). */
async function getTask(taskId: string, allowArchived = false): Promise<any> {
	const task: any = await KanbanTask.findById(String(taskId)).lean();
	if (!task) throw new ListError('NOT_FOUND', 'Item not found.');
	if (task.archived && !allowArchived) throw new ListError('INVALID_INPUT', 'That item is archived. Reopen it first.');
	return task;
}

/** Rank that puts a new arrival at the bottom of a person's list. */
async function bottomRank(userId: string): Promise<number> {
	const last: any = await KanbanTask.findOne({ 'assignee._id': userId, archived: { $ne: true }, status: { $in: OPEN_LEGACY } })
		.sort({ personRank: -1 })
		.select('personRank')
		.lean();
	return (last?.personRank ?? 0) + 1;
}

/**
 * PRD 04 R6: `activeSession` comes from the Sessions package's optional hook.
 * The module is loaded on demand; if it is missing, or the read fails, items
 * keep `activeSession: null` — the list must keep working without it.
 */
async function attachSessions(items: ListItem[]): Promise<void> {
	if (!items.length) return;
	try {
		const hub: any = await import('$lib/server/hub/sessions');
		if (typeof hub?.attachActiveSessions === 'function') await hub.attachActiveSessions(items);
	} catch (err) {
		console.error('[list] active sessions unavailable', err);
		for (const i of items) i.activeSession = null;
	}
}

async function toItems(tasks: any[]): Promise<ListItem[]> {
	const now = new Date();
	const items = tasks.map((t) => mapListItem(t, now));
	await attachSessions(items);
	await attachReviewState(items);
	await attachGoals(items, now);
	return items;
}

/**
 * PRD 22 R4: the goal each item sits under, its distance, and the Later flag.
 * An item with no goal that is on a list needs no read at all. Any read error
 * leaves the defaults: the list must keep working.
 */
async function attachGoals(items: ListItem[], now: Date): Promise<void> {
	const withGoal = items.filter((i) => i.goalId);
	const waiting = items.filter((i) => i.listStatus === 'holding');
	if (!withGoal.length && !waiting.length) return;
	try {
		const refs = withGoal.length ? await goalRefsByGoalIds(withGoal.map((i) => i.goalId)) : new Map();
		for (const i of withGoal) {
			i.goal = refs.get(i.goalId!) ?? null;
			if (i.goal) i.horizon = taskDistance(i.listStatus, i.goal.horizon, i.horizon);
		}
		const loose = waiting.filter((i) => !i.goal && i.horizon === 'later');
		if (!loose.length) return;
		const days = await goalCaps().then(
			(c) => c.laterFlagDays,
			() => DEFAULT_LATER_FLAG_DAYS
		);
		for (const i of loose) i.flagged = isFlagged({ horizon: 'later', updatedAt: i.updatedAt, laterReviewedAt: i.laterReviewedAt }, now, days);
	} catch (err) {
		console.error('[list] goal read failed', err);
	}
}

/**
 * PRD 13 R41/R44: mark items whose agent work waits for review, and give
 * review items their original's title and state. Any read error leaves the
 * defaults — the list must keep working.
 */
async function attachReviewState(items: ListItem[]): Promise<void> {
	if (!items.length) return;
	try {
		const ids = items.map((i) => i.id);
		const pending = (await KanbanTask.find({ 'review.ofTaskId': { $in: ids }, archived: { $ne: true }, status: { $in: OPEN_LEGACY } })
			.select('review.ofTaskId')
			.lean()) as any[];
		const waiting = new Set(pending.map((r) => String(r.review?.ofTaskId)));
		for (const i of items) i.reviewPending = waiting.has(i.id);

		const reviews = items.filter((i) => i.review);
		if (!reviews.length) return;
		const originals = (await KanbanTask.find({ _id: { $in: reviews.map((i) => i.review!.ofTaskId) } })
			.select('title status listStatus assignee archived')
			.lean()) as any[];
		const byId = new Map(originals.map((o) => [String(o._id), o]));
		for (const i of reviews) {
			const o = byId.get(i.review!.ofTaskId);
			i.review!.ofTitle = o?.title ?? null;
			i.review!.ofStatus = o ? effectiveListStatus(o) : null;
			i.review!.ofArchived = !o || o.archived === true;
		}
	} catch (err) {
		console.error('[list] review state read failed', err);
	}
}

/** One item as the list shows it (archived ones too), or NOT_FOUND. */
export async function getListItem(taskId: string): Promise<ListItem> {
	await connectDB();
	return readItem(String(taskId ?? ''));
}

async function readItem(taskId: string): Promise<ListItem> {
	const task: any = await KanbanTask.findById(taskId).select(LIST_FIELDS).slice('comments', -NOTE_COMMENTS).lean();
	if (!task) throw new ListError('NOT_FOUND', 'Item not found.');
	return (await toItems([task]))[0];
}

function parseDue(v: Date | string | null | undefined): Date | null | undefined {
	if (v === undefined) return undefined;
	if (v === null || v === '') return null;
	if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v;
	// A bare day is stored at noon UTC so it reads as the same day in the lab.
	const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T12:00:00Z`) : new Date(v);
	if (Number.isNaN(d.getTime())) throw new ListError('INVALID_INPUT', 'Due date is not a valid date.');
	return d;
}

export const ESTIMATE_MAX_DAYS = 60;
/** An estimate in working days (0 < n ≤ 60, kept to two decimals), or null to clear it. */
function checkEstimate(v: unknown): number | null {
	if (v === null || v === '') return null;
	const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
	if (!Number.isFinite(n) || n <= 0 || n > ESTIMATE_MAX_DAYS) {
		throw new ListError('INVALID_INPUT', `Give the estimate in working days, more than 0 and at most ${ESTIMATE_MAX_DAYS}.`);
	}
	return Math.round(n * 100) / 100;
}

function checkWorkMode(v: unknown): WorkMode {
	if (!(WORK_MODES as readonly string[]).includes(v as string)) {
		throw new ListError('INVALID_INPUT', `Work mode must be one of ${WORK_MODES.join(', ')}.`);
	}
	return v as WorkMode;
}
function checkWorkArea(v: unknown): string {
	if (!(WORK_AREAS as readonly string[]).includes(v as string)) {
		throw new ListError('INVALID_INPUT', `Work area must be one of ${WORK_AREAS.join(', ')}.`);
	}
	return v as string;
}

/**
 * Hooks run after an item's status changed (the Routine package uses this to
 * write the cleaning sign-off or skip). A hook that throws is logged and
 * ignored: the list change has already been saved.
 */
type StatusHook = (e: { item: ListItem; from: ListStatus; to: ListStatus; actor: Actor; reason?: string }) => void | Promise<void>;
const statusHooks = new Map<string, StatusHook>();
export function registerStatusHook(name: string, fn: StatusHook) {
	statusHooks.set(name, fn);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createListItem(
	input: {
		title: string;
		description?: string;
		assigneeId?: string | null;
		project?: string;
		tags?: string[];
		dueDate?: Date | string | null;
		workMode?: 'agent' | 'hands_on' | 'either';
		workArea?: string;
		source?: string;
		sourceRef?: string;
		routine?: { kind: 'cleaning' | 'pm' | 'supply'; scheduleId: string; occurrenceDate: string };
		/** PRD 13 (additive): who reviews agent work on it; review-item marker; typed links to other items. */
		reviewerId?: string | null;
		review?: { ofTaskId: string; sessionId: string; reviewerId: string };
		links?: { taskId: string; type: 'blocks' | 'blocked_by' | 'relates_to' | 'follows'; note?: string }[];
		/** PRD 14 A1 (additive): one sentence a second person could check; stored in dor.deliverable. */
		doneWhen?: string | null;
		/** PRD 22 R12 (additive): the goal it sits under. */
		goalId?: string | null;
		/** PRD 22 (additive): for an item with no owner yet, who it goes to when it is pulled onto a list. */
		plannedForId?: string | null;
		/** PRD 22 R21 (additive): where it joins its goal's queue. `front` = pulled next. Default end. */
		position?: 'front' | 'end' | null;
		/** PRD 22 R3 (additive): distance of a loose item (no owner, no goal). A manager's call; unset = later. */
		horizon?: 'next' | 'later' | null;
	},
	actor: Actor,
	/**
	 * `manager`: the caller already knows whether the actor is a manager (else the actor's roles are read).
	 * `followUp`: set by finishWithFollowUp only: the item continues its owner's own work, so it lands at once,
	 * in the finished item's place and under its goal (PRD 23 R7).
	 */
	opts: { manager?: boolean; followUp?: { personRank?: number; listPriority?: number | null; rankedAt?: Date | null; goalId?: string | null; goalOrder?: number | null } } = {}
): Promise<ListItem> {
	requireActor(actor);
	await connectDB();
	const title = cleanTitle(input?.title);
	const owner = input.assigneeId ? await resolveUser(input.assigneeId) : null;
	let manager: boolean | undefined = opts.manager;
	const isManager = async () => (manager ??= await actorIsManager(actor));
	const systemWork = !!opts.followUp || isSystemWork({ routine: input.routine, review: input.review, source: input.source });
	// PRD 23 R9: work for someone else waits for the night, unless a manager put it there or it is the list's own item
	// (routine work, a review item, a system item). A caller with no person behind it is never a manager.
	const waits = !!owner && owner._id !== actor._id && !systemWork && !(await isManager());
	const assignee = waits ? null : owner;
	let plannedFor = waits ? owner : null;
	if (!assignee && !plannedFor && input.plannedForId) plannedFor = await resolveUser(input.plannedForId);

	// PRD 22 R12: under a goal. A follow-up inherits its goal; anyone else needs the right to attach.
	let goalId: string | null = null;
	let goalOrder: number | null = null;
	if (opts.followUp) {
		goalId = opts.followUp.goalId ?? null;
		goalOrder = opts.followUp.goalOrder ?? null;
	} else if (input.goalId) {
		const goal: any = await Goal.findById(String(input.goalId)).select('status owner').lean();
		if (!goal) throw new ListError('NOT_FOUND', 'Goal not found.');
		if (goal.status !== 'open') throw new ListError('INVALID_INPUT', 'That goal is closed.');
		{
			const goalOwner = !!goal.owner?._id && String(goal.owner._id) === actor._id;
			const taskIsOwn = !!assignee && assignee._id === actor._id;
			const allowed =
				goalOwner ||
				(await isManager()) ||
				canAttachOwnTask({ taskIsOwn, hasTasksUnder: taskIsOwn && !!(await KanbanTask.findOne({ goalId: String(goal._id), 'assignee._id': actor._id, archived: { $ne: true } }).select('_id').lean()) });
			if (!allowed) throw new ListError('FORBIDDEN', 'Only a manager or the goal owner can add work under that goal. You can add your own task to a goal you already have tasks under.');
		}
		goalId = String(goal._id);
		goalOrder = (await goalOrdersFor(goalId, input.position === 'front' ? 'front' : 'end', 1))[0];
	}
	let horizon: 'next' | 'later' | undefined;
	if (input.horizon === 'next' || input.horizon === 'later') {
		if (input.horizon === 'next' && !(await isManager())) throw new ListError('FORBIDDEN', 'Only a manager can mark loose work as Next.');
		if (!assignee && !goalId) horizon = input.horizon;
	}
	const workArea = input.workArea === undefined ? 'none' : checkWorkArea(input.workArea);
	// PRD 13 R32: an untouched work mode takes the suggestion.
	const workMode =
		input.workMode === undefined
			? suggestWorkMode({ workArea, routine: input.routine, tags: input.tags, text: `${title} ${input.description ?? ''}` })
			: checkWorkMode(input.workMode);
	const dueDate = parseDue(input.dueDate) ?? undefined;

	let routine: { kind: string; scheduleId: string; occurrenceDate: string } | undefined;
	if (input.routine) {
		const r = input.routine;
		if (!(ROUTINE_KINDS as readonly string[]).includes(r.kind) || !r.scheduleId || !/^\d{4}-\d{2}-\d{2}$/.test(r.occurrenceDate ?? '')) {
			throw new ListError('INVALID_INPUT', 'Routine needs a kind, a schedule id and an occurrence date (YYYY-MM-DD).');
		}
		routine = { kind: r.kind, scheduleId: String(r.scheduleId), occurrenceDate: r.occurrenceDate };
		// Checked before a tracking number is spent; the unique index is the real guard.
		const dup = await KanbanTask.findOne({ 'routine.scheduleId': routine.scheduleId, 'routine.occurrenceDate': routine.occurrenceDate })
			.select('_id')
			.lean();
		if (dup) throw new ListError('DUPLICATE_ROUTINE', 'That routine item already exists.');
	}

	const tags = normalizeListTags(input.tags);
	// Same as capture: a failed counter never loses the item, it is created unnumbered.
	let trackingNumber: string | undefined;
	try {
		trackingNumber = await nextTrackingNumber('task');
	} catch (err) {
		console.error('[list] tracking number allocation failed, creating unnumbered', err);
	}

	const now = new Date();
	const listStatus: ListStatus = assignee ? 'on_list' : 'holding';
	const legacy = LEGACY_STATUS_FOR[listStatus];
	const _id = generateId();
	try {
		await KanbanTask.create({
			_id,
			trackingNumber,
			title,
			description: input.description?.trim() || undefined,
			...(typeof input.doneWhen === 'string' && input.doneWhen.trim() ? { dor: { deliverable: input.doneWhen.trim().slice(0, 2000) } } : {}),
			status: legacy,
			listStatus,
			itemType: routine ? 'chore' : 'deliverable',
			classOfService: routine ? 'chore' : 'standard',
			origin: 'planned',
			assignee: assignee ?? undefined,
			onListSince: assignee ? now : undefined,
			personRank: assignee ? (opts.followUp?.personRank && opts.followUp.personRank > 0 ? opts.followUp.personRank : await bottomRank(assignee._id)) : 0,
			...(assignee && opts.followUp && typeof opts.followUp.listPriority === 'number'
				? { listPriority: opts.followUp.listPriority, rankedAt: opts.followUp.rankedAt ?? now, rankedBy: 'rule', priorityReason: 'Carries on from the task just finished.' }
				: {}),
			...(goalId ? { goalId, goalOrder: goalOrder ?? 0 } : {}),
			...(plannedFor ? { plannedFor } : {}),
			...(horizon ? { horizon } : {}),
			...(waits ? { pendingPlacement: { by: actor.username, at: now } } : {}),
			project: input.project?.trim() || undefined,
			tags,
			dueDate,
			workMode,
			workArea,
			routine,
			source: input.source ?? 'list',
			sourceRef: input.sourceRef,
			...(input.reviewerId ? { reviewerId: String(input.reviewerId) } : {}),
			...(input.review?.sessionId
				? { review: { ofTaskId: String(input.review.ofTaskId), sessionId: String(input.review.sessionId), reviewerId: String(input.review.reviewerId ?? '') } }
				: {}),
			...(input.links?.length
				? { links: input.links.slice(0, 20).map((l) => ({ _id: generateId(), taskId: String(l.taskId), type: l.type, note: l.note, createdAt: now, createdBy: actor.username })) }
				: {}),
			statusChangedAt: now,
			...(assignee ? { readyDate: now, committedAt: now } : {}),
			createdBy: actor.username,
			transitions: [{ _id: generateId(), fromStatus: null, toStatus: legacy, changedBy: actor.username, via: 'list', timestamp: now }],
			activityLog: [
				activity(
					'list.create',
					{ listStatus, assignee: assignee?.username ?? null, source: input.source ?? 'list', ...(goalId ? { goalId } : {}), ...(waits ? { waitsFor: owner!.username } : {}) },
					actor,
					now
				)
			]
		});
	} catch (err: any) {
		if (err?.code === 11000 && routine) throw new ListError('DUPLICATE_ROUTINE', 'That routine item already exists.');
		throw err;
	}
	await audit(
		_id,
		actor,
		{
			event: 'list.create',
			title,
			listStatus,
			status: legacy,
			assignee: assignee?.username ?? null,
			trackingNumber: trackingNumber ?? null,
			...(goalId ? { goalId } : {}),
			...(waits ? { pendingPlacement: owner!.username } : {})
		},
		'INSERT'
	);
	const item = await readItem(_id);
	if (waits) item.placed = 'tonight';
	return item;
}

/**
 * Move an item to `to`. Any status from any other; no limits. `holding` takes
 * the owner off (holding ⇔ no assignee). An open status on a holding item
 * nobody owns gives it to the actor — starting a holding item is taking it.
 * Reopening a closed item nobody owns sends it to holding.
 */
export async function setItemStatus(
	taskId: string,
	to: ListStatus,
	actor: Actor,
	opts: { reason?: string; waitingOn?: string } = {}
): Promise<ListItem> {
	requireActor(actor);
	if (!isListStatus(to)) throw new ListError('INVALID_STATUS', `'${String(to)}' is not a list status.`);
	await connectDB();
	if (to === 'holding') return assignItem(taskId, null, actor);

	const task = await getTask(taskId, isOpenStatus(to));
	const from = effectiveListStatus(task);
	if (task.archived && isOpenStatus(from)) throw new ListError('INVALID_INPUT', 'That item is archived.');
	const closed = from === 'done' || from === 'dropped';
	const hasOwner = !!task.assignee?._id;
	if (closed && isOpenStatus(to) && !hasOwner) return assignItem(taskId, null, actor);

	const now = new Date();
	const change = planStatusChange(task, to, now, opts);
	const details: Record<string, unknown> = { from, to };
	if (opts.reason?.trim()) details.reason = opts.reason.trim().slice(0, 500);
	if (opts.waitingOn?.trim()) details.waitingOn = opts.waitingOn.trim().slice(0, 120);

	if (isOpenStatus(to) && !hasOwner) {
		if (actor._id === 'system') throw new ListError('ASSIGNEE_REQUIRED', 'Pick a person before moving an item out of holding.');
		const me = await resolveUser(actor._id);
		change.$set.assignee = me;
		change.$set.onListSince = now;
		change.$set.personRank = await bottomRank(me._id);
		details.assignee = me.username;
	} else if (closed && isOpenStatus(to)) {
		change.$set.personRank = await bottomRank(String(task.assignee._id));
	}

	// PRD 23 R20: on done, how long it was in doing (working days). Nothing measured → nothing stored.
	if (to === 'done' && from !== 'done') {
		const transitions = [...(task.transitions ?? [])];
		if (from === 'doing' && !transitions.some((t: any) => t?.toStatus === 'wip')) {
			transitions.push({ toStatus: 'wip', timestamp: task.wipDate ?? task.statusChangedAt });
		}
		const actual = actualDaysOf(doingIntervals(transitions, now));
		if (actual !== null) change.$set.actualDays = actual;
	}

	const waitingEdited = to === 'waiting' && (change.$set.waitingReason !== undefined || change.$set.waitingOn !== undefined);
	if (from === to && !waitingEdited && !change.$set.assignee) {
		// Same status: nothing to log. (A legacy document keeps deriving the same status.)
		return readItem(taskId);
	}

	const update: Record<string, any> = {
		$set: change.$set,
		$push: { activityLog: activity('list.status', details, actor, now) }
	};
	if (Object.keys(change.$unset).length) update.$unset = change.$unset;
	if (change.transition) {
		update.$push.transitions = {
			_id: generateId(),
			...change.transition,
			changedBy: actor.username,
			via: 'list',
			reason: details.reason,
			timestamp: now
		};
	}
	await KanbanTask.updateOne({ _id: task._id }, update);
	await audit(String(task._id), actor, { event: 'list.status', ...details, listStatus: to, status: change.$set.status }, 'UPDATE', {
		listStatus: task.listStatus ?? null,
		status: task.status ?? null
	});

	const item = await readItem(String(task._id));
	if (from !== to) await runStatusHooks(item, from, to, actor, details.reason as string | undefined);
	return item;
}

async function runStatusHooks(item: ListItem, from: ListStatus, to: ListStatus, actor: Actor, reason?: string) {
	if (item.routine) await import('$lib/server/routine/sync').then((m) => m.syncRoutineRecord(item, to, actor, { reason, from })).catch((err) => console.error('[list] routine sync failed', err)); // Routine package (PRD 12 §6.3)
	for (const [name, hook] of statusHooks) {
		try {
			await hook({ item, from, to, actor, reason });
		} catch (err) {
			console.error(`[list] status hook '${name}' failed`, err);
		}
	}
}

/**
 * "Done, next…" (hub PRD 14 B, decision D5): finish an item and roll it into a
 * follow-up. The old item goes to Done; the new one gets the same owner, source
 * reference, project, tags and goal, takes the old item's place in that person's
 * list (PRD 23 R7: your own work continues at once; it used to go to the bottom),
 * or goes to holding when the old item had no owner or its owner is no longer
 * active, and carries a `follows` link to the old one. The old item shows the reverse as
 * "Followed By".
 *
 * The old item is closed first, so a failure in between leaves nothing to undo
 * and asking again is safe: an item that is already Done only gets the
 * follow-up, and a follow-up with the same title is not made twice.
 */
export async function finishWithFollowUp(
	taskId: string,
	next: { title: string; description?: string | null },
	actor: Actor
): Promise<{ done: ListItem; next: ListItem }> {
	requireActor(actor);
	await connectDB();
	const title = cleanTitle(next?.title);
	const task = await getTask(taskId);
	const id = String(task._id);
	const from = effectiveListStatus(task);
	if (from === 'dropped') throw new ListError('INVALID_INPUT', 'That item was dropped. Reopen it first.');

	const done = from === 'done' ? await readItem(id) : await setItemStatus(id, 'done', actor, { reason: `Next: ${title}` });

	const again: any = await KanbanTask.findOne({ title, links: { $elemMatch: { taskId: id, type: 'follows' } } })
		.select('_id')
		.lean();
	if (again) return { done, next: await readItem(String(again._id)) };

	let assigneeId: string | null = null;
	if (task.assignee?._id) {
		assigneeId = await resolveUser(String(task.assignee._id)).then(
			(u) => u._id,
			() => null
		);
	}
	// A system item is exempt from the task standard; its follow-up is ordinary work and is checked like any item.
	const source = typeof task.source === 'string' && task.source && !task.source.startsWith('system:') ? task.source : 'list';
	const created = await createListItem(
		{
			title,
			description: typeof next.description === 'string' ? next.description : undefined,
			assigneeId,
			project: task.project ?? undefined,
			tags: Array.isArray(task.tags) ? task.tags : undefined,
			source,
			sourceRef: task.sourceRef ?? undefined,
			links: [{ taskId: id, type: 'follows' }]
		},
		actor,
		{
			followUp: {
				personRank: typeof task.personRank === 'number' ? task.personRank : 0,
				listPriority: typeof task.listPriority === 'number' ? task.listPriority : null,
				rankedAt: task.rankedAt ?? null,
				goalId: await openGoalId(task.goalId),
				goalOrder: typeof task.goalOrder === 'number' ? task.goalOrder : null
			}
		}
	);
	const followedBy = { taskId: created.id, trackingNumber: created.trackingNumber, title: created.title };
	await KanbanTask.updateOne({ _id: id }, { $push: { activityLog: activity('list.update', { followedBy }, actor, new Date()) } });
	await audit(id, actor, { event: 'list.follow_up', followedBy });
	return { done, next: created };
}

/** PRD 22 R21: goalOrder values for `count` tasks joining a goal at the front or the end of its queue. */
export async function goalOrdersFor(goalId: string, position: 'front' | 'end', count: number): Promise<number[]> {
	const rows = (await KanbanTask.find({ goalId }).select('goalOrder status listStatus assignee archived').lean()) as any[];
	const order = (t: any) => (typeof t.goalOrder === 'number' ? t.goalOrder : 0);
	const open = rows.filter((t) => !t.archived && !['done', 'dropped'].includes(effectiveListStatus(t)));
	return ordersFor(position, open.map(order), rows.map(order), count);
}

/** The goal id when that goal is still open, else null: a follow-up never lands under a closed goal. */
async function openGoalId(goalId: unknown): Promise<string | null> {
	if (typeof goalId !== 'string' || !goalId) return null;
	const goal: any = await Goal.findById(goalId).select('status').lean();
	return goal?.status === 'open' ? goalId : null;
}

/**
 * Give an item to a person (`userId`), or to nobody (`null` → holding).
 * `userId === actor._id` is a take. A holding or closed item lands On list; a
 * Doing or Waiting item keeps its status. The new owner gets it at the bottom.
 *
 * PRD 23 R11: only a manager gives work to another person during the day.
 * Anyone else is refused with WAITS_FOR_NIGHT and the item is marked for that
 * person instead (`plannedFor` + `pendingPlacement`); the night's plan places it.
 * Taking an item yourself and sending one to holding are always allowed.
 */
export async function assignItem(taskId: string, userId: string | null, actor: Actor, opts: { given?: ListItem[]; manager?: boolean } = {}): Promise<ListItem> {
	requireActor(actor);
	await connectDB();
	const task = await getTask(taskId, true);
	const next = userId ? await resolveUser(userId) : null;
	const prevId = task.assignee?._id ? String(task.assignee._id) : null;
	const from = effectiveListStatus(task);
	if (task.archived && isOpenStatus(from)) throw new ListError('INVALID_INPUT', 'That item is archived.');
	const now = new Date();

	const to: ListStatus = !next ? 'holding' : from === 'doing' || from === 'waiting' ? from : 'on_list';
	const sameOwner = (next?._id ?? null) === prevId;
	if (sameOwner && from === to) return readItem(taskId);

	if (next && !sameOwner && next._id !== actor._id && !isSystemWork(task) && !(opts.manager ?? (await actorIsManager(actor)))) {
		const details = { to: next.username, from: task.assignee?.username ?? null, kind: 'waits' };
		await KanbanTask.updateOne(
			{ _id: task._id },
			{ $set: { plannedFor: next, pendingPlacement: { by: actor.username, at: now } }, $push: { activityLog: activity('list.waits', details, actor, now) } }
		);
		await audit(String(task._id), actor, { event: 'list.waits', ...details });
		throw new ListError('WAITS_FOR_NIGHT', `${next.username} gets this with tonight's plan. Only a manager puts work on someone else's list during the day.`);
	}

	const change = planStatusChange(task, to, now);
	const $set = change.$set;
	const $unset = change.$unset;
	if (task.pendingPlacement) $unset.pendingPlacement = ''; // placed (or sent to holding) on purpose: nothing left to wait for
	if (next) {
		$set.assignee = next;
		if (!sameOwner || from === 'done' || from === 'dropped') {
			$set.personRank = await bottomRank(next._id);
			$set.onListSince = now;
		}
	} else {
		$unset.assignee = '';
		$set.personRank = 0;
	}
	const kind = !next ? 'holding' : next._id === actor._id ? 'take' : 'give';
	const details = { from: task.assignee?.username ?? null, to: next?.username ?? null, kind, fromStatus: from, toStatus: to };
	const update: Record<string, any> = { $set, $push: { activityLog: activity('list.assign', details, actor, now) } };
	if (Object.keys($unset).length) update.$unset = $unset;
	if (change.transition) {
		update.$push.transitions = { _id: generateId(), ...change.transition, changedBy: actor.username, via: 'list', timestamp: now };
	}
	await KanbanTask.updateOne({ _id: task._id }, update);
	await audit(String(task._id), actor, { event: 'list.assign', ...details, listStatus: to, status: $set.status }, 'UPDATE', {
		assignee: task.assignee?.username ?? null,
		listStatus: task.listStatus ?? null,
		status: task.status ?? null
	});
	const item = await readItem(String(task._id));
	if (from !== to) await runStatusHooks(item, from, to, actor);
	// PRD 19 R16: tell the new owner's phone, unless they took it themselves. giveItems collects and sends one.
	if (next && !sameOwner && next._id !== actor._id) {
		if (opts.given) opts.given.push(item);
		else await notifyAssigned(next._id, [item], actor._id);
	}
	return item;
}

export async function updateItem(
	taskId: string,
	patch: Partial<{
		title: string;
		description: string | null;
		project: string | null;
		tags: string[];
		dueDate: Date | string | null;
		workMode: 'agent' | 'hands_on' | 'either';
		/** PRD 14 E1: working days, 0 < n ≤ 60; null clears it. */
		estimateDays: number | null;
		workArea: string;
		managerPinned: boolean;
		reviewerId: string | null;
	}>,
	actor: Actor,
	/** `manager`: the caller holds list:manage or is an admin. Only a manager may pin or unpin (PRD 13 R23). */
	opts: { manager?: boolean } = {}
): Promise<ListItem> {
	requireActor(actor);
	await connectDB();
	const task = await getTask(taskId);
	const $set: Record<string, unknown> = {};
	const $unset: Record<string, ''> = {};
	const changed: Record<string, unknown> = {};
	const text = (key: 'description' | 'project', v: string | null | undefined) => {
		const next = (v ?? '').trim() || null;
		if (next === (task[key] ?? null)) return;
		if (next) $set[key] = next;
		else $unset[key] = '';
		changed[key] = next;
	};

	if (patch?.title !== undefined) {
		const t = cleanTitle(patch.title);
		if (t !== task.title) changed.title = $set.title = t;
	}
	if (patch?.description !== undefined) text('description', patch.description);
	if (patch?.project !== undefined) text('project', patch.project);
	if (patch?.tags !== undefined) {
		const tags = normalizeListTags(patch.tags);
		if (JSON.stringify(tags) !== JSON.stringify(task.tags ?? [])) changed.tags = $set.tags = tags;
	}
	if (patch?.dueDate !== undefined) {
		const due = parseDue(patch.dueDate);
		const before = task.dueDate ? new Date(task.dueDate).getTime() : null;
		if (due === null && before !== null) {
			$unset.dueDate = '';
			changed.dueDate = null;
		} else if (due && due.getTime() !== before) {
			changed.dueDate = $set.dueDate = due;
		}
	}
	if (patch?.workMode !== undefined && checkWorkMode(patch.workMode) !== (task.workMode ?? 'either')) {
		changed.workMode = $set.workMode = patch.workMode;
	}
	if (patch?.estimateDays !== undefined) {
		const next = checkEstimate(patch.estimateDays);
		const before = typeof task.estimateDays === 'number' ? task.estimateDays : null;
		if (next !== before) {
			if (next === null) $unset.estimateDays = '';
			else $set.estimateDays = next;
			changed.estimateDays = next;
		}
	}
	if (patch?.workArea !== undefined && checkWorkArea(patch.workArea) !== (task.workArea ?? 'none')) {
		changed.workArea = $set.workArea = patch.workArea;
	}
	const now = new Date();
	if (patch?.managerPinned !== undefined && !!patch.managerPinned !== (task.managerPinned === true)) {
		if (!opts.manager) throw new ListError('FORBIDDEN', 'Only a manager can pin items.');
		changed.managerPinned = $set.managerPinned = !!patch.managerPinned;
		if (patch.managerPinned) {
			$set.pinnedBy = actor.username;
			$set.pinnedAt = now;
		} else {
			$unset.pinnedBy = '';
			$unset.pinnedAt = '';
		}
	}
	if (patch?.reviewerId !== undefined) {
		const next = patch.reviewerId ? (await resolveUser(patch.reviewerId))._id : null;
		if (next !== (task.reviewerId ?? null)) {
			if (next) $set.reviewerId = next;
			else $unset.reviewerId = '';
			changed.reviewerId = next;
		}
	}
	if (!Object.keys(changed).length) return readItem(taskId);

	const update: Record<string, any> = { $push: { activityLog: activity('list.update', changed, actor, now) } };
	if (Object.keys($set).length) update.$set = $set;
	if (Object.keys($unset).length) update.$unset = $unset;
	await KanbanTask.updateOne({ _id: task._id }, update);
	const oldData: Record<string, unknown> = {};
	for (const k of Object.keys(changed)) oldData[k] = task[k] ?? null;
	await audit(String(task._id), actor, { event: 'list.update', ...changed }, 'UPDATE', oldData);
	return readItem(String(task._id));
}

/**
 * Set the order of one person's open list. Ids that are not open items of that
 * person are ignored; open items left out keep their order after the listed
 * ones. One activity entry (on the first listed item) and one audit entry.
 */
export async function reorderList(userId: string, orderedTaskIds: string[], actor: Actor): Promise<void> {
	requireActor(actor);
	await connectDB();
	const uid = String(userId ?? '');
	if (!uid) throw new ListError('INVALID_INPUT', 'A user id is required.');
	const rows = (await KanbanTask.find({ 'assignee._id': uid, archived: { $ne: true }, status: { $in: OPEN_LEGACY } })
		.select(LIST_FIELDS)
		.lean()) as any[];
	const now = new Date();
	const today = dateKey(now);
	const open = rows.map((t) => mapListItem(t, now)).filter((i) => isOpenStatus(i.listStatus));
	// Start from the order the person is looking at (ranked or by hand), so items left out keep it.
	const shown = listOrderMode(open, today);
	const current = open.sort((a, b) => compareListOrder(a, b, shown));
	const handDay = new Map(current.map((i) => [i.id, i.handOrderedOn]));
	const before = current.map((i) => i.id);
	const requested = (Array.isArray(orderedTaskIds) ? orderedTaskIds : []).filter((x) => typeof x === 'string');
	const after = mergeOrder(before, requested);
	const first = requested.find((id) => before.includes(id));
	if (!first) return;
	const rankNow = new Map(current.map((i) => [i.id, i.personRank]));

	const ops: any[] = [];
	after.forEach((id, idx) => {
		const rank = idx + 1;
		const update: Record<string, any> = {};
		// PRD 13 D8: a hand order wins for the lab day; every item of the list carries the day.
		const $set: Record<string, unknown> = {};
		if (rankNow.get(id) !== rank) $set.personRank = rank;
		if (handDay.get(id) !== today) $set.handOrderedOn = today;
		if (Object.keys($set).length) update.$set = $set;
		if (id === first) update.$push = { activityLog: activity('list.reorder', { count: after.length, position: rank }, actor, now) };
		if (Object.keys(update).length) ops.push({ updateOne: { filter: { _id: id }, update } });
	});
	// Order is presentation: do not bump updatedAt on every renumbered neighbour.
	await KanbanTask.bulkWrite(ops, { ordered: false, timestamps: false } as any);
	await audit(first, actor, { event: 'list.reorder', userId: uid, count: after.length, order: after }, 'UPDATE', { order: before });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const LIST_FIELDS =
	'goalId goalOrder plannedFor horizon laterReviewedAt pendingPlacement actualDays trackingNumber title description status listStatus assignee project tags dueDate workMode workArea onListSince completedDate statusChangedAt personRank listPriority priorityReason managerPinned routine source sourceRef waitingOn waitingReason blockedReason deliverables updatedAt createdAt rankedAt rankedBy handOrderedOn pinnedBy pinnedAt reviewerId review archived dor.deliverable estimateDays effortDays itemType';
/** How many of an item's latest comments are read to find a manager note (R26). */
const NOTE_COMMENTS = 5;

/** One person's open items in list order; with `includeDoneToday`, also what they finished today (lab time), newest first, last. */
export async function loadPersonList(userId: string, opts: { includeDoneToday?: boolean } = {}): Promise<ListItem[]> {
	await connectDB();
	const uid = String(userId ?? '');
	if (!uid) return [];
	const or: any[] = [{ status: { $in: OPEN_LEGACY } }];
	if (opts.includeDoneToday) {
		// Wider than a day so the lab-time filter below decides, not the server clock.
		const since = new Date(Date.now() - 36 * 3600 * 1000);
		or.push({ status: 'done', $or: [{ statusChangedAt: { $gte: since } }, { completedDate: { $gte: since } }] });
	}
	const tasks = (await KanbanTask.find({ 'assignee._id': uid, archived: { $ne: true }, $or: or })
		.select(LIST_FIELDS)
		.slice('comments', -NOTE_COMMENTS)
		.lean()) as any[];
	const today = dateKey(new Date());
	const doneAt = new Map<string, number>();
	const keep = tasks.filter((t) => {
		const s = effectiveListStatus(t);
		if (isOpenStatus(s)) return true;
		if (s !== 'done' || !opts.includeDoneToday) return false;
		const at = t.statusChangedAt ?? t.completedDate;
		if (!at || dateKey(new Date(at)) !== today) return false;
		doneAt.set(String(t._id), new Date(at).getTime());
		return true;
	});
	const items = await toItems(keep);
	const order = listOrderMode(items, today);
	return items.sort((a, b) => {
		const ad = a.listStatus === 'done' ? 1 : 0;
		const bd = b.listStatus === 'done' ? 1 : 0;
		if (ad !== bd) return ad - bd;
		if (ad) return (doneAt.get(b.id) ?? 0) - (doneAt.get(a.id) ?? 0);
		return compareListOrder(a, b, order);
	});
}

/** How this (already loaded) list is ordered: 'ai' = ranked, 'hand' = the owner's order today (PRD 13 R14). */
export function orderOf(items: ListItem[]): ListOrder {
	return listOrderMode(items);
}

const NO_ASSIGNEE = [{ assignee: { $exists: false } }, { assignee: null }, { 'assignee._id': { $exists: false } }, { 'assignee._id': null }];

/**
 * Items that are nobody's yet, newest first, 100 a page. `before` (a
 * createdAt) asks for the next page; pass the createdAt of the last item.
 */
export async function loadHolding(opts: { before?: Date | string | null; limit?: number } = {}): Promise<ListItem[]> {
	return (await loadHoldingPage(opts)).items;
}

export async function loadHoldingPage(
	opts: { before?: Date | string | null; limit?: number } = {}
): Promise<{ items: ListItem[]; nextBefore: string | null }> {
	await connectDB();
	const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? HOLDING_PAGE)), HOLDING_PAGE);
	const filter: Record<string, any> = { archived: { $ne: true }, status: { $in: OPEN_LEGACY }, $or: NO_ASSIGNEE };
	const before = opts.before ? new Date(opts.before) : null;
	if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };
	const tasks = (await KanbanTask.find(filter)
		.select(LIST_FIELDS)
		.slice('comments', -NOTE_COMMENTS)
		.sort({ createdAt: -1 })
		.limit(limit + 1)
		.lean()) as any[];
	const page = tasks.slice(0, limit);
	const last = page[page.length - 1];
	return {
		items: await toItems(page),
		nextBefore: tasks.length > limit && last?.createdAt ? new Date(last.createdAt).toISOString() : null
	};
}

export async function countHolding(): Promise<number> {
	await connectDB();
	return KanbanTask.countDocuments({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, $or: NO_ASSIGNEE });
}

/** Most holding items read at once for the needs-detail filter. The flag is worked out on read, so it cannot be a database query. */
export const NEEDS_DETAIL_SCAN = 1000;
const CHECK_FIELDS = 'title description dor.deliverable estimateDays effortDays itemType deliverables._id routine review source';

/** PRD 14 A2: how many holding items the task standard flags. */
export async function countHoldingNeedsDetail(): Promise<number> {
	await connectDB();
	const tasks = (await KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, $or: NO_ASSIGNEE })
		.select(CHECK_FIELDS)
		.limit(NEEDS_DETAIL_SCAN)
		.lean()) as any[];
	return tasks.filter((t) => !checkTask(t).ok).length;
}

/** PRD 14 A2: the holding items that need detail, newest first (no paging: the filter reads up to NEEDS_DETAIL_SCAN items). */
export async function loadHoldingNeedsDetail(): Promise<ListItem[]> {
	await connectDB();
	const tasks = (await KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, $or: NO_ASSIGNEE })
		.select(LIST_FIELDS)
		.slice('comments', -NOTE_COMMENTS)
		.sort({ createdAt: -1 })
		.limit(NEEDS_DETAIL_SCAN)
		.lean()) as any[];
	return (await toItems(tasks.filter((t) => !checkTask(t).ok))).filter((i) => i.needs.length > 0);
}

function displayName(u: any): string | undefined {
	const full = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
	return full || undefined;
}

/** Active people, for the "Give To" picker. */
export async function listPeople(): Promise<{ _id: string; username: string; displayName?: string }[]> {
	await connectDB();
	const users = (await User.find({ isActive: { $ne: false } }).select('_id username firstName lastName').sort({ username: 1 }).lean()) as any[];
	return users.map((u) => ({ _id: String(u._id), username: String(u.username), displayName: displayName(u) }));
}

/** One active person by id, or null. */
export async function findPerson(userId: string): Promise<{ _id: string; username: string; displayName?: string } | null> {
	await connectDB();
	const u: any = await User.findById(String(userId ?? '')).select('_id username firstName lastName isActive').lean();
	if (!u || u.isActive === false) return null;
	return { _id: String(u._id), username: String(u.username), displayName: displayName(u) };
}

/**
 * One row per person who has open items or a People-board column: counts,
 * oldest open item in days, and their open items in list order. People-board
 * column order first, then the rest by username.
 */
export async function loadTeam(): Promise<
	{
		user: { _id: string; username: string; displayName?: string };
		open: number;
		doing: number;
		waiting: number;
		oldestDays: number;
		items: ListItem[];
		/** PRD 13 R36 / §8.4 (additive). */
		agentDoing: number;
		handsOnDoing: number;
		rankedAt: string | null;
		order: ListOrder;
	}[]
> {
	await connectDB();
	const people = await listPeople();
	const tasks = (await KanbanTask.find({ archived: { $ne: true }, status: { $in: OPEN_LEGACY }, 'assignee._id': { $in: people.map((p) => p._id) } })
		.select(LIST_FIELDS)
		.lean()) as any[];
	const items = (await toItems(tasks)).filter((i) => isOpenStatus(i.listStatus));
	const byUser = new Map<string, ListItem[]>();
	for (const i of items) {
		const key = i.assignee!._id;
		if (!byUser.has(key)) byUser.set(key, []);
		byUser.get(key)!.push(i);
	}
	let columns: string[] = [];
	try {
		const board: any = await KanbanPeopleBoard.findById('default').select('columns.userId').lean();
		columns = (board?.columns ?? []).map((c: any) => String(c.userId));
	} catch {
		// No board document: username order only.
	}
	const col = new Map(columns.map((id, i) => [id, i]));
	return people
		.filter((u) => byUser.has(u._id) || col.has(u._id))
		.map((user) => {
			const all = byUser.get(user._id) ?? [];
			const order = listOrderMode(all);
			const mine = all.sort((a, b) => compareListOrder(a, b, order));
			const doingNow = mine.filter((i) => i.listStatus === 'doing');
			return {
				user,
				agentDoing: doingNow.filter((i) => i.workMode === 'agent').length,
				handsOnDoing: doingNow.filter((i) => i.workMode === 'hands_on').length,
				rankedAt: mine.reduce<string | null>((m, i) => (i.rankedAt && (!m || i.rankedAt > m) ? i.rankedAt : m), null),
				order,
				open: mine.length,
				doing: doingNow.length,
				waiting: mine.filter((i) => i.listStatus === 'waiting').length,
				oldestDays: mine.reduce((m, i) => Math.max(m, i.daysOnList), 0),
				items: mine
			};
		})
		.sort(
			(a, b) =>
				(col.get(a.user._id) ?? Number.MAX_SAFE_INTEGER) - (col.get(b.user._id) ?? Number.MAX_SAFE_INTEGER) ||
				a.user.username.localeCompare(b.user.username)
		);
}

// ---------------------------------------------------------------------------
// Manager input (hub PRD 13 §6.4)
// ---------------------------------------------------------------------------

/** A manager's one-line note on an item: a comment "From <username>: …", shown on the row until its status changes (R26). */
export async function addManagerNote(taskId: string, note: string, actor: Actor): Promise<ListItem> {
	requireActor(actor);
	await connectDB();
	const text = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, MANAGER_NOTE_MAX);
	if (!text) return readItem(taskId);
	const task = await getTask(taskId);
	const now = new Date();
	const content = `From ${actor.username}: ${text}`;
	await KanbanTask.updateOne(
		{ _id: task._id },
		{
			$push: {
				comments: { _id: generateId(), content, createdAt: now, createdBy: { _id: actor._id, username: actor.username } },
				activityLog: activity('list.update', { managerNote: text }, actor, now)
			}
		}
	);
	await audit(String(task._id), actor, { event: 'list.update', managerNote: text });
	return readItem(String(task._id));
}

export const GIVE_MAX = 50;

/**
 * Give several items to one person in one request (R24). Each item is given on
 * its own, so one failure does not stop the rest. `pin` and `note` are manager
 * conveniences; the caller has already checked list:manage for them.
 */
export async function giveItems(
	taskIds: string[],
	assigneeId: string,
	actor: Actor,
	opts: { pin?: boolean; note?: string; manager?: boolean } = {}
): Promise<{ items: ListItem[]; failed: { id: string; error: string }[] }> {
	requireActor(actor);
	await connectDB();
	const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).filter((x) => typeof x === 'string' && x))];
	if (!ids.length) throw new ListError('INVALID_INPUT', 'Pick at least one item.');
	if (ids.length > GIVE_MAX) throw new ListError('INVALID_INPUT', `Give at most ${GIVE_MAX} items at a time.`);
	if ((opts.pin || opts.note?.trim()) && !opts.manager) throw new ListError('FORBIDDEN', 'Only a manager can pin items.');
	const to = await resolveUser(assigneeId);
	const items: ListItem[] = [];
	const failed: { id: string; error: string }[] = [];
	const given: ListItem[] = [];
	for (const id of ids) {
		try {
			let item = await assignItem(id, to._id, actor, { given, manager: opts.manager });
			if (opts.pin) item = await updateItem(id, { managerPinned: true }, actor, { manager: true });
			if (opts.note?.trim()) item = await addManagerNote(id, opts.note, actor);
			items.push(item);
		} catch (e) {
			if (!(e instanceof ListError)) console.error('[list] give failed', e);
			failed.push({ id, error: e instanceof ListError ? e.message : 'Something went wrong. Try again.' });
		}
	}
	await notifyAssigned(to._id, given, actor._id); // PRD 19 R16: one notification for the whole give
	return { items, failed };
}

/** Active users who are list managers: list:manage in a role, or an admin (PRD 13 R22). */
export async function listManagers(): Promise<{ _id: string; username: string }[]> {
	await connectDB();
	const users = (await User.find({ isActive: { $ne: false } }).select('_id username roles.permissions').lean()) as any[];
	return users
		.filter((u) => {
			const perms: string[] = (u.roles ?? []).flatMap((r: any) => r.permissions ?? []);
			return perms.includes('list:manage') || perms.includes('admin:full') || perms.includes('admin:users');
		})
		.map((u) => ({ _id: String(u._id), username: String(u.username) }));
}
