import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db';
import { requireAgentApiKey } from '$lib/server/api-auth';
import { createSubtasks, resolveListActor, toolFailure } from '$lib/server/kanban/list-tools';
import type { RequestHandler } from './$types';

/**
 * Create subtasks under a parent (kanban_create_subtasks). Each one is a list
 * item with `parentTaskId` set; it goes on the parent owner's list, or to
 * holding when the parent has no owner. Tags default to the parent's.
 */
export const POST: RequestHandler = async ({ request, params }) => {
	requireAgentApiKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	try {
		const actor = await resolveListActor(body?.actor);
		return json({ success: true, data: await createSubtasks(params.id, body?.subtasks, actor) }, { status: 201 });
	} catch (e) {
		const fail = toolFailure(e);
		if (fail) return json(fail.body, { status: fail.status });
		throw e;
	}
};
