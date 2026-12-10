/**
 * Per-Pi keys, the pure half (no SvelteKit imports, so scripts can use it):
 * the signed text, key parsing and generation, and the reference signer that
 * services/robot-arm/src/server/arm_identity.py matches byte for byte.
 * Who is calling is decided in arm-pi-auth.ts.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { armBodyHash, armKeyIdFor, armSignedPath, type ArmRequestParts } from './arm-signing';

export const ARM_PI_SIGNATURE_VERSION = 'arm-bims-v1';
export const ARM_PI_MAX_SKEW_S = 60;

export const ARM_PI_HEADERS = {
	device: 'x-arm-device',
	ts: 'x-arm-ts',
	nonce: 'x-arm-nonce',
	keyId: 'x-arm-key-id',
	sig: 'x-arm-sig'
} as const;

export type ArmPiAuthMode = 'either' | 'signed';

/** A Pi's deviceId: what x-arm-device carries and robot_arm_sets.armPi.deviceId holds. */
export const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const TS_RE = /^\d{1,12}$/;

// DER prefixes around a raw 32-byte Ed25519 key (RFC 8410).
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function armPiCanonicalString(p: {
	method: string;
	path: string;
	ts: string;
	nonce: string;
	keyId: string;
	deviceId: string;
	bodySha256: string;
}): string {
	return [ARM_PI_SIGNATURE_VERSION, p.method.toUpperCase(), p.path, p.ts, p.nonce, p.keyId, p.deviceId, p.bodySha256].join('\n');
}

/** Raw 32-byte public key from its base64 form; null when it is not one. */
export function parseArmPiPublicKey(b64: string | null | undefined): Buffer | null {
	if (!b64 || !/^[A-Za-z0-9+/]{42,43}=?$/.test(b64.trim())) return null;
	const raw = Buffer.from(b64.trim(), 'base64');
	if (raw.length !== 32) return null;
	try {
		publicKeyObject(raw);
	} catch {
		return null;
	}
	return raw;
}

export function publicKeyObject(raw: Uint8Array): KeyObject {
	return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });
}

/** A Pi key pair: `seed` is the 32-byte private seed (base64), the form the Pi keeps in its key file. */
export function generateArmPiKeyPair(): { keyId: string; publicKey: string; seed: string } {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_ED25519_PREFIX.length);
	const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_ED25519_PREFIX.length);
	return { keyId: armKeyIdFor(raw), publicKey: Buffer.from(raw).toString('base64'), seed: Buffer.from(seed).toString('base64') };
}

/** The public half of a seed (base64 both ways). */
export function armPiPublicKeyFromSeed(seedB64: string): string {
	const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedB64, 'base64')]), format: 'der', type: 'pkcs8' });
	return Buffer.from(createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(SPKI_ED25519_PREFIX.length)).toString('base64');
}

/**
 * Sign as a Pi would (tests, and the reference for arm_identity.py). Ed25519 is
 * deterministic, so the same seed, ts and nonce give the same signature in both.
 */
export function signArmPiRequestWith(
	seedB64: string,
	deviceId: string,
	req: ArmRequestParts,
	opts: { nowMs?: number; nonce?: string } = {}
): Record<(typeof ARM_PI_HEADERS)[keyof typeof ARM_PI_HEADERS], string> {
	const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedB64, 'base64')]), format: 'der', type: 'pkcs8' });
	const raw = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(SPKI_ED25519_PREFIX.length);
	const keyId = armKeyIdFor(raw);
	const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
	const nonce = opts.nonce ?? randomBytes(16).toString('base64url');
	const msg = armPiCanonicalString({ method: req.method, path: armSignedPath(req.url), ts, nonce, keyId, deviceId, bodySha256: armBodyHash(req.body) });
	return {
		[ARM_PI_HEADERS.device]: deviceId,
		[ARM_PI_HEADERS.ts]: ts,
		[ARM_PI_HEADERS.nonce]: nonce,
		[ARM_PI_HEADERS.keyId]: keyId,
		[ARM_PI_HEADERS.sig]: sign(null, Buffer.from(msg, 'utf8'), priv).toString('base64')
	};
}
