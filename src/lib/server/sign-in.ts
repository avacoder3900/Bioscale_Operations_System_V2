/**
 * The sign-in check shared by the login page (PRD 02 R1–R5, R8): attempt limits
 * before the password is looked at, one bcrypt compare on every path (a fixed dummy
 * hash for an unknown username, so both failures take the same time and say the same
 * thing), counters, batched failure emails and audit rows.
 *
 * Everything that touches the database or sends mail comes in through `deps`, so the
 * rules can be unit-tested without either.
 */
import bcrypt from 'bcryptjs';
import {
	checkAttemptLimit,
	clearUsernameAttempts,
	recordFailedAttempt,
	tooManyMessage,
	USERNAME_LIMIT,
	type AttemptStore,
	type FailureRecord
} from './auth-attempts';
import { BCRYPT_COST } from './password-policy';
import type { AuthEventInput } from './auth-events';

/** A real cost-12 hash of a random string nobody knows: what an unknown username is compared against (R4). */
export const DUMMY_HASH = '$2b$12$Hmo7Ba7XVYudoRUUusocpuXefGyEjXAAQQBl16KJ0CtzECx9LAduq';
export const INVALID_LOGIN = 'Invalid username or password';

type Doc = Record<string, any>;

export type SignInResult =
	| { ok: true; user: Doc }
	| { ok: false; status: 400 | 403 | 429 | 503; error: string; code?: 'RATE_LIMITED'; retryAfterSec?: number };

export interface SignInDeps {
	findUser(username: string): Promise<Doc | null>;
	compare(password: string, hash: string): Promise<boolean>;
	/** Store a fresh cost-12 hash for a user whose stored hash is weaker (R8). */
	rehash(userId: string, password: string): Promise<void>;
	notify(summary: string, detailsHtml: string): void;
	audit(e: AuthEventInput): void;
	store?: AttemptStore;
	now?: () => number;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** bcrypt cost of a stored hash; 0 when it cannot be read. */
export function hashCost(hash: string): number {
	try {
		return bcrypt.getRounds(hash);
	} catch {
		return 0;
	}
}

/** R5: at most two emails per username per window: the first failure, and the lock. */
export function failureEmail(username: string, ip: string, f: FailureRecord): { summary: string; detailsHtml: string } | null {
	const who = escapeHtml(username.slice(0, 100));
	if (f.locked) {
		return {
			summary: `Sign-in locked for "${username.slice(0, 100)}"`,
			detailsHtml: `<p>Sign-in for "${who}" is locked for ${f.minutesLeft} minute${f.minutesLeft === 1 ? '' : 's'}: ${f.usernameCount} failed attempts from ${f.addresses} address${f.addresses === 1 ? '' : 'es'}.</p><p>Latest address: ${escapeHtml(ip || 'unknown')}</p>`
		};
	}
	if (f.first) {
		return {
			summary: `Failed login attempt for "${username.slice(0, 100)}"`,
			detailsHtml: `<p>IP: ${escapeHtml(ip || 'unknown')}</p><p>Further failures in the next ${f.minutesLeft} minutes are not emailed one by one; a second email follows only if the username reaches ${USERNAME_LIMIT} failures and is locked.</p>`
		};
	}
	return null;
}

export async function attemptSignIn(
	input: { username: string; password: string; ip: string; userAgent?: string },
	deps: SignInDeps
): Promise<SignInResult> {
	const { username, password, ip } = input;
	const now = deps.now?.() ?? Date.now();
	const subject = { username, ip };
	const client = { ip, userAgent: input.userAgent ?? null };

	// R1: both counters are read before anything else; at a limit, no bcrypt at all.
	let limit;
	try {
		limit = await checkAttemptLimit(subject, { now, store: deps.store });
	} catch (e) {
		console.error('[sign-in] attempt counters unavailable:', e instanceof Error ? e.name : 'error');
		return { ok: false, status: 503, error: 'Sign-in is unavailable right now. Try again shortly.' };
	}
	if (limit.limited) {
		deps.audit({ action: 'SIGN_IN_REFUSED_LIMIT', recordId: username.slice(0, 100), data: { by: limit.by }, ...client });
		return { ok: false, status: 429, code: 'RATE_LIMITED', error: tooManyMessage(limit.minutes), retryAfterSec: limit.retryAfterSec };
	}

	const user = await deps.findUser(username);
	// R4: exactly one compare on every path.
	const valid = (await deps.compare(password, user?.passwordHash ? String(user.passwordHash) : DUMMY_HASH)) && Boolean(user?.passwordHash);

	if (!user || !valid) {
		try {
			const f = await recordFailedAttempt(subject, { now, store: deps.store });
			const mail = failureEmail(username, ip, f);
			if (mail) deps.notify(mail.summary, mail.detailsHtml);
		} catch (e) {
			console.error('[sign-in] failed attempt not counted:', e instanceof Error ? e.name : 'error');
			return { ok: false, status: 503, error: 'Sign-in is unavailable right now. Try again shortly.' };
		}
		return { ok: false, status: 400, error: INVALID_LOGIN };
	}

	if (!user.isActive) return { ok: false, status: 403, error: 'Account is deactivated. Contact an administrator.' };

	// R2: success clears the username counter (the address counter stays).
	await clearUsernameAttempts(subject, { now, store: deps.store }).catch(() => {});
	// R8: an older, cheaper hash is replaced now that the password is known to be right.
	const cost = hashCost(String(user.passwordHash));
	if (cost > 0 && cost < BCRYPT_COST) {
		await deps.rehash(String(user._id), password).catch((e) => console.error('[sign-in] re-hash failed:', e instanceof Error ? e.name : 'error'));
	}
	deps.audit({ action: 'SIGN_IN', recordId: String(user._id), changedBy: user.username, ...client });
	return { ok: true, user };
}

export async function liveSignInDeps(): Promise<SignInDeps> {
	const { connectDB, User } = await import('$lib/server/db');
	const { logAuthEvent } = await import('./auth-events');
	return {
		async findUser(username) {
			await connectDB();
			return (await User.findOne({ username }).lean()) as Doc | null;
		},
		compare: (password, hash) => bcrypt.compare(password, hash),
		async rehash(userId, password) {
			// Not a password change: passwordChangedAt stays as it was (R7 still asks for a 12-character one).
			await User.updateOne({ _id: userId }, { $set: { passwordHash: await bcrypt.hash(password, BCRYPT_COST) } });
		},
		notify(summary, detailsHtml) {
			void import('$lib/server/notifications')
				.then(({ notifyAdminEvent }) => notifyAdminEvent({ event: 'login_failed', summary, detailsHtml }))
				.catch(() => {});
		},
		audit: (e) => void logAuthEvent(e)
	};
}
