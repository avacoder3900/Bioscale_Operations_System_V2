/**
 * ARM-02 mode B — contract tests for the stream-url route.
 *
 * The whole point of this endpoint is that it fails SOFTLY. The camera panel
 * has a working snapshot-proxy fallback, so every unhappy path here must come
 * back 200 with `{ available: false }` and let the caller keep polling. A 5xx
 * would turn a cosmetic downgrade into a visible error, which is the bug these
 * tests exist to prevent.
 *
 * No DB, no server: `$env/dynamic/private`, permissions and the Pi client are
 * all mocked. Named `server.test.ts` (not `+server.test.ts`) so SvelteKit's
 * router ignores it while tests/vitest.unit.config.ts's `src/**\/*.test.ts`
 * include still picks it up.
 */
import { describe, it, expect, beforeEach, vi, afterAll } from 'vitest';

// vi.mock factories are hoisted above the imports, so anything they close over
// must be created with vi.hoisted.
const { mockEnv, requirePermission, mintStreamToken, tunnel, picked } = vi.hoisted(() => ({
	/** Mutable stand-in for SvelteKit's dynamic private env; reset per test. */
	mockEnv: {} as Record<string, string | undefined>,
	requirePermission: vi.fn(),
	mintStreamToken: vi.fn(),
	/** The robot_arm_endpoints 'tunnel' row; null = none registered. */
	tunnel: { row: null as { url: string; registeredAt: Date } | null, throws: false },
	/** The picked Robot Arm Set; null = no Set row. */
	picked: { set: null as unknown }
}));

vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));

vi.mock('$lib/server/permissions', () => ({ requirePermission }));

vi.mock('$lib/server/robot-arm-client', () => ({ armClientFor: () => ({ mintStreamToken }) }));

// No Set row unless a test picks one: the route behaves exactly as before Robot Arm Sets.
vi.mock('$lib/server/robot-arm-set', () => ({
	selectedRobotArmSet: async () => picked.set,
	setKeys: () => ({ endpointId: 'tunnel' })
}));

vi.mock('$lib/server/db/connection', () => ({ connectDB: async () => {} }));

vi.mock('$lib/server/db/models', () => ({
	RobotArmEndpoint: {
		findById: () => ({
			lean: async () => {
				if (tunnel.throws) throw new Error('db down');
				return tunnel.row;
			}
		})
	}
}));

import { GET } from './+server';

/** The private values that must never reach the wire. */
const PRIVATE_BASE_URL = 'http://100.64.7.11:8000';
const PRIVATE_API_KEY = 'super-secret-arm-api-key';

const user = { _id: 'u_test', username: 'tester', roles: [] };

/** Minimal event shape — the handler only destructures `locals`. */
function callGET(locals: unknown = { user }) {
	return GET({ locals, cookies: { get: () => undefined } } as unknown as Parameters<typeof GET>[0]);
}

/** Route logs the mint failure on purpose; keep test output clean. */
const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

beforeEach(() => {
	for (const key of Object.keys(mockEnv)) delete mockEnv[key];
	// Always present in a real deployment — assertions below prove they stay server-side.
	mockEnv.ROBOT_ARM_BASE_URL = PRIVATE_BASE_URL;
	mockEnv.ROBOT_ARM_API_KEY = PRIVATE_API_KEY;
	requirePermission.mockReset();
	mintStreamToken.mockReset();
	consoleError.mockClear();
	tunnel.row = null;
	tunnel.throws = false;
	picked.set = null;
});

afterAll(() => {
	consoleError.mockRestore();
});

describe('GET /api/robot-arm/cameras/stream-url — auth gate', () => {
	it('throws 401 when there is no session user', async () => {
		await expect(callGET({})).rejects.toMatchObject({ status: 401 });
		expect(mintStreamToken).not.toHaveBeenCalled();
	});

	it('requires manufacturing:read for an authenticated user', async () => {
		mintStreamToken.mockResolvedValue({ stream_token: 't' });
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.example.ts.net';

		await callGET();

		expect(requirePermission).toHaveBeenCalledWith(user, 'manufacturing:read');
	});
});

describe('(a) ROBOT_ARM_PUBLIC_URL not configured', () => {
	it('reports unavailable with a reason, at 200, when the var is unset', async () => {
		delete mockEnv.ROBOT_ARM_PUBLIC_URL;

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.available).toBe(false);
		expect(typeof body.reason).toBe('string');
		expect(body.reason.length).toBeGreaterThan(0);
		// No point bothering the Pi when we have no origin to publish.
		expect(mintStreamToken).not.toHaveBeenCalled();
	});

	it('treats a whitespace-only value as unset', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = '   \t ';

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.available).toBe(false);
		expect(body.origin).toBeUndefined();
		expect(body.token).toBeUndefined();
		expect(mintStreamToken).not.toHaveBeenCalled();
	});
});

describe('(a2) ROBOT_ARM_PUBLIC_URL unset: fall back to the registered tunnel', () => {
	const TUNNEL = 'https://liz-believes-liabilities-urge.trycloudflare.com';

	it('publishes the registered tunnel origin with a fresh token', async () => {
		tunnel.row = { url: TUNNEL, registeredAt: new Date() };
		mintStreamToken.mockResolvedValue({ stream_token: 'cam-tok-tunnel' });

		const res = await callGET();
		const body = await res.json();

		expect(body).toEqual({ available: true, origin: TUNNEL, origins: [TUNNEL], token: 'cam-tok-tunnel', expiresInS: 900 });
		expect(res.headers.get('cache-control')).toContain('no-store');
	});

	it('still uses a tunnel whose heartbeat is hours old (it may well be alive)', async () => {
		tunnel.row = { url: TUNNEL, registeredAt: new Date(Date.now() - 8 * 60 * 60 * 1000) };
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		expect((await (await callGET()).json()).origin).toBe(TUNNEL);
	});

	it('ignores a tunnel registration older than 48 hours', async () => {
		tunnel.row = { url: TUNNEL, registeredAt: new Date(Date.now() - 49 * 60 * 60 * 1000) };

		const body = await (await callGET()).json();

		expect(body.available).toBe(false);
		expect(mintStreamToken).not.toHaveBeenCalled();
	});

	it('never publishes a stored URL that is not a trycloudflare.com origin', async () => {
		tunnel.row = { url: PRIVATE_BASE_URL, registeredAt: new Date() };

		const text = await (await callGET()).text();

		expect(JSON.parse(text).available).toBe(false);
		expect(text).not.toContain(PRIVATE_BASE_URL);
	});

	it('prefers ROBOT_ARM_PUBLIC_URL when both exist', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.tailf65a70.ts.net';
		tunnel.row = { url: TUNNEL, registeredAt: new Date() };
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		expect((await (await callGET()).json()).origin).toBe('https://arm-pi.tailf65a70.ts.net');
	});

	it('degrades to unavailable at 200 when the DB lookup fails', async () => {
		tunnel.throws = true;

		const res = await callGET();

		expect(res.status).toBe(200);
		expect((await res.json()).available).toBe(false);
	});
});

describe('(a3) the Pi\'s Tailscale name is offered too (CV-station route)', () => {
	const TAILNET = 'https://arm-pi.tailf65a70.ts.net';
	const TUNNEL = 'https://liz-believes-liabilities-urge.trycloudflare.com';

	it('lists a ts.net ROBOT_ARM_BASE_URL alongside the tunnel, public first', async () => {
		mockEnv.ROBOT_ARM_BASE_URL = `${TAILNET}/`;
		tunnel.row = { url: TUNNEL, registeredAt: new Date() };
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		const body = await (await callGET()).json();

		expect(body.origin).toBe(TUNNEL);
		expect(body.origins).toEqual([TUNNEL, TAILNET]);
	});

	it('is enough on its own when no public origin or tunnel exists', async () => {
		mockEnv.ROBOT_ARM_BASE_URL = TAILNET;
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		const body = await (await callGET()).json();

		expect(body).toMatchObject({ available: true, origin: TAILNET, origins: [TAILNET] });
	});

	it('lists it once when it is also ROBOT_ARM_PUBLIC_URL', async () => {
		mockEnv.ROBOT_ARM_BASE_URL = TAILNET;
		mockEnv.ROBOT_ARM_PUBLIC_URL = TAILNET;
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		expect((await (await callGET()).json()).origins).toEqual([TAILNET]);
	});

	it.each([
		['a tailnet IP', 'http://100.64.7.11:8000'],
		['plain http on ts.net', 'http://arm-pi.tailf65a70.ts.net'],
		['a ts.net URL with a path', 'https://arm-pi.tailf65a70.ts.net/api'],
		['a LAN hostname', 'https://arm-pi.local'],
		['a look-alike domain', 'https://arm-pi.tailf65a70.ts.net.evil.com']
	])('never publishes ROBOT_ARM_BASE_URL when it is %s', async (_label, base) => {
		mockEnv.ROBOT_ARM_BASE_URL = base;
		tunnel.row = { url: TUNNEL, registeredAt: new Date() };
		mintStreamToken.mockResolvedValue({ stream_token: 't' });

		const text = await (await callGET()).text();

		expect(JSON.parse(text).origins).toEqual([TUNNEL]);
		expect(text).not.toContain(base);
	});
});

describe('(b) the Pi errors while minting', () => {
	beforeEach(() => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.example.ts.net';
	});

	it('degrades to unavailable at 200 — never a 5xx — when mintStreamToken rejects', async () => {
		mintStreamToken.mockRejectedValue(new Error('fetch failed: ECONNREFUSED'));

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(res.status).toBeLessThan(500);
		expect(body.available).toBe(false);
		expect(typeof body.reason).toBe('string');
	});

	it('does not leak the upstream error text (it can carry the private URL)', async () => {
		mintStreamToken.mockRejectedValue(new Error(`connect ${PRIVATE_BASE_URL} refused`));

		const res = await callGET();
		const text = await res.text();

		expect(text).not.toContain(PRIVATE_BASE_URL);
		expect(text).not.toContain(PRIVATE_API_KEY);
	});

	it('survives a non-Error rejection', async () => {
		mintStreamToken.mockRejectedValue('timeout');

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.available).toBe(false);
	});
});

describe('(c) an older Pi build that returns no stream_token', () => {
	beforeEach(() => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.example.ts.net';
	});

	it.each([
		['an empty object (cookie-only auth)', {}],
		['an empty-string token', { stream_token: '' }],
		['a null body', null],
		['undefined', undefined]
	])('reports unavailable for %s', async (_label, resolved) => {
		mintStreamToken.mockResolvedValue(resolved);

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body.available).toBe(false);
		expect(body.token).toBeUndefined();
	});
});

describe('(d) happy path', () => {
	it('returns origin, token and the default 900s expiry, with a no-store Cache-Control', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.tailf65a70.ts.net';
		mintStreamToken.mockResolvedValue({ stream_token: 'cam-tok-abc123' });

		const res = await callGET();
		const body = await res.json();

		expect(res.status).toBe(200);
		expect(body).toEqual({
			available: true,
			origin: 'https://arm-pi.tailf65a70.ts.net',
			origins: ['https://arm-pi.tailf65a70.ts.net'],
			token: 'cam-tok-abc123',
			// Pi omitted stream_token_expires_in_s — the route supplies the default.
			expiresInS: 900
		});

		// The body is a credential: nothing may keep a copy.
		const cacheControl = res.headers.get('cache-control');
		expect(cacheControl).toBeTruthy();
		expect(cacheControl).toContain('no-store');
	});

	it('honors the Pi-supplied expiry when present', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.tailf65a70.ts.net';
		mintStreamToken.mockResolvedValue({
			stream_token: 'cam-tok-xyz',
			stream_token_expires_in_s: 120
		});

		const body = await (await callGET()).json();

		expect(body.expiresInS).toBe(120);
	});

	it('strips trailing slashes from the configured public origin', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.tailf65a70.ts.net///';
		mintStreamToken.mockResolvedValue({ stream_token: 'cam-tok-abc123' });

		const body = await (await callGET()).json();

		expect(body.origin).toBe('https://arm-pi.tailf65a70.ts.net');
	});

	it('publishes only the public origin — never the private URL or the API key', async () => {
		mockEnv.ROBOT_ARM_PUBLIC_URL = 'https://arm-pi.tailf65a70.ts.net';
		mintStreamToken.mockResolvedValue({ stream_token: 'cam-tok-abc123' });

		const text = await (await callGET()).text();

		expect(text).not.toContain(PRIVATE_BASE_URL);
		expect(text).not.toContain(PRIVATE_API_KEY);
		expect(text).toContain('https://arm-pi.tailf65a70.ts.net');
	});
});

describe('(e) floor server: the Set\'s lanUrl goes first (Step 9)', () => {
	const TUNNEL = 'https://liz-believes-liabilities-urge.trycloudflare.com';
	const LAN = 'http://10.42.0.11:8000';
	const set1 = (lanUrl: string | null) => ({
		_id: 'set-1',
		armPi: { deviceId: 'robot-arm-pi', lanUrl },
		legacy: { endpointId: 'tunnel' }
	});

	beforeEach(() => {
		tunnel.row = { url: TUNNEL, registeredAt: new Date() };
		mintStreamToken.mockResolvedValue({ stream_token: 't' });
	});

	it('lists the LAN first on the floor server', async () => {
		mockEnv.BIMS_ROLE = 'floor';
		picked.set = set1(`${LAN}/`);

		const body = await (await callGET()).json();

		expect(body.origins).toEqual([LAN, TUNNEL]);
		expect(body.origin).toBe(LAN);
	});

	it('Set 1 with no lanUrl: the same origins as today, floor flag or not', async () => {
		mockEnv.BIMS_ROLE = 'floor';
		picked.set = set1(null);

		expect((await (await callGET()).json()).origins).toEqual([TUNNEL]);
	});

	it.each([
		['no floor flag', {}],
		['Vercel, even with the flag', { BIMS_ROLE: 'floor', VERCEL: '1' }]
	])('never lists the LAN with %s', async (_label, extra) => {
		Object.assign(mockEnv, extra);
		picked.set = set1(LAN);

		const text = await (await callGET()).text();

		expect(JSON.parse(text).origins).toEqual([TUNNEL]);
		expect(text).not.toContain('10.42.0.11');
	});

	it('the LAN alone is enough on the floor server', async () => {
		tunnel.row = null;
		mockEnv.BIMS_ROLE = 'floor';
		picked.set = set1(LAN);

		expect(await (await callGET()).json()).toMatchObject({ available: true, origin: LAN, origins: [LAN] });
	});
});
