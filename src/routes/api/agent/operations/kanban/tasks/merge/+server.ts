import { json, error } from '@sveltejs/kit';
import { connectDB, KanbanTask, AuditLog } from '$lib/server/db';
import { generateId } from '$lib/server/db/utils.js';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { setItemStatus, ListError } from '$lib/server/list/service';
import { resolveListActor } from '$lib/server/kanban/list-tools';
import { normalizeTags } from '$lib/server/kanban/tags';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();

	const body = await request.json();
	const { targetTaskId, sourceTaskId, reason } = body;

	if (!targetTaskId || !sourceTaskId) {
		throw error(400, 'targetTaskId and sourceTaskId are required');
	}
	if (targetTaskId === sourceTaskId) {
		throw error(400, 'Cannot merge a task into itself');
	}

	const [target, source] = await Promise.all([
		KanbanTask.findById(targetTaskId) as any,
		KanbanTask.findById(sourceTaskId) as any
	]);

	if (!target) throw error(404, 'Target task not found');
	if (!source) throw error(404, 'Source task not found');
	if (source.archived) throw error(400, 'Source task is already archived');

	const now = new Date();
	const actor = await resolveListActor(body.actor);
	const targetLabel = target.trackingNumber || targetTaskId;
	try {
		await setItemStatus(sourceTaskId, 'dropped', actor, { reason: `merged into ${targetLabel}` });
	} catch (e) {
		if (e instanceof ListError) throw error(e.status, e.message);
		throw e;
	}


	// Merge source description/context into target
	const mergedDescription = [
		target.description || '',
		`\n\n---\n**Merged from: ${source.title}** (${source._id})\n${source.description || '(no description)'}`
	].join('').trim();

	// Merge tags — case-insensitive de-dupe onto the canonical vocabulary (P1-3/P2-6.2).
	const mergedTags = await normalizeTags([...(target.tags || []), ...(source.tags || [])]);

	// Update target: absorb source content
	await KanbanTask.findByIdAndUpdate(targetTaskId, {
		$set: {
			description: mergedDescription,
			tags: mergedTags
		},
		$push: {
			activityLog: {
				_id: generateId(),
				action: 'task_merge',
				details: {
					sourceTaskId,
					sourceTitle: source.title,
					reason: reason || 'Duplicate merge'
				},
				createdAt: now,
				createdBy: actor.username
			}
		}
	});

	// Hub PRD 05 §6.3: the merged-away item is dropped through the list service,
	// with the reason naming the survivor. The list service writes the
	// transitions[] entry, the activity entry and its own AuditLog row.
	// Archive source task (archiving is not a status change)
	await KanbanTask.findByIdAndUpdate(sourceTaskId, {
		$set: {
			archived: true,
			archivedAt: now
		},
		$push: {
			activityLog: {
				_id: generateId(),
				action: 'merged_into',
				details: {
					targetTaskId,
					targetTitle: target.title,
					reason: reason || 'Duplicate merge'
				},
				createdAt: now,
				createdBy: actor.username
			}
		}
	});

	// Audit logs for both
	await Promise.all([
		AuditLog.create({
			_id: generateId(),
			tableName: 'kanban_tasks',
			recordId: targetTaskId,
			action: 'UPDATE',
			newData: { mergedFrom: sourceTaskId, reason: reason || 'Duplicate merge' },
			changedFields: ['description', 'tags'],
			changedBy: actor.username,
			changedAt: now
		}),
		AuditLog.create({
			_id: generateId(),
			tableName: 'kanban_tasks',
			recordId: sourceTaskId,
			action: 'UPDATE',
			oldData: { status: source.status, archived: false },
			newData: { listStatus: 'dropped', archived: true, mergedInto: targetTaskId },
			changedFields: ['status', 'archived'],
			changedBy: actor.username,
			changedAt: now
		})
	]);

	return json({
		success: true,
		data: {
			targetTaskId,
			sourceTaskId,
			sourceArchived: true,
			sourceListStatus: 'dropped',
			reason: reason || 'Duplicate merge'
		}
	});
};
