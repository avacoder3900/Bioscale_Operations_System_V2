/**
 * Work-area permission check for the spawn path (PRD 11 R2, R4).
 *
 *   none / bims / docs   → `agent:run`
 *   firmware             → `agent:run` + `agent:run:firmware`
 *   analysis             → `agent:run` + `agent:run:analysis`
 *
 * The area checked is the one the session will actually get: the optional `workArea`
 * in the spawn body when present (PRD 11 §7), else the item's own `workArea`, else
 * `none`. Admins pass through the usual `admin:full` + `bims` wildcard in
 * `hasPermission`, the same way they pass `agent:run`.
 *
 * Spawn route, after the password check:
 *   const area = await checkSpawnWorkArea(user, params.id, body?.workArea);
 *   if (!area.ok) return json({ error: area.error, code: area.code }, { status: area.status });
 */
import { hasPermission } from '$lib/server/permissions';
import {
	AGENT_RUN_PERMISSION,
	WORK_AREA_LABEL,
	WORK_AREA_PERMISSION,
	WORK_AREAS,
	isWorkArea,
	type WorkArea
} from '$lib/components/hub/work-areas';

export {
	AGENT_RUN_PERMISSION,
	WORK_AREA_LABEL,
	WORK_AREA_PERMISSION,
	WORK_AREA_SUMMARY,
	WORK_AREAS,
	isWorkArea,
	suggestWorkArea,
	type WorkArea
} from '$lib/components/hub/work-areas';

type UserLike = { roles?: { roleId: string; roleName: string; permissions: string[] }[] } | null | undefined;

export type WorkAreaCheck =
	| { ok: true; workArea: WorkArea }
	| { ok: false; status: 400 | 403 | 404; code: 'bad_work_area' | 'no_permission' | 'no_area_permission' | 'not_found'; error: string };

/**
 * The area a session gets: the override when one is sent, else the item's, else `none`.
 * An empty or missing override means "use the item's area". Returns null for a value
 * that is not one of the five areas.
 */
export function effectiveWorkArea(taskArea: unknown, override?: unknown): WorkArea | null {
	if (override !== undefined && override !== null && override !== '') {
		return isWorkArea(override) ? override : null;
	}
	if (taskArea === undefined || taskArea === null || taskArea === '') return 'none';
	return isWorkArea(taskArea) ? taskArea : null;
}

/** Pure check: may this user start a session in this area? */
export function checkWorkAreaAccess(user: UserLike, workArea: unknown): WorkAreaCheck {
	if (!isWorkArea(workArea)) {
		return { ok: false, status: 400, code: 'bad_work_area', error: `Unknown work area. Use one of: ${WORK_AREAS.join(', ')}` };
	}
	if (!hasPermission(user ?? null, AGENT_RUN_PERMISSION)) {
		return { ok: false, status: 403, code: 'no_permission', error: `You do not have permission to start agent sessions (${AGENT_RUN_PERMISSION})` };
	}
	const extra = WORK_AREA_PERMISSION[workArea];
	if (extra && !hasPermission(user ?? null, extra)) {
		return {
			ok: false,
			status: 403,
			code: 'no_area_permission',
			error: `You do not have permission to start ${WORK_AREA_LABEL[workArea]} sessions (${extra}). An admin can grant it.`
		};
	}
	return { ok: true, workArea };
}

/** The areas this user may start a session in (for the picker's `allowed` prop). */
export function allowedWorkAreas(user: UserLike): WorkArea[] {
	return WORK_AREAS.filter((a) => checkWorkAreaAccess(user, a).ok);
}

/**
 * The spawn-route check: looks up the item's area, applies the optional override and
 * checks the permission. Reads one field of one task; writes nothing.
 */
export async function checkSpawnWorkArea(user: UserLike, taskId: string, override?: unknown): Promise<WorkAreaCheck> {
	const { connectDB, KanbanTask } = await import('$lib/server/db');
	await connectDB();
	const task = (await KanbanTask.findById(taskId).select('workArea').lean()) as { workArea?: string } | null;
	if (!task) return { ok: false, status: 404, code: 'not_found', error: 'Item not found' };
	const area = effectiveWorkArea(task.workArea, override);
	if (!area) {
		return { ok: false, status: 400, code: 'bad_work_area', error: `Unknown work area. Use one of: ${WORK_AREAS.join(', ')}` };
	}
	return checkWorkAreaAccess(user, area);
}
