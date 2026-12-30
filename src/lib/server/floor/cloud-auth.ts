/**
 * The cloud's side of logins on the floor (Read-Only Floor, 2026-12-11). The floor
 * never reads or writes the Session collection: it asks these, through
 * POST /api/agent/floor/session, /login and /logout (floor key only).
 *
 *   session  by the session id (SHA-256 of the cookie token; the token is never sent):
 *            expiry, renewal and inactive users exactly as validateSessionToken
 *   login    the same checks as the login page, rate limited, a session made here
 *   logout   the session deleted
 *
 * The user sent back never carries a password field.
 */
import bcrypt from 'bcryptjs';
import { connectDB, User } from '$lib/server/db';
import { createSession, generateSessionToken, validateSessionId, invalidateSession } from '$lib/server/auth';
import { FloorLoginAttempt as Attempt } from './login-attempts';

export const SESSION_ID_RE = /^[0-9a-f]{64}$/;
/** The largest body these routes read. */
export const MAX_AUTH_BODY = 4_096;

type Doc = Record<string, any>;

/** The user as the floor may see it: everything but password fields. */
export function publicUser(user: Doc | null | undefined): Doc | null {
	if (!user) return null;
	const out: Doc = {};
	for (const [k, v] of Object.entries(user)) if (!/^password/i.test(k)) out[k] = v;
	return JSON.parse(JSON.stringify(out));
}

/** The request's JSON body when it is small; null when it is too big or not a JSON object. */
export async function readSmallJson(request: Request, max = MAX_AUTH_BODY): Promise<Doc | null> {
	const declared = Number(request.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > max) return null;
	let text: string;
	try {
		text = await request.text();
	} catch {
		return null;
	}
	if (text.length > max) return null;
	try {
		const b = JSON.parse(text);
		return b && typeof b === 'object' && !Array.isArray(b) ? (b as Doc) : null;
	} catch {
		return null;
	}
}

// ── session ─────────────────────────────────────────────────────────────────

export interface FloorSessionAnswer {
	session: { id: string; userId: string; expiresAt: string } | null;
	user: Doc | null;
}

export async function sessionForFloor(sessionId: string, validate: (id: string) => Promise<{ session: Doc | null; user: Doc | null }> = validateSessionId): Promise<FloorSessionAnswer> {
	const r = await validate(sessionId);
	if (!r.session || !r.user) return { session: null, user: null };
	return {
		session: { id: String(r.session._id), userId: String(r.session.userId), expiresAt: new Date(r.session.expiresAt).toISOString() },
		user: publicUser(r.user)
	};
}

// ── rate limit ──────────────────────────────────────────────────────────────

/** Fixed windows; every attempt counts. */
export const LOGIN_WINDOW_MS = 15 * 60_000;
export const LOGIN_LIMITS = { perUsername: 10, perClient: 30, perFloor: 200 };
export const TOO_MANY = 'Too Many Login Attempts';

/** Adds one to a window's counter and returns the new count. Replaceable in tests. */
export type Counter = (key: string, expiresAt: Date) => Promise<number>;

const mongoCounter: Counter = async (key, expiresAt) => {
	await connectDB();
	const bump = () => Attempt.findOneAndUpdate({ _id: key }, { $inc: { count: 1 }, $setOnInsert: { expiresAt } }, { upsert: true, returnDocument: 'after', lean: true });
	let doc: any;
	try {
		doc = await bump();
	} catch (e: any) {
		if (e?.code !== 11000) throw e;
		doc = await bump();
	}
	if (Math.random() < 0.02) void Attempt.deleteMany({ expiresAt: { $lt: new Date() } }).catch(() => {});
	return doc?.count ?? 1;
};

/** Seconds to wait when an attempt is over a limit; null when it may go ahead. Fails open (as the BIMS API limiter). */
export async function loginLimited(username: string, client: string, opts: { now?: number; counter?: Counter } = {}): Promise<number | null> {
	const now = opts.now ?? Date.now();
	const counter = opts.counter ?? mongoCounter;
	const start = Math.floor(now / LOGIN_WINDOW_MS) * LOGIN_WINDOW_MS;
	const end = start + LOGIN_WINDOW_MS;
	const expiresAt = new Date(end + LOGIN_WINDOW_MS);
	const subjects: [string, number][] = [
		['floor', LOGIN_LIMITS.perFloor],
		[`user:${username.toLowerCase().slice(0, 100)}`, LOGIN_LIMITS.perUsername],
		...(client ? ([[`client:${client.slice(0, 64)}`, LOGIN_LIMITS.perClient]] as [string, number][]) : [])
	];
	for (const [subject, max] of subjects) {
		let count: number;
		try {
			count = await counter(`${subject}|${start}`, expiresAt);
		} catch (e) {
			console.error(`[floor login] rate limit counter unavailable: ${e instanceof Error ? e.name : 'unknown error'}`);
			continue;
		}
		if (count > max) return Math.max(1, Math.ceil((end - now) / 1000));
	}
	return null;
}

// ── login ───────────────────────────────────────────────────────────────────

export type FloorLoginAnswer = { ok: true; token: string; expiresAt: string; user: Doc | null } | { ok: false; status: number; error: string; retryAfter?: number };

export interface LoginDeps {
	findUser(username: string): Promise<Doc | null>;
	compare(password: string, hash: string): Promise<boolean>;
	createSession(token: string, userId: string): Promise<{ expiresAt: Date }>;
	touchLastLogin(userId: string): void;
	notifyFailed(summary: string, client: string): void;
	limited(username: string, client: string): Promise<number | null>;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const liveLoginDeps: LoginDeps = {
	async findUser(username) {
		await connectDB();
		return (await User.findOne({ username }).lean()) as Doc | null;
	},
	compare: (password, hash) => bcrypt.compare(password, hash),
	createSession: (token, userId) => createSession(token, userId),
	touchLastLogin(userId) {
		User.updateOne({ _id: userId }, { $set: { lastLoginAt: new Date() } }).catch((err: Error) => console.error('Failed to update lastLoginAt:', err.message));
	},
	notifyFailed(summary, client) {
		void import('$lib/server/notifications')
			.then(({ notifyAdminEvent }) => notifyAdminEvent({ event: 'login_failed', summary, detailsHtml: `<p>IP: ${escapeHtml(client || 'unknown')} (floor)</p>` }))
			.catch(() => {});
	},
	limited: (username, client) => loginLimited(username, client)
};

const INVALID = 'Invalid username or password';

/**
 * The login page's checks (src/routes/login/+page.server.ts), for the floor: the
 * same refusals and wording, the same lastLoginAt and failed-login notices, plus
 * a rate limit. The session is made here; the floor only sets the cookie.
 */
export async function loginForFloor(usernameRaw: unknown, passwordRaw: unknown, clientRaw: unknown, deps: LoginDeps = liveLoginDeps): Promise<FloorLoginAnswer> {
	const username = typeof usernameRaw === 'string' ? usernameRaw.trim().slice(0, 200) : '';
	const password = typeof passwordRaw === 'string' ? passwordRaw : '';
	const client = typeof clientRaw === 'string' ? clientRaw.trim().slice(0, 64) : '';
	if (!username || !password) return { ok: false, status: 400, error: 'Username and password are required' };
	const wait = await deps.limited(username, client);
	if (wait !== null) return { ok: false, status: 429, error: TOO_MANY, retryAfter: wait };
	const user = await deps.findUser(username);
	if (!user) {
		deps.notifyFailed(`Failed login attempt for unknown username "${username}"`, client);
		return { ok: false, status: 400, error: INVALID };
	}
	if (!(await deps.compare(password, String(user.passwordHash ?? '')))) {
		deps.notifyFailed(`Failed login attempt for user "${username}"`, client);
		return { ok: false, status: 400, error: INVALID };
	}
	if (!user.isActive) return { ok: false, status: 403, error: 'Account is deactivated. Contact an administrator.' };
	const token = generateSessionToken();
	const session = await deps.createSession(token, String(user._id));
	deps.touchLastLogin(String(user._id));
	return { ok: true, token, expiresAt: new Date(session.expiresAt).toISOString(), user: publicUser(user) };
}

// ── logout ──────────────────────────────────────────────────────────────────

export async function logoutForFloor(sessionId: string, invalidate: (id: string) => Promise<void> = invalidateSession): Promise<void> {
	await invalidate(sessionId);
}
