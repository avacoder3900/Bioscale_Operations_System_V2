/**
 * The floor write API's request signature (2026-12-11), the pure half: no
 * SvelteKit imports, so scripts and the floor client use it too.
 *
 * Each floor device (the lab iMac first) holds its own Ed25519 private key in a
 * file (FLOOR_DEVICE_KEY_FILE). The cloud stores only the public half, in the
 * `floor_devices` row. Same scheme and helpers as the arm Pis (arm-pi-keys.ts).
 *
 * What the device signs, one field per line (UTF-8), the arm-bims-v1 layout:
 *
 *   floor-api-v1
 *   <METHOD upper case>
 *   <path + query, as sent>
 *   <x-floor-ts: unix seconds>
 *   <x-floor-nonce: 16 random bytes, base64url>
 *   <x-floor-key-id: first 16 hex of sha256(raw public key)>
 *   <x-floor-device: the device id, e.g. imac>
 *   <sha256 hex of the body bytes>
 */
import { randomBytes, sign, verify } from 'node:crypto';
import { NONCE_RE, TS_RE, armBodyHash, armKeyIdFor, armSignedPath, publicKeyObject, rawPublicKey, type ArmBody } from '../arm-signing';
import { generateArmPiKeyPair, parseArmPiPublicKey, seedPrivateKey } from '../arm-pi-keys';
import { FLOOR_ID_RE } from '../floor/scope';

export { NONCE_RE, TS_RE };

export const FLOOR_API_SIGNATURE_VERSION = 'floor-api-v1';
export const FLOOR_API_MAX_SKEW_S = 60;

export const FLOOR_API_HEADERS = {
	device: 'x-floor-device',
	ts: 'x-floor-ts',
	nonce: 'x-floor-nonce',
	keyId: 'x-floor-key-id',
	sig: 'x-floor-sig'
} as const;

export type FloorApiSignatureHeaders = Record<(typeof FLOOR_API_HEADERS)[keyof typeof FLOOR_API_HEADERS], string>;

/** A floor device id: the same short lower-case name as FLOOR_ID (`imac`). */
export const FLOOR_DEVICE_ID_RE = FLOOR_ID_RE;

/** What the device key file holds (JSON). `seed` is the 32-byte private seed, base64. */
export interface FloorDeviceKeyFile {
	v: 1;
	device: string;
	keyId: string;
	publicKey: string;
	seed: string;
}

export function floorApiCanonicalString(p: { method: string; path: string; ts: string; nonce: string; keyId: string; device: string; bodySha256: string }): string {
	return [FLOOR_API_SIGNATURE_VERSION, p.method.toUpperCase(), p.path, p.ts, p.nonce, p.keyId, p.device, p.bodySha256].join('\n');
}

/** A new device key, as scripts/floor-device-key.ts writes it. */
export function generateFloorDeviceKey(device: string): FloorDeviceKeyFile {
	if (!FLOOR_DEVICE_ID_RE.test(device)) throw new Error('Bad Device Id');
	const k = generateArmPiKeyPair();
	return { v: 1, device, keyId: k.keyId, publicKey: k.publicKey, seed: k.seed };
}

/** The key file's contents checked: the seed must give the stored public key and key id. Throws on anything else. */
export function parseFloorDeviceKey(text: string): FloorDeviceKeyFile {
	let raw: Partial<FloorDeviceKeyFile>;
	try {
		raw = JSON.parse(text) as Partial<FloorDeviceKeyFile>;
	} catch {
		throw new Error('Device Key File Unreadable');
	}
	if (raw?.v !== 1 || typeof raw.device !== 'string' || !FLOOR_DEVICE_ID_RE.test(raw.device) || typeof raw.seed !== 'string') {
		throw new Error('Device Key File Unreadable');
	}
	const pub = rawPublicKey(seedPrivateKey(raw.seed));
	if (pub.toString('base64') !== raw.publicKey || armKeyIdFor(pub) !== raw.keyId) throw new Error('Device Key File Inconsistent');
	return raw as FloorDeviceKeyFile;
}

/** The key id of a stored base64 public key; null when it is not an Ed25519 public key. */
export function floorKeyIdOf(publicKeyB64: string | null | undefined): string | null {
	const raw = parseArmPiPublicKey(publicKeyB64);
	return raw ? armKeyIdFor(raw) : null;
}

/** Signs one request as the device. */
export function signFloorApiRequest(
	key: Pick<FloorDeviceKeyFile, 'device' | 'keyId' | 'seed'>,
	req: { method: string; url: string; body?: ArmBody },
	opts: { nowMs?: number; nonce?: string } = {}
): FloorApiSignatureHeaders {
	const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
	const nonce = opts.nonce ?? randomBytes(16).toString('base64url');
	const msg = floorApiCanonicalString({
		method: req.method,
		path: armSignedPath(req.url),
		ts,
		nonce,
		keyId: key.keyId,
		device: key.device,
		bodySha256: armBodyHash(req.body)
	});
	return {
		[FLOOR_API_HEADERS.device]: key.device,
		[FLOOR_API_HEADERS.ts]: ts,
		[FLOOR_API_HEADERS.nonce]: nonce,
		[FLOOR_API_HEADERS.keyId]: key.keyId,
		[FLOOR_API_HEADERS.sig]: sign(null, Buffer.from(msg, 'utf8'), seedPrivateKey(key.seed)).toString('base64')
	};
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/** The header shapes, before any database read. */
export function checkFloorApiHeaderShapes(h: (name: string) => string): SignatureCheck {
	const device = h(FLOOR_API_HEADERS.device);
	const ts = h(FLOOR_API_HEADERS.ts);
	const nonce = h(FLOOR_API_HEADERS.nonce);
	const keyId = h(FLOOR_API_HEADERS.keyId);
	const sig = h(FLOOR_API_HEADERS.sig);
	if (!device || !ts || !nonce || !keyId || !sig) return { ok: false, reason: 'missing header' };
	if (!FLOOR_DEVICE_ID_RE.test(device)) return { ok: false, reason: 'bad device id' };
	if (!TS_RE.test(ts)) return { ok: false, reason: 'bad ts' };
	if (!NONCE_RE.test(nonce)) return { ok: false, reason: 'bad nonce' };
	if (!/^[0-9a-f]{16}$/.test(keyId)) return { ok: false, reason: 'bad key id' };
	if (sig.length > 200) return { ok: false, reason: 'bad signature' };
	return { ok: true };
}

/**
 * The signature against a device's stored public key: key id, time window and
 * signature (the nonce memory is the caller's). Never throws.
 */
export function verifyFloorApiSignature(
	publicKeyB64: string,
	h: (name: string) => string,
	req: { method: string; url: string; body: ArmBody },
	nowMs: number
): SignatureCheck {
	const shape = checkFloorApiHeaderShapes(h);
	if (!shape.ok) return shape;
	const raw = parseArmPiPublicKey(publicKeyB64);
	if (!raw) return { ok: false, reason: 'device key unreadable' };
	const keyId = h(FLOOR_API_HEADERS.keyId);
	if (keyId !== armKeyIdFor(raw)) return { ok: false, reason: 'unknown key' };
	const ts = h(FLOOR_API_HEADERS.ts);
	if (Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > FLOOR_API_MAX_SKEW_S) return { ok: false, reason: 'clock skew' };
	const msg = floorApiCanonicalString({
		method: req.method,
		path: armSignedPath(req.url),
		ts,
		nonce: h(FLOOR_API_HEADERS.nonce),
		keyId,
		device: h(FLOOR_API_HEADERS.device),
		bodySha256: armBodyHash(req.body)
	});
	try {
		if (verify(null, Buffer.from(msg, 'utf8'), publicKeyObject(raw), Buffer.from(h(FLOOR_API_HEADERS.sig), 'base64'))) return { ok: true };
	} catch {
		/* a malformed signature is a bad one */
	}
	return { ok: false, reason: 'bad signature' };
}
