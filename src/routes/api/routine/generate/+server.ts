import { json } from '@sveltejs/kit';
import { todayKey } from '$lib/server/cleaning/recurrence';
import { generate, generateRoutineItems, ROUTINE_KINDS } from '$lib/server/routine/generate';
import { routineActor, readBody } from '$lib/server/routine/http';
import type { RequestHandler } from './$types';

/**
 * POST /api/routine/generate { kind? } — the "Generate today" button (hub PRD 12 R33).
 * With a kind: that kind only. Without: every kind, counts summed, plus `byKind`.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	const actor = routineActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	const body = await readBody(request);
	const kind = body.kind;
	if (kind !== undefined && kind !== null && !ROUTINE_KINDS.includes(kind)) return json({ error: 'Unknown routine kind.' }, { status: 400 });
	const dateKey = todayKey();
	const r = kind ? await generate(kind, dateKey, actor) : await generateRoutineItems(dateKey, actor);
	return json({ ok: r.errors.length === 0, dateKey, ...r });
};
