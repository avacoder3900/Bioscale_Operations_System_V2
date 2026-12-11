import { fail, redirect } from '@sveltejs/kit';
import { connectDB, User } from '$lib/server/db';
import bcrypt from 'bcryptjs';
import { generateSessionToken, createSession, setSessionTokenCookie } from '$lib/server/auth';
import { floorEnabled } from '$lib/server/floor/config';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (locals.user) {
		redirect(302, '/');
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
			redirect(302, '/');
		}

		try {
			await connectDB();
			const userRecord = await User.findOne({ username }).lean();

			if (!userRecord) {
				const { notifyAdminEvent } = await import('$lib/server/notifications');
				notifyAdminEvent({
					event: 'login_failed',
					summary: `Failed login attempt for unknown username "${username}"`,
					detailsHtml: `<p>IP: ${event.getClientAddress?.() ?? 'unknown'}</p>`
				}).catch(() => {});
				return fail(400, { error: 'Invalid username or password' });
			}

			const validPassword = await bcrypt.compare(password, userRecord.passwordHash);

			if (!validPassword) {
				const { notifyAdminEvent } = await import('$lib/server/notifications');
				notifyAdminEvent({
					event: 'login_failed',
					summary: `Failed login attempt for user "${username}"`,
					detailsHtml: `<p>IP: ${event.getClientAddress?.() ?? 'unknown'}</p>`
				}).catch(() => {});
				return fail(400, { error: 'Invalid username or password' });
			}

			if (!userRecord.isActive) {
				return fail(403, { error: 'Account is deactivated. Contact an administrator.' });
			}

			const token = generateSessionToken();
			const session = await createSession(token, userRecord._id);
			setSessionTokenCookie(event, token, session.expiresAt);

			// Update last login timestamp (non-blocking)
			User.updateOne({ _id: userRecord._id }, { $set: { lastLoginAt: new Date() } }).catch(
				(err: Error) => console.error('Failed to update lastLoginAt:', err)
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error('Login error:', message, err);
			return fail(500, { error: `Server error: ${message}` });
		}

		redirect(302, '/');
	}
};

export const config = { maxDuration: 60 };
