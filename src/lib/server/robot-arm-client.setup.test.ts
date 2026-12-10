import { describe, it, expect, vi, beforeEach } from 'vitest';

// Robot Arm Setups in robot-arm-client.ts (LINES-DESIGN Step 2): armTarget(),
// the armClient(setup) factory, robotArm's fallback to today's env when no
// Setup row exists, and caches kept per Setup.

const ENV_FUNNEL = 'https://arm-pi.example.ts.net';
const STORED_FUNNEL = 'https://stored.example.ts.net';
const PI2_FUNNEL = 'https://arm-pi-2.example.ts.net';
const TUNNEL1 = 'https://one-words.trycloudflare.com';
const TUNNEL2 = 'https://two-words.trycloudflare.com';

let endpoints: Record<string, { url: string; registeredAt: Date }> = {};
const findById = vi.fn();
let defaultSetup: unknown = null;

vi.mock('$env/dynamic/private', () => ({
	env: { ROBOT_ARM_BASE_URL: ENV_FUNNEL, ROBOT_ARM_API_KEY: 'k' }
}));
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({
	RobotArmEndpoint: {
		findById: (id: string) => {
			findById(id);
			return { lean: async () => endpoints[id] ?? null };
		}
	}
}));
vi.mock('./robot-arm-setup', () => ({ getRobotArmSetup: async () => defaultSetup }));
const recordArmMove = vi.fn(async () => null);
vi.mock('./robot-arm-move-log', () => ({
	currentArmActor: () => null,
	recordArmMove: (...a: unknown[]) => recordArmMove(...(a as [])),
	recordArmReading: async () => {}
}));

const SETUP1 = {
	_id: 'setup-1',
	number: 1,
	name: 'Robot 3 B07 Arm',
	robotId: 'b07',
	armPi: { deviceId: 'robot-arm-pi', funnelUrl: STORED_FUNNEL },
	legacy: { settingsId: 'default', homeId: 'home', leaseId: 'arm', endpointId: 'tunnel', deviceEventId: 'robot-arm-pi' }
};
const SETUP2 = {
	_id: 'setup-2',
	number: 2,
	name: 'B14 Arm',
	robotId: 'b14',
	armPi: { deviceId: 'arm-pi-2', funnelUrl: PI2_FUNNEL },
	legacy: null
};

function preConnectError() {
	const cause = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), {
		code: 'ECONNRESET'
	});
	return Object.assign(new TypeError('fetch failed'), { cause });
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const urls = () => fetchMock.mock.calls.map((c) => c[0]);

async function load() {
	vi.resetModules();
	return import('./robot-arm-client');
}

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

beforeEach(() => {
	fetchMock.mockReset();
	findById.mockReset();
	defaultSetup = null;
	endpoints = {
		tunnel: { url: TUNNEL1, registeredAt: new Date() },
		'tunnel:setup-2': { url: TUNNEL2, registeredAt: new Date() }
	};
});

describe('armTarget', () => {
	it('falls back to today: env Funnel, the tunnel row, the env key', async () => {
		const { armTarget, LEGACY_ARM_KEY } = await load();
		expect(armTarget(null)).toEqual({ key: LEGACY_ARM_KEY, setupId: null, endpointId: 'tunnel', funnelUrl: ENV_FUNNEL, apiKey: 'k' });
	});

	it('keeps Setup 1 on its legacy tunnel row, with the env Funnel winning over the stored one', async () => {
		const { armTarget } = await load();
		expect(armTarget(SETUP1)).toEqual({ key: 'setup-1', setupId: 'setup-1', endpointId: 'tunnel', funnelUrl: ENV_FUNNEL, apiKey: 'k' });
	});

	it('gives a new Setup its own keyed tunnel row and its own Funnel', async () => {
		const { armTarget } = await load();
		expect(armTarget(SETUP2)).toEqual({ key: 'setup-2', setupId: 'setup-2', endpointId: 'tunnel:setup-2', funnelUrl: PI2_FUNNEL, apiKey: 'k' });
	});
});

describe('robotArm fallback', () => {
	it('with no Setup row, goes exactly where it went before Setups existed', async () => {
		const { robotArm, robotArmFetch, currentArmRoute } = await load();
		fetchMock.mockImplementation(async () => ok({ status: 'ok' }));
		await robotArm.health();
		await robotArmFetch('/health');
		expect(findById).toHaveBeenCalledWith('tunnel');
		expect(urls()).toEqual([`${TUNNEL1}/health`, `${TUNNEL1}/health`]);
		expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('k');
		expect(currentArmRoute()).toBe(TUNNEL1);
	});

	it('reports the env Funnel as the route before any call', async () => {
		const { currentArmRoute } = await load();
		expect(currentArmRoute()).toBe(ENV_FUNNEL);
	});

	it('with Setup 1 seeded, uses the same routes', async () => {
		defaultSetup = SETUP1;
		const { robotArm } = await load();
		fetchMock.mockRejectedValueOnce(preConnectError()).mockImplementation(async () => ok({}));
		await robotArm.health();
		expect(urls()).toEqual([`${TUNNEL1}/health`, `${ENV_FUNNEL}/health`]);
		expect((await robotArm.target()).key).toBe('setup-1');
	});

	it('refuses a Setup with no route at all', async () => {
		const { armClient } = await load();
		endpoints = {};
		const bare = { ...SETUP2, armPi: { deviceId: 'arm-pi-2' } };
		await expect(armClient(bare).health()).rejects.toThrow('Robot Arm Setup setup-2 has no route to its Pi');
	});
});

describe('armClient(setup)', () => {
	it('sends a Setup 2 call to Setup 2 routes only', async () => {
		const { armClient } = await load();
		fetchMock.mockRejectedValueOnce(preConnectError()).mockImplementation(async () => ok({}));
		await armClient(SETUP2).health();
		expect(findById).toHaveBeenCalledWith('tunnel:setup-2');
		expect(urls()).toEqual([`${TUNNEL2}/health`, `${PI2_FUNNEL}/health`]);
	});

	it('keeps the last good route per Setup', async () => {
		const { armClient, robotArm } = await load();
		fetchMock.mockRejectedValueOnce(preConnectError()).mockImplementation(async () => ok({}));
		const two = armClient(SETUP2);
		await two.health(); // Setup 2 tunnel fails, its Funnel works
		expect(two.currentRoute()).toBe(PI2_FUNNEL);
		await robotArm.health(); // the fallback still starts on its own tunnel
		await armClient(SETUP2).health(); // a fresh client of Setup 2 shares Setup 2's memory
		expect(urls().slice(2)).toEqual([`${TUNNEL1}/health`, `${PI2_FUNNEL}/health`]);
		expect(robotArm.currentRoute()).toBe(TUNNEL1);
	});

	it('caches each Setup tunnel row separately, and invalidates one or all', async () => {
		const { armClient, robotArm, invalidateTunnelCache } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		await robotArm.health();
		await armClient(SETUP2).health();
		await robotArm.health();
		await armClient(SETUP2).health();
		expect(findById.mock.calls.map((c) => c[0])).toEqual(['tunnel', 'tunnel:setup-2']);
		invalidateTunnelCache('setup-2');
		await robotArm.health();
		await armClient(SETUP2).health();
		expect(findById.mock.calls.map((c) => c[0])).toEqual(['tunnel', 'tunnel:setup-2', 'tunnel:setup-2']);
		invalidateTunnelCache();
		await robotArm.health();
		await armClient(SETUP2).health();
		expect(findById).toHaveBeenCalledTimes(5);
	});
});

describe('Movement Log stamping', () => {
	it('logs a command with the setupId of the Setup it went to', async () => {
		defaultSetup = SETUP1;
		const { robotArm, armClient } = await load();
		fetchMock.mockImplementation(async () => ok({}));
		recordArmMove.mockClear();
		await robotArm.setTorque(true);
		await armClient(SETUP2).setTorque(true);
		await armClient(null).setTorque(true);
		expect(recordArmMove.mock.calls.map((c) => (c as unknown[])[8])).toEqual(['setup-1', 'setup-2', null]);
	});
});
