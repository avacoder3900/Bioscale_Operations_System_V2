/** Request plumbing for /api/list/morning/**: the manager check (R17) and SynthesisError → JSON. */
import { json } from '@sveltejs/kit';
import { ListError } from '$lib/server/list/logic';
import { isListManager } from '$lib/server/list/http';
import { SynthesisError, type Actor } from './service';

/** The signed-in manager (list:manage or admin), or the 401/403 to send back. Cookie session only. */
export function managerActor(locals: App.Locals): Actor | Response {
	if (!locals.user) return json({ error: 'Sign in first.' }, { status: 401 });
	if (!isListManager(locals.user)) return json({ error: 'Only a manager can review the morning draft.' }, { status: 403 });
	return { _id: String(locals.user._id), username: locals.user.username };
}

export async function synthesisResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof SynthesisError) return json({ error: e.message, code: e.code }, { status: e.status });
		if (e instanceof ListError) return json({ error: e.message, code: e.code }, { status: e.status });
		console.error('[SYNTHESIS] request failed', e);
		return json({ error: 'Something went wrong. Try again.' }, { status: 500 });
	}
}
