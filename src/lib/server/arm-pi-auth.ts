/**
 * Which arm Pi is calling BIMS (ROBOT-ARM-SETS-DESIGN Step 5 + per-Pi keys, 2026-12-10).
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
 *      header is refused too (ROBOT-ARM-SETS-DESIGN Risks). With no Set row at all the
 *      caller gets set null, which every caller reads as today's ids.
 *   3. Routes that took the agent key before per-Pi keys (changes, chute-scans, the
 *      session webhook) pass `agentKey: true`: in mode "either" the agent key still
 *      gets in with set null (the default Set), exactly as before.
 *
 * Mode "signed" drops steps 2 and 3: only a valid signature gets in, everything
 * else is 401 with one `[arm-pi-auth] signature refused` line. The mode is per Set
 * (2026-12-11): the env ARM_PI_AUTH_MODE when it is set ('either' or 'signed'),
 * else the Set's armPi.authMode (scripts/arm-pi-auth-mode.ts), else "either". The
 * shared key can only ever be Set 1, so an unsigned call, or one whose signature
 * failed, is judged by Set 1's mode. A change to the Set's field is seen within
 * 5 minutes (the Set list cache); no deploy, no Vercel setting.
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
import { verify, type KeyObject } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { armBodyHash, armKeyIdFor, armSignedPath } from './arm-signing';
import {
	ARM_PI_HEADERS,
	ARM_PI_MAX_SKEW_S,
	DEVICE_ID_RE,
	NONCE_RE,
	TS_RE,
	armPiCanonicalString,
	parseArmPiPublicKey,
	publicKeyObject,
	type ArmPiAuthMode
} from './arm-pi-keys';
import { isArmPiKey } from './arm-pi-key';
import { isAgentApiKey } from './api-auth';
import { listRobotArmSets, type RobotArmSetLike } from './robot-arm-set';

export * from './arm-pi-keys';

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
	| { ok: true; via: 'signature' | 'shared-key' | 'agent-key'; set: RobotArmSetLike | null; deviceId: string | null }
	| { ok: false; status: 401 | 403; error: string };

/** What a route takes besides a valid signature (mode "either" only). */
export interface ArmPiAuthOptions {
	/** The shared ROBOT_ARM_API_KEY as Set 1. Default true; the session webhook never took it. */
	sharedKey?: boolean;
	/** The agent key, set null, as the route took it before per-Pi keys. Default false. */
	agentKey?: boolean;
}

/** The mode for a Set: env ARM_PI_AUTH_MODE when set, else the Set's armPi.authMode, else 'either'. */
export function effectiveArmPiAuthMode(envValue: string | null | undefined, set: RobotArmSetLike | null | undefined): ArmPiAuthMode {
	const e = (envValue ?? '').trim().toLowerCase();
	if (e === 'signed' || e === 'either') return e;
	return set?.armPi?.authMode === 'signed' ? 'signed' : 'either';
}

export interface ArmPiAuthDeps {
	/** The mode for this Set (null: no Set row). */
	mode(set: RobotArmSetLike | null): ArmPiAuthMode;
	sharedKeyOk(request: Request): boolean;
	/** The agent key (routes that pass agentKey). Missing = never. */
	agentKeyOk?(request: Request): boolean;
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
	// Set 1 as last read: a failed Set read gives [] for a few seconds, and must not
	// turn a signed-only Set back to "either" meanwhile.
	let lastFirst: RobotArmSetLike | null = null;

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
	async function authenticate(request: Request, opts: ArmPiAuthOptions = {}): Promise<ArmPiCaller> {
		const header = request.headers.get(ARM_PI_HEADERS.device)?.trim() || null;
		const signed = request.headers.has(ARM_PI_HEADERS.sig);
		let reason = 'no signature';
		if (signed) {
			const v = await verifySigned(request);
			if (v.ok) return { ok: true, via: 'signature', set: v.set, deviceId: v.set.armPi.deviceId };
			reason = v.reason;
		}

		// No valid signature. The shared key can only be Set 1, so Set 1's mode decides.
		const sharedOk = opts.sharedKey !== false && deps.sharedKeyOk(request);
		const agentOk = opts.agentKey === true && (deps.agentKeyOk?.(request) ?? false);
		const sets = await deps.listSets();
		if (sets.length) lastFirst = sets[0];
		const first = sets[0] ?? lastFirst;
		const from = header ?? 'no device';
		if (deps.mode(first) === 'signed') {
			warn(`sig:${reason}`, `signature refused (${reason}) from ${from}: ${first ? `Set ${first.number}` : 'BIMS'} takes signed calls only`);
			return { ok: false, status: 401, error: 'Unauthorized' };
		}
		if (!sharedOk && !agentOk) {
			if (signed) warn(`sig:${reason}`, `signature refused (${reason}) from ${from}`);
			return { ok: false, status: 401, error: 'Unauthorized' };
		}
		if (signed) warn(`sig:${reason}`, `signature refused (${reason}) from ${from}; ${sharedOk ? 'shared' : 'agent'} key used`);
		if (sharedOk) {
			const caller = sharedKeyCaller(header, sets);
			if (caller.ok || !agentOk) return caller;
		}
		// The agent key, as these routes took it before per-Pi keys: no Set (the default Set).
		return { ok: true, via: 'agent-key', set: null, deviceId: null };
	}

	/** The shared key: Set 1 or nothing. */
	function sharedKeyCaller(header: string | null, sets: RobotArmSetLike[]): ArmPiCaller {
		if (header !== null && !DEVICE_ID_RE.test(header)) return { ok: false, status: 403, error: 'Bad x-arm-device.' };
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

/** The mode for a Set as this instance sees it (env ARM_PI_AUTH_MODE first). */
export function armPiAuthMode(set: RobotArmSetLike | null = null): ArmPiAuthMode {
	return effectiveArmPiAuthMode(env.ARM_PI_AUTH_MODE, set);
}

let instance: ReturnType<typeof createArmPiAuthenticator> | null = null;

/**
 * Who is calling: the Set whose Pi signed the call, or Set 1 on the shared key
 * (and, with `agentKey`, the agent key as no Set). See the module comment.
 */
export function authenticateArmPi(request: Request, opts: ArmPiAuthOptions = {}): Promise<ArmPiCaller> {
	instance ??= createArmPiAuthenticator({
		mode: armPiAuthMode,
		sharedKeyOk: isArmPiKey,
		agentKeyOk: isAgentApiKey,
		listSets: listRobotArmSets,
		keyedSets: keyedSetsFromDb,
		nowMs: () => Date.now(),
		warn: (line) => console.warn(line)
	});
	return instance.authenticate(request, opts);
}

/** Tests only. */
export function _resetArmPiAuth(): void {
	instance = null;
}
