import { redirect } from '@sveltejs/kit';
import { invalidateSession, deleteSessionTokenCookie, sessionCookieName } from '$lib/server/auth';
import { floorEnabled } from '$lib/server/floor/config';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	redirect(302, '/');
};

export const actions: Actions = {
	default: async (event) => {
		// The floor ends the session through the cloud; offline it only clears the cookie and its kept copy.
		if (floorEnabled()) {
			const { floorAuthCtx, floorLogout } = await import('$lib/server/floor/login-relay');
			await floorLogout(await floorAuthCtx(), event.cookies.get(sessionCookieName)).catch(() => {});
			deleteSessionTokenCookie(event);
			redirect(302, '/login');
		}
		if (event.locals.session) {
			await invalidateSession(event.locals.session._id);
		}
		deleteSessionTokenCookie(event);
		redirect(302, '/login');
	}
};

export const config = { maxDuration: 60 };
