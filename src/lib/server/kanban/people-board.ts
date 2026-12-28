/**
 * KBV2 — the people board (Kanban v2, branch test/kanban-v2).
 *
 * One column per person, each column an ordered list of that person's tasks.
 * This is a VIEW + a thin write layer over the same kanban_tasks the two-tier
 * board uses — nothing here writes task.status directly. Every status change
 * still goes through transitionTask(), and a Tier 1 → Board crossing still
 * goes through processTask() + replenish() (so the actor needs
 * kanban:replenish, the DoR must be complete, the ready cap applies). When a
 * gate refuses, the refusal text is returned to the caller verbatim.
 *
 * v2 additions on the task: `project`, `deliverables[]` (3–4 checkpoints),
 * `personRank` (order inside the assignee's column). The final output is
 * `dor.deliverable`.
 */
import bcrypt from 'bcryptjs';
import { connectDB, KanbanTask, KanbanPeopleBoard, User, AuditLog, generateId } from '$lib/server/db';
import { captureTask } from './capture.js';
import { processTask } from './process.js';
import { replenish, demote, requireReplenisher, ReplenishError } from './replenish.js';
import { transitionTask, TransitionError, type TransitionVia } from './transition.js';
import { tierOf, isKanbanStatus, type KanbanStatus } from '$lib/shared/kanban-status';
import { normalizeTags } from './tags.js';

export const DELIVERABLE_STATUSES = ['pending', 'in_progress', 'done'] as const;
export type DeliverableStatus = (typeof DELIVERABLE_STATUSES)[number];
export const MAX_DELIVERABLES = 6;

export type Actor = { _id?: string; username: string; via: TransitionVia };

export class PeopleBoardError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = 'PeopleBoardError';
		this.status = status;
	}
}

/** Statuses that show in a person's column (declined/icebox are parked elsewhere). */
const COLUMN_STATUSES = ['captured', 'processed', 'ready', 'wip', 'waiting', 'blocked', 'review'];
const DAY = 86400000;

function isDeliverableStatus(s: unknown): s is DeliverableStatus {
	return typeof s === 'string' && (DELIVERABLE_STATUSES as readonly string[]).includes(s);
}

async function audit(recordId: string, changedBy: string, newData: Record<string, unknown>, action = 'UPDATE') {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'kanban_tasks',
		recordId,
		action,
		newData,
		changedBy,
		changedAt: new Date()
	});
}

// ---------------------------------------------------------------------------
// Board + columns
// ---------------------------------------------------------------------------

async function getBoardDoc(): Promise<any> {
	await connectDB();
	const doc = await KanbanPeopleBoard.findById('default').lean();
	return doc ?? { _id: 'default', columns: [] };
}

function displayName(u: any): string {
	const full = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
	return full || u.username;
}

export function mapTask(t: any) {
	const deliverables = (t.deliverables ?? []).map((d: any) => ({
		id: String(d._id),
		title: d.title as string,
		status: (d.status ?? 'pending') as DeliverableStatus,
		note: (d.note ?? null) as string | null,
		updatedAt: (d.updatedAt ?? null) as string | null
	}));
	return {
		id: String(t._id),
		trackingNumber: (t.trackingNumber ?? null) as string | null,
		title: t.title as string,
		status: t.status as KanbanStatus,
		project: (t.project ?? null) as string | null,
		tags: (t.tags ?? []) as string[],
		lastMemoId: (t.lastMemoId ?? null) as string | null,
		lastMemoAt: (t.lastMemoAt ?? null) as string | null,
		finalOutput: (t.dor?.deliverable ?? null) as string | null,
		deliverables,
		dueDate: (t.dueDate ?? null) as string | null,
		blockedReason: (t.blockedReason ?? null) as string | null,
		waitingOn: (t.waitingOn ?? null) as string | null,
		assigneeId: (t.assignee?._id ?? null) as string | null,
		assigneeName: (t.assignee?.username ?? null) as string | null,
		personRank: (t.personRank ?? 0) as number,
		prioritized: t.prioritized === true,
		prioritizedBy: (t.prioritized ? (t.prioritizedBy ?? null) : null) as string | null,
		prioritizedAt: (t.prioritized ? (t.prioritizedAt ?? null) : null) as string | null,
		completedDate: (t.completedDate ?? null) as string | null,
		updatedAt: (t.updatedAt ?? null) as string | null
	};
}
export type BoardTask = ReturnType<typeof mapTask>;

/**
 * TASK-298: pushed to Tier 1 and not committed to the Board since. Such a task
 * keeps its assignee but stays off Active Tasks until it is committed again.
 */
export function isParked(t: any): boolean {
	if (!t.parkedAt || tierOf(t.status) !== 1) return false;
	const promotedAt = t.replenishment?.promotedAt ? new Date(t.replenishment.promotedAt).getTime() : 0;
	return promotedAt <= new Date(t.parkedAt).getTime();
}

/** TASK-298: prioritized open work first, most recently prioritized on top. Done never counts. */
export function byPriority(a: any, b: any): number {
	const at = a.prioritized && a.status !== 'done' ? new Date(a.prioritizedAt ?? 0).getTime() || 1 : 0;
	const bt = b.prioritized && b.status !== 'done' ? new Date(b.prioritizedAt ?? 0).getTime() || 1 : 0;
	return bt - at;
}

/** One sitting: updates within this long of a column's newest one are shown together. */
export const FRESH_WINDOW_MS = 30 * 60 * 1000;

/** Timestamp at/after which a column's tasks count as "just updated by voice", or 0 if none were. */
function freshCutoff(tasks: any[]): number {
	let newest = 0;
	for (const t of tasks) {
		const at = t.lastMemoAt ? new Date(t.lastMemoAt).getTime() : 0;
		if (at > newest) newest = at;
	}
	return newest ? newest - FRESH_WINDOW_MS : 0;
}

/**
 * Everything the people board renders: ordered columns with their tasks, the
 * users who could be added, the project vocabulary, and unassigned work.
 */
export async function loadPeopleBoard() {
	await connectDB();
	const board = await getBoardDoc();
	const users = (await User.find({ isActive: { $ne: false } })
		.select('_id username firstName lastName wipLimit')
		.sort({ username: 1 })
		.lean()) as any[];
	const userById = new Map(users.map((u) => [String(u._id), u]));

	const weekAgo = new Date(Date.now() - 7 * DAY);
	const tasks = (await KanbanTask.find({
		archived: { $ne: true },
		$or: [
			{ status: { $in: COLUMN_STATUSES } },
			{ status: 'done', $or: [{ completedDate: { $gte: weekAgo } }, { statusChangedAt: { $gte: weekAgo } }] }
		]
	})
		.select(
			'trackingNumber title status project tags lastMemoId lastMemoAt dor.deliverable deliverables dueDate blockedReason waitingOn assignee personRank completedDate updatedAt createdAt prioritized prioritizedBy prioritizedAt parkedAt replenishment.promotedAt'
		)
		.lean()) as any[];

	const byUser = new Map<string, any[]>();
	const unassigned: any[] = [];
	for (const t of tasks) {
		const uid = t.assignee?._id ? String(t.assignee._id) : null;
		if (uid && isParked(t)) continue; // TASK-298: pushed to Tier 1 — lives on the Tier 1 page only
		if (!uid) {
			if (t.status !== 'done') unassigned.push(t);
			continue;
		}
		if (!byUser.has(uid)) byUser.set(uid, []);
		byUser.get(uid)!.push(t);
	}
	// Open work in the owner's order (unranked = newest at the bottom); done sinks.
	const order = (a: any, b: any) => {
		const ad = a.status === 'done' ? 1 : 0;
		const bd = b.status === 'done' ? 1 : 0;
		if (ad !== bd) return ad - bd;
		const ar = a.personRank || Number.MAX_SAFE_INTEGER;
		const br = b.personRank || Number.MAX_SAFE_INTEGER;
		if (ar !== br) return ar - br;
		return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
	};

	const columns = (board.columns ?? [])
		.filter((c: any) => userById.has(String(c.userId)))
		.map((c: any) => {
			const u = userById.get(String(c.userId));
			const all = byUser.get(String(c.userId)) ?? [];
			// TASK-298: prioritized work leads the column. Then the tasks this
			// column's latest memo touched (boxed green on the page); everything
			// else keeps the owner's order.
			const cutoff = freshCutoff(all);
			const fresh = (t: any) => (cutoff && t.lastMemoAt && new Date(t.lastMemoAt).getTime() >= cutoff ? 0 : 1);
			const mine = all.sort((a, b) => byPriority(a, b) || fresh(a) - fresh(b) || order(a, b)).map(mapTask);
			return {
				userId: String(u._id),
				username: u.username as string,
				name: displayName(u),
				wipLimit: (typeof u.wipLimit === 'number' ? u.wipLimit : 3) as number,
				tasks: mine
			};
		});

	const onBoard = new Set(columns.map((c: any) => c.userId));
	const availableUsers = users
		.filter((u) => !onBoard.has(String(u._id)))
		.map((u) => ({
			id: String(u._id),
			username: u.username as string,
			name: displayName(u),
			openTasks: (byUser.get(String(u._id)) ?? []).filter((t) => t.status !== 'done').length
		}));

	const projects = [...new Set(tasks.map((t) => (t.project ?? '').trim()).filter(Boolean))].sort((a, b) =>
		a.localeCompare(b)
	);

	return {
		columns,
		availableUsers,
		projects,
		unassigned: unassigned
			.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
			.map(mapTask)
	};
}

export async function addColumn(userId: string, actor: Actor) {
	await connectDB();
	const user: any = await User.findById(userId).select('_id username isActive').lean();
	if (!user || user.isActive === false) throw new PeopleBoardError('That user does not exist or is deactivated.', 404);
	const board = await getBoardDoc();
	if ((board.columns ?? []).some((c: any) => String(c.userId) === String(user._id))) return { added: false };
	await KanbanPeopleBoard.updateOne(
		{ _id: 'default' },
		{
			$push: { columns: { userId: String(user._id), username: user.username, addedBy: actor.username, addedAt: new Date() } },
			$set: { updatedBy: actor.username }
		},
		{ upsert: true }
	);
	return { added: true, username: user.username as string };
}

/** Takes the column off the board. The user and their tasks are untouched. */
export async function removeColumn(userId: string, actor: Actor) {
	await connectDB();
	await KanbanPeopleBoard.updateOne(
		{ _id: 'default' },
		{ $pull: { columns: { userId } }, $set: { updatedBy: actor.username } }
	);
	return { removed: true };
}

export async function reorderColumns(orderedUserIds: string[], actor: Actor) {
	const board = await getBoardDoc();
	const byId = new Map<string, any>((board.columns ?? []).map((c: any) => [String(c.userId), c]));
	const next: any[] = [];
	for (const id of orderedUserIds) {
		const c = byId.get(id);
		if (c) {
			next.push(c);
			byId.delete(id);
		}
	}
	next.push(...byId.values()); // anything the client did not mention keeps its place at the end
	await KanbanPeopleBoard.updateOne(
		{ _id: 'default' },
		{ $set: { columns: next, updatedBy: actor.username } },
		{ upsert: true }
	);
	return { reordered: next.length };
}

/**
 * Create a BIMS user from the board and give them a column in one step.
 * Same write as /admin/users createUser (the caller must hold user:write);
 * the new account has no roles until an admin assigns them.
 */
export async function createUserWithColumn(
	input: { username?: string; password?: string; firstName?: string; lastName?: string; email?: string },
	actor: Actor
) {
	await connectDB();
	const username = input.username?.trim().toLowerCase();
	const password = input.password ?? '';
	if (!username) throw new PeopleBoardError('Username is required.');
	if (!/^[a-z0-9._-]{2,40}$/.test(username)) {
		throw new PeopleBoardError('Username: 2–40 characters, letters, numbers, dot, dash or underscore.');
	}
	if (password.length < 8) throw new PeopleBoardError('Password must be at least 8 characters.');
	if (await User.findOne({ username }).select('_id').lean()) throw new PeopleBoardError('That username already exists.');
	const email = input.email?.trim() || undefined;
	if (email && (await User.findOne({ email }).select('_id').lean())) {
		throw new PeopleBoardError('That email is already on another account.');
	}

	const _id = generateId();
	await User.create({
		_id,
		username,
		passwordHash: await bcrypt.hash(password, 10),
		email,
		firstName: input.firstName?.trim() || undefined,
		lastName: input.lastName?.trim() || undefined,
		invitedBy: actor.username
	});
	await AuditLog.create({
		_id: generateId(),
		tableName: 'users',
		recordId: _id,
		action: 'INSERT',
		newData: { username, via: 'kanban-people-board' },
		changedBy: actor.username,
		changedAt: new Date()
	});
	await addColumn(_id, actor);
	return { userId: _id, username };
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

function cleanDeliverableTitles(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.map((d) => (typeof d === 'string' ? d : typeof d?.title === 'string' ? d.title : ''))
		.map((s) => s.trim())
		.filter(Boolean)
		.slice(0, MAX_DELIVERABLES);
}

async function resolveAssignee(userIdOrName?: string | null): Promise<{ _id: string; username: string } | null> {
	const key = userIdOrName?.trim();
	if (!key) return null;
	const user: any =
		(await User.findById(key).select('_id username isActive').lean()) ??
		// Case-insensitive: some usernames carry capitals and spaces ("Giovanni Victorio").
		(await User.findOne({ username: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
			.select('_id username isActive')
			.lean());
	if (!user || user.isActive === false) throw new PeopleBoardError(`No active user '${key}'.`, 404);
	return { _id: String(user._id), username: user.username };
}

export interface CreatePersonTaskInput {
	title: string;
	assignee?: string | null; // user _id or username
	project?: string;
	finalOutput?: string;
	deliverables?: unknown; // string[] (titles)
	tags?: unknown; // string[]
	dueDate?: Date;
	description?: string;
	source?: string;
	sourceRef?: string;
}

/**
 * New task in a person's column. Lands 'captured' through the one capture
 * service (tracking number, audit, activity log), then gets its v2 fields and
 * goes to the bottom of the owner's open list.
 */
export async function createPersonTask(input: CreatePersonTaskInput, actor: Actor) {
	await connectDB();
	const title = input.title?.trim();
	if (!title) throw new PeopleBoardError('A task needs a title.');
	const assignee = await resolveAssignee(input.assignee);
	const titles = cleanDeliverableTitles(input.deliverables);
	const finalOutput = input.finalOutput?.trim() || undefined;

	const created = await captureTask({
		title,
		actor: { username: actor.username, via: actor.via },
		description: input.description?.trim() || undefined,
		assignee,
		dueDate: input.dueDate,
		tags: await normalizeTags(input.tags),
		source: input.source ?? 'people-board',
		sourceRef: input.sourceRef,
		dor: finalOutput ? { deliverable: finalOutput } : undefined
	});

	const now = new Date();
	let personRank = 0;
	if (assignee) {
		const last: any = await KanbanTask.findOne({ 'assignee._id': assignee._id, archived: { $ne: true } })
			.sort({ personRank: -1 })
			.select('personRank')
			.lean();
		personRank = (last?.personRank ?? 0) + 1;
	}
	await KanbanTask.updateOne(
		{ _id: created.taskId },
		{
			$set: {
				project: input.project?.trim() || undefined,
				personRank,
				deliverables: titles.map((t) => ({
					_id: generateId(),
					title: t,
					status: 'pending',
					updatedAt: now,
					updatedBy: actor.username
				}))
			}
		}
	);
	return { taskId: created.taskId, trackingNumber: created.trackingNumber, title: created.title, status: created.status };
}

export interface UpdatePersonTaskInput {
	title?: string;
	project?: string | null;
	finalOutput?: string | null;
	dueDate?: Date | null;
	assignee?: string | null; // user _id / username; '' or null = unassign
	/** Full replacement list. Entries with an id keep their status/note; new ones start pending. */
	deliverables?: Array<{ id?: string; title: string }>;
}

/** Edit the v2 card fields. Not a status change. */
export async function updatePersonTask(taskId: string, patch: UpdatePersonTaskInput, actor: Actor) {
	await connectDB();
	const task: any = await KanbanTask.findById(taskId);
	if (!task) throw new PeopleBoardError('Task not found.', 404);
	const changed: Record<string, unknown> = {};
	const now = new Date();

	if (patch.title !== undefined) {
		const t = patch.title.trim();
		if (!t) throw new PeopleBoardError('Title cannot be empty.');
		if (t !== task.title) changed.title = task.title = t;
	}
	if (patch.project !== undefined) {
		const p = patch.project?.trim() || undefined;
		if (p !== (task.project ?? undefined)) {
			task.project = p;
			changed.project = p ?? null;
		}
	}
	if (patch.finalOutput !== undefined) {
		const f = patch.finalOutput?.trim() || undefined;
		if (f !== (task.dor?.deliverable ?? undefined)) {
			task.dor = { ...(task.dor?.toObject?.() ?? task.dor ?? {}), deliverable: f };
			changed.finalOutput = f ?? null;
		}
	}
	if (patch.dueDate !== undefined) {
		task.dueDate = patch.dueDate ?? undefined;
		changed.dueDate = patch.dueDate ?? null;
	}
	if (patch.assignee !== undefined) {
		const next = await resolveAssignee(patch.assignee);
		if ((next?._id ?? null) !== (task.assignee?._id ?? null)) {
			task.assignee = next ?? undefined;
			changed.assignee = next?.username ?? null;
			if (next) {
				const last: any = await KanbanTask.findOne({ 'assignee._id': next._id, archived: { $ne: true } })
					.sort({ personRank: -1 })
					.select('personRank')
					.lean();
				task.personRank = (last?.personRank ?? 0) + 1;
			}
		}
	}
	if (patch.deliverables !== undefined) {
		const existing = new Map<string, any>((task.deliverables ?? []).map((d: any) => [String(d._id), d]));
		const next = patch.deliverables
			.map((d) => ({ id: d.id, title: (d.title ?? '').trim() }))
			.filter((d) => d.title)
			.slice(0, MAX_DELIVERABLES)
			.map((d) => {
				const old = d.id ? existing.get(d.id) : null;
				return old
					? { _id: String(old._id), title: d.title, status: old.status, note: old.note, updatedAt: old.updatedAt, updatedBy: old.updatedBy, memoId: old.memoId }
					: { _id: generateId(), title: d.title, status: 'pending', updatedAt: now, updatedBy: actor.username };
			});
		task.deliverables = next;
		changed.deliverables = next.map((d) => d.title);
	}

	if (!Object.keys(changed).length) return { changed: false };
	task.activityLog.push({ _id: generateId(), action: 'updated', details: { ...changed, via: actor.via }, createdAt: now, createdBy: actor.username });
	await task.save();
	await audit(taskId, actor.username, { event: 'people-board-edit', ...changed, via: actor.via });
	return { changed: true };
}

/** Set one deliverable's status and/or progress note. `memoId` ties the change to the memo that caused it. */
export async function setDeliverable(
	taskId: string,
	deliverableId: string,
	patch: { status?: string; note?: string },
	actor: Actor,
	memoId?: string
) {
	await connectDB();
	const task: any = await KanbanTask.findById(taskId);
	if (!task) throw new PeopleBoardError('Task not found.', 404);
	const d = (task.deliverables ?? []).find((x: any) => String(x._id) === deliverableId);
	if (!d) throw new PeopleBoardError('That deliverable is not on this task.', 404);
	if (patch.status !== undefined && !isDeliverableStatus(patch.status)) {
		throw new PeopleBoardError(`Deliverable status must be one of ${DELIVERABLE_STATUSES.join('/')}.`);
	}
	const now = new Date();
	const from = d.status;
	if (patch.status !== undefined) d.status = patch.status;
	if (patch.note !== undefined) d.note = patch.note.trim() || undefined;
	d.updatedAt = now;
	d.updatedBy = actor.username;
	if (memoId) d.memoId = memoId;
	task.activityLog.push({
		_id: generateId(),
		action: 'deliverable_update',
		details: { deliverable: d.title, from, to: d.status, note: d.note, memoId, via: actor.via },
		createdAt: now,
		createdBy: actor.username
	});
	await task.save();
	await audit(taskId, actor.username, { event: 'deliverable', deliverable: d.title, from, to: d.status, memoId, via: actor.via });
	return { title: d.title as string, from: from as string, to: d.status as string };
}

/** Append deliverables (memo: "also need to…"). Respects the cap; returns what was added. */
export async function addDeliverables(taskId: string, titles: string[], actor: Actor, memoId?: string) {
	await connectDB();
	const task: any = await KanbanTask.findById(taskId);
	if (!task) throw new PeopleBoardError('Task not found.', 404);
	const room = MAX_DELIVERABLES - (task.deliverables?.length ?? 0);
	const clean = cleanDeliverableTitles(titles).slice(0, Math.max(0, room));
	if (!clean.length) return { added: [] as string[] };
	const now = new Date();
	for (const t of clean) {
		task.deliverables.push({ _id: generateId(), title: t, status: 'pending', updatedAt: now, updatedBy: actor.username, memoId });
	}
	task.activityLog.push({ _id: generateId(), action: 'deliverables_added', details: { added: clean, memoId, via: actor.via }, createdAt: now, createdBy: actor.username });
	await task.save();
	await audit(taskId, actor.username, { event: 'deliverables-added', added: clean, memoId, via: actor.via });
	return { added: clean };
}

/** Add tags to a task (memo: "tag that as SPU"). Folded onto the existing vocabulary; returns what was new. */
export async function addTags(taskId: string, raw: unknown, actor: Actor, memoId?: string) {
	await connectDB();
	const task: any = await KanbanTask.findById(taskId).select('tags').lean();
	if (!task) throw new PeopleBoardError('Task not found.', 404);
	const have = new Set(((task.tags ?? []) as string[]).map((t) => t.toLowerCase()));
	const added = (await normalizeTags(raw)).filter((t) => !have.has(t.toLowerCase()));
	if (!added.length) return { added };
	await KanbanTask.updateOne(
		{ _id: taskId },
		{
			$push: {
				tags: { $each: added },
				activityLog: { _id: generateId(), action: 'updated', details: { tagsAdded: added, memoId, via: actor.via }, createdAt: new Date(), createdBy: actor.username }
			}
		}
	);
	await audit(taskId, actor.username, { event: 'tags-added', added, memoId, via: actor.via });
	return { added };
}

/** Mark a task as changed by a memo — drives the green highlight on the people board. */
export async function stampMemo(taskId: string, memoId: string, at: Date) {
	await connectDB();
	await KanbanTask.updateOne({ _id: taskId }, { $set: { lastMemoId: memoId, lastMemoAt: at } });
}

/** Progress note as a task comment — the per-memo trail on the card. */
export async function addProgressNote(taskId: string, note: string, actor: Actor) {
	const text = note.trim();
	if (!text) return;
	await connectDB();
	await KanbanTask.updateOne(
		{ _id: taskId },
		{
			$push: {
				comments: {
					_id: generateId(),
					content: text,
					createdAt: new Date(),
					createdBy: { _id: actor._id, username: actor.username }
				}
			}
		}
	);
}

/**
 * TASK-298 — flag (or unflag) a task as "work on this first" for its assignee.
 * Admin-only: the same gate as the commitment point (kanban:replenish / admin),
 * checked against the named actor whatever the channel.
 */
export async function setPrioritized(taskId: string, on: boolean, actor: Actor) {
	const admin = await requireReplenisher(actor.username);
	await connectDB();
	const task: any = await KanbanTask.findById(taskId).select('title status prioritized archived').lean();
	if (!task || task.archived) throw new PeopleBoardError('Task not found.', 404);
	if (on && task.status === 'done') throw new PeopleBoardError('A done task cannot be prioritized.');
	if ((task.prioritized === true) === on) return { changed: false, prioritized: on };

	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: taskId },
		{
			...(on
				? { $set: { prioritized: true, prioritizedBy: admin.username, prioritizedAt: now } }
				: { $set: { prioritized: false }, $unset: { prioritizedBy: '', prioritizedAt: '' } }),
			$push: {
				activityLog: {
					_id: generateId(),
					action: on ? 'prioritized' : 'unprioritized',
					details: { via: actor.via },
					createdAt: now,
					createdBy: admin.username
				}
			}
		}
	);
	await audit(taskId, admin.username, { event: on ? 'prioritized' : 'unprioritized', prioritized: on, via: actor.via });
	return { changed: true, prioritized: on };
}

/**
 * TASK-298 — send a task back to the Tier 1 backlog and take it off the
 * assignee's Active Tasks. Committed work is unwound through demote() (the one
 * legal Board → Tier 1 path, reason required); a task already in Tier 1 has no
 * status to change. Either way it keeps its assignee, is marked parked, and
 * loses any priority flag. Admin-only, same gate as demote.
 */
export async function pushToTier1(taskId: string, reason: string, actor: Actor) {
	const admin = await requireReplenisher(actor.username);
	const why = reason?.trim();
	if (!why) throw new PeopleBoardError('A reason is required.');
	await connectDB();
	const task: any = await KanbanTask.findById(taskId).select('title status archived prioritized').lean();
	if (!task || task.archived) throw new PeopleBoardError('Task not found.', 404);
	if (task.status === 'done') throw new PeopleBoardError('A done task cannot be pushed to Tier 1.');

	const from = task.status as KanbanStatus;
	if (tierOf(from) === 2) {
		await demote({ taskId, actorUsername: admin.username, via: actor.via, reason: why });
	}
	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: taskId },
		{
			$set: { parkedAt: now, parkedBy: admin.username, parkedReason: why, prioritized: false },
			$unset: { prioritizedBy: '', prioritizedAt: '' },
			$push: {
				activityLog: {
					_id: generateId(),
					action: 'pushed_to_tier1',
					details: { reason: why, from, demoted: tierOf(from) === 2, via: actor.via },
					createdAt: now,
					createdBy: admin.username
				}
			}
		}
	);
	await audit(taskId, admin.username, { event: 'pushed-to-tier1', reason: why, from, demoted: tierOf(from) === 2, via: actor.via });
	return { pushed: true, demoted: tierOf(from) === 2 };
}

/**
 * Order of one person's column. Only that person's open tasks are renumbered;
 * ids that are not theirs are ignored. High-frequency presentation write, so
 * (like canvas pins, KB2-30) it is not audit-logged per drag.
 */
export async function reorderPersonTasks(userId: string, orderedTaskIds: string[]) {
	await connectDB();
	const mine = (await KanbanTask.find({ 'assignee._id': userId, archived: { $ne: true } })
		.select('_id personRank createdAt')
		.lean()) as any[];
	const known = new Map(mine.map((t) => [String(t._id), t]));
	const ops: any[] = [];
	let r = 1;
	const assign = (id: string) => {
		if (known.get(id)?.personRank !== r) ops.push({ updateOne: { filter: { _id: id }, update: { $set: { personRank: r } } } });
		r++;
		known.delete(id);
	};
	for (const id of orderedTaskIds) if (known.has(id)) assign(id);
	const rest = [...known.values()].sort(
		(a, b) =>
			(a.personRank || Number.MAX_SAFE_INTEGER) - (b.personRank || Number.MAX_SAFE_INTEGER) ||
			new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
	);
	for (const t of rest) assign(String(t._id));
	// personRank is not on the timestamps-relevant path for anyone else; skip updatedAt churn.
	if (ops.length) await KanbanTask.bulkWrite(ops, { ordered: false, timestamps: false } as any);
	return { reordered: r - 1 };
}

export type StatusMoveResult = { ok: true; status: KanbanStatus; steps: string[] } | { ok: false; error: string; status: KanbanStatus | null; steps: string[] };

/**
 * Move a task to `to`, taking the legal path. Same tier → one transition.
 * Tier 1 → Board → process (if still captured) → replenish → transition, all
 * as `actor` and all through the existing services, so every existing gate
 * applies. Never throws for a gate refusal — returns it, with how far it got.
 */
export async function moveTaskStatus(
	taskId: string,
	to: string,
	actor: Actor,
	opts: { reason?: string; waitingOn?: string; waitingUntil?: Date } = {}
): Promise<StatusMoveResult> {
	await connectDB();
	const steps: string[] = [];
	if (!isKanbanStatus(to)) return { ok: false, error: `'${to}' is not a kanban status.`, status: null, steps };
	let task: any = await KanbanTask.findById(taskId).select('status sizeClass classOfService dor dueDate title').lean();
	if (!task) return { ok: false, error: 'Task not found.', status: null, steps };
	const current = () => task.status as KanbanStatus;
	if (current() === to) return { ok: true, status: to, steps };

	try {
		if (tierOf(current()) === 1 && tierOf(to) === 2) {
			if (current() === 'icebox' || current() === 'declined') {
				return { ok: false, error: `Task is '${current()}' — bring it back to Tier 1 on the Tier 1 page first.`, status: current(), steps };
			}
			if (current() === 'captured') {
				await processTask({
					taskId,
					actorUsername: actor.username,
					via: actor.via,
					sizeClass: task.sizeClass ?? 'medium',
					classOfService: task.classOfService ?? 'standard'
				});
				steps.push('processed');
			}
			const res = await replenish({
				taskIds: [taskId],
				actorUsername: actor.username,
				via: actor.via,
				note: 'committed from the people board'
			});
			const rej = res.rejected.find((r) => r.taskId === taskId);
			if (rej) {
				task = await KanbanTask.findById(taskId).select('status').lean();
				return { ok: false, error: `Could not commit to the Board: ${rej.reason}`, status: current(), steps };
			}
			steps.push('committed');
			if (to === 'ready') return { ok: true, status: 'ready', steps };
		} else if (tierOf(current()) === 2 && tierOf(to) === 1) {
			return { ok: false, error: 'Taking committed work off the Board is a demote — use the Board page.', status: current(), steps };
		}

		await transitionTask({
			taskId,
			to,
			actor: { username: actor.username, via: actor.via },
			reason: opts.reason,
			waitingOn: opts.waitingOn,
			waitingUntil: opts.waitingUntil
		});
		steps.push(to);
		return { ok: true, status: to, steps };
	} catch (e) {
		if (e instanceof TransitionError || e instanceof ReplenishError) {
			const fresh: any = await KanbanTask.findById(taskId).select('status').lean();
			return { ok: false, error: e.message, status: (fresh?.status ?? null) as KanbanStatus | null, steps };
		}
		throw e;
	}
}
