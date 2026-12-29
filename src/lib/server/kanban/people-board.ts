/**
 * What is left of the People board (hub PRD 05 R14): the column configuration
 * (which people, in what order — the team view reads it) and the deliverable,
 * tag and progress-note writes on a task. Nothing here writes task status,
 * owner or order: those belong to the list service
 * (src/lib/server/list/service.ts).
 *
 * The final output is `dor.deliverable`; `deliverables[]` are the steps.
 */
import bcrypt from 'bcryptjs';
import { connectDB, KanbanTask, KanbanPeopleBoard, User, AuditLog, generateId } from '$lib/server/db';
import { type TransitionVia } from './transition.js';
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

export interface UpdatePersonTaskInput {
	title?: string;
	project?: string | null;
	finalOutput?: string | null;
	dueDate?: Date | null;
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

// PRD 05 R5 (2026-12-29): moveTaskStatus() — the gate walk from the People board —
// is deleted with that page. Status changes go through src/lib/server/list/service.ts.
