/**
 * Which arm Pi is calling BIMS (LINES-DESIGN Step 5 + per-Pi keys, 2026-12-10).
 *
 * Each Robot Arm Set's Pi holds its own Ed25519 private key; BIMS stores only
 * the public half on the Set row (`armPi.publicKey`). The Pi signs every call it
 * makes to BIMS, so BIMS knows which Pi is calling from the key, not from a
 * header anyone could type. (The other direction, BIMS to Pi, is arm-signing.ts.)
 *
 * Why a key pair and not a per-Pi shared secret: BIMS then holds nothing secret
 * for a Pi (a database leak cannot be used to act as a Pi), it is the same
 * scheme and code as arm-signing.ts, and a signature binds the body, path and
 * time, so a captured call cannot be edited or replayed.
 *
 * What the Pi signs, one field per line (UTF-8), services/robot-arm/src/server/arm_identity.py:
 *
 *   arm-bims-v1
 *   <METHOD upper case>
 *   <path + query, as sent>
 *   <x-arm-ts: unix seconds>
 *   <x-arm-nonce: 16 random bytes, base64url>
 *   <x-arm-key-id: first 16 hex of sha256(raw public key)>
 *   <x-arm-device: the Pi's deviceId>
 *   <sha256 hex of the body bytes>
 *
 * Who a caller is (authenticateArmPi):
 *
 *   1. Signed (x-arm-sig present) and valid: the Set whose public key signed it.
 *      x-arm-device must be that Set's armPi.deviceId. A timestamp more than 60 s
 *      off, or a nonce this instance already took, is refused.
 *   2. Otherwise the shared ROBOT_ARM_API_KEY (mode "either", the default), as
 *      every Pi calls today. The shared key can only ever be Set 1 (the default
 *      Set): a missing x-arm-device means Set 1 while one Set exists; naming
 *      Set 1's deviceId means Set 1; naming any other Set is refused (that Pi must
 *      sign); an unknown deviceId is refused. Once a second Set exists a missing
 *      header is refused too (LINES-DESIGN Risks). With no Set row at all the
 *      caller gets set null, which every caller reads as today's ids.
 *   ARM_PI_AUTH_MODE=signed (env) drops step 2: only signed calls get in.
 *
 * In mode "either" a signature that fails falls back to the shared key, like the
 * Pi's own bims_auth.py, so a key BIMS has not been told about yet cuts nothing off.
 *
 * Cost per call: nothing extra for an unsigned call; a signed call adds one
 * sha256 of the body and one Ed25519 verify (tens of µs). The Sets and their keys
 * are read from Mongo at most every 5 minutes per instance (an unknown key id
 * re-reads at most every 30 s). Nonces are remembered in memory per instance:
 * no database write per call (LOCAL-FIRST-1). Warnings: one line per reason per
 * minute, with a count of the lines held back; nothing is logged on success.
 */
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify, createPrivateKey, type KeyObject } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { armBodyHash, armKeyIdFor, armSignedPath, type ArmRequestParts } from './arm-signing';
import { isArmPiKey } from './arm-pi-key';
import { listRobotArmSets, type RobotArmSetLike } from './robot-arm-set';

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
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TS_RE = /^\d{1,12}$/;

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

function publicKeyObject(raw: Uint8Array): KeyObject {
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

/** Nonces taken in the last `ttlMs`, at most `max` (oldest dropped first). Per instance. */
export class NonceMemory {
	private seen = new Map<string, number>();
	constructor(
		private ttlMs: number,
		private max = 20_000
	) {}
	/** True when `nonce` was already taken (a replay); otherwise remembers it. */
	seenOrAdd(nonce: string, nowMs: number): boolean {
		for (const [n, expiry] of this.seen) {
			if (expiry > nowMs && this.seen.size < this.max) break;
			this.seen.delete(n);
		}
		if (this.seen.has(nonce)) return true;
		this.seen.set(nonce, nowMs + this.ttlMs);
		return false;
	}
	get size(): number {
		return this.seen.size;
	}
}

export type ArmPiCaller =
	| { ok: true; via: 'signature' | 'shared-key'; set: RobotArmSetLike | null; deviceId: string | null }
	| { ok: false; status: 401 | 403; error: string };

export interface ArmPiAuthDeps {
	mode(): ArmPiAuthMode;
	sharedKeyOk(request: Request): boolean;
	/** Every active Set by number (cached by the caller). */
	listSets(): Promise<RobotArmSetLike[]>;
	/** Active Sets that have a public key, read fresh (this module caches them). */
	keyedSets(): Promise<RobotArmSetLike[]>;
	nowMs(): number;
	warn(line: string): void;
}

export const KEY_INDEX_MS = 5 * 60_000;
export const KEY_INDEX_RETRY_MS = 30_000;
export const WARN_EVERY_MS = 60_000;

interface KeyEntry {
	set: RobotArmSetLike;
	key: KeyObject;
}

export function createArmPiAuthenticator(deps: ArmPiAuthDeps) {
	const nonces = new NonceMemory((2 * ARM_PI_MAX_SKEW_S + 1) * 1000);
	let index: { keys: Map<string, KeyEntry>; at: number } | null = null;
	let loading: Promise<Map<string, KeyEntry>> | null = null;
	const warned = new Map<string, { at: number; held: number }>();

	function warn(reason: string, line: string): void {
		const now = deps.nowMs();
		const w = warned.get(reason);
		if (w && now - w.at < WARN_EVERY_MS) {
			w.held++;
			return;
		}
		warned.set(reason, { at: now, held: 0 });
		deps.warn(`[arm-pi-auth] ${line}${w?.held ? ` (+${w.held} held back)` : ''}`);
	}

	async function loadIndex(): Promise<Map<string, KeyEntry>> {
		loading ??= (async () => {
			const keys = new Map<string, KeyEntry>();
			try {
				for (const set of await deps.keyedSets()) {
					const raw = parseArmPiPublicKey(set.armPi?.publicKey);
					if (!raw) {
						if (set.armPi?.publicKey) warn(`badkey:${set._id}`, `Set ${set.number} has a malformed armPi.publicKey; ignored`);
						continue;
					}
					keys.set(armKeyIdFor(raw), { set, key: publicKeyObject(raw) });
				}
				index = { keys, at: deps.nowMs() };
			} catch (err) {
				warn('index', `Set keys not read: ${err instanceof Error ? err.message : String(err)}`);
				// Keep what we had; retry after KEY_INDEX_RETRY_MS.
				index = { keys: index?.keys ?? keys, at: deps.nowMs() - KEY_INDEX_MS + KEY_INDEX_RETRY_MS };
			}
			return index.keys;
		})().finally(() => {
			loading = null;
		});
		return loading;
	}

	async function keyFor(keyId: string): Promise<KeyEntry | null> {
		const now = deps.nowMs();
		let keys = index && now - index.at < KEY_INDEX_MS ? index.keys : await loadIndex();
		if (!keys.has(keyId) && index && now - index.at >= KEY_INDEX_RETRY_MS) keys = await loadIndex();
		return keys.get(keyId) ?? null;
	}

	/** The Set that signed this call, or why not. Never throws. */
	async function verifySigned(request: Request): Promise<{ ok: true; set: RobotArmSetLike } | { ok: false; reason: string }> {
		const h = (n: string) => request.headers.get(n) ?? '';
		const ts = h(ARM_PI_HEADERS.ts);
		const nonce = h(ARM_PI_HEADERS.nonce);
		const keyId = h(ARM_PI_HEADERS.keyId);
		const sig = h(ARM_PI_HEADERS.sig);
		const deviceId = h(ARM_PI_HEADERS.device);
		if (!ts || !nonce || !keyId || !sig || !deviceId) return { ok: false, reason: 'missing header' };
		if (!TS_RE.test(ts)) return { ok: false, reason: 'bad ts' };
		if (!NONCE_RE.test(nonce)) return { ok: false, reason: 'bad nonce' };
		if (!DEVICE_ID_RE.test(deviceId)) return { ok: false, reason: 'bad device id' };
		const now = deps.nowMs();
		if (Math.abs(Math.floor(now / 1000) - Number(ts)) > ARM_PI_MAX_SKEW_S) return { ok: false, reason: 'clock skew' };
		const entry = await keyFor(keyId);
		if (!entry) return { ok: false, reason: 'unknown key' };
		let body: Uint8Array;
		try {
			body = new Uint8Array(await request.clone().arrayBuffer());
		} catch {
			return { ok: false, reason: 'body not readable' };
		}
		const msg = armPiCanonicalString({ method: request.method, path: armSignedPath(request.url), ts, nonce, keyId, deviceId, bodySha256: armBodyHash(body) });
		let good = false;
		try {
			good = verify(null, Buffer.from(msg, 'utf8'), entry.key, Buffer.from(sig, 'base64'));
		} catch {
			good = false;
		}
		if (!good) return { ok: false, reason: 'bad signature' };
		if (deviceId !== entry.set.armPi.deviceId) return { ok: false, reason: 'device mismatch' };
		// Only a verified nonce is remembered, so junk cannot fill the memory.
		if (nonces.seenOrAdd(nonce, now)) return { ok: false, reason: 'replayed nonce' };
		return { ok: true, set: entry.set };
	}

	/** Who is calling. Routes answer `{ error }` with `status` when ok is false. */
	async function authenticate(request: Request): Promise<ArmPiCaller> {
		const mode = deps.mode();
		const header = request.headers.get(ARM_PI_HEADERS.device)?.trim() || null;

		if (request.headers.has(ARM_PI_HEADERS.sig)) {
			const v = await verifySigned(request);
			if (v.ok) return { ok: true, via: 'signature', set: v.set, deviceId: v.set.armPi.deviceId };
			const fallback = mode === 'either' && deps.sharedKeyOk(request);
			warn(`sig:${v.reason}`, `signature refused (${v.reason}) from ${header ?? 'no device'}${fallback ? '; shared key used' : ''}`);
			if (!fallback) return { ok: false, status: 401, error: 'Unauthorized' };
		} else {
			if (mode === 'signed') return { ok: false, status: 401, error: 'Unauthorized' };
			if (!deps.sharedKeyOk(request)) return { ok: false, status: 401, error: 'Unauthorized' };
		}

		// The shared key: Set 1 or nothing.
		if (header !== null && !DEVICE_ID_RE.test(header)) return { ok: false, status: 403, error: 'Bad x-arm-device.' };
		const sets = await deps.listSets();
		if (!sets.length) return { ok: true, via: 'shared-key', set: null, deviceId: header };
		const first = sets[0];
		if (header === null) {
			if (sets.length === 1) return { ok: true, via: 'shared-key', set: first, deviceId: null };
			warn('nohdr', 'shared-key call without x-arm-device refused: more than one Robot Arm Set exists');
			return { ok: false, status: 403, error: 'x-arm-device is required once more than one Robot Arm Set exists.' };
		}
		if (header === first.armPi.deviceId) return { ok: true, via: 'shared-key', set: first, deviceId: header };
		if (sets.some((s) => s.armPi.deviceId === header)) {
			warn(`unsigned:${header}`, `unsigned call as ${header} refused: only Set ${first.number}'s Pi may use the shared key`);
			return { ok: false, status: 403, error: 'This Pi must sign its calls.' };
		}
		warn(`unknown:${header}`, `unknown x-arm-device ${header} refused`);
		return { ok: false, status: 403, error: 'Unknown x-arm-device.' };
	}

	return { authenticate, verifySigned, _nonces: nonces };
}

async function keyedSetsFromDb(): Promise<RobotArmSetLike[]> {
	const { connectDB } = await import('./db/connection');
	const { RobotArmSet } = await import('./db/models');
	await connectDB();
	const rows = await RobotArmSet.find({ active: { $ne: false }, 'armPi.publicKey': { $nin: [null, ''] } })
		.sort({ number: 1 })
		.lean();
	return JSON.parse(JSON.stringify(rows)) as RobotArmSetLike[];
}

export function armPiAuthMode(): ArmPiAuthMode {
	return (env.ARM_PI_AUTH_MODE ?? '').trim().toLowerCase() === 'signed' ? 'signed' : 'either';
}

let instance: ReturnType<typeof createArmPiAuthenticator> | null = null;

/** Who is calling: the Set whose Pi signed the call, or Set 1 on the shared key. See the module comment. */
export function authenticateArmPi(request: Request): Promise<ArmPiCaller> {
	instance ??= createArmPiAuthenticator({
		mode: armPiAuthMode,
		sharedKeyOk: isArmPiKey,
		listSets: listRobotArmSets,
		keyedSets: keyedSetsFromDb,
		nowMs: () => Date.now(),
		warn: (line) => console.warn(line)
	});
	return instance.authenticate(request);
}

/** Tests only. */
export function _resetArmPiAuth(): void {
	instance = null;
}
