/**
 * PRD 02 sign-in hardening: attempt limits, the sign-in check, password rules,
 * session age, step-up. Pure unit tests (no DB, no server).
 */
import { describe, it, expect, vi } from 'vitest';
import {
	ATTEMPT_WINDOW_MS,
	IP_LIMIT,
	USERNAME_LIMIT,
	checkAttemptLimit,
	clearUsernameAttempts,
	memoryAttemptStore,
	recordFailedAttempt,
	usernameKey,
	ipKey,
	type AttemptStore
} from './auth-attempts';
import { attemptSignIn, DUMMY_HASH, INVALID_LOGIN, hashCost, type SignInDeps } from './sign-in';
import { validateNewPassword, passwordChangeState, MIN_PASSWORD_LENGTH, PASSWORD_RULES_SHIPPED_AT, PASSWORD_RULES_GRACE_MS, BCRYPT_COST } from './password-policy';
import { sessionPastMaxAge, SESSION_MAX_AGE_MS } from './auth';
import {
	StepUpError,
	requireStepUp,
	stepUpValid,
	verifyPasswordStepUp,
	spawnStepUpMethods,
	passkeyStepUpValidUntil,
	STEP_UP_PASSKEY_WINDOW_MS,
	PASSKEYS_SHIPPED_AT,
	PASSWORD_FALLBACK_MS,
	type PasswordStepUpDeps
} from './step-up';
import type { AuthEventInput } from './auth-events';

const T0 = Math.floor(Date.parse('2026-12-29T15:00:00Z') / ATTEMPT_WINDOW_MS) * ATTEMPT_WINDOW_MS + 60_000; // 1 min into a window
const HASH = '$2b$12$realhashrealhashrealhashrealhashrealhashrealhashreal';

function signInHarness(opts: { users?: Record<string, any>; store?: AttemptStore; now?: number } = {}) {
	const users = opts.users ?? { jacob: { _id: 'u1', username: 'jacob', passwordHash: HASH, isActive: true } };
	const state = { now: opts.now ?? T0 };
	const compare = vi.fn(async (password: string, hash: string) => hash === HASH && password === 'right-password-1');
	const notify = vi.fn();
	const audits: AuthEventInput[] = [];
	const rehash = vi.fn(async () => {});
	const deps: SignInDeps = {
		findUser: async (u) => users[u] ?? null,
		compare,
		rehash,
		notify,
		audit: (e) => void audits.push(e),
		store: opts.store ?? memoryAttemptStore(),
		now: () => state.now
	};
	const go = (username: string, password: string, ip = '10.0.0.1') => attemptSignIn({ username, password, ip }, deps);
	return { deps, go, compare, notify, audits, rehash, state };
}

describe('attempt limits (R1–R2, D6)', () => {
	it('refuses the sixth wrong password for a username with 429 and does not run bcrypt', async () => {
		const h = signInHarness();
		for (let i = 0; i < USERNAME_LIMIT; i++) expect((await h.go('jacob', 'wrong')).ok).toBe(false);
		expect(h.compare).toHaveBeenCalledTimes(5);
		const sixth = await h.go('jacob', 'wrong');
		expect(sixth).toMatchObject({ ok: false, status: 429, code: 'RATE_LIMITED' });
		expect((sixth as any).error).toMatch(/^Too many attempts\. Try again in \d+ minutes?\.$/);
		expect(h.compare).toHaveBeenCalledTimes(5);
		expect(h.audits.at(-1)).toMatchObject({ action: 'SIGN_IN_REFUSED_LIMIT' });
	});

	it('refuses a correct password during the lock window, and accepts it in the next window', async () => {
		const h = signInHarness();
		for (let i = 0; i < USERNAME_LIMIT; i++) await h.go('jacob', 'wrong');
		expect(await h.go('jacob', 'right-password-1')).toMatchObject({ ok: false, status: 429 });
		h.state.now = T0 + ATTEMPT_WINDOW_MS;
		expect((await h.go('jacob', 'right-password-1')).ok).toBe(true);
	});

	it('refuses the 21st failure from one address across different usernames', async () => {
		const h = signInHarness();
		for (let i = 0; i < IP_LIMIT; i++) expect(await h.go(`nobody${i}`, 'wrong', '10.9.9.9')).toMatchObject({ status: 400 });
		expect(await h.go('someone-else', 'wrong', '10.9.9.9')).toMatchObject({ ok: false, status: 429 });
		// Another address is not affected.
		expect(await h.go('someone-else', 'wrong', '10.9.9.10')).toMatchObject({ status: 400 });
	});

	it('a success deletes the username counter but not the address counter', async () => {
		const store = memoryAttemptStore();
		const h = signInHarness({ store });
		for (let i = 0; i < 4; i++) await h.go('jacob', 'wrong');
		expect((await h.go('jacob', 'right-password-1')).ok).toBe(true);
		expect(store.rows.has(usernameKey('jacob', T0))).toBe(false);
		expect(store.rows.get(ipKey('10.0.0.1', T0))?.count).toBe(4);
		for (let i = 0; i < 4; i++) expect(await h.go('jacob', 'wrong')).toMatchObject({ status: 400 });
	});

	it('counts usernames case-insensitively and keeps step-up counters apart from sign-in counters', async () => {
		const store = memoryAttemptStore();
		for (let i = 0; i < USERNAME_LIMIT; i++) await recordFailedAttempt({ username: i % 2 ? 'Jacob' : 'jacob', ip: '1.1.1.1' }, { now: T0, store });
		expect((await checkAttemptLimit({ username: 'JACOB', ip: '2.2.2.2' }, { now: T0, store })).limited).toBe(true);
		expect((await checkAttemptLimit({ username: 'jacob', scope: 'stepup' }, { now: T0, store })).limited).toBe(false);
		await clearUsernameAttempts({ username: 'jacob' }, { now: T0, store });
		expect((await checkAttemptLimit({ username: 'jacob', ip: '2.2.2.2' }, { now: T0, store })).limited).toBe(false);
	});

	it('fails closed: unreadable counters refuse sign-in with 503 and no bcrypt', async () => {
		const broken: AttemptStore = { read: async () => { throw new Error('db down'); }, bump: async () => { throw new Error('db down'); }, remove: async () => {} };
		const h = signInHarness({ store: broken });
		expect(await h.go('jacob', 'right-password-1')).toMatchObject({ ok: false, status: 503 });
		expect(h.compare).not.toHaveBeenCalled();
	});
});

describe('sign-in check (R4, R5, R8)', () => {
	it('runs exactly one compare for an unknown username, against the dummy hash, with the same answer', async () => {
		const h = signInHarness();
		const unknown = await h.go('ghost', 'whatever');
		expect(h.compare).toHaveBeenCalledTimes(1);
		expect(h.compare).toHaveBeenCalledWith('whatever', DUMMY_HASH);
		const wrong = await h.go('jacob', 'wrong');
		expect(h.compare).toHaveBeenCalledTimes(2);
		expect(unknown).toEqual(wrong);
		expect(unknown).toMatchObject({ status: 400, error: INVALID_LOGIN });
	});

	it('the dummy hash is a real hash at the cost new hashes use', () => {
		expect(hashCost(DUMMY_HASH)).toBe(BCRYPT_COST);
	});

	it('never signs in an unknown user even if the compare says yes', async () => {
		const h = signInHarness();
		h.compare.mockResolvedValue(true);
		expect((await h.go('ghost', 'x')).ok).toBe(false);
	});

	it('sends at most two emails for twenty failures in a window: the first failure and the lock', async () => {
		const h = signInHarness();
		for (let i = 0; i < 20; i++) await h.go('jacob', 'wrong', `10.0.0.${i % 3}`);
		expect(h.notify).toHaveBeenCalledTimes(2);
		expect(h.notify.mock.calls[0][0]).toContain('Failed login attempt');
		expect(h.notify.mock.calls[1][0]).toContain('locked');
		expect(h.notify.mock.calls[1][1]).toMatch(/5 failed attempts from 3 addresses/);
	});

	it('refuses a deactivated user with the right password', async () => {
		const h = signInHarness({ users: { old: { _id: 'u2', username: 'old', passwordHash: HASH, isActive: false } } });
		expect(await h.go('old', 'right-password-1')).toMatchObject({ ok: false, status: 403 });
	});

	it('re-hashes a cost-10 hash after a successful sign-in, and audits the sign-in', async () => {
		const bcrypt = (await import('bcryptjs')).default;
		const old = bcrypt.hashSync('right-password-1', 4);
		const h = signInHarness({ users: { jacob: { _id: 'u1', username: 'jacob', passwordHash: old, isActive: true } } });
		h.compare.mockImplementation(async (p: string, hash: string) => bcrypt.compare(p, hash));
		expect((await h.go('jacob', 'right-password-1')).ok).toBe(true);
		expect(h.rehash).toHaveBeenCalledWith('u1', 'right-password-1');
		expect(h.audits.at(-1)).toMatchObject({ action: 'SIGN_IN', recordId: 'u1' });
		expect(JSON.stringify(h.audits)).not.toContain('right-password-1');
	});
});

describe('password rules (R6, D5)', () => {
	it('refuses short1 and anything under 12 characters', () => {
		expect(validateNewPassword('short1', 'nick').length).toBeGreaterThan(0);
		expect(validateNewPassword('a'.repeat(MIN_PASSWORD_LENGTH - 1), 'nick').length).toBeGreaterThan(0);
	});
	it('accepts a 12-character password with no composition rules (the dev seed password)', () => {
		expect(validateNewPassword('hub-dev-2026', 'jacob')).toEqual([]);
		expect(validateNewPassword('aaaaaaaaaaab', 'jacob')).toEqual([]);
	});
	it('refuses a password that is or contains the username, whatever the case', () => {
		expect(validateNewPassword('xxAlejandroxx', 'alejandro').length).toBe(1);
	});
	it('refuses a common password whatever its length or case', () => {
		expect(validateNewPassword('Password', 'jacob').some((p) => /commonly used/.test(p))).toBe(true);
	});
	it('asks with a banner for 30 days, then requires; an admin reset requires at once', () => {
		const t = PASSWORD_RULES_SHIPPED_AT;
		expect(passwordChangeState({}, t + 1000)).toBe('banner');
		expect(passwordChangeState({}, t + PASSWORD_RULES_GRACE_MS)).toBe('required');
		expect(passwordChangeState({ passwordChangedAt: new Date(t) }, t + PASSWORD_RULES_GRACE_MS * 3)).toBe('ok');
		expect(passwordChangeState({ passwordChangedAt: new Date(t), mustChangePassword: true }, t)).toBe('required');
		expect(passwordChangeState(null)).toBe('ok');
	});
});

describe('session maximum age (R11, D8)', () => {
	it('refuses a session created 91 days ago and keeps one created 89 days ago', () => {
		const now = Date.parse('2027-06-01T00:00:00Z');
		const day = 24 * 60 * 60 * 1000;
		expect(sessionPastMaxAge(new Date(now - 91 * day), now)).toBe(true);
		expect(sessionPastMaxAge(new Date(now - 89 * day), now)).toBe(false);
		expect(SESSION_MAX_AGE_MS).toBe(90 * day);
	});
	it('a session from before the field existed is not refused (it gets createdAt = now)', () => {
		expect(sessionPastMaxAge(undefined)).toBe(false);
	});
});

describe('step-up (R13–R17)', () => {
	const locals = (stepUp?: any) => ({ user: { _id: 'u1', username: 'jacob' }, session: { _id: 'a'.repeat(64), stepUp } });
	const H12 = STEP_UP_PASSKEY_WINDOW_MS;

	function pwDeps(over: Partial<PasswordStepUpDeps> = {}) {
		const saved: any[] = [];
		const audits: AuthEventInput[] = [];
		const compare = vi.fn(async (p: string) => p === 'right-password-1');
		const deps: PasswordStepUpDeps = {
			passwordHash: async () => HASH,
			compare,
			saveStepUp: async (id, s) => void saved.push({ id, s }),
			audit: (e) => void audits.push(e),
			store: memoryAttemptStore(),
			now: () => T0,
			...over
		};
		return { deps, saved, audits, compare };
	}

	it('requireStepUp throws 403 STEP_UP_REQUIRED with the methods when there is no step-up', () => {
		try {
			requireStepUp(locals(), { maxAgeMs: H12, allow: ['passkey'] });
			expect.unreachable();
		} catch (e) {
			expect(e).toBeInstanceOf(StepUpError);
			expect(e).toMatchObject({ status: 403, code: 'STEP_UP_REQUIRED', extra: { methods: ['passkey'] } });
		}
	});

	it('a passkey step-up counts for 12 hours and not one minute longer', () => {
		const at = new Date(T0);
		const l = locals({ method: 'passkey', at });
		expect(() => requireStepUp(l, { maxAgeMs: H12, allow: ['passkey'], now: T0 + H12 - 1000 })).not.toThrow();
		expect(() => requireStepUp(l, { maxAgeMs: H12, allow: ['passkey'], now: T0 + H12 + 60_000 })).toThrow(StepUpError);
		expect(passkeyStepUpValidUntil(l.session.stepUp, T0)?.getTime()).toBe(T0 + H12);
	});

	it('a remembered password step-up never satisfies a passkey-only requirement', () => {
		const l = locals({ method: 'password', at: new Date(T0) });
		expect(() => requireStepUp(l, { maxAgeMs: H12, allow: ['passkey'], now: T0 + 1000 })).toThrow(StepUpError);
		expect(stepUpValid(l.session.stepUp, { maxAgeMs: 5 * 60_000, allow: ['password'] }, T0 + 1000)).toBe(true);
		expect(stepUpValid(l.session.stepUp, { maxAgeMs: 5 * 60_000, allow: ['password'] }, T0 + 6 * 60_000)).toBe(false);
	});

	it('a step-up dated in the future is not valid', () => {
		expect(stepUpValid({ method: 'passkey', at: new Date(T0 + 60_000) }, { maxAgeMs: H12, allow: ['passkey'] }, T0)).toBe(false);
	});

	it('another session of the same user has no step-up (it is per session)', () => {
		const a = locals({ method: 'passkey', at: new Date(T0) });
		const copiedCookieElsewhere = locals(undefined);
		expect(() => requireStepUp(a, { maxAgeMs: H12, allow: ['passkey'], now: T0 })).not.toThrow();
		expect(() => requireStepUp(copiedCookieElsewhere, { maxAgeMs: H12, allow: ['passkey'], now: T0 })).toThrow(StepUpError);
	});

	it('password step-up: right password writes { method: password } on this session only and audits', async () => {
		const { deps, saved, audits } = pwDeps();
		const l = locals();
		await verifyPasswordStepUp(l, 'right-password-1', {}, deps);
		expect(saved).toEqual([{ id: l.session._id, s: { method: 'password', at: new Date(T0) } }]);
		expect(l.session.stepUp).toMatchObject({ method: 'password' });
		expect(audits.at(-1)).toMatchObject({ action: 'STEP_UP_SUCCESS' });
	});

	it('password step-up: wrong or missing password → 403 STEP_UP_FAILED; five wrong → 429 without bcrypt', async () => {
		const { deps, compare, audits, saved } = pwDeps();
		await expect(verifyPasswordStepUp(locals(), '', {}, deps)).rejects.toMatchObject({ status: 403, code: 'STEP_UP_FAILED' });
		for (let i = 0; i < 4; i++) await expect(verifyPasswordStepUp(locals(), 'wrong', {}, deps)).rejects.toMatchObject({ status: 403, code: 'STEP_UP_FAILED' });
		const calls = compare.mock.calls.length;
		await expect(verifyPasswordStepUp(locals(), 'right-password-1', {}, deps)).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED' });
		expect(compare.mock.calls.length).toBe(calls);
		expect(saved).toEqual([]);
		expect(audits.filter((a) => a.action === 'STEP_UP_FAILURE').length).toBe(6);
	});

	it('password step-up fails for a user who is gone or inactive', async () => {
		const { deps } = pwDeps({ passwordHash: async () => null });
		await expect(verifyPasswordStepUp(locals(), 'right-password-1', {}, deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });
	});

	it('spawn accepts the password for 30 days after passkeys ship, then passkey only; the env date overrides', () => {
		expect(spawnStepUpMethods(PASSKEYS_SHIPPED_AT + 1000, {})).toEqual(['passkey', 'password']);
		expect(spawnStepUpMethods(PASSKEYS_SHIPPED_AT + PASSWORD_FALLBACK_MS, {})).toEqual(['passkey']);
		expect(spawnStepUpMethods(PASSKEYS_SHIPPED_AT + PASSWORD_FALLBACK_MS, { STEP_UP_PASSWORD_FALLBACK_UNTIL: '2028-01-01' })).toEqual(['passkey', 'password']);
		expect(spawnStepUpMethods(PASSKEYS_SHIPPED_AT + 1000, { STEP_UP_PASSWORD_FALLBACK_UNTIL: 'nonsense' })).toEqual(['passkey', 'password']);
	});
});
