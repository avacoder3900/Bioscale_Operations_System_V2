import { beforeEach, describe, expect, it, vi } from 'vitest';

const findById = vi.fn();
vi.mock('$lib/server/db/connection', () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock('$lib/server/db/models/bims-signing-key', () => ({
	BimsSigningKey: { findById: (...a: unknown[]) => findById(...a) }
}));

import {
	ARM_SIG_HEADERS,
	_resetArmSigningCache,
	armCanonicalString,
	armSignedPath,
	armSigningKeyFrom,
	generateArmSigningKeyPair,
	signArmRequest,
	signArmRequestNow,
	signArmRequestWith,
	verifyArmRequest,
	type ArmRequestParts
} from './arm-signing';

const stored = generateArmSigningKeyPair();
const key = armSigningKeyFrom(stored);
const NOW = 1_765_400_000_000;

const req: ArmRequestParts = { method: 'POST', url: 'https://arm.example.com/servos/3/jog?speed=200', body: '{"delta_steps":10}' };

function signed(r: ArmRequestParts = req) {
	return signArmRequestWith(key, r, { nowMs: NOW });
}

describe('arm signing round trip', () => {
	it('verifies what it signs', () => {
		const h = signed();
		expect(Object.keys(h).sort()).toEqual(Object.values(ARM_SIG_HEADERS).sort());
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW })).toEqual({ ok: true });
	});

	it('signs only path + query, so a relative path verifies against the absolute URL', () => {
		const h = signArmRequestWith(key, { ...req, url: '/servos/3/jog?speed=200' }, { nowMs: NOW });
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW }).ok).toBe(true);
		expect(armSignedPath('https://x.trycloudflare.com/recordings/a b?x=1 2')).toBe('/recordings/a%20b?x=1%202');
	});

	it('hashes byte bodies the same as the equal string', () => {
		const bytes = new TextEncoder().encode(req.body as string);
		const h = signArmRequestWith(key, { ...req, body: bytes }, { nowMs: NOW });
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW }).ok).toBe(true);
	});

	it('GET with no body verifies', () => {
		const g = { method: 'get', url: '/servos' };
		const h = signArmRequestWith(key, g, { nowMs: NOW });
		expect(verifyArmRequest(key.publicKeyRaw, h, { method: 'GET', url: '/servos', body: '' }, { nowMs: NOW }).ok).toBe(true);
	});

	it('uses a fresh nonce each call', () => {
		expect(signed()[ARM_SIG_HEADERS.nonce]).not.toBe(signed()[ARM_SIG_HEADERS.nonce]);
	});
});

describe('arm signing tamper cases', () => {
	const h = signed();
	const cases: [string, ArmRequestParts][] = [
		['method', { ...req, method: 'PUT' }],
		['path', { ...req, url: 'https://arm.example.com/servos/4/jog?speed=200' }],
		['query', { ...req, url: 'https://arm.example.com/servos/3/jog?speed=2000' }],
		['body', { ...req, body: '{"delta_steps":1000}' }],
		['body removed', { ...req, body: undefined }]
	];
	for (const [name, r] of cases) {
		it(`rejects a changed ${name}`, () => {
			expect(verifyArmRequest(key.publicKeyRaw, h, r, { nowMs: NOW })).toEqual({ ok: false, reason: 'bad signature' });
		});
	}

	it('rejects a changed timestamp or nonce', () => {
		expect(verifyArmRequest(key.publicKeyRaw, { ...h, [ARM_SIG_HEADERS.ts]: String(NOW / 1000 + 1) }, req, { nowMs: NOW }).ok).toBe(false);
		expect(verifyArmRequest(key.publicKeyRaw, { ...h, [ARM_SIG_HEADERS.nonce]: 'AAAAAAAAAAAAAAAAAAAAAA' }, req, { nowMs: NOW }).ok).toBe(false);
	});

	it('rejects a flipped signature bit', () => {
		const sig = Buffer.from(h[ARM_SIG_HEADERS.sig], 'base64');
		sig[5] ^= 1;
		expect(verifyArmRequest(key.publicKeyRaw, { ...h, [ARM_SIG_HEADERS.sig]: sig.toString('base64') }, req, { nowMs: NOW }).ok).toBe(false);
	});

	it('rejects another key (a Pi cannot sign as BIMS)', () => {
		const other = armSigningKeyFrom(generateArmSigningKeyPair());
		const forged = signArmRequestWith(other, req, { nowMs: NOW });
		expect(verifyArmRequest(key.publicKeyRaw, forged, req, { nowMs: NOW })).toEqual({ ok: false, reason: 'unknown key' });
		// Even claiming BIMS's key id, the signature fails.
		const relabelled = { ...forged, [ARM_SIG_HEADERS.keyId]: key.keyId };
		expect(verifyArmRequest(key.publicKeyRaw, relabelled, req, { nowMs: NOW })).toEqual({ ok: false, reason: 'bad signature' });
	});

	it('rejects missing headers', () => {
		const { [ARM_SIG_HEADERS.sig]: _drop, ...rest } = h;
		expect(verifyArmRequest(key.publicKeyRaw, rest, req, { nowMs: NOW })).toEqual({ ok: false, reason: 'missing header' });
	});

	it('rejects a replayed nonce', () => {
		const seen = new Set<string>();
		const seenNonce = (n: string) => (seen.has(n) ? true : (seen.add(n), false));
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW, seenNonce }).ok).toBe(true);
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW, seenNonce })).toEqual({ ok: false, reason: 'replayed nonce' });
	});
});

describe('arm signing clock skew', () => {
	const h = signed();
	it('accepts up to 60 s either way', () => {
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW + 60_000 }).ok).toBe(true);
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW - 60_000 }).ok).toBe(true);
	});
	it('rejects 61 s either way', () => {
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW + 61_000 })).toEqual({ ok: false, reason: 'clock skew' });
		expect(verifyArmRequest(key.publicKeyRaw, h, req, { nowMs: NOW - 61_000 })).toEqual({ ok: false, reason: 'clock skew' });
	});
});

describe('canonical string', () => {
	it('is fixed (the Pi builds the same lines)', () => {
		expect(armCanonicalString({ method: 'post', path: '/a?b=1', ts: '1', nonce: 'n', keyId: 'k', bodySha256: 'h' })).toBe('bims-arm-v1\nPOST\n/a?b=1\n1\nn\nk\nh');
	});
});

describe('stored key record', () => {
	it('rejects a record whose public key does not match', () => {
		const other = generateArmSigningKeyPair();
		expect(() => armSigningKeyFrom({ ...stored, publicKey: other.publicKey })).toThrow(/inconsistent/);
	});
});

describe('signArmRequest (loader)', () => {
	beforeEach(() => {
		_resetArmSigningCache();
		findById.mockReset();
	});

	function docQuery(doc: unknown) {
		return { select: () => ({ lean: async () => doc }) };
	}

	it('returns no headers when no key is stored, and does not re-query on every call', async () => {
		findById.mockReturnValue(docQuery(null));
		expect(await signArmRequest(req)).toEqual({});
		expect(await signArmRequest(req)).toEqual({});
		expect(findById).toHaveBeenCalledTimes(1);
	});

	it('loads the key once and signs', async () => {
		findById.mockReturnValue(docQuery(stored));
		const [a, b] = await Promise.all([signArmRequest(req), signArmRequest(req)]);
		await signArmRequest(req);
		expect(findById).toHaveBeenCalledTimes(1);
		expect(findById).toHaveBeenCalledWith('arm-pi');
		expect(verifyArmRequest(key.publicKeyRaw, a as Record<string, string>, req).ok).toBe(true);
		expect(verifyArmRequest(key.publicKeyRaw, b as Record<string, string>, req).ok).toBe(true);
	});

	it('never throws when the DB read fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		findById.mockImplementation(() => {
			throw new Error('db down');
		});
		expect(await signArmRequest(req)).toEqual({});
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});
});

describe('signArmRequestNow (never waits)', () => {
	beforeEach(() => {
		_resetArmSigningCache();
		findById.mockReset();
	});

	it('goes unsigned while the key loads in the background, then signs', async () => {
		let release: (doc: unknown) => void = () => {};
		findById.mockReturnValue({ select: () => ({ lean: () => new Promise((r) => (release = r)) }) });
		expect(signArmRequestNow(req)).toEqual({});
		await vi.waitFor(() => expect(findById).toHaveBeenCalledTimes(1));
		release(stored);
		await signArmRequest(req); // let the background load settle
		const h = signArmRequestNow(req);
		expect(verifyArmRequest(key.publicKeyRaw, h as Record<string, string>, req).ok).toBe(true);
		expect(findById).toHaveBeenCalledTimes(1);
	});

	it('stays unsigned without re-querying when no key is stored', async () => {
		findById.mockReturnValue({ select: () => ({ lean: async () => null }) });
		expect(signArmRequestNow(req)).toEqual({});
		await signArmRequest(req);
		expect(signArmRequestNow(req)).toEqual({});
		expect(findById).toHaveBeenCalledTimes(1);
	});
});
