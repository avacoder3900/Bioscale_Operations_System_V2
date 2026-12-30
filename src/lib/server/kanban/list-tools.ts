/**
 * The machine surface of the daily list (hub PRD 05 §6.3).
 *
 * The `kanban_*` MCP tools and the agent routes under
 * /api/agent/operations/kanban keep their names, but every status, owner and
 * order change they make goes through the list service
 * (src/lib/server/list/service.ts). Nothing here writes `status` or
 * `listStatus` itself, and nothing here refuses a move: the gates are gone.
 *
 * A caller may still send a legacy status name (`wip`, `ready`, `blocked` …).
 * It is mapped with the contract table and the result carries the list status
 * the item ended up in (R18). Arguments that no longer mean anything are
 * accepted and named in `ignored` (R17).
 */
import { connectDB, KanbanTask, KanbanTemplate, User, AuditLog, generateId } from '$lib/server/db';
import {
	createListItem,
	setItemStatus,
	assignItem,
	updateItem,
	reorderList,
	loadPersonList,
	loadHoldingPage,
	loadTeam,
	countHolding,
	mapListItem,
	ListError,
	type Actor,
	type ListItem
} from '$lib/server/list/service';
import { deriveListStatus, isListStatus, LEGACY_STATUS_FOR, LIST_STATUSES, type ListStatus } from '$lib/shared/list-status';
import { ALL_STATUSES, LINK_INVERSE, isKanbanLinkType, type KanbanLinkType } from '$lib/shared/kanban-status';
import { addLink, removeLink, setParent, readLinks, TransitionError } from './transition.js';
import { GoalError, listGoals, setTaskGoal } from '$lib/server/goals/service';

/** Arguments from the two-tier board that the list has no use for (R17). */
export const IGNORED_ARGS = [
	'landing',
	'position',
	'sizeClass',
	'classOfService',
	'rank',
	'commitNote',
	'estimateDays',
	'effortDays',
	'waitingUntil'
] as const;

export function ignoredArgs(body: unknown): string[] {
	if (!body || typeof body !== 'object') return [];
	return IGNORED_ARGS.filter((k) => (body as Record<string, unknown>)[k] !== undefined);
}

export const REORDER_SCOPE_GONE = "The ready queue no longer exists. Pass a username to re-order that person's list.";

/**
 * A list status or a legacy board status → the list status (contract table).
 * `ready | captured | processed | icebox` have no owner-free meaning any more:
 * on the list when the item has an owner, holding when it has none.
 */
export function toListStatus(name: unknown, hasAssignee: boolean): ListStatus | null {
	if (isListStatus(name)) return name;
	switch (name) {
		case 'done':
			return 'done';
		case 'declined':
			return 'dropped';
		case 'wip':
		case 'in_progress':
			return 'doing';
		case 'waiting':
		case 'blocked':
		case 'review':
			return 'waiting';
		case 'ready':
		case 'captured':
		case 'processed':
		case 'icebox':
			return hasAssignee ? 'on_list' : 'holding';
		default:
			return null;
	}
}

function requireStatus(name: unknown, hasAssignee: boolean): ListStatus {
	const to = toListStatus(name, hasAssignee);
	if (!to) {
		throw new ListError('INVALID_STATUS', `'${String(name)}' is not a list status. Use one of ${LIST_STATUSES.join(', ')}.`);
	}
	return to;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** An active user by _id or username (case-insensitive), or null. */
export async function findUserRef(ref: unknown): Promise<{ _id: string; username: string } | null> {
	const key = typeof ref === 'string' ? ref.trim() : '';
	if (!key) return null;
	await connectDB();
	const byId: any = await User.findById(key).select('_id username isActive').lean();
	const user: any =
		byId ??
		(await User.findOne({ username: new RegExp(`^${escapeRegex(key)}$`, 'i') })
			.select('_id username isActive')
			.lean());
	if (!user || user.isActive === false) return null;
	return { _id: String(user._id), username: String(user.username) };
}

async function requireUserRef(ref: unknown): Promise<{ _id: string; username: string }> {
	const user = await findUserRef(ref);
	if (!user) throw new ListError('ASSIGNEE_INVALID', `'${String(ref)}' is not an active user.`);
	return user;
}

/**
 * The list actor for a machine call. The MCP wrapper has already checked that
 * the name is an active BIMS user; a direct agent-API call may name nobody, and
 * then the write is recorded under that label with the system id (which cannot
 * take an item for itself).
 */
export async function resolveListActor(name: unknown): Promise<Actor> {
	const label = typeof name === 'string' && name.trim() ? name.trim() : 'agent';
	const user = await findUserRef(label);
	return user ?? { _id: 'system', username: label };
}

/** A task by _id or tracking number ("TASK-290"), or NOT_FOUND. */
export async function findTask(ref: unknown): Promise<any> {
	const key = typeof ref === 'string' ? ref.trim() : '';
	await connectDB();
	let task: any = key ? await KanbanTask.findById(key).lean() : null;
	if (!task && /^[a-z]+-\d+$/i.test(key)) task = await KanbanTask.findOne({ trackingNumber: key.toUpperCase() }).lean();
	if (!task) throw new ListError('NOT_FOUND', 'Item not found.');
	return task;
}

async function noteChange(taskId: string, actor: Actor, action: string, details: Record<string, unknown>, $set: Record<string, unknown>) {
	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: taskId },
		{
			...(Object.keys($set).length ? { $set } : {}),
			$push: { activityLog: { _id: generateId(), action, details: { ...details, via: 'mcp' }, createdAt: now, createdBy: actor.username } }
		}
	);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'kanban_tasks',
		recordId: taskId,
		action: 'UPDATE',
		newData: { event: action, ...details, via: 'mcp', actorId: actor._id },
		changedBy: actor.username,
		changedAt: now
	});
}

/** What a capture or an update echoes back: the list item plus the fields the list item does not carry. */
export function taskEcho(task: any, item: ListItem) {
	return {
		id: item.id,
		goalId: task?.goalId ?? item.goalId ?? null,
		trackingNumber: item.trackingNumber,
		title: item.title,
		listStatus: item.listStatus,
		/** Legacy status, dual-written. Returned for one release; read `listStatus`. */
		status: task?.status ?? null,
		assignee: item.assignee,
		tags: item.tags,
		description: item.description,
		project: item.project,
		dueDate: item.dueDate,
		parentTaskId: task?.parentTaskId ?? null,
		itemType: task?.itemType ?? 'deliverable',
		origin: task?.origin ?? 'planned',
		dor: { deliverable: task?.dor?.deliverable ?? null, handoffBrief: task?.dor?.handoffBrief ?? null },
		links: (task?.links ?? []).map((l: any) => ({ linkId: l._id, taskId: l.taskId, type: l.type, note: l.note ?? null })),
		createdAt: task?.createdAt ?? null,
		updatedAt: item.updatedAt
	};
}

function declaredLinks(body: any): { taskId: string; type: KanbanLinkType; note?: string }[] {
	const out: { taskId: string; type: KanbanLinkType; note?: string }[] = [];
	for (const l of Array.isArray(body?.links) ? body.links : []) {
		if (!l || typeof l.taskId !== 'string' || !l.taskId) throw new ListError('INVALID_INPUT', 'Each link needs a taskId.');
		if (l.type !== undefined && !isKanbanLinkType(l.type)) throw new ListError('INVALID_INPUT', `Unknown link type '${l.type}'.`);
		out.push({ taskId: l.taskId, type: l.type ?? 'relates_to', note: typeof l.note === 'string' ? l.note : undefined });
	}
	for (const id of Array.isArray(body?.blockedBy) ? body.blockedBy : []) {
		if (typeof id === 'string' && id) out.push({ taskId: id, type: 'blocked_by' });
	}
	return out;
}

/** TransitionError (links, parents) → the ListError the routes already map. */
function asListError(e: unknown): never {
	if (e instanceof TransitionError) throw new ListError(e.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INVALID_INPUT', e.message);
	throw e;
}

export interface CaptureDefaults {
	assigneeId?: string | null;
	tags?: string[];
	parentTaskId?: string;
	source?: string;
	origin?: 'planned' | 'discovered';
	spawnedFrom?: string;
}

/**
 * Create one list item from a capture payload (kanban_capture, an item of
 * kanban_capture_bulk, a subtask). An owner (`assignee` username or
 * `assignedTo` id) puts it on that person's list; none puts it in holding.
 * Only a title is required.
 */
export async function captureItem(body: any, actor: Actor, defaults: CaptureDefaults = {}) {
	await connectDB();
	const b = body && typeof body === 'object' ? body : {};

	let tpl: any = null;
	if (typeof b.templateId === 'string' && b.templateId.trim()) {
		tpl = await KanbanTemplate.findById(b.templateId.trim()).lean();
		if (!tpl || tpl.active === false) throw new ListError('NOT_FOUND', `Template ${b.templateId} not found or inactive.`);
	}
	const title = (typeof b.title === 'string' && b.title.trim()) || tpl?.titleTemplate || '';

	const ownerRef = b.assignee ?? b.assignedTo;
	const owner = ownerRef ? await requireUserRef(typeof ownerRef === 'object' ? ownerRef._id : ownerRef) : null;
	const assigneeId = owner?._id ?? defaults.assigneeId ?? null;

	const parentTaskId = (typeof b.parentTaskId === 'string' && b.parentTaskId) || defaults.parentTaskId || null;
	const links = declaredLinks(b);
	// Checked before anything is written, so a wrong id never leaves a half-made item.
	const refIds = [...new Set([...(parentTaskId ? [parentTaskId] : []), ...links.map((l) => l.taskId)])];
	if (refIds.length) {
		const found = new Set(((await KanbanTask.find({ _id: { $in: refIds } }).select('_id').lean()) as any[]).map((t) => String(t._id)));
		if (parentTaskId && !found.has(parentTaskId)) throw new ListError('NOT_FOUND', `Parent task ${parentTaskId} not found.`);
		const missing = links.map((l) => l.taskId).filter((id) => !found.has(id));
		if (missing.length) throw new ListError('NOT_FOUND', `Cannot link to task(s) that do not exist: ${missing.join(', ')}.`);
	}

	const item = await createListItem(
		{
			title,
			description: typeof b.description === 'string' ? b.description : undefined,
			assigneeId,
			project: typeof b.project === 'string' ? b.project : undefined,
			tags: Array.isArray(b.tags) ? b.tags : (tpl?.tags ?? defaults.tags ?? []),
			dueDate: b.dueDate || undefined,
			workMode: b.workMode,
			workArea: b.workArea,
			source: tpl ? 'template' : b.source || defaults.source || 'agent',
			sourceRef: tpl ? `template:${tpl._id}` : b.sourceRef || undefined,
			// Hub PRD 22 R19: under a goal. The list service decides whether this actor may put it there.
			...(typeof b.goalId === 'string' && b.goalId.trim() ? { goalId: b.goalId.trim(), ...(b.goalPosition === 'front' ? { position: 'front' as const } : {}) } : {})
		},
		actor
	);

	// Fields the list item does not carry. None of them is list state.
	const extra: Record<string, unknown> = {};
	const itemType = ['deliverable', 'spike', 'chore', 'milestone'].includes(b.itemType) ? b.itemType : tpl?.itemType;
	if (itemType && itemType !== 'deliverable') extra.itemType = itemType;
	if (b.spike && typeof b.spike === 'object' && typeof b.spike.question === 'string') {
		extra.spike = { question: b.spike.question, timebox: b.spike.timebox };
	}
	const origin = b.origin === 'discovered' ? 'discovered' : defaults.origin;
	if (origin === 'discovered') extra.origin = 'discovered';
	const spawnedFrom = (typeof b.spawnedFrom === 'string' && b.spawnedFrom) || defaults.spawnedFrom;
	if (spawnedFrom) extra.spawnedFrom = spawnedFrom;
	const dor = b.dor && typeof b.dor === 'object' ? b.dor : tpl?.dor;
	if (typeof dor?.deliverable === 'string' && dor.deliverable.trim()) extra['dor.deliverable'] = dor.deliverable.trim();
	if (typeof dor?.handoffBrief === 'string' && dor.handoffBrief.trim()) extra['dor.handoffBrief'] = dor.handoffBrief.trim();
	if (Object.keys(extra).length) await KanbanTask.updateOne({ _id: item.id }, { $set: extra });

	const via = { username: actor.username, via: 'mcp' as const };
	const linkResults: any[] = [];
	if (parentTaskId) {
		try {
			await setParent(item.id, parentTaskId, via);
		} catch (e) {
			linkResults.push({ parentTaskId, error: e instanceof Error ? e.message : 'Could not set the parent.' });
		}
	}
	for (const l of links) {
		try {
			linkResults.push({ taskId: l.taskId, type: l.type, ...(await addLink(item.id, l, via)) });
		} catch (e) {
			// A blocking cycle: the item exists, the edge does not. Say so.
			linkResults.push({ taskId: l.taskId, type: l.type, added: false, error: e instanceof Error ? e.message : 'Link refused.' });
		}
	}

	const task: any = await KanbanTask.findById(item.id).lean();
	return {
		...taskEcho(task, item),
		// Hub PRD 23 R9: 'tonight' = it is for someone else and waits in holding for the night's plan.
		placed: item.placed ?? 'now',
		...(tpl ? { template: tpl.name } : {}),
		...(linkResults.length ? { linkResults } : {}),
		ignored: ignoredArgs(b)
	};
}

/** kanban_capture_bulk: each item on its own, input order kept, one bad item does not stop the rest. */
export const BULK_MAX = 50;
export async function captureBulk(items: unknown, actor: Actor) {
	if (!Array.isArray(items) || items.length === 0) throw new ListError('INVALID_INPUT', 'items must be a non-empty array.');
	if (items.length > BULK_MAX) throw new ListError('INVALID_INPUT', `items must contain at most ${BULK_MAX} entries (got ${items.length}).`);
	const results: { index: number; success: boolean; task?: Awaited<ReturnType<typeof captureItem>>; error?: string }[] = [];
	for (let index = 0; index < items.length; index++) {
		try {
			results.push({ index, success: true, task: await captureItem(items[index], actor) });
		} catch (e) {
			if (!(e instanceof ListError)) console.error('[list-tools] bulk capture item failed', e);
			results.push({ index, success: false, error: e instanceof ListError ? e.message : 'Could not create this item.' });
		}
	}
	const created = results.filter((r) => r.success).length;
	return { results, summary: { requested: items.length, created, rejected: items.length - created } };
}

/** kanban_create_subtasks: each subtask is a list item under the parent, on the parent owner's list. */
export async function createSubtasks(parentRef: unknown, subtasks: unknown, actor: Actor) {
	const parent = await findTask(parentRef);
	if (!Array.isArray(subtasks) || subtasks.length === 0) throw new ListError('INVALID_INPUT', 'subtasks must be a non-empty array.');
	if (subtasks.length > BULK_MAX) throw new ListError('INVALID_INPUT', `At most ${BULK_MAX} subtasks per call.`);
	for (const s of subtasks) {
		if (!s || typeof s.title !== 'string' || !s.title.trim()) throw new ListError('TITLE_REQUIRED', 'Each subtask requires a title.');
	}
	const parentId = String(parent._id);
	const created = [];
	for (const s of subtasks) {
		const { parentTaskId: _nested, ...rest } = s as Record<string, unknown>;
		void _nested;
		created.push(
			await captureItem(rest, actor, {
				parentTaskId: parentId,
				assigneeId: parent.assignee?._id ? String(parent.assignee._id) : null,
				tags: parent.tags ?? [],
				source: 'agent'
			})
		);
	}
	return { parentTaskId: parentId, parentTitle: parent.title, subtasks: created };
}

/**
 * kanban_update_task: owner first, then status, then fields (the order the
 * list API uses). Status accepts list names and legacy names.
 */
export async function updateTask(taskRef: unknown, body: any, actor: Actor) {
	const b = body && typeof body === 'object' ? body : {};
	const task = await findTask(taskRef);
	const id = String(task._id);
	const changedFields: string[] = [];
	let item: ListItem | null = null;

	const ownerRef = b.assignedTo !== undefined ? b.assignedTo : b.assignee;
	if (ownerRef !== undefined) {
		const next = ownerRef ? await requireUserRef(typeof ownerRef === 'object' ? ownerRef._id : ownerRef) : null;
		const before = task.assignee?._id ? String(task.assignee._id) : null;
		item = await assignItem(id, next?._id ?? null, actor);
		if ((next?._id ?? null) !== before) changedFields.push('assignee');
	}

	// Hub PRD 22 R19: a goal id puts the item under that goal, null takes it out. Management or the goal's owner.
	if (b.goalId !== undefined) {
		const before = task.goalId ?? null;
		const next = typeof b.goalId === 'string' && b.goalId.trim() ? b.goalId.trim() : null;
		if (next !== before) {
			item = await setTaskGoal(id, next, actor).catch((e) => {
				if (e instanceof GoalError) throw new ListError(e.code === 'NOT_FOUND' ? 'NOT_FOUND' : e.code === 'FORBIDDEN' ? 'FORBIDDEN' : 'INVALID_INPUT', e.message);
				throw e;
			});
			changedFields.push('goalId');
		}
	}

	if (b.status !== undefined && b.status !== null) {
		const hasOwner = item ? !!item.assignee : !!task.assignee?._id;
		const to = requireStatus(b.status, hasOwner);
		const before = item?.listStatus ?? mapListItem(task).listStatus;
		item = await setItemStatus(id, to, actor, {
			reason: typeof b.reason === 'string' ? b.reason : undefined,
			waitingOn: typeof b.waitingOn === 'string' ? b.waitingOn : undefined
		});
		if (item.listStatus !== before) changedFields.push('status');
	}

	const patch: Record<string, unknown> = {};
	if (typeof b.title === 'string') patch.title = b.title;
	if (b.description !== undefined) patch.description = b.description;
	if (typeof b.appendContext === 'string' && b.appendContext.trim()) {
		const base = typeof patch.description === 'string' ? patch.description : (task.description ?? '');
		patch.description = base ? `${base}\n\n---\n${b.appendContext}` : b.appendContext;
	}
	if (b.tags !== undefined) patch.tags = Array.isArray(b.tags) ? b.tags : [];
	if (b.dueDate !== undefined) patch.dueDate = b.dueDate || null;
	for (const k of ['project', 'workMode', 'workArea'] as const) if (b[k] !== undefined) patch[k] = b[k];
	if (Object.keys(patch).length) {
		item = await updateItem(id, patch, actor);
		changedFields.push(...Object.keys(patch));
	}

	// Not list state: where the item came from and what "done" looks like.
	const $set: Record<string, unknown> = {};
	if (b.sourceRef !== undefined) $set.sourceRef = b.sourceRef || null;
	if (b.dor && typeof b.dor === 'object') {
		for (const k of ['deliverable', 'handoffBrief'] as const) if (b.dor[k] !== undefined) $set[`dor.${k}`] = b.dor[k];
	}
	if (Object.keys($set).length) {
		await noteChange(id, actor, 'list.update', { ...$set }, $set);
		changedFields.push(...Object.keys($set));
	}

	const via = { username: actor.username, via: 'mcp' as const };
	const linkResults: any[] = [];
	const wantsLinks = Array.isArray(b.links) || Array.isArray(b.blockedBy) || (typeof b.removeLinkId === 'string' && !!b.removeLinkId);
	try {
		for (const l of declaredLinks(b)) linkResults.push({ taskId: l.taskId, type: l.type, ...(await addLink(id, l, via)) });
		if (typeof b.removeLinkId === 'string' && b.removeLinkId) {
			linkResults.push({ linkId: b.removeLinkId, ...(await removeLink(id, b.removeLinkId, via)) });
		}
		if (b.parentTaskId !== undefined) {
			const r = await setParent(id, b.parentTaskId === null ? null : String(b.parentTaskId), via);
			if (r.changed) changedFields.push('parentTaskId');
		}
	} catch (e) {
		asListError(e);
	}
	if (linkResults.some((r) => r.added || r.removed)) changedFields.push('links');

	const fresh: any = await KanbanTask.findById(id).lean();
	const current = item ?? mapListItem(fresh ?? task);
	return {
		...taskEcho(fresh ?? task, current),
		changedFields: [...new Set(changedFields)],
		...(changedFields.length ? {} : { message: 'No changes applied' }),
		links: wantsLinks ? await readLinks(id) : undefined,
		linkResults: linkResults.length ? linkResults : undefined,
		ignored: ignoredArgs(b)
	};
}

/** kanban_disposition: decline → dropped; icebox and thaw → holding (nobody's, not being worked). */
export async function disposeTask(taskRef: unknown, action: unknown, actor: Actor, reason?: unknown) {
	if (action !== 'icebox' && action !== 'decline' && action !== 'thaw') {
		throw new ListError('INVALID_INPUT', "action must be 'icebox' | 'decline' | 'thaw'.");
	}
	const task = await findTask(taskRef);
	const why = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
	const item =
		action === 'decline'
			? await setItemStatus(String(task._id), 'dropped', actor, { reason: why })
			: await setItemStatus(String(task._id), 'holding', actor, { reason: why });
	return { taskId: item.id, action, listStatus: item.listStatus, status: LEGACY_STATUS_FOR[item.listStatus], item };
}

/** kanban_close_spike: record the outcome, mark it done, file what was learned in holding. */
export async function closeSpikeItem(
	taskRef: unknown,
	outcome: unknown,
	actor: Actor,
	spawnOptions?: { title?: string; description?: string }[]
) {
	const task = await findTask(taskRef);
	const id = String(task._id);
	if (task.itemType !== 'spike') throw new ListError('INVALID_INPUT', 'That item is not an investigation (spike).');
	const text = typeof outcome === 'string' ? outcome.trim() : '';
	if (!text) throw new ListError('INVALID_INPUT', 'Record the outcome. "Still unknown" is a valid outcome.');

	await noteChange(id, actor, 'spike.outcome', { outcome: text }, { 'spike.outcome': text });
	const item = await setItemStatus(id, 'done', actor, { reason: 'investigation closed' });

	const spawned: { taskId: string; trackingNumber: string | null; title: string; listStatus: ListStatus }[] = [];
	for (const o of Array.isArray(spawnOptions) ? spawnOptions : []) {
		if (!o?.title?.trim()) continue;
		const made = await captureItem(
			{ title: o.title, description: o.description },
			actor,
			{ tags: task.tags ?? [], origin: 'discovered', spawnedFrom: id, source: 'spike-close' }
		);
		spawned.push({ taskId: made.id, trackingNumber: made.trackingNumber, title: made.title, listStatus: made.listStatus });
	}
	return { taskId: id, outcome: text, listStatus: item.listStatus, spawnedOptions: spawned };
}

/** kanban_reorder_queue: re-order one person's list. The ready queue and Tier 1 are gone. */
export async function reorderPersonList(body: any, actor: Actor) {
	const b = body && typeof body === 'object' ? body : {};
	if (b.scope !== undefined) throw new ListError('INVALID_INPUT', REORDER_SCOPE_GONE);
	const who = b.username ?? b.userId;
	if (typeof who !== 'string' || !who.trim()) throw new ListError('INVALID_INPUT', REORDER_SCOPE_GONE);
	const ids = Array.isArray(b.orderedTaskIds) ? b.orderedTaskIds.filter((x: unknown) => typeof x === 'string') : [];
	if (!ids.length) throw new ListError('INVALID_INPUT', 'orderedTaskIds is required.');
	const user = await requireUserRef(who);
	await reorderList(user._id, ids, actor);
	const list = await loadPersonList(user._id);
	return { username: user.username, userId: user._id, order: list.map((i) => ({ id: i.id, trackingNumber: i.trackingNumber, title: i.title, listStatus: i.listStatus })) };
}

/** kanban_my_tasks: one person's list (open items in list order, then what they finished today). */
export async function personList(person: unknown) {
	const user = await findUserRef(person);
	if (!user) return { listOwner: null, list: [] as ListItem[], holdingCount: await countHolding() };
	return { listOwner: user, list: await loadPersonList(user._id, { includeDoneToday: true }), holdingCount: await countHolding() };
}

const trim = (i: ListItem) => ({
	id: i.id,
	trackingNumber: i.trackingNumber,
	title: i.title,
	listStatus: i.listStatus,
	assignee: i.assignee?.username ?? null,
	project: i.project,
	tags: i.tags,
	dueDate: i.dueDate,
	daysOnList: i.daysOnList,
	workMode: i.workMode,
	waitingOn: i.waitingOn,
	routine: i.routine?.kind ?? null,
	activeSession: i.activeSession?.status ?? null
});

/**
 * Legacy column view of the same tasks (pure): every unarchived task under its
 * dual-written `status`, with declared and derived links. Returned for one
 * release beside the team view.
 */
export function legacyColumns(all: any[], opts: { statuses?: string[] | null; tag?: string | null; includeActivity?: boolean } = {}) {
	const byId = new Map<string, any>(all.map((t) => [String(t._id), t]));
	const derived = new Map<string, { taskId: string; type: KanbanLinkType; note?: string; linkId: string }[]>();
	for (const t of all) {
		for (const l of t.links ?? []) {
			const inv = LINK_INVERSE[l.type as KanbanLinkType] ?? 'relates_to';
			if (!derived.has(l.taskId)) derived.set(l.taskId, []);
			derived.get(l.taskId)!.push({ taskId: String(t._id), type: inv, note: l.note, linkId: l._id });
		}
	}
	const ref = (id: string) => {
		const o = byId.get(id);
		return { taskId: id, trackingNumber: o?.trackingNumber ?? null, title: o?.title ?? '(deleted or archived)', status: o?.status ?? null, listStatus: o ? mapListItem(o).listStatus : null };
	};
	const wanted = opts.statuses?.length ? new Set(opts.statuses) : null;
	const tag = opts.tag?.trim().toLowerCase() || null;
	const byStatus: Record<string, any[]> = Object.fromEntries(ALL_STATUSES.map((s) => [s, []]));
	const byLegacy: Record<string, number> = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0]));
	const byListStatus: Record<string, number> = Object.fromEntries(LIST_STATUSES.map((s) => [s, 0]));

	for (const t of all) {
		const status = t.status || 'captured';
		const listStatus = mapListItem(t).listStatus;
		byLegacy[status] = (byLegacy[status] ?? 0) + 1;
		byListStatus[listStatus] += 1;
		if (wanted && !wanted.has(status) && !wanted.has(listStatus)) continue;
		if (tag && !(t.tags ?? []).some((x: string) => x.toLowerCase() === tag)) continue;
		const own = (t.links ?? []).map((l: any) => ({ linkId: l._id, type: l.type, note: l.note ?? null, direction: 'declared', ...ref(l.taskId) }));
		const inbound = (derived.get(String(t._id)) ?? []).map((l) => ({ linkId: l.linkId, type: l.type, note: l.note ?? null, direction: 'derived', ...ref(l.taskId) }));
		const links = [...own, ...inbound];
		(byStatus[status] ??= []).push({
			id: String(t._id),
			trackingNumber: t.trackingNumber ?? null,
			title: t.title,
			status,
			listStatus,
			itemType: t.itemType ?? 'deliverable',
			assignee: t.assignee ?? null,
			dueDate: t.dueDate ?? null,
			tags: t.tags ?? [],
			parentTaskId: t.parentTaskId ?? null,
			links,
			blockedBy: links.filter((l) => l.type === 'blocked_by').map((l) => ({ ...ref(l.taskId), open: l.listStatus !== 'done' && l.listStatus !== 'dropped' })),
			blocks: links.filter((l) => l.type === 'blocks').map((l) => ref(l.taskId)),
			...(opts.includeActivity
				? { recentActivity: (t.activityLog ?? []).slice(-5).map((a: any) => ({ action: a.action, details: a.details, createdAt: a.createdAt, createdBy: a.createdBy })) }
				: {})
		});
	}
	return {
		columns: ALL_STATUSES.map((status) => ({ status, tasks: byStatus[status] ?? [] })),
		byStatus: byLegacy,
		byListStatus
	};
}

/**
 * kanban_board_snapshot: the team view. Per person, their open items by list
 * status in list order; then holding. `columns` is the old shape.
 */
export async function teamSnapshot(opts: { statuses?: string[] | null; tag?: string | null; includeActivity?: boolean } = {}) {
	await connectDB();
	const bad = (opts.statuses ?? []).filter((s) => !isListStatus(s) && !(ALL_STATUSES as readonly string[]).includes(s));
	if (bad.length) throw new ListError('INVALID_STATUS', `Unknown status(es): ${bad.join(', ')}. Use ${LIST_STATUSES.join(', ')}.`);
	const tag = opts.tag?.trim().toLowerCase() || null;
	const keep = (i: ListItem) => !tag || i.tags.some((x) => x.toLowerCase() === tag);

	const [team, holding, holdingCount, all] = await Promise.all([
		loadTeam(),
		loadHoldingPage(),
		countHolding(),
		KanbanTask.find({ archived: { $ne: true } })
			.select('_id trackingNumber title status listStatus assignee dueDate tags parentTaskId links itemType activityLog')
			.slice('activityLog', -5)
			.lean() as Promise<any[]>
	]);
	const legacy = legacyColumns(all, opts);
	return {
		people: team.map((p) => {
			const items = p.items.filter(keep);
			return {
				user: p.user,
				open: p.open,
				doing: p.doing,
				waiting: p.waiting,
				oldestDays: p.oldestDays,
				items: {
					doing: items.filter((i) => i.listStatus === 'doing').map(trim),
					on_list: items.filter((i) => i.listStatus === 'on_list').map(trim),
					waiting: items.filter((i) => i.listStatus === 'waiting').map(trim)
				}
			};
		}),
		holding: { count: holdingCount, items: holding.items.filter(keep).map(trim), nextBefore: holding.nextBefore },
		/** Deprecated: the old board columns, keyed by legacy status. Removed in the next release. */
		columns: legacy.columns,
		summary: {
			total: all.length,
			byListStatus: legacy.byListStatus,
			byStatus: legacy.byStatus,
			filters: { statuses: opts.statuses ?? null, tag, includeActivity: opts.includeActivity === true }
		}
	};
}

/**
 * Mongo filter for "list status is `wanted`" (hub PRD 04 R30): the stored
 * `listStatus`, or — on a document the list has not touched yet — the legacy
 * status that derives to it.
 */
export function listStatusFilter(wanted: 'doing' | 'waiting' | 'done' | 'dropped'): Record<string, unknown> {
	const legacy = { doing: ['wip'], waiting: ['waiting', 'blocked', 'review'], done: ['done'], dropped: ['declined'] }[wanted];
	return { $or: [{ listStatus: wanted }, { listStatus: { $exists: false }, status: { $in: legacy } }] };
}

/** Count of unarchived items per list status, derived for documents that have no `listStatus` yet. */
export async function countByListStatus(): Promise<Record<ListStatus, number>> {
	await connectDB();
	const rows = (await KanbanTask.aggregate([
		{ $match: { archived: { $ne: true } } },
		{ $group: { _id: { l: '$listStatus', s: '$status', a: { $cond: [{ $ifNull: ['$assignee._id', false] }, true, false] } }, count: { $sum: 1 } } }
	])) as { _id: { l?: string; s?: string; a?: boolean }; count: number }[];
	return tallyListStatus(rows.map((r) => ({ listStatus: r._id.l, status: r._id.s, hasAssignee: !!r._id.a, count: r.count })));
}

export function tallyListStatus(rows: { listStatus?: string; status?: string; hasAssignee: boolean; count: number }[]): Record<ListStatus, number> {
	const out = Object.fromEntries(LIST_STATUSES.map((s) => [s, 0])) as Record<ListStatus, number>;
	for (const r of rows) {
		out[deriveListStatus({ listStatus: r.listStatus, status: r.status, assignee: r.hasAssignee ? { _id: 'x' } : null })] += r.count;
	}
	return out;
}

/** ListError → the JSON the agent routes answer with. Anything else is rethrown. */
export function toolFailure(e: unknown): { status: number; body: { success: false; error: string; code: string } } | null {
	if (e instanceof ListError) return { status: e.status, body: { success: false, error: e.message, code: e.code } };
	if (e instanceof TransitionError) {
		return { status: e.code === 'NOT_FOUND' ? 404 : 400, body: { success: false, error: e.message, code: e.code } };
	}
	return null;
}

/** goals_list (hub PRD 22 R19): the goals as the goals screen shows them. Read only: no tool creates, ranks or closes a goal. */
export async function goalsList(opts: { horizon?: string | null; status?: string | null } = {}) {
	const horizon = opts.horizon === 'now' || opts.horizon === 'next' || opts.horizon === 'later' ? opts.horizon : null;
	const status = opts.status === 'closed' || opts.status === 'dropped' || opts.status === 'all' ? opts.status : 'open';
	return { goals: await listGoals({ horizon, status }) };
}
