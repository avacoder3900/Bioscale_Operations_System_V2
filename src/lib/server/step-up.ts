/**
 * Step-up, the "second sign-in" (PRD 02 R13–R17). A successful second step is
 * written on the session that did it (`session.stepUp = { method, at }`); it is never
 * copied to another session and never extends the session's life (R17).
 *
 *   password  proves the person knows the password NOW. Callers that accept it ask
 *             for it on every call (spawn) or within a few minutes (adding a passkey).
 *   passkey   WebAuthn with user verification (src/lib/server/passkeys); remembered
 *             for 12 hours on that session.
 */
import { json } from '@sveltejs/kit';
import bcrypt from 'bcryptjs';
import { checkAttemptLimit, clearUsernameAttempts, recordFailedAttempt, tooManyMessage, type AttemptStore } from './auth-attempts';
import type { AuthEventInput } from './auth-events';

export type StepUpMethod = 'password' | 'passkey';
export const STEP_UP_PASSKEY_WINDOW_MS = 12 * 60 * 60 * 1000;
/** How recent a password step-up must be to add or remove a passkey (R19). */
export const STEP_UP_PASSWORD_RECENT_MS = 5 * 60 * 1000;

/** D4: password re-entry stays allowed for spawning for 30 days after passkeys ship. */
export const PASSKEYS_SHIPPED_AT = Date.parse('2026-12-29T00:00:00Z');
export const PASSWORD_FALLBACK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * When the password fallback for spawning ends. STEP_UP_PASSWORD_FALLBACK_UNTIL (an
 * ISO date) overrides the default of 30 days after the ship date; rolling back
 * "passkey only" (PRD §10 step 5) is setting it to a later date.
 */
export function passwordFallbackUntil(env: Record<string, string | undefined> = process.env): number {
	const raw = env.STEP_UP_PASSWORD_FALLBACK_UNTIL;
	const t = raw ? Date.parse(raw) : NaN;
	return Number.isFinite(t) ? t : PASSKEYS_SHIPPED_AT + PASSWORD_FALLBACK_MS;
}

/** R15: the methods the spawn route accepts right now. */
export function spawnStepUpMethods(now = Date.now(), env: Record<string, string | undefined> = process.env): StepUpMethod[] {
	return now < passwordFallbackUntil(env) ? ['passkey', 'password'] : ['passkey'];
}

export class StepUpError extends Error {
	constructor(
		public status: 400 | 401 | 403 | 429 | 503,
		public code: 'STEP_UP_REQUIRED' | 'STEP_UP_FAILED' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'UNAUTHORIZED',
		message: string,
		public extra: Record<string, unknown> = {}
	) {
		super(message);
	}
}

/** The JSON answer for a StepUpError: `{ error, code, ... }` with its status. */
export function stepUpErrorResponse(e: StepUpError): Response {
	const headers: Record<string, string> = {};
	if (typeof e.extra.retryAfterSec === 'number') headers['retry-after'] = String(e.extra.retryAfterSec);
	const { retryAfterSec: _omit, ...extra } = e.extra;
	return json({ error: e.message, code: e.code, ...extra }, { status: e.status, headers });
}

type StepUp = { method?: string | null; at?: Date | string | null } | null | undefined;
type LocalsLike = { user: { _id: string; username: string } | null; session: { _id: string; stepUp?: StepUp } | null };

/** Is this step-up recent enough and of an allowed method? */
export function stepUpValid(stepUp: StepUp, opts: { maxAgeMs: number; allow: StepUpMethod[] }, now = Date.now()): boolean {
	if (!stepUp?.method || !stepUp.at) return false;
	if (!opts.allow.includes(stepUp.method as StepUpMethod)) return false;
	const at = new Date(stepUp.at).getTime();
	if (!Number.isFinite(at)) return false;
	const age = now - at;
	return age >= 0 && age <= opts.maxAgeMs;
}

/** When the session's passkey step-up stops counting, or null when it has none that counts. */
export function passkeyStepUpValidUntil(stepUp: StepUp, now = Date.now()): Date | null {
	if (!stepUpValid(stepUp, { maxAgeMs: STEP_UP_PASSKEY_WINDOW_MS, allow: ['passkey'] }, now)) return null;
	return new Date(new Date(stepUp!.at!).getTime() + STEP_UP_PASSKEY_WINDOW_MS);
}

/**
 * R13: throws 403 STEP_UP_REQUIRED (with the methods that would do) unless this
 * session's last second step is recent enough and of an allowed method.
 */
export function requireStepUp(locals: LocalsLike, opts: { maxAgeMs: number; allow: StepUpMethod[]; now?: number }): void {
	if (!locals.user || !locals.session) throw new StepUpError(401, 'UNAUTHORIZED', 'Unauthorized');
	if (stepUpValid(locals.session.stepUp, opts, opts.now ?? Date.now())) return;
	throw new StepUpError(403, 'STEP_UP_REQUIRED', 'Confirm it is you to continue', { methods: opts.allow });
}

export interface PasswordStepUpDeps {
	/** The user's password hash, or null when the user is gone or inactive. */
	passwordHash(userId: string): Promise<string | null>;
	compare(password: string, hash: string): Promise<boolean>;
	saveStepUp(sessionId: string, stepUp: { method: StepUpMethod; at: Date }): Promise<void>;
	audit(e: AuthEventInput): void;
	store?: AttemptStore;
	now?: () => number;
}

/**
 * R13: check the re-entered password. Counted like sign-in failures, under the
 * username's own step-up counter (5 wrong in 15 minutes → 429). On success the
 * session records `{ method: 'password', at: now }`.
 */
export async function verifyPasswordStepUp(
	locals: LocalsLike,
	password: unknown,
	client: { ip?: string | null; userAgent?: string | null } = {},
	deps?: PasswordStepUpDeps
): Promise<{ method: 'password'; at: Date }> {
	if (!locals.user || !locals.session) throw new StepUpError(401, 'UNAUTHORIZED', 'Unauthorized');
	const d = deps ?? (await livePasswordStepUpDeps());
	const now = d.now?.() ?? Date.now();
	const user = locals.user;
	const subject = { username: user.username, scope: 'stepup' as const };
	const base = { recordId: String(user._id), changedBy: user.username, sessionId: locals.session._id, ip: client.ip, userAgent: client.userAgent };

	let limit;
	try {
		limit = await checkAttemptLimit(subject, { now, store: d.store });
	} catch {
		throw new StepUpError(503, 'UNAVAILABLE', 'The password check is unavailable right now. Try again shortly.');
	}
	if (limit.limited) {
		d.audit({ ...base, action: 'STEP_UP_FAILURE', data: { method: 'password', reason: 'rate_limited' } });
		throw new StepUpError(429, 'RATE_LIMITED', tooManyMessage(limit.minutes), { retryAfterSec: limit.retryAfterSec });
	}

	const hash = typeof password === 'string' && password ? await d.passwordHash(String(user._id)) : null;
	const valid = Boolean(hash) && (await d.compare(password as string, hash as string));
	if (!valid) {
		// A missing password is a wrong one: it counts, so an empty field cannot be used to probe for free.
		try {
			await recordFailedAttempt(subject, { now, store: d.store });
		} catch {
			throw new StepUpError(503, 'UNAVAILABLE', 'The password check is unavailable right now. Try again shortly.');
		}
		d.audit({ ...base, action: 'STEP_UP_FAILURE', data: { method: 'password' } });
		throw new StepUpError(403, 'STEP_UP_FAILED', typeof password === 'string' && password ? 'Wrong password' : 'Password is required');
	}

	await clearUsernameAttempts(subject, { now, store: d.store }).catch(() => {});
	const stepUp = { method: 'password' as const, at: new Date(now) };
	await d.saveStepUp(locals.session._id, stepUp);
	locals.session.stepUp = stepUp;
	d.audit({ ...base, action: 'STEP_UP_SUCCESS', data: { method: 'password' } });
	return stepUp;
}

export async function saveSessionStepUp(sessionId: string, stepUp: { method: StepUpMethod; at: Date }): Promise<void> {
	const { connectDB, Session } = await import('$lib/server/db');
	await connectDB();
	// Only stepUp is written: expiresAt and createdAt are untouched (R17).
	await Session.updateOne({ _id: sessionId }, { $set: { stepUp } });
}

async function livePasswordStepUpDeps(): Promise<PasswordStepUpDeps> {
	const { connectDB, User } = await import('$lib/server/db');
	const { logAuthEvent } = await import('./auth-events');
	return {
		async passwordHash(userId) {
			await connectDB();
			const u = (await User.findById(userId).select('passwordHash isActive').lean()) as any;
			return u && u.isActive !== false && u.passwordHash ? String(u.passwordHash) : null;
		},
		compare: (password, hash) => bcrypt.compare(password, hash),
		saveStepUp: saveSessionStepUp,
		audit: (e) => void logAuthEvent(e)
	};
}
