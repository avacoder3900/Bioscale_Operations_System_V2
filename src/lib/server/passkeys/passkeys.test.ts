/**
 * PRD 02 R18–R23: passkey ceremonies with the WebAuthn library's verification
 * mocked (no authenticator, no DB), and the relying-party derivation.
 */
import { describe, it, expect, vi } from 'vitest';
import { generateAuthenticationOptions, generateRegistrationOptions } from '@simplewebauthn/server';
import {
	MAX_PASSKEYS,
	PasskeyError,
	authenticationOptions,
	counterRegressed,
	registrationOptions,
	removeAllPasskeys,
	removePasskey,
	renamePasskey,
	verifyAuthentication,
	verifyRegistration,
	viewPasskey,
	type Ctx,
	type PasskeyDeps,
	type StoredPasskey
} from './service';
import { relyingParty } from './config';
import type { AuthEventInput } from '../auth-events';

const NOW = Date.parse('2026-12-29T15:00:00Z');
const rp = { rpID: 'localhost', origin: 'http://localhost:5173', rpName: 'BIMS' };
const ctx: Ctx = { user: { _id: 'u1', username: 'jacob' }, sessionId: 's'.repeat(64), rp };
const PK = Buffer.from('cose-public-key').toString('base64url');

function harness(initial: StoredPasskey[] = []) {
	const passkeys: Record<string, StoredPasskey[]> = { u1: [...initial] };
	const challenges = new Map<string, { challenge: string; purpose: string; expiresAt: Date }>();
	const audits: AuthEventInput[] = [];
	const stepUps: any[] = [];
	const state = { now: NOW };
	const verifyReg = vi.fn(async (o: any) => ({
		verified: true,
		registrationInfo: { credential: { id: o.response.id, publicKey: new Uint8Array(Buffer.from('cose-public-key')), counter: 0, transports: ['internal'] } }
	}));
	const verifyAuth = vi.fn(async (_o: any) => ({ verified: true, authenticationInfo: { newCounter: 1, userVerified: true } }));
	const notifyAdmins = vi.fn();
	const deps: PasskeyDeps = {
		list: async (id) => passkeys[id] ?? [],
		add: async (id, p, max) => {
			const list = (passkeys[id] ??= []);
			if (list.length >= max) return false;
			list.push(p);
			return true;
		},
		advance: async (id, cred, from, to, at) => {
			const p = (passkeys[id] ?? []).find((x) => x._id === cred);
			if (!p || p.counter !== from) return false;
			p.counter = to;
			p.lastUsedAt = at;
			return true;
		},
		remove: async (id, cred) => {
			const before = (passkeys[id] ?? []).length;
			passkeys[id] = (passkeys[id] ?? []).filter((x) => x._id !== cred);
			return passkeys[id].length < before;
		},
		removeAll: async (id) => {
			const n = (passkeys[id] ?? []).length;
			passkeys[id] = [];
			return n;
		},
		rename: async (id, cred, name) => {
			const p = (passkeys[id] ?? []).find((x) => x._id === cred);
			if (p) p.name = name;
			return !!p;
		},
		saveChallenge: async (sid, challenge, purpose, expiresAt) => void challenges.set(sid, { challenge, purpose, expiresAt }),
		takeChallenge: async (sid, purpose) => {
			const row = challenges.get(sid);
			if (!row || row.purpose !== purpose) return null;
			challenges.delete(sid);
			return row;
		},
		saveStepUp: async (sid, s) => void stepUps.push({ sid, s }),
		audit: (e) => void audits.push(e),
		notifyAdmins,
		lib: { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse: verifyReg as any, verifyAuthenticationResponse: verifyAuth as any },
		now: () => state.now
	};
	return { deps, passkeys, challenges, audits, stepUps, verifyReg, verifyAuth, notifyAdmins, state };
}

const stored = (id: string, counter = 0): StoredPasskey => ({ _id: id, publicKey: PK, counter, transports: ['internal'], name: `Key ${id}`, createdAt: new Date(NOW) });

describe('relying party (R18, R23)', () => {
	it('uses the request origin on localhost, whatever BIMS_BASE_URL says and on any dev port', () => {
		expect(relyingParty(new URL('http://localhost:5173/account'), 'https://bims.example.com')).toMatchObject({ rpID: 'localhost', origin: 'http://localhost:5173' });
		expect(relyingParty(new URL('http://localhost:5192/account'), 'http://localhost:5173')).toMatchObject({ rpID: 'localhost', origin: 'http://localhost:5192' });
	});
	it('uses BIMS_BASE_URL for the deployed host, and for any unexpected host (so the exact origin check fails there)', () => {
		expect(relyingParty(new URL('https://bims.example.com/account'), 'https://bims.example.com/')).toMatchObject({ rpID: 'bims.example.com', origin: 'https://bims.example.com' });
		expect(relyingParty(new URL('https://evil.example.net/account'), 'https://bims.example.com')).toMatchObject({ rpID: 'bims.example.com', origin: 'https://bims.example.com' });
	});
	it('falls back to the request origin when BIMS_BASE_URL is unset or not a URL', () => {
		expect(relyingParty(new URL('https://bims.vercel.app/x'), '')).toMatchObject({ rpID: 'bims.vercel.app', origin: 'https://bims.vercel.app' });
		expect(relyingParty(new URL('https://bims.vercel.app/x'), 'not a url')).toMatchObject({ rpID: 'bims.vercel.app' });
	});
});

describe('register (R19)', () => {
	it('creation options: user verification required, attestation none, existing passkeys excluded, challenge stored for this session', async () => {
		const h = harness([stored('AAAA')]);
		const o = await registrationOptions(ctx, h.deps);
		expect(o.rp).toMatchObject({ id: 'localhost', name: 'BIMS' });
		expect(o.attestation).toBe('none');
		expect(o.authenticatorSelection?.userVerification).toBe('required');
		expect(o.excludeCredentials?.map((c) => c.id)).toEqual(['AAAA']);
		expect(h.challenges.get(ctx.sessionId)).toMatchObject({ challenge: o.challenge, purpose: 'register' });
		expect(h.challenges.get(ctx.sessionId)!.expiresAt.getTime()).toBe(NOW + 5 * 60_000);
	});

	it('verifies with the stored challenge, exact origin and user verification, stores the passkey and audits', async () => {
		const h = harness();
		const o = await registrationOptions(ctx, h.deps);
		const view = await verifyRegistration(ctx, { id: 'CRED1' }, "  Jacob's   MacBook ", h.deps);
		expect(h.verifyReg.mock.calls[0][0]).toMatchObject({ expectedChallenge: o.challenge, expectedOrigin: rp.origin, expectedRPID: 'localhost', requireUserVerification: true });
		expect(view).toMatchObject({ id: 'CRED1', name: "Jacob's MacBook" });
		expect(view).not.toHaveProperty('publicKey');
		expect(h.passkeys.u1[0]).toMatchObject({ _id: 'CRED1', publicKey: PK, counter: 0 });
		expect(h.audits.at(-1)).toMatchObject({ action: 'PASSKEY_ADDED', recordId: 'u1' });
		expect(JSON.stringify(h.audits)).not.toContain(PK);
	});

	it('a challenge is single use', async () => {
		const h = harness();
		await registrationOptions(ctx, h.deps);
		await verifyRegistration(ctx, { id: 'CRED1' }, 'One', h.deps);
		await expect(verifyRegistration(ctx, { id: 'CRED2' }, 'Two', h.deps)).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
		expect(h.passkeys.u1.length).toBe(1);
	});

	it('a challenge older than 5 minutes, or one issued for step-up, is refused', async () => {
		const h = harness([stored('AAAA')]);
		await registrationOptions(ctx, h.deps);
		h.state.now = NOW + 5 * 60_000 + 1;
		await expect(verifyRegistration(ctx, { id: 'C' }, 'Late', h.deps)).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
		h.state.now = NOW;
		await authenticationOptions(ctx, h.deps);
		await expect(verifyRegistration(ctx, { id: 'C' }, 'Wrong purpose', h.deps)).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
		expect(h.verifyReg).not.toHaveBeenCalled();
	});

	it('refuses a sixth passkey, at options and at verify', async () => {
		const five = Array.from({ length: MAX_PASSKEYS }, (_, i) => stored(`K${i}`));
		const h = harness(five);
		await expect(registrationOptions(ctx, h.deps)).rejects.toMatchObject({ status: 409, code: 'PASSKEY_LIMIT' });
		const h2 = harness(five.slice(0, 4));
		await registrationOptions(ctx, h2.deps);
		h2.passkeys.u1.push(stored('RACE')); // another tab registered meanwhile
		await expect(verifyRegistration(ctx, { id: 'NEW' }, 'Sixth', h2.deps)).rejects.toMatchObject({ code: 'PASSKEY_LIMIT' });
	});

	it('needs a name of 1–40 characters, and refuses a failed verification', async () => {
		const h = harness();
		await registrationOptions(ctx, h.deps);
		await expect(verifyRegistration(ctx, { id: 'C' }, '', h.deps)).rejects.toMatchObject({ code: 'PASSKEY_NAME' });
		await expect(verifyRegistration(ctx, { id: 'C' }, 'x'.repeat(41), h.deps)).rejects.toMatchObject({ code: 'PASSKEY_NAME' });
		h.verifyReg.mockRejectedValueOnce(new Error('origin mismatch'));
		await expect(verifyRegistration(ctx, { id: 'C' }, 'Good', h.deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });
		expect(h.passkeys.u1.length).toBe(0);
	});
});

describe('use (R20)', () => {
	it('request options list only this user’s passkeys and require user verification', async () => {
		const h = harness([stored('AAAA'), stored('BBBB')]);
		h.passkeys.u2 = [stored('OTHER')];
		const o = await authenticationOptions(ctx, h.deps);
		expect(o.allowCredentials?.map((c) => c.id)).toEqual(['AAAA', 'BBBB']);
		expect(o.userVerification).toBe('required');
		expect(o.rpId).toBe('localhost');
	});

	it('no passkey → NO_PASSKEY', async () => {
		await expect(authenticationOptions(ctx, harness().deps)).rejects.toMatchObject({ status: 409, code: 'NO_PASSKEY' });
	});

	it('a verified assertion advances the counter and writes a passkey step-up on this session', async () => {
		const h = harness([stored('AAAA', 4)]);
		const o = await authenticationOptions(ctx, h.deps);
		h.verifyAuth.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 5, userVerified: true } });
		const s = await verifyAuthentication(ctx, { id: 'AAAA' }, h.deps);
		expect(h.verifyAuth.mock.calls[0][0]).toMatchObject({ expectedChallenge: o.challenge, expectedOrigin: rp.origin, expectedRPID: 'localhost', requireUserVerification: true });
		expect(s).toEqual({ method: 'passkey', at: new Date(NOW) });
		expect(h.stepUps).toEqual([{ sid: ctx.sessionId, s }]);
		expect(h.passkeys.u1[0]).toMatchObject({ counter: 5, lastUsedAt: new Date(NOW) });
		expect(h.audits.at(-1)).toMatchObject({ action: 'STEP_UP_SUCCESS', data: { method: 'passkey' } });
	});

	it('a counter lower than (or equal to) the stored one is refused, audited and emailed; no step-up', async () => {
		for (const received of [3, 7]) {
			const h = harness([stored('AAAA', 7)]);
			await authenticationOptions(ctx, h.deps);
			h.verifyAuth.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: received, userVerified: true } });
			await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).rejects.toMatchObject({ status: 403, code: 'STEP_UP_FAILED' });
			expect(h.stepUps).toEqual([]);
			expect(h.passkeys.u1[0].counter).toBe(7);
			expect(h.audits.map((a) => a.action)).toEqual(['PASSKEY_COUNTER_REGRESSION', 'STEP_UP_FAILURE']);
			expect(h.audits[0].data).toMatchObject({ stored: 7, received });
			expect(h.notifyAdmins).toHaveBeenCalledTimes(1);
		}
	});

	it('authenticators that always report counter 0 keep working', async () => {
		const h = harness([stored('AAAA', 0)]);
		for (let i = 0; i < 2; i++) {
			await authenticationOptions(ctx, h.deps);
			h.verifyAuth.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 0, userVerified: true } });
			await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).resolves.toMatchObject({ method: 'passkey' });
		}
		expect(counterRegressed(0, 0)).toBe(false);
		expect(counterRegressed(0, 1)).toBe(false);
		expect(counterRegressed(1, 0)).toBe(true);
	});

	it('refuses: another user’s credential, a failed or unverified assertion, no user verification, a replayed challenge', async () => {
		const h = harness([stored('AAAA')]);
		h.passkeys.u2 = [stored('OTHER')];
		await authenticationOptions(ctx, h.deps);
		await expect(verifyAuthentication(ctx, { id: 'OTHER' }, h.deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });
		expect(h.verifyAuth).not.toHaveBeenCalled();

		await authenticationOptions(ctx, h.deps);
		h.verifyAuth.mockRejectedValueOnce(new Error('bad signature'));
		await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });

		await authenticationOptions(ctx, h.deps);
		h.verifyAuth.mockResolvedValueOnce({ verified: false, authenticationInfo: { newCounter: 1, userVerified: true } });
		await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });

		await authenticationOptions(ctx, h.deps);
		h.verifyAuth.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: 1, userVerified: false } });
		await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).rejects.toMatchObject({ code: 'STEP_UP_FAILED' });

		// No pending challenge left: the same answer again is refused before any verification.
		const calls = h.verifyAuth.mock.calls.length;
		await expect(verifyAuthentication(ctx, { id: 'AAAA' }, h.deps)).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
		expect(h.verifyAuth.mock.calls.length).toBe(calls);
		expect(h.stepUps).toEqual([]);
		expect(h.audits.filter((a) => a.action === 'STEP_UP_FAILURE').length).toBe(4);
	});

	it('a challenge from another session does not count', async () => {
		const h = harness([stored('AAAA')]);
		await authenticationOptions(ctx, h.deps);
		const other: Ctx = { ...ctx, sessionId: 'o'.repeat(64) };
		await expect(verifyAuthentication(other, { id: 'AAAA' }, h.deps)).rejects.toBeInstanceOf(PasskeyError);
		expect(h.stepUps).toEqual([]);
	});
});

describe('rename and remove (R21–R22)', () => {
	it('renames, removes one, removes all, and audits removals', async () => {
		const h = harness([stored('AAAA'), stored('BBBB')]);
		await renamePasskey(ctx, 'AAAA', 'Office iMac', h.deps);
		expect(viewPasskey(h.passkeys.u1[0]).name).toBe('Office iMac');
		await expect(renamePasskey(ctx, 'NOPE', 'x', h.deps)).rejects.toMatchObject({ status: 404 });
		await removePasskey(ctx, 'u1', 'AAAA', h.deps);
		expect(h.passkeys.u1.map((p) => p._id)).toEqual(['BBBB']);
		await expect(removePasskey(ctx, 'u1', 'AAAA', h.deps)).rejects.toMatchObject({ status: 404 });
		const admin: Ctx = { ...ctx, user: { _id: 'admin1', username: 'alejandro' } };
		expect(await removeAllPasskeys(admin, 'u1', h.deps)).toBe(1);
		expect(h.audits.filter((a) => a.action === 'PASSKEY_REMOVED').map((a) => [a.recordId, a.changedBy, (a.data as any).byAdmin])).toEqual([
			['u1', 'jacob', false],
			['u1', 'alejandro', true]
		]);
	});
});
