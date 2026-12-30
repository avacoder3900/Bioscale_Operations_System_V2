/** Request plumbing for /api/list/goals/**: the signed-in actor and GoalError → JSON. */
import { json } from '@sveltejs/kit';
import { isListManager, listActor, listBody } from '$lib/server/list/http';
import { ListError, type Actor } from '$lib/server/list/logic';
import { GoalError } from './logic.js';

export { listBody as goalBody };

/** A reader: signed in with kanban:read (or an admin). Cookie session only. */
export function goalReader(locals: App.Locals): Actor | Response {
	return listActor(locals, 'kanban:read');
}

/**
 * A writer: signed in with kanban:write. The route calls requireHuman first (a key
 * caller gets 403 HUMAN_ONLY, PRD 22 D9). Whether the person may do this particular
 * thing (management, or the goal's owner) is the service's answer.
 */
export function goalWriter(locals: App.Locals): Actor | Response {
	return listActor(locals, 'kanban:write');
}

/** Management only (list:manage or an admin), for reads that are not for everyone. */
export function goalManager(locals: App.Locals): Actor | Response {
	if (!locals.user) return json({ error: 'Sign in first.' }, { status: 401 });
	if (!isListManager(locals.user)) return json({ error: 'Only a manager can do this.', code: 'FORBIDDEN' }, { status: 403 });
	return { _id: String(locals.user._id), username: locals.user.username };
}

export async function goalResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof GoalError) return json({ error: e.message, code: e.code, ...(e.tasks ? { tasks: e.tasks } : {}) }, { status: e.status });
		if (e instanceof ListError) return json({ error: e.message, code: e.code }, { status: e.status });
		console.error('[goals] request failed', e);
		return json({ error: 'Something went wrong. Try again.' }, { status: 500 });
	}
}
