import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Floor-only robot control in the arm client (2026-12-11): a Set with robotControl 'floor'
// refuses a user's move off the floor before anything reaches the Pi while the floor is
// alive; a silent floor lets it through. Stop, Torque Off and conveyor force off always go
// through, and a Set left 'anywhere' is unchanged.

const env: Record<string, string> = { ROBOT_ARM_API_KEY: 'k' };
vi.mock('$env/dynamic/private', () => ({ env }));
vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({ RobotArmEndpoint: { findById: () => ({ lean: async () => null }) } }));
vi.mock('./robot-arm-move-log', () => ({
	currentArmActor: () => ({ user: { _id: 'u1', username: 'alice' }, from: '/manufacturing/cart-mfg/robot-arm' }),
	recordArmMove: async () => null,
	recordArmReading: async () => {}
}));

const { armClient, armTarget } = await import('./robot-arm-client');
const { _setLastSeenReader } = await import('./floor/liveness');
const { _setControlReader } = await import('./robot-control');
/** The floor's newest heartbeat: 5 s ago (alive) unless a test says otherwise. */
let lastSeen: number | null = null;

const SET = {
	_id: 'set-1',
	number: 1,
	name: 'Robot 3 B07 Set',
	opentron: { robotId: 'b07' },
	armPi: { deviceId: 'robot-arm-pi', funnelUrl: 'https://arm-pi.example.ts.net' },
	legacy: null
};
const FLOOR_SET = { ...SET, robotControl: 'floor' as const };

const fetchMock = vi.fn(async () => new Response(JSON.stringify({ stopped_run_id: 'r1', enabled: false, active: false }), { status: 200 }));

beforeEach(() => {
	delete env.BIMS_ROLE;
	lastSeen = Date.now() - 5_000;
	_setLastSeenReader(async () => lastSeen);
	_setControlReader(async () => 'floor');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	fetchMock.mockClear();
	vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	_setLastSeenReader(null);
	_setControlReader(null);
});

describe('arm client robot control', () => {
	it("the target carries the Set's robotControl only when it is 'floor'", () => {
		expect(armTarget(FLOOR_SET).robotControl).toBe('floor');
		expect('robotControl' in armTarget(SET)).toBe(false);
	});

	it('refuses jog, play, Teleop, conveyor pulse, Torque On and Sync Zero capture off the floor, before the Pi', async () => {
		const arm = armClient(FLOOR_SET);
		await expect(arm.jogJoint(1, 10)).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.startReplay({ source: 'x' })).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.startTeleop({})).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.conveyorPulse({ ms: 100, delay_ms: 0 })).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.pulseGpio({ pin: 17, ms: 50 })).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.setTorque(true)).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.captureCalibration({})).rejects.toThrow('Robot Control Is On The Floor');
		await expect(arm.fetchRaw('/servos/1/jog', { method: 'POST', body: {} })).rejects.toThrow('Robot Control Is On The Floor');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('Stop, Torque Off, conveyor stop / force off and reads always reach the Pi', async () => {
		const arm = armClient(FLOOR_SET);
		await arm.stop();
		await arm.setTorque(false);
		await arm.conveyorStop();
		await arm.conveyorForceOff();
		await arm.firesStop();
		await arm.getActive();
		expect(fetchMock).toHaveBeenCalledTimes(6);
	});

	it('on the floor server, and for a Set left anywhere, a move goes through', async () => {
		await armClient(SET).setTorque(true);
		env.BIMS_ROLE = 'floor';
		await armClient(FLOOR_SET).setTorque(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('floor silent for over 90 s: the same moves reach the Pi from here', async () => {
		lastSeen = Date.now() - 3 * 60_000;
		const arm = armClient(FLOOR_SET);
		await arm.jogJoint(1, 10);
		await arm.setTorque(true);
		await arm.conveyorPulse({ ms: 100, delay_ms: 0 });
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});
});
