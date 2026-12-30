import type { RequestEvent } from '@sveltejs/kit';
import { sha256 } from '@oslojs/crypto/sha2';
import { encodeBase64url, encodeHexLowerCase } from '@oslojs/encoding';
import { connectDB, Session, User } from '$lib/server/db';

const DAY_IN_MS = 1000 * 60 * 60 * 24;
/** PRD 02 R11 (D8): a session ends 90 days after it was created, however often it was renewed. */
export const SESSION_MAX_AGE_MS = DAY_IN_MS * 90;
/** `lastUsedAt` is written at most this often, so an active session costs one small write per 5 minutes. */
const LAST_USED_WRITE_MS = 5 * 60 * 1000;

/** True when a session is past its hard maximum age. A session with no `createdAt` predates the field. */
export function sessionPastMaxAge(createdAt: Date | string | null | undefined, now = Date.now()): boolean {
	if (!createdAt) return false;
	return now - new Date(createdAt).getTime() > SESSION_MAX_AGE_MS;
}

export const sessionCookieName = 'auth-session';

export function generateSessionToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(18));
	return encodeBase64url(bytes);
}

export async function createSession(token: string, userId: string, client: { ip?: string | null; userAgent?: string | null } = {}) {
	await connectDB();
	const sessionId = encodeHexLowerCase(sha256(new TextEncoder().encode(token)));
	const now = new Date();
	const session = await Session.create({
		_id: sessionId,
		userId,
		expiresAt: new Date(now.getTime() + DAY_IN_MS * 30),
		createdAt: now,
		lastUsedAt: now,
		ip: client.ip ? String(client.ip).slice(0, 64) : undefined,
		userAgent: client.userAgent ? String(client.userAgent).slice(0, 300) : undefined
	});
	return session;
}

/**
 * End every session of a user (PRD 02 R10/R12), optionally keeping one (the
 * browser that just changed its own password). Returns how many ended.
 */
export async function endUserSessions(userId: string, exceptSessionId?: string | null): Promise<number> {
	await connectDB();
	const filter: Record<string, unknown> = { userId };
	if (exceptSessionId) filter._id = { $ne: exceptSessionId };
	const r = await Session.deleteMany(filter);
	return r.deletedCount ?? 0;
}

/** The session id for a cookie token: its SHA-256, hex. The token itself is never stored. */
export function sessionIdOfToken(token: string): string {
	return encodeHexLowerCase(sha256(new TextEncoder().encode(token)));
}

export async function validateSessionToken(token: string) {
	return validateSessionId(sessionIdOfToken(token));
}

/**
 * validateSessionToken by the session id (the token's hash): expiry, renewal and
 * inactive users exactly as for a cookie. The floor's session route uses it.
 */
export async function validateSessionId(sessionId: string) {
	await connectDB();
	// Session and its (fresh, never cached) user in one round trip (PERF-01 BM-06).
	const [row] = await Session.aggregate([
		{ $match: { _id: sessionId } },
		{
			$lookup: {
				from: User.collection.collectionName,
				localField: 'userId',
				foreignField: '_id',
				// Passkey material stays out of locals (the layout sends locals.user to the browser).
				pipeline: [{ $project: { passwordHash: 0, passkeys: 0 } }],
				as: 'user'
			}
		},
		{ $set: { user: { $first: '$user' } } }
	]);

	if (!row) {
		return { session: null, user: null };
	}
	const { user, ...session } = row;

	const sessionExpired = Date.now() >= new Date(session.expiresAt).getTime();
	if (sessionExpired) {
		await Session.deleteOne({ _id: session._id });
		return { session: null, user: null };
	}

	// R11: the hard maximum age, regardless of renewal.
	if (sessionPastMaxAge(session.createdAt)) {
		await Session.deleteOne({ _id: session._id });
		return { session: null, user: null };
	}

	const now = Date.now();
	const set: Record<string, Date> = {};
	// A session from before the field existed starts its 90 days now.
	if (!session.createdAt) set.createdAt = new Date(now);
	// Renew if within 15 days of expiry
	if (now >= new Date(session.expiresAt).getTime() - DAY_IN_MS * 15) set.expiresAt = new Date(now + DAY_IN_MS * 30);
	if (!session.lastUsedAt || now - new Date(session.lastUsedAt).getTime() > LAST_USED_WRITE_MS) set.lastUsedAt = new Date(now);
	if (Object.keys(set).length) {
		await Session.updateOne({ _id: session._id }, { $set: set });
		Object.assign(session, set);
	}

	if (!user || !user.isActive) {
		await Session.deleteOne({ _id: session._id });
		return { session: null, user: null };
	}

	return { session, user };
}

export type SessionValidationResult = Awaited<ReturnType<typeof validateSessionId>>;

export async function invalidateSession(sessionId: string) {
	await connectDB();
	await Session.deleteOne({ _id: sessionId });
}

export function setSessionTokenCookie(event: RequestEvent, token: string, expiresAt: Date) {
	event.cookies.set(sessionCookieName, token, {
		httpOnly: true,
		secure: !import.meta.env.DEV,
		sameSite: 'lax',
		expires: expiresAt,
		path: '/'
	});
}

export function deleteSessionTokenCookie(event: RequestEvent) {
	event.cookies.delete(sessionCookieName, {
		httpOnly: true,
		secure: !import.meta.env.DEV,
		sameSite: 'lax',
		path: '/'
	});
}
