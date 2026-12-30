/**
 * Login and logout on the floor (Read-Only Floor, 2026-12-11): the login page's
 * action relays to the cloud's POST /api/agent/floor/login and /logout over HTTPS
 * with the floor key. The cloud checks the password and makes or deletes the
 * session; the floor only sets or clears the cookie and its kept copy. The
 * password is never logged or stored on the floor.
 *
 * Offline (Option B): login is refused with a short message; logout clears the
 * cookie and the kept copy (the cloud's session then ends at its own expiry).
 */
import { secureCloudUrl } from './relay';
import { dropKept, keepSession, sessionIdOf } from './sessions';
import type { CloudClient } from './cloud';
import type { FloorDb } from './db';
import { floorRuntimeRef } from './runtime-ref';

export const LOGIN_OFFLINE = 'Login Needs The Internet';
export const LOGIN_UNAVAILABLE = 'Login Not Available';

export type FloorLoginResult = { ok: true; token: string; expiresAt: Date } | { ok: false; status: number; error: string };

export interface FloorAuthCtx {
	cloud: CloudClient;
	cloudUrl: string;
	db: FloorDb | null;
}

/** The running floor's cloud client and local database; null when the floor is off. */
export async function floorAuthCtx(): Promise<FloorAuthCtx | null> {
	const rt = await floorRuntimeRef();
	return rt ? { cloud: rt.cloud, cloudUrl: rt.cfg.cloudUrl, db: rt.local() } : null;
}

export async function floorLogin(ctx: FloorAuthCtx | null, username: string, password: string, clientIp: string): Promise<FloorLoginResult> {
	if (!ctx || !secureCloudUrl(ctx.cloudUrl)) return { ok: false, status: 503, error: LOGIN_UNAVAILABLE };
	const ans = await ctx.cloud.floorPost('login', { username, password, clientIp });
	if (ans.status === 200) {
		const b = (ans.body ?? {}) as { token?: unknown; expiresAt?: unknown; user?: Record<string, unknown> | null };
		const expiresAt = new Date(String(b.expiresAt));
		if (typeof b.token !== 'string' || !b.token || !Number.isFinite(expiresAt.getTime())) return { ok: false, status: 503, error: LOGIN_UNAVAILABLE };
		if (b.user && b.user.isActive !== false) await keepSession(ctx.db, sessionIdOf(b.token), expiresAt, b.user);
		return { ok: true, token: b.token, expiresAt };
	}
	if (ans.status === null || ans.status >= 500) return { ok: false, status: 503, error: LOGIN_OFFLINE };
	// The floor key refused: the floor is set up wrong, not the person's password.
	if (ans.status === 401) {
		console.warn('[floor login] the cloud refused the floor key');
		return { ok: false, status: 503, error: LOGIN_UNAVAILABLE };
	}
	return { ok: false, status: ans.status, error: (ans.error ?? 'Login Refused').slice(0, 200) };
}

/** Ends the session in the cloud when it answers, and always drops the kept copy. */
export async function floorLogout(ctx: FloorAuthCtx | null, token: string | undefined): Promise<void> {
	if (!ctx || !token) return;
	const id = sessionIdOf(token);
	await dropKept(ctx.db, id);
	if (!secureCloudUrl(ctx.cloudUrl)) return;
	const ans = await ctx.cloud.floorPost('logout', { sessionId: id });
	if (ans.status !== 200) console.warn(`[floor logout] cloud session not ended: ${ans.status ?? 'No Answer'}`);
}
