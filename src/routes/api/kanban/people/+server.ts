/**
 * KBV2 — people board writes (branch test/kanban-v2). One JSON endpoint,
 * `op` selects the action; the page re-loads after each call. All logic lives
 * in $lib/server/kanban/people-board.ts.
 */
import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requirePermission } from '$lib/server/permissions';
import {
	addColumn,
	removeColumn,
	reorderColumns,
	createUserWithColumn,
	createPersonTask,
	updatePersonTask,
	setDeliverable,
	reorderPersonTasks,
	moveTaskStatus,
	setPrioritized,
	pushToTier1,
	PeopleBoardError,
	type Actor
} from '$lib/server/kanban/people-board';
import { TransitionError } from '$lib/server/kanban/transition';
import { ReplenishError } from '$lib/server/kanban/replenish';
import type { RequestHandler } from './$types';

const day = (v: unknown): Date | undefined => {
	if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined;
	const d = new Date(`${v.slice(0, 10)}T12:00:00Z`);
	return Number.isNaN(d.getTime()) ? undefined : d;
};
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, 'kanban:write');
	await connectDB();

	const body = await request.json().catch(() => null);
	if (!body || typeof body.op !== 'string') return json({ error: 'Missing op' }, { status: 400 });
	const actor: Actor = { _id: String(locals.user._id), username: locals.user.username, via: 'ui' };

	try {
		switch (body.op) {
			case 'addColumn':
				return json(await addColumn(String(body.userId ?? ''), actor));
			case 'removeColumn':
				return json(await removeColumn(String(body.userId ?? ''), actor));
			case 'reorderColumns':
				return json(await reorderColumns(ids(body.userIds), actor));
			case 'createUser':
				// Account creation is an admin write, exactly as on /admin/users.
				requirePermission(locals.user, 'user:write');
				return json(await createUserWithColumn(body, actor));
			case 'createTask':
				return json(
					await createPersonTask(
						{
							title: body.title,
							assignee: body.assignee,
							project: body.project,
							finalOutput: body.finalOutput,
							deliverables: body.deliverables,
							dueDate: day(body.dueDate)
						},
						actor
					)
				);
			case 'updateTask': {
				if (!body.taskId) return json({ error: 'Missing taskId' }, { status: 400 });
				return json(
					await updatePersonTask(
						String(body.taskId),
						{
							title: typeof body.title === 'string' ? body.title : undefined,
							project: body.project !== undefined ? body.project : undefined,
							finalOutput: body.finalOutput !== undefined ? body.finalOutput : undefined,
							dueDate: body.dueDate === undefined ? undefined : (day(body.dueDate) ?? null),
							assignee: body.assignee !== undefined ? body.assignee : undefined,
							deliverables: Array.isArray(body.deliverables) ? body.deliverables : undefined
						},
						actor
					)
				);
			}
			case 'setDeliverable':
				return json(
					await setDeliverable(
						String(body.taskId ?? ''),
						String(body.deliverableId ?? ''),
						{ status: body.status, note: typeof body.note === 'string' ? body.note : undefined },
						actor
					)
				);
			case 'reorderTasks':
				return json(await reorderPersonTasks(String(body.userId ?? ''), ids(body.taskIds)));
			case 'setStatus': {
				const res = await moveTaskStatus(String(body.taskId ?? ''), String(body.to ?? ''), actor, {
					reason: typeof body.reason === 'string' ? body.reason : undefined,
					waitingOn: typeof body.waitingOn === 'string' ? body.waitingOn : undefined,
					waitingUntil: day(body.waitingUntil)
				});
				return json(res, { status: res.ok ? 200 : 400 });
			}
			// TASK-298: admin-only (kanban:replenish / admin) — enforced in the service.
			case 'setPrioritized':
				if (!body.taskId) return json({ error: 'Missing taskId' }, { status: 400 });
				return json(await setPrioritized(String(body.taskId), body.prioritized === true, actor));
			case 'pushToTier1':
				if (!body.taskId) return json({ error: 'Missing taskId' }, { status: 400 });
				return json(await pushToTier1(String(body.taskId), typeof body.reason === 'string' ? body.reason : '', actor));
			default:
				return json({ error: `Unknown op '${body.op}'` }, { status: 400 });
		}
	} catch (e) {
		if (e instanceof PeopleBoardError) return json({ error: e.message }, { status: e.status });
		if (e instanceof TransitionError) return json({ error: e.message, code: e.code }, { status: 400 });
		if (e instanceof ReplenishError) return json({ error: e.message, code: e.code }, { status: e.code === 'PERMISSION_DENIED' ? 403 : 400 });
		throw e;
	}
};

export const config = { maxDuration: 60 };
