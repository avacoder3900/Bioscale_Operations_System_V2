import type { RequestEvent } from '@sveltejs/kit';
import { sha256 } from '@oslojs/crypto/sha2';
import { encodeBase64url, encodeHexLowerCase } from '@oslojs/encoding';
import { connectDB, Session, User } from '$lib/server/db';

const DAY_IN_MS = 1000 * 60 * 60 * 24;

export const sessionCookieName = 'auth-session';

export function generateSessionToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(18));
	return encodeBase64url(bytes);
}

export async function createSession(token: string, userId: string) {
	await connectDB();
	const sessionId = encodeHexLowerCase(sha256(new TextEncoder().encode(token)));
	const session = await Session.create({
		_id: sessionId,
		userId,
		expiresAt: new Date(Date.now() + DAY_IN_MS * 30)
	});
	return session;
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
				pipeline: [{ $project: { passwordHash: 0 } }],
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

	// Renew if within 15 days of expiry
	const renewSession = Date.now() >= new Date(session.expiresAt).getTime() - DAY_IN_MS * 15;
	if (renewSession) {
		const newExpiry = new Date(Date.now() + DAY_IN_MS * 30);
		await Session.updateOne({ _id: session._id }, { $set: { expiresAt: newExpiry } });
		session.expiresAt = newExpiry;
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
