/** Shared request plumbing for /api/list-voice/**: sign-in, actor, and known errors → JSON. */
import { json } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { ListError } from '$lib/server/list/service';
import { MemoError } from '$lib/server/kanban/memo';
import { VoiceError } from './effects';

export function voiceUser(locals: App.Locals, permission: 'kanban:read' | 'kanban:write') {
	if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	requirePermission(locals.user, permission);
	return { _id: String(locals.user._id), username: String(locals.user.username), isAdmin: isAdmin(locals.user) };
}

export async function voiceResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof VoiceError || e instanceof MemoError) return json({ error: e.message }, { status: e.status });
		if (e instanceof ListError) return json({ error: e.message, code: e.code }, { status: e.status });
		throw e;
	}
}

export async function jsonBody(request: Request): Promise<Record<string, any>> {
	try {
		const b = await request.json();
		return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
	} catch {
		return {};
	}
}
