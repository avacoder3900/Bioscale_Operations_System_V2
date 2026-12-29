/**
 * Passkeys as the second step (PRD 02 R18–R21): register, use, rename, remove.
 * Passkeys are never a way to sign in; they only confirm a signed-in person.
 *
 * The WebAuthn library and the database come in through `deps`, so the ceremony
 * rules (challenge single-use and bound to the session, limit of 5, counter must
 * advance, user verification required) are unit-tested without an authenticator.
 */
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse
} from '@simplewebauthn/server';
import type { AuthEventInput } from '../auth-events';
import type { RelyingParty } from './config';

export const MAX_PASSKEYS = 5;
export const MAX_PASSKEY_NAME = 40;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type StoredPasskey = {
	_id: string; // credential id, base64url
	publicKey: string; // COSE key, base64url
	counter: number;
	transports?: string[];
	name: string;
	createdAt?: Date | null;
	lastUsedAt?: Date | null;
};
/** What a page may see of a passkey: never the key. */
export type PasskeyView = { id: string; name: string; createdAt: string | null; lastUsedAt: string | null; transports: string[] };

export const viewPasskey = (p: StoredPasskey): PasskeyView => ({
	id: p._id,
	name: p.name || 'Passkey',
	createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : null,
	lastUsedAt: p.lastUsedAt ? new Date(p.lastUsedAt).toISOString() : null,
	transports: p.transports ?? []
});

export class PasskeyError extends Error {
	constructor(
		public status: 400 | 403 | 404 | 409,
		public code: 'PASSKEY_LIMIT' | 'PASSKEY_NAME' | 'NO_PASSKEY' | 'CHALLENGE_EXPIRED' | 'STEP_UP_FAILED' | 'NOT_FOUND' | 'PASSKEY_EXISTS',
		message: string
	) {
		super(message);
	}
}

export type Purpose = 'register' | 'stepup';
export type Actor = { _id: string; username: string };
export type Ctx = { user: Actor; sessionId: string; rp: RelyingParty; ip?: string | null; userAgent?: string | null };

export interface PasskeyDeps {
	list(userId: string): Promise<StoredPasskey[]>;
	/** Adds the passkey unless the user already has `max`; false when at the limit. */
	add(userId: string, passkey: StoredPasskey, max: number): Promise<boolean>;
	/** Stores the new counter only if it is still above the stored one; false when it is not. */
	advance(userId: string, credentialId: string, from: number, to: number, at: Date): Promise<boolean>;
	remove(userId: string, credentialId: string): Promise<boolean>;
	removeAll(userId: string): Promise<number>;
	rename(userId: string, credentialId: string, name: string): Promise<boolean>;
	saveChallenge(sessionId: string, challenge: string, purpose: Purpose, expiresAt: Date): Promise<void>;
	/** Returns and deletes the session's pending challenge of this purpose (single use). */
	takeChallenge(sessionId: string, purpose: Purpose): Promise<{ challenge: string; expiresAt: Date } | null>;
	saveStepUp(sessionId: string, stepUp: { method: 'passkey'; at: Date }): Promise<void>;
	audit(e: AuthEventInput): void;
	notifyAdmins(summary: string, detailsHtml: string): void;
	lib: {
		generateRegistrationOptions: typeof generateRegistrationOptions;
		verifyRegistrationResponse: typeof verifyRegistrationResponse;
		generateAuthenticationOptions: typeof generateAuthenticationOptions;
		verifyAuthenticationResponse: typeof verifyAuthenticationResponse;
	};
	now?: () => number;
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, 'base64url')) as Uint8Array<ArrayBuffer>;
const nowOf = (d: PasskeyDeps) => d.now?.() ?? Date.now();
const auditBase = (ctx: Ctx) => ({ recordId: ctx.user._id, changedBy: ctx.user.username, sessionId: ctx.sessionId, ip: ctx.ip, userAgent: ctx.userAgent });

/** A passkey's name: trimmed, 1–40 characters. */
export function cleanPasskeyName(raw: unknown): string {
	const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
	if (!name) throw new PasskeyError(400, 'PASSKEY_NAME', 'Give the passkey a name, such as the device it is on');
	if (name.length > MAX_PASSKEY_NAME) throw new PasskeyError(400, 'PASSKEY_NAME', `The name can be at most ${MAX_PASSKEY_NAME} characters`);
	return name;
}

async function takeLiveChallenge(ctx: Ctx, purpose: Purpose, d: PasskeyDeps): Promise<string> {
	const row = await d.takeChallenge(ctx.sessionId, purpose);
	if (!row || new Date(row.expiresAt).getTime() <= nowOf(d)) {
		throw new PasskeyError(400, 'CHALLENGE_EXPIRED', 'That took too long. Start again.');
	}
	return row.challenge;
}

// ── register (R19) ──────────────────────────────────────────────────────────

export async function registrationOptions(ctx: Ctx, d: PasskeyDeps) {
	const existing = await d.list(ctx.user._id);
	if (existing.length >= MAX_PASSKEYS) throw new PasskeyError(409, 'PASSKEY_LIMIT', `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first.`);
	const options = await d.lib.generateRegistrationOptions({
		rpName: ctx.rp.rpName,
		rpID: ctx.rp.rpID,
		userName: ctx.user.username,
		userID: new TextEncoder().encode(ctx.user._id) as Uint8Array<ArrayBuffer>,
		attestationType: 'none',
		excludeCredentials: existing.map((p) => ({ id: p._id, transports: p.transports as any })),
		authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }
	});
	await d.saveChallenge(ctx.sessionId, options.challenge, 'register', new Date(nowOf(d) + CHALLENGE_TTL_MS));
	return options;
}

export async function verifyRegistration(ctx: Ctx, response: unknown, rawName: unknown, d: PasskeyDeps): Promise<PasskeyView> {
	const name = cleanPasskeyName(rawName);
	if (!response || typeof response !== 'object') throw new PasskeyError(400, 'STEP_UP_FAILED', 'The passkey answer is missing');
	const expectedChallenge = await takeLiveChallenge(ctx, 'register', d);
	let result;
	try {
		result = await d.lib.verifyRegistrationResponse({
			response: response as any,
			expectedChallenge,
			expectedOrigin: ctx.rp.origin,
			expectedRPID: ctx.rp.rpID,
			requireUserVerification: true
		});
	} catch {
		throw new PasskeyError(400, 'STEP_UP_FAILED', 'The passkey could not be verified');
	}
	if (!result.verified || !result.registrationInfo) throw new PasskeyError(400, 'STEP_UP_FAILED', 'The passkey could not be verified');
	const cred = result.registrationInfo.credential;
	const existing = await d.list(ctx.user._id);
	if (existing.some((p) => p._id === cred.id)) throw new PasskeyError(409, 'PASSKEY_EXISTS', 'That passkey is already registered');
	const passkey: StoredPasskey = {
		_id: cred.id,
		publicKey: b64url(cred.publicKey),
		counter: cred.counter,
		transports: (cred.transports ?? []).map(String),
		name,
		createdAt: new Date(nowOf(d)),
		lastUsedAt: null
	};
	if (!(await d.add(ctx.user._id, passkey, MAX_PASSKEYS))) {
		throw new PasskeyError(409, 'PASSKEY_LIMIT', `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first.`);
	}
	d.audit({ ...auditBase(ctx), action: 'PASSKEY_ADDED', data: { name, credential: cred.id.slice(0, 12) } });
	return viewPasskey(passkey);
}

// ── use (R20) ───────────────────────────────────────────────────────────────

export async function authenticationOptions(ctx: Ctx, d: PasskeyDeps) {
	const passkeys = await d.list(ctx.user._id);
	if (!passkeys.length) throw new PasskeyError(409, 'NO_PASSKEY', 'You have no passkey yet. Add one on your account page.');
	const options = await d.lib.generateAuthenticationOptions({
		rpID: ctx.rp.rpID,
		allowCredentials: passkeys.map((p) => ({ id: p._id, transports: p.transports as any })),
		userVerification: 'required'
	});
	await d.saveChallenge(ctx.sessionId, options.challenge, 'stepup', new Date(nowOf(d) + CHALLENGE_TTL_MS));
	return options;
}

/** The library's own rule (WebAuthn §7.2 step 21): with either counter non-zero, the new one must be higher. */
export function counterRegressed(stored: number, next: number): boolean {
	return (stored > 0 || next > 0) && next <= stored;
}

export async function verifyAuthentication(ctx: Ctx, response: unknown, d: PasskeyDeps): Promise<{ method: 'passkey'; at: Date }> {
	const fail = (reason: string, message = 'The passkey could not be verified'): never => {
		d.audit({ ...auditBase(ctx), action: 'STEP_UP_FAILURE', data: { method: 'passkey', reason } });
		throw new PasskeyError(403, 'STEP_UP_FAILED', message);
	};
	const id = (response as any)?.id;
	if (!response || typeof response !== 'object' || typeof id !== 'string') return fail('malformed');
	const expectedChallenge = await takeLiveChallenge(ctx, 'stepup', d);
	// Only this user's own passkeys are looked at: another person's passkey can never confirm this session.
	const passkey = (await d.list(ctx.user._id)).find((p) => p._id === id);
	if (!passkey) return fail('unknown_credential');

	let result;
	try {
		result = await d.lib.verifyAuthenticationResponse({
			response: response as any,
			expectedChallenge,
			expectedOrigin: ctx.rp.origin,
			expectedRPID: ctx.rp.rpID,
			requireUserVerification: true,
			// Counter 0 here so the library does not throw on a regression: the check below
			// does it, so that a regression is told apart, audited and emailed.
			credential: { id: passkey._id, publicKey: fromB64url(passkey.publicKey), counter: 0, transports: passkey.transports as any }
		});
	} catch {
		return fail('verification_error');
	}
	if (!result.verified) return fail('not_verified');
	if (!result.authenticationInfo.userVerified) return fail('no_user_verification');

	const stored = passkey.counter ?? 0;
	const next = result.authenticationInfo.newCounter;
	const now = new Date(nowOf(d));
	const regressed = counterRegressed(stored, next) || !(await d.advance(ctx.user._id, passkey._id, stored, next, now));
	if (regressed) {
		// A counter that goes backwards means the key may have been copied.
		d.audit({ ...auditBase(ctx), action: 'PASSKEY_COUNTER_REGRESSION', data: { passkey: passkey.name, credential: passkey._id.slice(0, 12), stored, received: next } });
		d.notifyAdmins(
			`Passkey counter went backwards for "${ctx.user.username}"`,
			`<p>The passkey "${passkey.name.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}" answered with counter ${next}; BIMS had ${stored}. The confirmation was refused. The passkey may have been copied: remove it and have the person register a new one.</p>`
		);
		return fail('counter_regression', 'This passkey was refused. Tell an administrator.');
	}

	const stepUp = { method: 'passkey' as const, at: now };
	await d.saveStepUp(ctx.sessionId, stepUp);
	d.audit({ ...auditBase(ctx), action: 'STEP_UP_SUCCESS', data: { method: 'passkey', passkey: passkey.name } });
	return stepUp;
}

// ── rename / remove (R21) ───────────────────────────────────────────────────

export async function renamePasskey(ctx: Ctx, credentialId: string, rawName: unknown, d: PasskeyDeps): Promise<void> {
	const name = cleanPasskeyName(rawName);
	if (!(await d.rename(ctx.user._id, credentialId, name))) throw new PasskeyError(404, 'NOT_FOUND', 'Passkey not found');
}

/** Remove one passkey of `ownerId`. `ctx.user` is who did it (the owner, or an admin). */
export async function removePasskey(ctx: Ctx, ownerId: string, credentialId: string, d: PasskeyDeps): Promise<void> {
	if (!(await d.remove(ownerId, credentialId))) throw new PasskeyError(404, 'NOT_FOUND', 'Passkey not found');
	d.audit({ ...auditBase(ctx), recordId: ownerId, action: 'PASSKEY_REMOVED', data: { credential: credentialId.slice(0, 12), byAdmin: ownerId !== ctx.user._id } });
}

/** R22 (lost device): an admin removes all of a person's passkeys. Returns how many. */
export async function removeAllPasskeys(ctx: Ctx, ownerId: string, d: PasskeyDeps): Promise<number> {
	const n = await d.removeAll(ownerId);
	if (n) d.audit({ ...auditBase(ctx), recordId: ownerId, action: 'PASSKEY_REMOVED', data: { count: n, byAdmin: ownerId !== ctx.user._id } });
	return n;
}
