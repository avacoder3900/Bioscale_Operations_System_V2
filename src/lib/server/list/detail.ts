/**
 * The item detail page's reads and writes (hub PRD 05 R10): comments,
 * deliverables, links, final output, the activity log and the archive.
 *
 * Status, owner and field edits stay in service.ts. Everything here follows the
 * same record-keeping: one activityLog entry (action `list.update`) and one
 * AuditLog row per write, single-document updates keyed on _id, and no gates.
 * An archived item cannot be changed until it is reopened (PRD 04 R38).
 */
import { connectDB, KanbanTask, AuditLog, generateId } from '$lib/server/db';
import { deriveListStatus, type ListStatus } from '$lib/shared/list-status';
import { ListError, effectiveListStatus, type Actor, type ListItem } from './logic.js';
import { getListItem } from './service.js';
import { summarizeGit, type GitSummary } from './activity-logic.js';
import {
	COMMENT_MAX,
	DELIVERABLE_MAX,
	DELIVERABLE_STATUSES,
	FINAL_OUTPUT_MAX,
	LINK_INVERSE,
	LINK_LABEL,
	LINK_TYPES,
	cleanComment,
	cleanDeliverableTitles,
	describeActivity,
	type ChainRef,
	type DeliverableStatus,
	type LinkType
} from './detail-logic.js';

export { COMMENT_MAX, DELIVERABLE_MAX, DELIVERABLE_STATUSES, LINK_TYPES } from './detail-logic.js';

export type ItemLink = {
	linkId: string;
	/** The item on the other end. */
	taskId: string;
	type: LinkType;
	label: string;
	note: string | null;
	/** `declared` links are stored on this item and can be removed here; `derived` ones are stored on the other item. */
	direction: 'declared' | 'derived';
	ownerTaskId: string;
	trackingNumber: string | null;
	title: string;
	listStatus: ListStatus | null;
};

export type ItemDetail = {
	item: ListItem;
	archived: boolean;
	archivedAt: string | null;
	createdAt: string | null;
	createdBy: string | null;
	finalOutput: string;
	declineReason: string | null;
	spike: { question: string; outcome: string | null } | null;
	parent: { id: string; trackingNumber: string | null; title: string } | null;
	comments: { id: string; content: string; createdAt: string | null; author: string | null }[];
	links: ItemLink[];
	/** PRD 14 B: the follow-up chain. `before` = what this item follows, nearest first; `after` = what followed it, nearest first. */
	chain: { before: ChainRef[]; after: ChainRef[] };
	activity: { id: string; action: string; label: string; text: string; createdAt: string | null; createdBy: string | null }[];
	sessions: Record<string, unknown>[];
	/** PRD 14 E2: sessions, commits, files changed and branches, added up from the sessions' receipts. */
	git: GitSummary;
};

const iso = (v: unknown): string | null => {
	if (!v) return null;
	const d = new Date(v as any);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function entry(details: Record<string, unknown>, actor: Actor, at: Date) {
	return { _id: generateId(), action: 'list.update', details: { ...details, via: 'list' }, createdAt: at, createdBy: actor.username };
}

async function audit(recordId: string, actor: Actor, newData: Record<string, unknown>) {
	await AuditLog.create({
		_id: generateId(),
		tableName: 'kanban_tasks',
		recordId,
		action: 'UPDATE',
		newData: { ...newData, via: 'list', actorId: actor._id },
		changedBy: actor.username,
		changedAt: new Date()
	});
}

/** The task with the fields asked for, or NOT_FOUND; archived items are refused unless `allowArchived`. */
async function open(taskId: string, select: string, allowArchived = false): Promise<any> {
	await connectDB();
	const task: any = await KanbanTask.findById(String(taskId ?? '')).select(`archived ${select}`).lean();
	if (!task) throw new ListError('NOT_FOUND', 'Item not found.');
	if (task.archived && !allowArchived) throw new ListError('INVALID_INPUT', 'That item is archived. Reopen it first.');
	return task;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** Links of an item: the ones it declares plus the reverse of links other items declare to it. */
export async function readItemLinks(taskId: string): Promise<ItemLink[]> {
	await connectDB();
	const id = String(taskId);
	const [self, inbound]: [any, any[]] = await Promise.all([
		KanbanTask.findById(id).select('links').lean(),
		KanbanTask.find({ 'links.taskId': id }).select('_id links').lean() as any
	]);
	const all = [
		...(self?.links ?? []).map((l: any) => ({
			linkId: String(l._id),
			taskId: String(l.taskId),
			type: (LINK_TYPES as readonly string[]).includes(l.type) ? (l.type as LinkType) : 'relates_to',
			note: l.note ?? null,
			direction: 'declared' as const,
			ownerTaskId: id
		})),
		...inbound.flatMap((t: any) =>
			(t.links ?? [])
				.filter((l: any) => String(l.taskId) === id)
				.map((l: any) => ({
					linkId: String(l._id),
					taskId: String(t._id),
					type: LINK_INVERSE[l.type as LinkType] ?? ('relates_to' as LinkType),
					note: l.note ?? null,
					direction: 'derived' as const,
					ownerTaskId: String(t._id)
				}))
		)
	];
	if (!all.length) return [];
	const others = (await KanbanTask.find({ _id: { $in: all.map((l) => l.taskId) } })
		.select('_id trackingNumber title status listStatus assignee')
		.lean()) as any[];
	const byId = new Map(others.map((t) => [String(t._id), t]));
	return all.map((l) => {
		const o = byId.get(l.taskId);
		return {
			...l,
			label: LINK_LABEL[l.type as LinkType],
			trackingNumber: o?.trackingNumber ?? null,
			title: o?.title ?? '(deleted item)',
			listStatus: o ? effectiveListStatus(o) : null
		};
	});
}

/** How far a follow-up chain is walked in each direction. */
export const CHAIN_MAX = 10;

/**
 * The follow-up chain around an item (PRD 14 B): the items it follows, back
 * through each one's own `follows` link, and the items that followed it. Where
 * an item has several follow-ups the first one made carries the chain; all of
 * them are in its Links.
 */
export async function readFollowChain(taskId: string): Promise<{ before: ChainRef[]; after: ChainRef[] }> {
	await connectDB();
	const start = String(taskId);
	const seen = new Set([start]);
	const walk = async (step: (id: string) => Promise<string | null>) => {
		const ids: string[] = [];
		for (let cur = start; ids.length < CHAIN_MAX; ) {
			const next = await step(cur);
			if (!next || seen.has(next)) break;
			seen.add(next);
			ids.push(next);
			cur = next;
		}
		return ids;
	};
	const before = await walk(async (id) => {
		const t: any = await KanbanTask.findById(id).select('links').lean();
		const l = (t?.links ?? []).find((x: any) => x.type === 'follows');
		return l ? String(l.taskId) : null;
	});
	const after = await walk(async (id) => {
		const t: any = await KanbanTask.findOne({ links: { $elemMatch: { taskId: id, type: 'follows' } } })
			.sort({ createdAt: 1 })
			.select('_id')
			.lean();
		return t ? String(t._id) : null;
	});
	if (!before.length && !after.length) return { before: [], after: [] };
	const rows = (await KanbanTask.find({ _id: { $in: [...before, ...after] } }).select('_id trackingNumber title').lean()) as any[];
	const byId = new Map(rows.map((t) => [String(t._id), t]));
	const ref = (id: string): ChainRef => ({ id, trackingNumber: byId.get(id)?.trackingNumber ?? null, title: String(byId.get(id)?.title ?? '(deleted item)') });
	return { before: before.map(ref), after: after.map(ref) };
}

/** Agent sessions for the item, newest first. The Sessions package is optional: none when it is missing or fails. */
async function sessionsFor(taskId: string): Promise<Record<string, unknown>[]> {
	try {
		const hub: any = await import('$lib/server/hub/sessions');
		if (typeof hub?.listSessions !== 'function') return [];
		return (await hub.listSessions({ taskId, limit: 20 })) as Record<string, unknown>[];
	} catch (err) {
		console.error('[list] sessions for item unavailable', err);
		return [];
	}
}

/** Everything the detail page shows, or NOT_FOUND. Archived items load too (the page offers Reopen). */
export async function loadItemDetail(taskId: string): Promise<ItemDetail> {
	const id = String(taskId ?? '');
	const task = await open(
		id,
		'archivedAt createdAt createdBy dor.deliverable declineReason spike parentTaskId comments activityLog transitions status listStatus assignee',
		true
	);
	const [item, links, chain, sessions, parent] = await Promise.all([
		getListItem(id),
		readItemLinks(id),
		readFollowChain(id),
		sessionsFor(id),
		task.parentTaskId ? (KanbanTask.findById(String(task.parentTaskId)).select('_id trackingNumber title').lean() as Promise<any>) : null
	]);
	const activity = [...(task.activityLog ?? [])]
		.sort((a: any, b: any) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
		.slice(0, 200)
		.map((a: any) => {
			const d = describeActivity(String(a.action ?? ''), a.details);
			return { id: String(a._id), action: String(a.action ?? ''), label: d.label, text: d.text, createdAt: iso(a.createdAt), createdBy: a.createdBy ?? null };
		});
	return {
		item,
		archived: task.archived === true,
		archivedAt: iso(task.archivedAt),
		createdAt: iso(task.createdAt),
		createdBy: task.createdBy ?? null,
		finalOutput: task.dor?.deliverable ?? '',
		declineReason: deriveListStatus(task) === 'dropped' ? (task.declineReason ?? null) : null,
		spike: task.spike?.question ? { question: String(task.spike.question), outcome: task.spike.outcome ?? null } : null,
		parent: parent ? { id: String(parent._id), trackingNumber: parent.trackingNumber ?? null, title: String(parent.title ?? '') } : null,
		comments: (task.comments ?? []).map((c: any) => ({
			id: String(c._id),
			content: String(c.content ?? ''),
			createdAt: iso(c.createdAt),
			author: c.createdBy?.username ?? (typeof c.createdBy === 'string' ? c.createdBy : null)
		})),
		links,
		chain,
		activity,
		sessions,
		git: summarizeGit(sessions)
	};
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------

/** Add a comment of 1–4000 characters. */
export async function addComment(taskId: string, content: unknown, actor: Actor) {
	const text = cleanComment(content);
	const task = await open(taskId, '_id');
	const now = new Date();
	const comment = { _id: generateId(), content: text, createdAt: now, createdBy: { _id: actor._id, username: actor.username } };
	await KanbanTask.updateOne({ _id: task._id }, { $push: { comments: comment, activityLog: entry({ comment: text.slice(0, 120) }, actor, now) } });
	await audit(String(task._id), actor, { event: 'list.comment', commentId: comment._id });
	return { id: comment._id, content: text, createdAt: now.toISOString(), author: actor.username };
}

// ---------------------------------------------------------------------------
// Deliverables (checkpoints on the way to the final output)
// ---------------------------------------------------------------------------

/** Add checkpoints. Blank titles are skipped; an item holds at most 20. */
export async function addDeliverables(taskId: string, titles: unknown, actor: Actor): Promise<ListItem> {
	const clean = cleanDeliverableTitles(titles);
	const task = await open(taskId, 'deliverables._id');
	const have = (task.deliverables ?? []).length;
	if (have + clean.length > DELIVERABLE_MAX) {
		throw new ListError('INVALID_INPUT', `An item holds at most ${DELIVERABLE_MAX} deliverables.`);
	}
	const now = new Date();
	const rows = clean.map((title) => ({ _id: generateId(), title, status: 'pending', updatedAt: now, updatedBy: actor.username }));
	await KanbanTask.updateOne(
		{ _id: task._id },
		{ $push: { deliverables: { $each: rows }, activityLog: entry({ deliverablesAdded: clean }, actor, now) } }
	);
	await audit(String(task._id), actor, { event: 'list.deliverables.add', titles: clean });
	return getListItem(String(task._id));
}

/** Change one checkpoint's state, note or title. Unchanged values write nothing. */
export async function setDeliverable(
	taskId: string,
	deliverableId: string,
	patch: { status?: unknown; note?: unknown; title?: unknown },
	actor: Actor
): Promise<ListItem> {
	const task = await open(taskId, 'deliverables');
	const d = (task.deliverables ?? []).find((x: any) => String(x._id) === String(deliverableId));
	if (!d) throw new ListError('NOT_FOUND', 'Deliverable not found.');
	const $set: Record<string, unknown> = {};
	const changed: Record<string, unknown> = {};
	if (patch.status !== undefined) {
		if (!(DELIVERABLE_STATUSES as readonly string[]).includes(patch.status as string)) {
			throw new ListError('INVALID_INPUT', `Deliverable status must be one of ${DELIVERABLE_STATUSES.join(', ')}.`);
		}
		if (patch.status !== (d.status ?? 'pending')) changed.status = $set['deliverables.$.status'] = patch.status as DeliverableStatus;
	}
	if (patch.note !== undefined) {
		const note = typeof patch.note === 'string' ? patch.note.trim().slice(0, 500) : '';
		if (note !== (d.note ?? '')) changed.note = $set['deliverables.$.note'] = note;
	}
	if (patch.title !== undefined) {
		const [title] = cleanDeliverableTitles([patch.title]);
		if (title !== d.title) changed.title = $set['deliverables.$.title'] = title;
	}
	if (!Object.keys(changed).length) return getListItem(String(task._id));
	const now = new Date();
	$set['deliverables.$.updatedAt'] = now;
	$set['deliverables.$.updatedBy'] = actor.username;
	await KanbanTask.updateOne(
		{ _id: task._id, 'deliverables._id': d._id },
		{ $set, $push: { activityLog: entry({ deliverable: changed.title ?? d.title, ...changed }, actor, now) } }
	);
	await audit(String(task._id), actor, { event: 'list.deliverables.set', deliverableId: String(d._id), ...changed });
	return getListItem(String(task._id));
}

export async function removeDeliverable(taskId: string, deliverableId: string, actor: Actor): Promise<ListItem> {
	const task = await open(taskId, 'deliverables');
	const d = (task.deliverables ?? []).find((x: any) => String(x._id) === String(deliverableId));
	if (!d) throw new ListError('NOT_FOUND', 'Deliverable not found.');
	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: task._id },
		{ $pull: { deliverables: { _id: d._id } }, $push: { activityLog: entry({ deliverableRemoved: d.title }, actor, now) } }
	);
	await audit(String(task._id), actor, { event: 'list.deliverables.remove', deliverableId: String(d._id), title: d.title });
	return getListItem(String(task._id));
}

// ---------------------------------------------------------------------------
// Final output and links
// ---------------------------------------------------------------------------

/** "Final output": what will exist when the item is done (stored in dor.deliverable). Empty clears it. */
export async function setFinalOutput(taskId: string, text: unknown, actor: Actor): Promise<string> {
	const next = typeof text === 'string' ? text.trim().slice(0, FINAL_OUTPUT_MAX) : '';
	const task = await open(taskId, 'dor.deliverable');
	if (next === (task.dor?.deliverable ?? '')) return next;
	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: task._id },
		{
			...(next ? { $set: { 'dor.deliverable': next } } : { $unset: { 'dor.deliverable': '' } }),
			$push: { activityLog: entry({ finalOutput: next.slice(0, 120) || null }, actor, now) }
		}
	);
	await audit(String(task._id), actor, { event: 'list.final_output', finalOutput: next || null });
	return next;
}

/** `ref` is an item id or a tracking number such as TASK-184 (any case). */
async function resolveRef(ref: unknown): Promise<any> {
	const key = typeof ref === 'string' ? ref.trim() : '';
	if (!key) throw new ListError('INVALID_INPUT', 'Say which item to link: an item number such as TASK-184.');
	const number = /^\d+$/.test(key) ? `TASK-${key}` : key.toUpperCase();
	const other: any =
		(await KanbanTask.findById(key).select('_id title').lean()) ??
		(await KanbanTask.findOne({ trackingNumber: number }).select('_id title').lean());
	if (!other) throw new ListError('NOT_FOUND', `No item matches “${key.slice(0, 40)}”.`);
	return other;
}

export async function addLink(taskId: string, link: { taskId?: unknown; type?: unknown; note?: unknown }, actor: Actor): Promise<ItemLink[]> {
	const type = link?.type === undefined || link.type === null || link.type === '' ? 'relates_to' : link.type;
	if (!(LINK_TYPES as readonly string[]).includes(type as string)) {
		throw new ListError('INVALID_INPUT', `Link type must be one of ${LINK_TYPES.join(', ')}.`);
	}
	const task = await open(taskId, 'links');
	const other = await resolveRef(link?.taskId);
	if (String(other._id) === String(task._id)) throw new ListError('INVALID_INPUT', 'An item cannot be linked to itself.');
	const exists = (task.links ?? []).some((l: any) => String(l.taskId) === String(other._id) && l.type === type);
	if (!exists) {
		const now = new Date();
		const note = typeof link.note === 'string' ? link.note.trim().slice(0, 200) || undefined : undefined;
		const row = { _id: generateId(), taskId: String(other._id), type, note, createdAt: now, createdBy: actor.username };
		await KanbanTask.updateOne(
			{ _id: task._id },
			{ $push: { links: row, activityLog: entry({ linkAdded: { taskId: row.taskId, type, title: other.title } }, actor, now) } }
		);
		await audit(String(task._id), actor, { event: 'list.link.add', link: { taskId: row.taskId, type } });
	}
	return readItemLinks(String(task._id));
}

/** Remove a link this item declares. A link declared by the other item is removed from that item's page. */
export async function removeLink(taskId: string, linkId: string, actor: Actor): Promise<ItemLink[]> {
	const task = await open(taskId, 'links');
	const row = (task.links ?? []).find((l: any) => String(l._id) === String(linkId));
	if (!row) throw new ListError('NOT_FOUND', 'Link not found.');
	const now = new Date();
	await KanbanTask.updateOne(
		{ _id: task._id },
		{ $pull: { links: { _id: row._id } }, $push: { activityLog: entry({ linkRemoved: { taskId: row.taskId, type: row.type } }, actor, now) } }
	);
	await audit(String(task._id), actor, { event: 'list.link.remove', link: { taskId: row.taskId, type: row.type } });
	return readItemLinks(String(task._id));
}

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

const CLOSED = { $or: [{ listStatus: { $in: ['done', 'dropped'] } }, { listStatus: { $exists: false }, status: { $in: ['done', 'declined'] } }] };

/** Archive one finished item. Only Done or Dropped items can be archived; open work stays on a list. */
export async function archiveItem(taskId: string, actor: Actor): Promise<void> {
	const task = await open(taskId, 'status listStatus assignee', true);
	if (task.archived) return;
	const status = effectiveListStatus(task);
	if (status !== 'done' && status !== 'dropped') {
		throw new ListError('INVALID_INPUT', 'Only Done or Dropped items can be archived.');
	}
	const now = new Date();
	await KanbanTask.updateOne({ _id: task._id }, { $set: { archived: true, archivedAt: now }, $push: { activityLog: entry({ archived: true }, actor, now) } });
	await audit(String(task._id), actor, { event: 'list.archive', archived: true });
}

/** Archive every Done or Dropped item now (the weekly cron does the same for items older than a day). */
export async function archiveClosed(actor: Actor): Promise<number> {
	await connectDB();
	const now = new Date();
	const res = await KanbanTask.updateMany({ archived: { $ne: true }, ...CLOSED }, { $set: { archived: true, archivedAt: now } });
	const count = res.modifiedCount ?? 0;
	if (count) {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'kanban_tasks',
			recordId: 'bulk',
			action: 'UPDATE',
			newData: { event: 'list.archive', archived: true, count, via: 'list', actorId: actor._id },
			changedBy: actor.username,
			changedAt: now
		});
	}
	return count;
}

export const ARCHIVE_PAGE = 100;

export type ArchiveRow = {
	id: string;
	trackingNumber: string | null;
	title: string;
	listStatus: ListStatus;
	assignee: string | null;
	tags: string[];
	closedAt: string | null;
	archivedAt: string | null;
};

/** Archived items, most recently archived first, 100 a page (`before` = the archivedAt of the last row). */
export async function loadArchive(opts: { before?: string | null } = {}): Promise<{ rows: ArchiveRow[]; total: number; nextBefore: string | null }> {
	await connectDB();
	const filter: Record<string, any> = { archived: true };
	const before = opts.before ? new Date(opts.before) : null;
	if (before && !Number.isNaN(before.getTime())) filter.archivedAt = { $lt: before };
	const [tasks, total] = await Promise.all([
		KanbanTask.find(filter)
			.select('trackingNumber title status listStatus assignee tags statusChangedAt archivedAt')
			.sort({ archivedAt: -1, _id: 1 })
			.limit(ARCHIVE_PAGE + 1)
			.lean() as Promise<any[]>,
		KanbanTask.countDocuments({ archived: true })
	]);
	const page = tasks.slice(0, ARCHIVE_PAGE);
	const last = page[page.length - 1];
	return {
		rows: page.map((t) => ({
			id: String(t._id),
			trackingNumber: t.trackingNumber ?? null,
			title: String(t.title ?? ''),
			listStatus: deriveListStatus(t),
			assignee: t.assignee?.username ?? null,
			tags: Array.isArray(t.tags) ? t.tags.map(String) : [],
			closedAt: iso(t.statusChangedAt),
			archivedAt: iso(t.archivedAt)
		})),
		total,
		nextBefore: tasks.length > ARCHIVE_PAGE && last?.archivedAt ? new Date(last.archivedAt).toISOString() : null
	};
}
