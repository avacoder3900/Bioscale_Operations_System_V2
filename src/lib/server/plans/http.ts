/** Request plumbing for /api/list/plans/**: PlanError and ListError → JSON. */
import { json } from '@sveltejs/kit';
import { ListError } from '$lib/server/list/logic';
import { PlanError } from './service';

export async function planResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof PlanError) return json({ error: e.message }, { status: e.status });
		if (e instanceof ListError) return json({ error: e.message, code: e.code }, { status: e.status });
		console.error('[plans] request failed', e);
		return json({ error: 'Something went wrong. Try again.' }, { status: 500 });
	}
}
