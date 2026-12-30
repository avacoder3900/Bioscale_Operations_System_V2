/**
 * Hub PRD 30 R19, R22: the session the morning review is talked through in.
 *
 * POST body { password? } → { session, existing, talk }   "Talk It Through"
 *   Starts a `review` session for this draft with the reviewer as the requesting person, or
 *   returns the live one. A person does this: a key caller is refused (403 HUMAN_ONLY). Reviewers
 *   only, and the same checks as Spawn on a list item: `agent:run`, the off switch, the second
 *   sign-in step (403 STEP_UP_REQUIRED / STEP_UP_FAILED, 429 RATE_LIMITED).
 * GET → { talk }   what the screen polls while a session is alive. Reviewers only.
 */
import { json } from '@sveltejs/kit';
import { HubError } from '$lib/server/hub/sessions';
import { spawnGate } from '$lib/server/hub/spawn-gate';
import { requireHuman } from '$lib/server/machine-actor';
import { reviewerActor, synthesisResponse } from '$lib/server/synthesis/http';
import { startReviewSession, talkState } from '$lib/server/synthesis/review-session';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, params }) => {
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	return synthesisResponse(async () => json({ talk: await talkState(params.id, locals.user) }));
};

export const POST: RequestHandler = async (event) => {
	const { request, locals, params } = event;
	const gate = await requireHuman({ request, locals }, 'hub_spawn');
	if (!gate.ok) return gate.response;
	const actor = await reviewerActor(locals);
	if (actor instanceof Response) return actor;
	const body = await request.json().catch(() => null);
	const refused = await spawnGate(event, gate.user, body);
	if (refused) return refused;
	return synthesisResponse(async () => {
		try {
			const out = await startReviewSession(params.id, actor);
			return json({ ...out, talk: await talkState(params.id, locals.user) }, { status: out.existing ? 200 : 201 });
		} catch (e) {
			if (e instanceof HubError) return json({ message: e.message, error: e.message, ...e.body }, { status: e.status });
			throw e;
		}
	});
};
