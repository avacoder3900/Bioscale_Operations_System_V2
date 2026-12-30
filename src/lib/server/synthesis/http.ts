/** Request plumbing for /api/list/morning/**: the reviewer check (hub PRD 30 R14) and SynthesisError → JSON. */
import { json } from '@sveltejs/kit';
import { ListError } from '$lib/server/list/logic';
import { isReviewer } from './reviewers';
import { SynthesisError, type Actor } from './service';

/**
 * The signed-in reviewer (hub_settings.reviewers), or the 401/403 to send back.
 * Cookie session only. Being an admin or a list manager is not enough.
 */
export async function reviewerActor(locals: App.Locals): Promise<Actor | Response> {
	if (!locals.user) return json({ error: 'Sign in first.' }, { status: 401 });
	if (!(await isReviewer(locals.user))) return json({ error: 'Only a reviewer can see the morning review.', code: 'NOT_REVIEWER' }, { status: 403 });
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
