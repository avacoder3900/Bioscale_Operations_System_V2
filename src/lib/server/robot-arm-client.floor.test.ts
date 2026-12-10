import { describe, it, expect, vi, beforeEach } from 'vitest';

// Floor-first routes in robot-arm-client.ts (ROBOT-ARM-SETS-DESIGN Step 9):
// with no lanUrl or without BIMS_ROLE=floor the routes are today's; on the
// floor server the Set's lanUrl goes first and a dead LAN falls back fast;
// Vercel never tries the LAN.

const ENV_FUNNEL = 'https://arm-pi.example.ts.net';
const TUNNEL1 = 'https://one-words.trycloudflare.com';
const LAN1 = 'http://10.42.0.11:8000';

const { mockEnv } = vi.hoisted(() => ({ mockEnv: {} as Record<string, string | undefined> }));
let endpoints: Record<string, { url: string; registeredAt: Date }> = {};
let defaultSet: unknown = null;
let nonce = 0;

vi.mock('$env/dynamic/private', () => ({ env: mockEnv }));
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmEndpoint: { findById: (id: string) => ({ lean: async () => endpoints[id] ?? null }) }
}));
vi.mock('./robot-arm-set', async (orig) => ({ ...(await orig<typeof import('./robot-arm-set')>()), getRobotArmSet: async () => defaultSet }));
vi.mock('./robot-arm-move-log', () => ({
	currentArmActor: () => null,
	recordArmMove: async () => null,
	recordArmReading: async () => {}
}));
vi.mock('./arm-signing', () => ({ signArmRequestNow: () => ({ 'x-arm-nonce': `n${++nonce}` }) }));

const SET1 = {
	_id: 'set-1',
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: 'b07', name: 'Robot 3 B07' },
	armPi: { deviceId: 'robot-arm-pi', funnelUrl: null, lanUrl: null as string | null },
	legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
};
const withLan = (lanUrl: string) => ({ ...SET1, armPi: { ...SET1.armPi, lanUrl } });

function connError(code: string) {
	return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const urls = () => fetchMock.mock.calls.map((c) => c[0]);
const probe = vi.fn(async () => true);

async function load() {
	vi.resetModules();
	const client = await import('./robot-arm-client');
	const floor = await import('./robot-arm-floor-routes');
	floor.lanProbe.connect = probe;
	return { ...client, floor };
}

beforeEach(() => {
	for (const k of Object.keys(mockEnv)) delete mockEnv[k];
	mockEnv.ROBOT_ARM_BASE_URL = ENV_FUNNEL;
	mockEnv.ROBOT_ARM_API_KEY = 'k';
	fetchMock.mockReset();
	probe.mockReset();
	probe.mockImplementation(async () => true);
	endpoints = { tunnel: { url: TUNNEL1, registeredAt: new Date() } };
	defaultSet = SET1;
});

describe('no lanUrl, or not the floor server: routes as today', () => {
	it('floor flag on but Set 1 has no lanUrl: tunnel then Funnel, no probe', async () => {
		mockEnv.BIMS_ROLE = 'floor';
		const { robotArm, armTarget } = await load();
		fetchMock.mockRejectedValueOnce(connError('ECONNREFUSED')).mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`, `${ENV_FUNNEL}/health`]);
		expect(probe).not.toHaveBeenCalled();
		expect(armTarget(SET1)).toEqual({ key: 'set-1', setId: 'set-1', endpointId: 'tunnel', funnelUrl: ENV_FUNNEL, apiKey: 'k' });
	});

	it('lanUrl stored but no floor flag (dev): the LAN is never tried', async () => {
		defaultSet = withLan(LAN1);
		const { robotArm, armTarget } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`]);
		expect(probe).not.toHaveBeenCalled();
		expect(armTarget(withLan(LAN1)).lanUrl).toBeUndefined();
	});

	it('Vercel never tries the LAN, even with BIMS_ROLE=floor', async () => {
		defaultSet = withLan(LAN1);
		mockEnv.BIMS_ROLE = 'floor';
		mockEnv.VERCEL = '1';
		const { robotArm } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`]);
		expect(probe).not.toHaveBeenCalled();
	});

	it('no Set row at all: today\'s env route, with the floor flag on', async () => {
		defaultSet = null;
		mockEnv.BIMS_ROLE = 'floor';
		const { robotArm } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`]);
	});
});

describe('floor server with a lanUrl', () => {
	beforeEach(() => {
		mockEnv.BIMS_ROLE = 'floor';
		defaultSet = withLan(`${LAN1}/`);
	});

	it('goes over the LAN first and reports it as the route', async () => {
		const { robotArm } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${LAN1}/health`]);
		expect(probe).toHaveBeenCalledWith(LAN1, 800);
		expect(robotArm.currentRoute()).toBe(LAN1);
	});

	it('stays LAN first after an earlier call used the tunnel', async () => {
		const { robotArm, floor } = await load();
		fetchMock.mockRejectedValueOnce(connError('EHOSTUNREACH')).mockImplementation(async () => ok({}));
		await robotArm.health(); // LAN fails, tunnel answers
		floor.clearLanHealth(); // the LAN is back
		await robotArm.health();
		expect(urls()).toEqual([`${LAN1}/health`, `${TUNNEL1}/health`, `${LAN1}/health`]);
	});

	it('a dead LAN probe skips the LAN with no request sent to it', async () => {
		probe.mockImplementation(async () => false);
		const { robotArm } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`, `${TUNNEL1}/health`]);
		expect(probe).toHaveBeenCalledTimes(1); // remembered as down
	});

	it('a LAN request that fails before send falls back to the tunnel, then the Funnel, and the LAN is not retried', async () => {
		const { robotArm } = await load();
		fetchMock
			.mockRejectedValueOnce(connError('ECONNREFUSED'))
			.mockRejectedValueOnce(connError('ENOTFOUND'))
			.mockImplementation(async () => ok({}));
		await robotArm.setTorque(true); // a POST: safe to resend only because it never left
		expect(urls()).toEqual([`${LAN1}/torque`, `${TUNNEL1}/torque`, `${ENV_FUNNEL}/torque`]);
		await robotArm.health(); // the LAN is out for LAN_DOWN_MS; the Funnel answered last
		expect(urls()[3]).toBe(`${ENV_FUNNEL}/health`);
		expect(probe).toHaveBeenCalledTimes(1);
	});

	it('with the LAN and only one other route, the third attempt does not go back to the LAN', async () => {
		endpoints = {};
		const { robotArm } = await load();
		fetchMock.mockRejectedValue(connError('ECONNREFUSED'));
		await expect(robotArm.health()).rejects.toThrow('fetch failed');
		expect(urls()).toEqual([`${LAN1}/health`, `${ENV_FUNNEL}/health`, `${ENV_FUNNEL}/health`]);
	});

	it('signs every attempt afresh', async () => {
		const { robotArm } = await load();
		fetchMock.mockRejectedValueOnce(connError('ECONNREFUSED')).mockImplementation(async () => ok({}));
		await robotArm.health();
		const nonces = fetchMock.mock.calls.map((c) => c[1].headers['x-arm-nonce']);
		expect(nonces).toHaveLength(2);
		expect(new Set(nonces).size).toBe(2);
	});

	it('a mutation that fails mid-request on the LAN is not resent elsewhere', async () => {
		const { robotArm } = await load();
		fetchMock.mockRejectedValueOnce(connError('ECONNRESET')).mockImplementation(async () => ok({}));
		await expect(robotArm.setTorque(true)).rejects.toThrow('fetch failed');
		expect(urls()).toHaveLength(1);
		expect(urls()[0].startsWith(LAN1)).toBe(true);
	});
});
