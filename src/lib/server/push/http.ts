/** Request plumbing for /api/app/push/*: cookie session only, small JSON bodies, PushError → JSON. */
import { json } from '@sveltejs/kit';
import { PushError } from './subscriptions.js';

const MAX_BODY = 8 * 1024;

/** The signed-in person, or the 401 to send back. API keys are not accepted on these routes. */
export function pushActor(locals: App.Locals): { _id: string; username: string } | Response {
	if (!locals.user) return json({ error: 'Sign in first.' }, { status: 401 });
	return { _id: String(locals.user._id), username: String(locals.user.username) };
}

export async function pushBody(request: Request): Promise<Record<string, any> | Response> {
	const text = await request.text().catch(() => '');
	if (new TextEncoder().encode(text).length > MAX_BODY) return json({ error: 'That request is too large.' }, { status: 413 });
	try {
		const body = JSON.parse(text);
		if (body && typeof body === 'object' && !Array.isArray(body)) return body;
	} catch {
		// fall through
	}
	return json({ error: 'Send a JSON object.' }, { status: 400 });
}

export async function pushResponse(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof PushError) return json({ error: e.message }, { status: e.status });
		console.error('[push] request failed:', e instanceof Error ? e.name : 'error');
		return json({ error: 'Something went wrong. Try again.' }, { status: 500 });
	}
}
