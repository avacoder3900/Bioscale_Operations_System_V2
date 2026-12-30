/** Shared request plumbing for the list API routes: sign-in, permission, body size, and ListError → JSON. */
import { json } from '@sveltejs/kit';
import { hasPermission, isAdmin } from '$lib/server/permissions';
import { ListError, type Actor } from './logic.js';

const MAX_BODY = 32 * 1024;

/** The signed-in actor, or the 401/403 response to send back. Cookie session only: key callers are not accepted here. */
export function listActor(locals: App.Locals, permission: 'kanban:read' | 'kanban:write'): Actor | Response {
	if (!locals.user) return json({ error: 'Sign in first.' }, { status: 401 });
	if (!hasPermission(locals.user, permission) && !isAdmin(locals.user)) {
		return json({ error: 'You do not have access to the list.' }, { status: 403 });
	}
	return { _id: String(locals.user._id), username: locals.user.username };
}

/** Parsed JSON object body, or the 400/413 response. */
export async function listBody(request: Request): Promise<Record<string, any> | Response> {
	const text = await request.text().catch(() => '');
	if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY || new TextEncoder().encode(text).length > MAX_BODY) return json({ error: 'That request is too large.' }, { status: 413 });
	try {
		const body = JSON.parse(text);
		if (body && typeof body === 'object' && !Array.isArray(body)) return body;
	} catch {
		// fall through
	}
	return json({ error: 'Send a JSON object.' }, { status: 400 });
}

export async function listResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof ListError) return json({ error: e.message, code: e.code }, { status: e.status });
		console.error('[list] request failed', e);
		return json({ error: 'Something went wrong. Try again.' }, { status: 500 });
	}
}

/** PRD 13 R22: a manager holds list:manage or is an admin. */
export function isListManager(user: App.Locals['user']): boolean {
	return !!user && (hasPermission(user, 'list:manage') || isAdmin(user));
}

export const PIN_FORBIDDEN = 'Only a manager can pin items.';
