/** Request plumbing for the routine API routes. */
import { json } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { RosterError } from './roster.js';
import { PmInputError } from './pm-logic.js';

export function routineActor(locals: App.Locals, permission: string): { _id: string; username: string } | Response {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, permission);
	return { _id: String(locals.user._id), username: locals.user.username };
}

export async function routineResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof RosterError) return json({ error: e.message }, { status: e.status });
		if (e instanceof PmInputError) return json({ error: e.message }, { status: 400 });
		throw e;
	}
}

export async function readBody(request: Request): Promise<Record<string, any>> {
	try {
		const b = await request.json();
		return b && typeof b === 'object' ? b : {};
	} catch {
		return {};
	}
}
