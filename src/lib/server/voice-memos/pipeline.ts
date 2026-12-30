/**
 * Hub PRD 06: one delivery, start to finish — parse the payload, work out the
 * kind and the people from the title, store the note, run its effect.
 * The webhook and the dev-only simulate endpoint both call this, so a
 * simulated note takes exactly the path a real one does.
 */
import { env } from '$env/dynamic/private';
import { connectDB, User } from '$lib/server/db';
import { allowlistFromEnv, parseVoicenotesPayload, type ParsedVoicenote } from './parse';
import { ambiguousInitials, parseInitialsMap, resolveInitials } from './speakers';
import { ingestVoicenote, SERVICE_USERNAME, type IngestOutcome } from './ingest';
import { runEffects } from './effects';
import type { InitialsResolver } from './grammar';
import { reviewerPeople } from '$lib/server/synthesis/reviewers';

/** Initials → person, over the active users (never the shared service user). */
export async function loadInitialsResolver(): Promise<InitialsResolver> {
	await connectDB();
	const users: any[] = await User.find({ isActive: true }).select('_id username firstName lastName').lean();
	const people = users
		.filter((u) => u.username !== SERVICE_USERNAME)
		.map((u) => ({ _id: String(u._id), username: String(u.username), firstName: u.firstName, lastName: u.lastName }));
	const overrides = parseInitialsMap(env.VOICENOTES_INITIALS);
	const resolve: InitialsResolver = (candidates) => {
		const hit = candidates.length ? resolveInitials(candidates, people, overrides) : null;
		return hit ? { user: { _id: hit.user._id, username: hit.user.username }, initials: hit.initials } : null;
	};
	resolve.ambiguous = (candidates) => ambiguousInitials(candidates, people, overrides);
	return resolve;
}

export async function processVoicenote(opts: {
	body: unknown;
	/** The webhook key's owner. */
	keyOwner: { _id: string; username: string };
	/**
	 * true: wait for the effect and return its result (simulate, dev server).
	 * false: return the promise so the caller can let it finish after the response.
	 */
	awaitEffects?: boolean;
}): Promise<{
	parsed: ParsedVoicenote;
	outcome: IngestOutcome;
	memoId?: string;
	effect?: Awaited<ReturnType<typeof runEffects>>;
	effectPromise?: Promise<unknown>;
}> {
	const parsed = parseVoicenotesPayload(opts.body);
	const resolve = await loadInitialsResolver();
	// PRD 30 D5, R14: a review note counts only from a reviewer (hub_settings.reviewers).
	const reviewerIds = new Set((await reviewerPeople()).map((m) => m._id));
	const result = await ingestVoicenote({
		parsed,
		speaker: opts.keyOwner,
		deliveredBy: opts.keyOwner.username,
		resolve,
		isReviewer: (userId) => reviewerIds.has(userId),
		raw: opts.body,
		allowlist: allowlistFromEnv(env.VOICENOTES_TAGS, env.VOICENOTES_SPOKEN_TRIGGERS)
	});
	if (!result.effectsQueued || !result.memoId) return { parsed, outcome: result.outcome, memoId: result.memoId };
	if (opts.awaitEffects) {
		return { parsed, outcome: result.outcome, memoId: result.memoId, effect: await runEffects(result.memoId) };
	}
	const effectPromise = runEffects(result.memoId).catch((e) => console.error('[voice] effect crashed', (e as Error)?.message));
	return { parsed, outcome: result.outcome, memoId: result.memoId, effectPromise };
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** True only when every host in the MongoDB URI is this machine. The simulate endpoint refuses otherwise. */
export function isLocalDatabase(uri: string | undefined = process.env.MONGODB_URI): boolean {
	const m = /^mongodb:\/\/([^/?]+)/i.exec((uri ?? '').trim()); // mongodb+srv:// is never local
	if (!m) return false;
	const hosts = m[1]
		.slice(m[1].lastIndexOf('@') + 1)
		.split(',')
		.map((h) => h.trim().toLowerCase().replace(/:\d+$/, ''));
	return hosts.length > 0 && hosts.every((h) => LOCAL_HOSTS.has(h));
}
