/** /account (PRD 02 R9, R19–R21): change my password, my passkeys, my sessions. Every signed-in user. */
import { redirect } from '@sveltejs/kit';
import { listOwnSessions } from '$lib/server/account';
import { livePasskeyDeps } from '$lib/server/passkeys/live';
import { viewPasskey, MAX_PASSKEYS } from '$lib/server/passkeys/service';
import { passwordChangeState, MIN_PASSWORD_LENGTH } from '$lib/server/password-policy';
import { passwordFallbackUntil, spawnStepUpMethods } from '$lib/server/step-up';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user || !locals.session) redirect(302, '/login');
	const userId = String(locals.user._id);
	const [passkeys, sessions] = await Promise.all([livePasskeyDeps.list(userId), listOwnSessions(userId, locals.session._id)]);
	return {
		username: locals.user.username,
		passwordState: passwordChangeState(locals.user),
		minPasswordLength: MIN_PASSWORD_LENGTH,
		passkeys: passkeys.map(viewPasskey),
		maxPasskeys: MAX_PASSKEYS,
		passwordAllowedForSpawn: spawnStepUpMethods().includes('password'),
		passwordFallbackUntil: new Date(passwordFallbackUntil()).toISOString(),
		sessions
	};
};
