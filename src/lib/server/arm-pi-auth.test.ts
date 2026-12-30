import { beforeEach, describe, expect, it, vi } from 'vitest';

// Which arm Pi is calling (per-Pi keys, ROBOT-ARM-SETS-DESIGN Step 5): signatures,
// replays, wrong keys, the shared key's Set 1 rule, and the log limiter.

vi.mock('$env/dynamic/private', () => ({ env: { ROBOT_ARM_API_KEY: 'shared-key-123' } }));
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({ RobotArmSet: {} }));

const {
	ARM_PI_HEADERS,
	NonceMemory,
	armPiPublicKeyFromSeed,
	createArmPiAuthenticator,
	effectiveArmPiAuthMode,
	generateArmPiKeyPair,
	parseArmPiPublicKey,
	signArmPiRequestWith,
	KEY_INDEX_MS
} = await import('./arm-pi-auth');
type Set = import('./robot-arm-set').RobotArmSetLike;

// Interop vector: services/robot-arm/tests_local/test_arm_identity.py signs the same
// request with the same seed and must get this exact signature (Ed25519 is deterministic).
const VECTOR = {
	seed: 'ixwDreMTZ3FbuR3cgfMx29CtCfMCO14VyMkCbAf6jMg=',
	pub: 'nbJ/08M0xINMR/AvL39xcKniANRtnyREoX5jqggRFrE=',
	keyId: 'd313b4381bfb0782',
	sig: 'FIaqzodymjXhkUlDSi+o6WAw2kJxPH6apKE4J//W5u96BFOnci8I9hb6ENriGswzIu59lxNWTzjJKHF08hd0Bg==',
	nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
	nowMs: 1_765_400_000_000,
	body: '{"url":"https://alpha-beta.trycloudflare.com"}'
};

const NOW = 1_765_400_000_000;
const URL_ = 'https://bims.example.com/api/robot-arm/tunnel';
const BODY = '{"url":"https://alpha-beta.trycloudflare.com"}';

const pi1 = generateArmPiKeyPair();
const pi2 = generateArmPiKeyPair();
const stranger = generateArmPiKeyPair();

const SET1: Set = { _id: 's1', number: 1, name: 'Robot 3 B07 Set', opentron: { robotId: 'b07' }, armPi: { deviceId: 'robot-arm-pi', publicKey: pi1.publicKey } };
const SET2: Set = { _id: 's2', number: 2, name: 'Set 2', opentron: { robotId: 'b14' }, armPi: { deviceId: 'arm-pi-2', publicKey: pi2.publicKey } };

let now = NOW;
let mode: 'either' | 'signed' | 'per-set' = 'either';
let sets: Set[] = [];
let keyedCalls = 0;
let warnings: string[] = [];

function make() {
	return createArmPiAuthenticator({
		mode: (set) => (mode === 'per-set' ? effectiveArmPiAuthMode(undefined, set) : mode),
		sharedKeyOk: (r) => r.headers.get('x-api-key') === 'shared-key-123',
		agentKeyOk: (r) => r.headers.get('x-api-key') === 'agent-key-456',
		listSets: async () => sets,
		keyedSets: async () => {
			keyedCalls++;
			return sets.filter((s) => s.armPi.publicKey);
		},
		nowMs: () => now,
		warn: (l) => warnings.push(l)
	});
}

function signedRequest(seed: string, deviceId: string, extra: Record<string, string> = {}, o: { body?: string; url?: string; nonce?: string; nowMs?: number } = {}) {
	const body = o.body ?? BODY;
	const url = o.url ?? URL_;
	const h = signArmPiRequestWith(seed, deviceId, { method: 'POST', url, body }, { nowMs: o.nowMs ?? now, nonce: o.nonce });
	return new Request(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...h, ...extra } });
}

function shared(device?: string, key = 'shared-key-123') {
	return new Request(URL_, {
		method: 'POST',
		body: BODY,
		headers: { 'x-api-key': key, ...(device ? { [ARM_PI_HEADERS.device]: device } : {}) }
	});
}

beforeEach(() => {
	now = NOW;
	mode = 'either';
	sets = [SET1];
	keyedCalls = 0;
	warnings = [];
});

describe('keys', () => {
	it('matches the Pi signer byte for byte (interop vector)', () => {
		expect(armPiPublicKeyFromSeed(VECTOR.seed)).toBe(VECTOR.pub);
		const h = signArmPiRequestWith(VECTOR.seed, 'arm-pi-2', { method: 'POST', url: URL_, body: VECTOR.body }, { nowMs: VECTOR.nowMs, nonce: VECTOR.nonce });
		expect(h[ARM_PI_HEADERS.keyId]).toBe(VECTOR.keyId);
		expect(h[ARM_PI_HEADERS.sig]).toBe(VECTOR.sig);
		expect(h[ARM_PI_HEADERS.ts]).toBe('1765400000');
		expect(h[ARM_PI_HEADERS.device]).toBe('arm-pi-2');
	});

	it('parses only a valid 32-byte public key', () => {
		expect(parseArmPiPublicKey(pi1.publicKey)?.length).toBe(32);
		expect(parseArmPiPublicKey('')).toBeNull();
		expect(parseArmPiPublicKey(null)).toBeNull();
		expect(parseArmPiPublicKey('not base64!')).toBeNull();
		expect(parseArmPiPublicKey(Buffer.alloc(31).toString('base64'))).toBeNull();
	});

	it('generates a seed whose public half is the one reported', () => {
		expect(armPiPublicKeyFromSeed(pi1.seed)).toBe(pi1.publicKey);
	});
});

describe('signed calls', () => {
	it('resolve the Set from the key that signed', async () => {
		sets = [SET1, SET2];
		const a = make();
		expect(await a.authenticate(signedRequest(pi2.seed, 'arm-pi-2'))).toEqual({ ok: true, via: 'signature', set: SET2, deviceId: 'arm-pi-2' });
		expect(await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi'))).toMatchObject({ ok: true, via: 'signature', set: SET1 });
		expect(warnings).toEqual([]);
	});

	it('leave the body readable for the route', async () => {
		const req = signedRequest(pi1.seed, 'robot-arm-pi');
		expect((await make().authenticate(req)).ok).toBe(true);
		expect(await req.json()).toEqual({ url: 'https://alpha-beta.trycloudflare.com' });
	});

	it('refuse a replayed nonce', async () => {
		const a = make();
		const r1 = signedRequest(pi1.seed, 'robot-arm-pi', {}, { nonce: 'n0nce-n0nce-n0nce-1' });
		const r2 = signedRequest(pi1.seed, 'robot-arm-pi', {}, { nonce: 'n0nce-n0nce-n0nce-1' });
		expect((await a.authenticate(r1)).ok).toBe(true);
		expect(await a.authenticate(r2)).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
		expect(warnings.join('\n')).toContain('replayed nonce');
	});

	it('refuse a timestamp more than 60 s off', async () => {
		const a = make();
		expect((await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi', {}, { nowMs: NOW - 61_000 }))).ok).toBe(false);
		expect((await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi', {}, { nowMs: NOW + 61_000 }))).ok).toBe(false);
		expect((await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi', {}, { nowMs: NOW - 59_000 }))).ok).toBe(true);
		expect(warnings.join('\n')).toContain('clock skew');
	});

	it('refuse a key no Set holds', async () => {
		expect((await make().authenticate(signedRequest(stranger.seed, 'robot-arm-pi'))).ok).toBe(false);
		expect(warnings.join('\n')).toContain('unknown key');
	});

	it("refuse Set 2's key claiming Set 1's device, and the reverse", async () => {
		sets = [SET1, SET2];
		const a = make();
		expect((await a.authenticate(signedRequest(pi2.seed, 'robot-arm-pi'))).ok).toBe(false);
		expect((await a.authenticate(signedRequest(pi1.seed, 'arm-pi-2'))).ok).toBe(false);
		expect(warnings.join('\n')).toContain('device mismatch');
	});

	it('refuse a changed device header, body or path', async () => {
		sets = [SET1, SET2];
		const a = make();
		const h = signArmPiRequestWith(pi2.seed, 'arm-pi-2', { method: 'POST', url: URL_, body: BODY }, { nowMs: NOW });
		const tamper = async (init: { url?: string; body?: string; headers?: Record<string, string> }) =>
			a.authenticate(new Request(init.url ?? URL_, { method: 'POST', body: init.body ?? BODY, headers: { ...h, ...(init.headers ?? {}) } }));
		// A refused call does not use up its nonce, so the same headers are reused for each change.
		expect((await tamper({ headers: { [ARM_PI_HEADERS.device]: 'robot-arm-pi' } })).ok).toBe(false);
		expect((await tamper({ body: '{"url":"https://evil.trycloudflare.com"}' })).ok).toBe(false);
		expect((await tamper({ url: 'https://bims.example.com/api/robot-arm/changes' })).ok).toBe(false);
		expect((await tamper({})).ok).toBe(true);
	});

	it('fall back to the shared key in mode either, never in mode signed', async () => {
		const withKey = signedRequest(stranger.seed, 'robot-arm-pi', { 'x-api-key': 'shared-key-123' });
		expect(await make().authenticate(withKey)).toMatchObject({ ok: true, via: 'shared-key', set: SET1 });
		expect(warnings.join('\n')).toContain('shared key used');
		mode = 'signed';
		const again = signedRequest(stranger.seed, 'robot-arm-pi', { 'x-api-key': 'shared-key-123' });
		expect((await make().authenticate(again)).ok).toBe(false);
	});

	it("a failed signature on the shared key never becomes another Set", async () => {
		sets = [SET1, SET2];
		const forged = signedRequest(stranger.seed, 'arm-pi-2', { 'x-api-key': 'shared-key-123' });
		expect(await make().authenticate(forged)).toEqual({ ok: false, status: 403, error: 'This Pi must sign its calls.' });
	});

	it('read the Set keys once per 5 minutes, and an unknown key at most every 30 s', async () => {
		const a = make();
		await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi'));
		await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi'));
		expect(keyedCalls).toBe(1);
		// A key added to Set 2 is seen after 30 s on its first call, not before.
		sets = [SET1, SET2];
		now += 10_000;
		expect((await a.authenticate(signedRequest(pi2.seed, 'arm-pi-2'))).ok).toBe(false);
		expect(keyedCalls).toBe(1);
		now += 25_000;
		expect((await a.authenticate(signedRequest(pi2.seed, 'arm-pi-2'))).ok).toBe(true);
		expect(keyedCalls).toBe(2);
		now += KEY_INDEX_MS + 1;
		await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi'));
		expect(keyedCalls).toBe(3);
	});

	it('ignore a malformed public key on a Set', async () => {
		sets = [{ ...SET1, armPi: { ...SET1.armPi, publicKey: 'garbage' } }, SET2];
		const a = make();
		expect((await a.authenticate(signedRequest(pi2.seed, 'arm-pi-2'))).ok).toBe(true);
		expect(warnings.join('\n')).toContain('malformed');
	});
});

describe('shared-key calls', () => {
	it('missing x-arm-device means Set 1 while one Set exists', async () => {
		expect(await make().authenticate(shared())).toEqual({ ok: true, via: 'shared-key', set: SET1, deviceId: null });
	});

	it("Set 1's own deviceId means Set 1", async () => {
		sets = [SET1, SET2];
		expect(await make().authenticate(shared('robot-arm-pi'))).toMatchObject({ ok: true, set: SET1, deviceId: 'robot-arm-pi' });
	});

	it('missing x-arm-device is refused once a second Set exists', async () => {
		sets = [SET1, SET2];
		expect(await make().authenticate(shared())).toMatchObject({ ok: false, status: 403 });
	});

	it("another Set's deviceId is refused: that Pi must sign", async () => {
		sets = [SET1, SET2];
		expect(await make().authenticate(shared('arm-pi-2'))).toEqual({ ok: false, status: 403, error: 'This Pi must sign its calls.' });
	});

	it('an unknown or malformed device is refused', async () => {
		expect(await make().authenticate(shared('arm-pi-9'))).toEqual({ ok: false, status: 403, error: 'Unknown x-arm-device.' });
		expect((await make().authenticate(shared('bad device!'))).ok).toBe(false);
	});

	it('no Set row at all: today, set null', async () => {
		sets = [];
		expect(await make().authenticate(shared())).toEqual({ ok: true, via: 'shared-key', set: null, deviceId: null });
	});

	it('a wrong or missing key is 401', async () => {
		expect(await make().authenticate(shared(undefined, 'nope'))).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
		expect((await make().authenticate(new Request(URL_, { method: 'POST' }))).ok).toBe(false);
	});

	it('mode signed refuses the shared key', async () => {
		mode = 'signed';
		expect(await make().authenticate(shared())).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
	});
});

describe('per-Set mode (armPi.authMode)', () => {
	it('env wins when set, then the Set, then either', () => {
		const signedSet = { ...SET1, armPi: { ...SET1.armPi, authMode: 'signed' as const } };
		expect(effectiveArmPiAuthMode(undefined, null)).toBe('either');
		expect(effectiveArmPiAuthMode('', SET1)).toBe('either');
		expect(effectiveArmPiAuthMode(undefined, signedSet)).toBe('signed');
		expect(effectiveArmPiAuthMode(' Either ', signedSet)).toBe('either');
		expect(effectiveArmPiAuthMode('signed', SET1)).toBe('signed');
		expect(effectiveArmPiAuthMode('nonsense', signedSet)).toBe('signed');
	});

	it("Set 1 signed: its signature gets in, the shared key does not, with one log line", async () => {
		mode = 'per-set';
		sets = [{ ...SET1, armPi: { ...SET1.armPi, authMode: 'signed' } }, SET2];
		const a = make();
		expect(await a.authenticate(signedRequest(pi1.seed, 'robot-arm-pi'))).toMatchObject({ ok: true, via: 'signature' });
		expect(await a.authenticate(shared('robot-arm-pi'))).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
		expect(warnings).toEqual(['[arm-pi-auth] signature refused (no signature) from robot-arm-pi: Set 1 takes signed calls only']);
		// A bad signature no longer falls back to the shared key.
		expect((await a.authenticate(signedRequest(stranger.seed, 'robot-arm-pi', { 'x-api-key': 'shared-key-123' }))).ok).toBe(false);
	});

	it("Set 2's key can never pass as Set 1, in either mode", async () => {
		sets = [SET1, SET2];
		mode = 'per-set';
		const a = make();
		expect((await a.authenticate(signedRequest(pi2.seed, 'robot-arm-pi'))).ok).toBe(false);
		sets = [{ ...SET1, armPi: { ...SET1.armPi, authMode: 'signed' } }, SET2];
		const b = make();
		expect((await b.authenticate(signedRequest(pi2.seed, 'robot-arm-pi', { 'x-api-key': 'shared-key-123' }))).ok).toBe(false);
	});

	it('a failed Set read (no rows for a moment) keeps Set 1 signed-only', async () => {
		mode = 'per-set';
		sets = [{ ...SET1, armPi: { ...SET1.armPi, authMode: 'signed' } }];
		const a = make();
		expect((await a.authenticate(shared('robot-arm-pi'))).ok).toBe(false);
		sets = [];
		expect(await a.authenticate(shared('robot-arm-pi'))).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
	});

	it('Set 1 either: Set 2 in mode signed changes nothing for the shared key', async () => {
		mode = 'per-set';
		sets = [SET1, { ...SET2, armPi: { ...SET2.armPi, authMode: 'signed' } }];
		expect(await make().authenticate(shared('robot-arm-pi'))).toMatchObject({ ok: true, via: 'shared-key', set: SET1 });
	});
});

describe('route options', () => {
	function agent(device?: string) {
		return new Request(URL_, { method: 'POST', body: BODY, headers: { 'x-api-key': 'agent-key-456', ...(device ? { [ARM_PI_HEADERS.device]: device } : {}) } });
	}

	it('agentKey: the agent key gets in as no Set in mode either, as before', async () => {
		sets = [SET1, SET2];
		expect(await make().authenticate(agent(), { agentKey: true })).toEqual({ ok: true, via: 'agent-key', set: null, deviceId: null });
		expect(await make().authenticate(agent('arm-pi-9'), { agentKey: true })).toMatchObject({ ok: true, via: 'agent-key' });
		expect((await make().authenticate(agent())).ok).toBe(false);
	});

	it('agentKey: refused in mode signed', async () => {
		mode = 'signed';
		expect(await make().authenticate(agent(), { agentKey: true })).toEqual({ ok: false, status: 401, error: 'Unauthorized' });
		expect(warnings.join('\n')).toContain('signature refused (no signature)');
	});

	it('sharedKey false: the shared key is not taken', async () => {
		expect((await make().authenticate(shared(), { sharedKey: false, agentKey: true })).ok).toBe(false);
		expect((await make().authenticate(signedRequest(pi1.seed, 'robot-arm-pi'), { sharedKey: false })).ok).toBe(true);
	});
});

describe('log bloat', () => {
	it('one warning per reason per minute, with a held-back count', async () => {
		const a = make();
		for (let i = 0; i < 5; i++) await a.authenticate(signedRequest(stranger.seed, 'robot-arm-pi'));
		expect(warnings).toHaveLength(1);
		now += 61_000;
		await a.authenticate(signedRequest(stranger.seed, 'robot-arm-pi'));
		expect(warnings).toHaveLength(2);
		expect(warnings[1]).toContain('(+4 held back)');
	});
});

describe('NonceMemory', () => {
	it('forgets nonces after the window and caps its size', () => {
		const m = new NonceMemory(1000, 3);
		expect(m.seenOrAdd('a', 0)).toBe(false);
		expect(m.seenOrAdd('a', 500)).toBe(true);
		expect(m.seenOrAdd('a', 1500)).toBe(false);
		m.seenOrAdd('b', 1500);
		m.seenOrAdd('c', 1500);
		m.seenOrAdd('d', 1500);
		expect(m.size).toBeLessThanOrEqual(3);
	});
});
