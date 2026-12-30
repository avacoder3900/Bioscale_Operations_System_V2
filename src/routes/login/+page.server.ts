import { fail, redirect } from '@sveltejs/kit';
import { User } from '$lib/server/db';
import { attemptSignIn, liveSignInDeps } from '$lib/server/sign-in';
import { requestClient } from '$lib/server/auth-events';
import { generateSessionToken, createSession, setSessionTokenCookie } from '$lib/server/auth';
import { floorEnabled } from '$lib/server/floor/config';
import type { Actions, PageServerLoad } from './$types';

/**
 * Where a sign-in lands. Hub PRD 15 R5: the phone app sends `?next=/app`; that exact
 * value is the only one honoured, so `next` can never send anyone off this site.
 */
function landing(url: URL): '/' | '/app' {
	return url.searchParams.get('next') === '/app' ? '/app' : '/';
}

export const load: PageServerLoad = async ({ locals, url }) => {
	if (locals.user) {
		redirect(302, landing(url));
	}
	return {};
};

export const actions: Actions = {
	default: async (event) => {
		const formData = await event.request.formData();
		const username = formData.get('username')?.toString().trim();
		const password = formData.get('password')?.toString();

		if (!username || !password) {
			return fail(400, { error: 'Username and password are required' });
		}

		// The floor (lab iMac) never reads or writes users and sessions in Atlas: the cloud checks the login.
		if (floorEnabled()) {
			const { floorAuthCtx, floorLogin } = await import('$lib/server/floor/login-relay');
			const r = await floorLogin(await floorAuthCtx(), username, password, event.getClientAddress?.() ?? '');
			if (!r.ok) return fail(r.status, { error: r.error });
			setSessionTokenCookie(event, r.token, r.expiresAt);
			redirect(302, landing(event.url));
		}

		try {
			const { ip, userAgent } = requestClient(event);
			const r = await attemptSignIn({ username, password, ip, userAgent }, await liveSignInDeps());
			if (!r.ok) {
				if (r.retryAfterSec) event.setHeaders({ 'retry-after': String(r.retryAfterSec) });
				return fail(r.status, { error: r.error, code: r.code });
			}
			const userRecord = r.user;

			const token = generateSessionToken();
			const session = await createSession(token, userRecord._id, { ip, userAgent });
			setSessionTokenCookie(event, token, session.expiresAt);

			// Update last login timestamp (non-blocking)
			User.updateOne({ _id: userRecord._id }, { $set: { lastLoginAt: new Date() } }).catch(
				(err: Error) => console.error('Failed to update lastLoginAt:', err)
			);
		} catch (err) {
			// The reason stays in the server log; the page says nothing about the server's insides.
			console.error('Login error:', err instanceof Error ? err.message : String(err));
			return fail(500, { error: 'Server error. Try again shortly.' });
		}

		redirect(302, landing(event.url));
	}
};

export const config = { maxDuration: 60 };
