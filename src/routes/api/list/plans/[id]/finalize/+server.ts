/**
 * POST /api/list/plans/[id]/finalize → { plan, taskIds }
 * Hub PRD 14 C3: the draft becomes final, its content is frozen, and each step becomes a list item
 * with sourceRef 'plan:<id>'. A person does this: a key caller is refused (403 HUMAN_ONLY).
 */
import { json } from '@sveltejs/kit';
import { requireHuman } from '$lib/server/machine-actor';
import { listActor } from '$lib/server/list/http';
import { planResponse } from '$lib/server/plans/http';
import { finalizePlan } from '$lib/server/plans/service';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals, params }) => {
	const gate = await requireHuman({ request, locals }, 'plan_finalize');
	if (!gate.ok) return gate.response;
	const actor = listActor(locals, 'kanban:write');
	if (actor instanceof Response) return actor;
	return planResponse(async () => json(await finalizePlan(params.id, actor)));
};
