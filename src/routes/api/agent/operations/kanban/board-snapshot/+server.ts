import { json, error } from '@sveltejs/kit';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { deriveChains } from '$lib/server/kanban/chains';
import { byPriority } from '$lib/server/kanban/people-board';
import { connectDB, KanbanTask } from '$lib/server/db';
import { ALL_STATUSES, LINK_INVERSE, isKanbanStatus, type KanbanLinkType } from '$lib/shared/kanban-status';
import type { RequestHandler } from './$types';

// KB2-16: one board, every status is a column.
const COLUMNS = ALL_STATUSES;

/**
 * Board snapshot for agents. Query params (MCP-IMPROVEMENTS P2-6.4, all optional,
 * back-compat defaults):
 *   statuses=captured,ready   only these columns' tasks (columns list stays complete)
 *   includeActivity=false     drop recentActivity (big token saving)
 *   tag=Filling Line          only tasks carrying this tag (exact, case-insensitive)
 * Every task carries `links` (declared + derived, P1-4) plus `blockedBy` /
 * `blocks` convenience lists resolved to titles, and `parentTaskId`.
 */
export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();

	const statusesParam = url.searchParams.get('statuses');
	const statusFilter = statusesParam
		? statusesParam.split(',').map((s) => s.trim()).filter(Boolean)
		: null;
	if (statusFilter) {
		const bad = statusFilter.filter((s) => !isKanbanStatus(s));
		if (bad.length) throw error(400, `Unknown status(es): ${bad.join(', ')}`);
	}
	const includeActivity = url.searchParams.get('includeActivity') !== 'false';
	const tagParam = url.searchParams.get('tag')?.trim().toLowerCase() || null;

	// Always load the full active set for link resolution (titles of the far
	// side must resolve even when that task is filtered out of the response).
	const all = (await KanbanTask.find({ archived: { $ne: true } })
		.select('_id trackingNumber title status rank sizeClass assignee dueDate tags parentTaskId links dor itemType classOfService activityLog statusChangedAt prioritized prioritizedBy prioritizedAt')
		.sort({ rank: 1 })
		.lean()) as any[];
	const byId = new Map<string, any>(all.map((t) => [t._id, t]));

	// KB2-39: chain membership (milestone DAGs, derived from links) per task.
	const { byTask: chainByTask } = await deriveChains();

	// Derived inverse edges: for every stored link A→B(type), B sees A with the
	// inverse type. Built once over the whole board.
	const derived = new Map<string, Array<{ taskId: string; type: KanbanLinkType; note?: string; linkId: string }>>();
	for (const t of all) {
		for (const l of t.links ?? []) {
			const inv = LINK_INVERSE[l.type as KanbanLinkType] ?? 'relates_to';
			if (!derived.has(l.taskId)) derived.set(l.taskId, []);
			derived.get(l.taskId)!.push({ taskId: t._id, type: inv, note: l.note, linkId: l._id });
		}
	}
	const ref = (id: string) => {
		const o = byId.get(id);
		return { taskId: id, trackingNumber: o?.trackingNumber ?? null, title: o?.title ?? '(deleted or archived)', status: o?.status ?? null };
	};

	const tasksByStatus: Record<string, any[]> = {};
	const statusCounts: Record<string, number> = {};
	for (const col of COLUMNS) {
		tasksByStatus[col] = [];
		statusCounts[col] = 0;
	}

	for (const t of all) {
		const status = t.status || 'captured';
		statusCounts[status] = (statusCounts[status] || 0) + 1;
		if (statusFilter && !statusFilter.includes(status)) continue;
		if (tagParam && !(t.tags ?? []).some((x: string) => x.toLowerCase() === tagParam)) continue;

		const own = (t.links ?? []).map((l: any) => ({ linkId: l._id, type: l.type, note: l.note ?? null, direction: 'declared', ...ref(l.taskId) }));
		const inbound = (derived.get(t._id) ?? []).map((l) => ({ linkId: l.linkId, type: l.type, note: l.note ?? null, direction: 'derived', ...ref(l.taskId) }));
		const linksAll = [...own, ...inbound];
		const blockedBy = linksAll.filter((l) => l.type === 'blocked_by').map((l) => ({ ...ref(l.taskId), open: l.status !== 'done' }));
		const blocks = linksAll.filter((l) => l.type === 'blocks').map((l) => ref(l.taskId));

		if (!tasksByStatus[status]) tasksByStatus[status] = [];
		tasksByStatus[status].push({
			id: t._id,
			trackingNumber: t.trackingNumber ?? null,
			title: t.title,
			status: t.status,
			rank: t.rank ?? 0,
			itemType: t.itemType ?? 'deliverable',
			classOfService: t.classOfService ?? 'standard',
			sizeClass: t.sizeClass ?? null,
			assignee: t.assignee,
			// TASK-298: an admin's "work on this first" flag for the assignee.
			prioritized: t.prioritized === true,
			prioritizedBy: t.prioritized ? (t.prioritizedBy ?? null) : null,
			prioritizedAt: t.prioritized ? (t.prioritizedAt ?? null) : null,
			dueDate: t.dueDate,
			tags: t.tags,
			parentTaskId: t.parentTaskId ?? null,
			dorSet: Boolean(t.dor?.deliverable),
			links: linksAll,
			blockedBy,
			blocks,
			// KB2-39: primary chain (milestone DAG) + slot; null = unwired.
			chain: chainByTask[t._id]
				? {
						id: chainByTask[t._id].chainId,
						name: chainByTask[t._id].chainName,
						kind: chainByTask[t._id].kind,
						dueDate: chainByTask[t._id].dueDate,
						position: chainByTask[t._id].position,
						total: chainByTask[t._id].total,
						nextUp: chainByTask[t._id].nextUp,
						behind: chainByTask[t._id].behind,
						also: chainByTask[t._id].also
					}
				: null,
			...(includeActivity
				? {
						recentActivity: (t.activityLog || []).slice(-5).map((a: any) => ({
							action: a.action,
							details: a.details,
							createdAt: a.createdAt,
							createdBy: a.createdBy
						}))
					}
				: {})
		});
	}

	// TASK-298: within a column, each person's prioritized tasks come before
	// their other tasks (newest flag first). Only that person's own slots are
	// refilled, so the rank order between people is untouched.
	for (const col of COLUMNS) {
		const list = tasksByStatus[col];
		if (!list?.some((t) => t.prioritized)) continue;
		const slots = new Map<string, number[]>();
		list.forEach((t, i) => {
			const uid = t.assignee?._id ? String(t.assignee._id) : null;
			if (!uid) return;
			if (!slots.has(uid)) slots.set(uid, []);
			slots.get(uid)!.push(i);
		});
		for (const idx of slots.values()) {
			const ordered = idx.map((i) => list[i]).sort(byPriority);
			idx.forEach((i, k) => (list[i] = ordered[k]));
		}
	}

	return json({
		success: true,
		data: {
			columns: COLUMNS.map((status) => ({ status, tasks: tasksByStatus[status] || [] })),
			summary: {
				total: all.length,
				byStatus: statusCounts,
				filters: { statuses: statusFilter, tag: tagParam, includeActivity }
			}
		}
	});
};
