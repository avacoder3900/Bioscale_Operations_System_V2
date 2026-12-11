/**
 * ARM-SIGN-1 (2026-12-10): BIMS proves itself to each arm Pi with one Ed25519
 * signing key.
 *
 * BIMS holds the private key (Mongo `bims_signing_keys`, `_id: 'arm-pi'`,
 * written once by scripts/arm-signing-key.ts). Each Pi holds only the public
 * key and checks every call (services/robot-arm/src/server/bims_auth.py). No
 * per-Pi secret lives in BIMS, and a stolen Pi cannot sign as BIMS.
 *
 * What is signed, one field per line (UTF-8):
 *
 *   bims-arm-v1
 *   <METHOD upper case>
 *   <path + query, exactly as sent on the wire>
 *   <x-bims-ts: unix seconds>
 *   <x-bims-nonce: 16 random bytes, base64url>
 *   <x-bims-key-id>
 *   <sha256 hex of the body bytes; of nothing when there is no body>
 *
 * Headers sent: x-bims-ts, x-bims-nonce, x-bims-key-id, x-bims-sig (base64).
 * The Pi rejects a timestamp more than 60 s off and a nonce it has already
 * seen in that window.
 *
 * Transition: BIMS keeps sending x-api-key too. A Pi in mode "either" takes the
 * key or a valid signature; mode "signed" takes only the signature. With no key
 * in Mongo, signArmRequest returns {} and calls go out exactly as before.
 *
 * Cost: one Ed25519 sign (~tens of µs) + one sha256 of the body per call. The
 * key is read from Mongo once per server instance (a missing key is re-checked
 * at most every 5 minutes).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';

export const ARM_SIGNING_KEY_DOC_ID = 'arm-pi';
export const ARM_SIGNATURE_VERSION = 'bims-arm-v1';
export const ARM_SIGNATURE_MAX_SKEW_S = 60;

export const ARM_SIG_HEADERS = {
	ts: 'x-bims-ts',
	nonce: 'x-bims-nonce',
	keyId: 'x-bims-key-id',
	sig: 'x-bims-sig'
} as const;

export type ArmBody = string | Uint8Array | ArrayBuffer | null | undefined;

export interface ArmRequestParts {
	method: string;
	/** Absolute URL or a path (+ query). Only the path and query are signed. */
	url: string;
	body?: ArmBody;
}

export interface ArmSigningKey {
	keyId: string;
	privateKey: KeyObject;
	/** Raw 32-byte public key. */
	publicKeyRaw: Buffer;
}

export type ArmSignatureHeaders = Record<(typeof ARM_SIG_HEADERS)[keyof typeof ARM_SIG_HEADERS], string>;

// DER prefix around a raw 32-byte Ed25519 public key (RFC 8410).
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** x-*-nonce and x-*-ts as both signed schemes send them (this one and the Pi's, arm-pi-keys.ts). */
export const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const TS_RE = /^\d{1,12}$/;

/** A KeyObject for a raw 32-byte Ed25519 public key. */
export function publicKeyObject(raw: Uint8Array): KeyObject {
	return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });
}

/** The raw 32-byte public key of an Ed25519 key (public, or private: its public half). */
export function rawPublicKey(key: KeyObject): Buffer {
	const pub = key.type === 'private' ? createPublicKey(key) : key;
	return Buffer.from(pub.export({ format: 'der', type: 'spki' }).subarray(SPKI_ED25519_PREFIX.length));
}

/** First 16 hex of sha256(raw public key). */
export function armKeyIdFor(publicKeyRaw: Uint8Array): string {
	return createHash('sha256').update(publicKeyRaw).digest('hex').slice(0, 16);
}

/** Path + query as fetch puts it on the wire (WHATWG URL serialisation). */
export function armSignedPath(url: string): string {
	const u = new URL(url, 'http://arm.invalid');
	return u.pathname + u.search;
}

function bodyBytes(body: ArmBody): Buffer {
	if (body === null || body === undefined) return Buffer.alloc(0);
	if (typeof body === 'string') return Buffer.from(body, 'utf8');
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

export function armBodyHash(body: ArmBody): string {
	return createHash('sha256').update(bodyBytes(body)).digest('hex');
}

export function armCanonicalString(p: { method: string; path: string; ts: string; nonce: string; keyId: string; bodySha256: string }): string {
	return [ARM_SIGNATURE_VERSION, p.method.toUpperCase(), p.path, p.ts, p.nonce, p.keyId, p.bodySha256].join('\n');
}

/** Sign with a given key (pure; tests and the loader-backed signArmRequest use it). */
export function signArmRequestWith(
	key: ArmSigningKey,
	req: ArmRequestParts,
	opts: { nowMs?: number; nonce?: string } = {}
): ArmSignatureHeaders {
	const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
	const nonce = opts.nonce ?? randomBytes(16).toString('base64url');
	const msg = armCanonicalString({
		method: req.method,
		path: armSignedPath(req.url),
		ts,
		nonce,
		keyId: key.keyId,
		bodySha256: armBodyHash(req.body)
	});
	const sig = sign(null, Buffer.from(msg, 'utf8'), key.privateKey).toString('base64');
	return { [ARM_SIG_HEADERS.ts]: ts, [ARM_SIG_HEADERS.nonce]: nonce, [ARM_SIG_HEADERS.keyId]: key.keyId, [ARM_SIG_HEADERS.sig]: sig };
}

/**
 * Reference verifier, the same checks bims_auth.py makes on the Pi (minus the
 * nonce memory, which the caller passes as `seenNonce`). Used by the tests; also
 * the one to reuse if another Node service (the floor server) ever verifies.
 */
export function verifyArmRequest(
	publicKeyRaw: Uint8Array,
	headers: Record<string, string | undefined>,
	req: ArmRequestParts,
	opts: { nowMs?: number; maxSkewS?: number; seenNonce?: (nonce: string) => boolean } = {}
): { ok: true } | { ok: false; reason: string } {
	const ts = headers[ARM_SIG_HEADERS.ts];
	const nonce = headers[ARM_SIG_HEADERS.nonce];
	const keyId = headers[ARM_SIG_HEADERS.keyId];
	const sig = headers[ARM_SIG_HEADERS.sig];
	if (!ts || !nonce || !keyId || !sig) return { ok: false, reason: 'missing header' };
	if (!TS_RE.test(ts)) return { ok: false, reason: 'bad ts' };
	if (!NONCE_RE.test(nonce)) return { ok: false, reason: 'bad nonce' };
	if (keyId !== armKeyIdFor(publicKeyRaw)) return { ok: false, reason: 'unknown key' };
	const skew = Math.abs(Math.floor((opts.nowMs ?? Date.now()) / 1000) - Number(ts));
	if (skew > (opts.maxSkewS ?? ARM_SIGNATURE_MAX_SKEW_S)) return { ok: false, reason: 'clock skew' };
	const msg = armCanonicalString({ method: req.method, path: armSignedPath(req.url), ts, nonce, keyId, bodySha256: armBodyHash(req.body) });
	let good = false;
	try {
		good = verify(null, Buffer.from(msg, 'utf8'), publicKeyObject(publicKeyRaw), Buffer.from(sig, 'base64'));
	} catch {
		good = false;
	}
	if (!good) return { ok: false, reason: 'bad signature' };
	if (opts.seenNonce?.(nonce)) return { ok: false, reason: 'replayed nonce' };
	return { ok: true };
}

/** A fresh key pair, as the one-time script stores it. */
export function generateArmSigningKeyPair(): { keyId: string; publicKey: string; privateKeyPkcs8: string } {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const raw = rawPublicKey(publicKey);
	return {
		keyId: armKeyIdFor(raw),
		publicKey: raw.toString('base64'),
		privateKeyPkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
	};
}

/** Build the in-memory key from the stored fields. Throws on a malformed record. */
export function armSigningKeyFrom(doc: { keyId: string; publicKey: string; privateKeyPkcs8: string }): ArmSigningKey {
	const privateKey = createPrivateKey({ key: Buffer.from(doc.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8' });
	if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('arm signing key is not Ed25519');
	const publicKeyRaw = rawPublicKey(privateKey);
	if (publicKeyRaw.toString('base64') !== doc.publicKey || armKeyIdFor(publicKeyRaw) !== doc.keyId) {
		throw new Error('arm signing key record is inconsistent (public key or key id does not match the private key)');
	}
	return { keyId: doc.keyId, privateKey, publicKeyRaw };
}

// ------------------------------------------------------------ loader + cache

const MISSING_RECHECK_MS = 5 * 60_000;

let cached: ArmSigningKey | null = null;
let missingUntil = 0;
let loading: Promise<ArmSigningKey | null> | null = null;
let lastLoadErrorLog = 0;

async function loadKey(): Promise<ArmSigningKey | null> {
	const { connectDB } = await import('$lib/server/db/connection');
	const { BimsSigningKey } = await import('$lib/server/db/models/bims-signing-key');
	await connectDB();
	const doc = (await BimsSigningKey.findById(ARM_SIGNING_KEY_DOC_ID).select('+privateKeyPkcs8').lean()) as {
		keyId: string;
		publicKey: string;
		privateKeyPkcs8: string;
	} | null;
	return doc ? armSigningKeyFrom(doc) : null;
}

/** The cached key, loading it once per instance. null = none stored (or it could not be read). */
export async function getArmSigningKey(): Promise<ArmSigningKey | null> {
	if (cached) return cached;
	if (Date.now() < missingUntil) return null;
	loading ??= loadKey()
		.then((k) => {
			cached = k;
			if (!k) missingUntil = Date.now() + MISSING_RECHECK_MS;
			return k;
		})
		.catch((err: unknown) => {
			missingUntil = Date.now() + MISSING_RECHECK_MS;
			if (Date.now() - lastLoadErrorLog > MISSING_RECHECK_MS) {
				lastLoadErrorLog = Date.now();
				console.warn('[arm-signing] key not loaded, Pi calls go unsigned:', err instanceof Error ? err.message : String(err));
			}
			return null;
		})
		.finally(() => {
			loading = null;
		});
	return loading;
}

/** signArmRequestWith, or {} (logged at most every 5 minutes) when signing fails. */
function signQuietly(key: ArmSigningKey, req: ArmRequestParts): Partial<ArmSignatureHeaders> {
	try {
		return signArmRequestWith(key, req);
	} catch (err) {
		if (Date.now() - lastLoadErrorLog > MISSING_RECHECK_MS) {
			lastLoadErrorLog = Date.now();
			console.warn('[arm-signing] sign failed, call goes unsigned:', err instanceof Error ? err.message : String(err));
		}
		return {};
	}
}

/**
 * Headers proving this call comes from BIMS. Merge them into the Pi request's
 * headers next to x-api-key. Returns {} when no key is stored (the call then
 * relies on x-api-key alone, as before). Never throws.
 */
export async function signArmRequest(req: ArmRequestParts): Promise<Partial<ArmSignatureHeaders>> {
	const key = await getArmSigningKey();
	return key ? signQuietly(key, req) : {};
}

/**
 * Like signArmRequest, but never waits: with the key already loaded it signs at
 * once; otherwise it starts loading the key in the background and this call goes
 * unsigned (x-api-key alone, accepted while the Pi runs BIMS_AUTH_MODE=either).
 * An arm call is never delayed by a database read. Never throws.
 */
export function signArmRequestNow(req: ArmRequestParts): Partial<ArmSignatureHeaders> {
	if (!cached) {
		void getArmSigningKey();
		return {};
	}
	return signQuietly(cached, req);
}

/** Tests only: forget the cached key. */
export function _resetArmSigningCache(): void {
	cached = null;
	missingUntil = 0;
	loading = null;
	lastLoadErrorLog = 0;
}
