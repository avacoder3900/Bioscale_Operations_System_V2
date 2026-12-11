import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// Floor-only robot control (2026-12-11): with robotControl 'floor', a user's move off the
// floor is refused with "Robot Control Is On The Floor" while the floor is alive; a silent
// floor (no heartbeat for 90 s) lets control work from anywhere. Stop always passes, with no read.

vi.mock('./db/connection', () => ({ connectDB: async () => {} }));
vi.mock('./db/models', () => ({ RobotArmSet: {}, RobotArmMove: {} }));

const { withArmActor } = await import('./robot-arm-move-log');
const { _setLastSeenReader } = await import('./floor/liveness');
const {
	ROBOT_CONTROL_ON_FLOOR,
	RobotControlOnFloor,
	armCallKind,
	gateArmCall,
	gateOt2Call,
	ot2CallKind,
	robotControlOf,
	robotControlRefusal,
	withStop,
	_setControlReader
} = await import('./robot-control');

const OFF_FLOOR = {};
const ON_FLOOR = { BIMS_ROLE: 'floor' };
const VERCEL_FLOOR_ROLE = { BIMS_ROLE: 'floor', VERCEL: '1' };
const user = (fn: () => unknown) => withArmActor({ user: { _id: 'u1', username: 'alice' }, from: '/x', sessionId: 'a'.repeat(64) }, fn as () => never);
const device = (fn: () => unknown) => withArmActor({ user: null, from: '/api/agent/step-runner/events' }, fn as () => never);

/** The newest floor heartbeat the cloud has: 10 s ago = alive (the default here), 5 min ago = silent. */
let lastSeen: number | null = Date.now() - 10_000;
const reader = vi.fn(async () => lastSeen);
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
beforeEach(() => {
	lastSeen = Date.now() - 10_000;
	reader.mockClear();
	warn.mockClear();
	_setLastSeenReader(reader);
	stored = 'floor';
	_setControlReader(controlReader);
});
afterAll(() => {
	_setLastSeenReader(null);
	_setControlReader(null);
});
/** The Set's robotControl as stored in the database now (the cached Set may still say 'floor'). */
let stored: 'floor' | 'anywhere' = 'floor';
const controlReader = vi.fn(async () => stored);
const refused = (p: unknown) => expect(p as Promise<unknown>).rejects.toThrow(ROBOT_CONTROL_ON_FLOOR);
const passes = (p: unknown) => expect(p as Promise<unknown>).resolves.toBeUndefined();

describe('robotControl on the Set', () => {
	it("anything but 'floor' is 'anywhere'", () => {
		expect(robotControlOf(null)).toBe('anywhere');
		expect(robotControlOf({})).toBe('anywhere');
		expect(robotControlOf({ robotControl: null })).toBe('anywhere');
		expect(robotControlOf({ robotControl: 'floor' })).toBe('floor');
	});
	it('refuses off the floor only, and never on Vercel even with BIMS_ROLE=floor', async () => {
		expect(await robotControlRefusal({ robotControl: 'floor' }, OFF_FLOOR)).toBe(ROBOT_CONTROL_ON_FLOOR);
		expect(await robotControlRefusal({ robotControl: 'floor' }, VERCEL_FLOOR_ROLE)).toBe(ROBOT_CONTROL_ON_FLOOR);
		expect(await robotControlRefusal({ robotControl: 'floor' }, ON_FLOOR)).toBeNull();
		expect(await robotControlRefusal({ robotControl: 'anywhere' }, OFF_FLOOR)).toBeNull();
		expect(await robotControlRefusal(null, OFF_FLOOR)).toBeNull();
	});
});

describe('arm calls', () => {
	it('sorts Stop, free and command calls', () => {
		for (const p of ['/sessions/stop', '/fires/stop', '/conveyor/stop', '/conveyor/off']) expect(armCallKind('POST', p)).toBe('stop');
		expect(armCallKind('POST', '/torque', { enable: false })).toBe('stop');
		expect(armCallKind('POST', '/torque', { enable: true })).toBe('command');
		for (const p of ['/servos/1/jog', '/servos/2/move', '/servos/hold', '/replay/start', '/teleop/start', '/record/start', '/gpio/pulse', '/conveyor/pulse', '/fires/play', '/calibrate/sync', '/calibrate/map/poses', '/servos/gains'])
			expect(armCallKind('POST', p)).toBe('command');
		expect(armCallKind('DELETE', '/calibrate/sync')).toBe('command');
		for (const p of ['/cameras/auth', '/cameras/top/apriltags/detect', '/cameras/top/controls', '/cameras/top/controls/reset', '/depth/config', '/recordings/restore', '/recordings/x', '/ot2/api/robot/home?timeout_s=60'])
			expect(armCallKind('POST', p)).toBe('free');
		expect(armCallKind('GET', '/servos')).toBe('free');
	});

	it("floor alive: refuses a user's move off the floor with the message", async () => {
		await refused(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
		await expect(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR)) as Promise<void>).rejects.toBeInstanceOf(RobotControlOnFloor);
		await refused(user(() => gateArmCall('floor', 'POST', '/conveyor/pulse', {}, OFF_FLOOR)));
		await refused(user(() => gateArmCall('floor', 'POST', '/torque', { enable: true }, OFF_FLOOR)));
		// One liveness read for the burst (cached 10 s).
		expect(reader).toHaveBeenCalledTimes(1);
	});

	it('floor silent for over 90 s: the same moves go through, with one log line', async () => {
		lastSeen = Date.now() - 5 * 60_000;
		await passes(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
		await passes(user(() => gateArmCall('floor', 'POST', '/conveyor/pulse', {}, OFF_FLOOR)));
		expect(await robotControlRefusal({ robotControl: 'floor' }, OFF_FLOOR)).toBeNull();
		expect(warn.mock.calls.filter((c) => String(c[0]).includes('floor is silent'))).toHaveLength(1);
	});

	it('no heartbeat ever, or the heartbeat cannot be read: control works', async () => {
		lastSeen = null;
		await passes(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
		_setLastSeenReader(async () => {
			throw new Error('Atlas down');
		});
		await passes(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
	});

	it('the override (--mode anywhere) lets moves through at once, even while the floor is alive', async () => {
		await refused(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR, 'set-1')));
		// The script writes 'anywhere'; this instance's Set cache still says 'floor' for up to 5 min.
		_setControlReader(controlReader);
		stored = 'anywhere';
		await passes(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, OFF_FLOOR, 'set-1')));
		expect(await robotControlRefusal({ _id: 'set-1', robotControl: 'floor' }, OFF_FLOOR)).toBeNull();
		await passes(user(() => gateOt2Call('b07', 'POST', '/robot/home', {}, async () => ({ _id: 'set-1', robotControl: 'floor' as const }), OFF_FLOOR)));
		await passes(user(() => gateArmCall('anywhere', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
	});

	it('Stop always passes without reading liveness: stop, Torque Off, conveyor off, and the torque hold inside withStop', async () => {
		for (const [p, b] of [['/sessions/stop', undefined], ['/torque', { enable: false }], ['/conveyor/off', undefined], ['/conveyor/stop', undefined], ['/fires/stop', undefined]] as const)
			await passes(user(() => gateArmCall('floor', 'POST', p, b, OFF_FLOOR)));
		await user(() => withStop(() => passes(gateArmCall('floor', 'POST', '/torque', { enable: true }, OFF_FLOOR))));
		await user(() => withStop(() => passes(gateArmCall('floor', 'POST', '/servos/hold', {}, OFF_FLOOR))));
		expect(reader).not.toHaveBeenCalled();
	});

	it('passes on the floor, for a Set anywhere, for reads and for a device call, without reading liveness', async () => {
		await passes(user(() => gateArmCall('floor', 'POST', '/servos/1/jog', {}, ON_FLOOR)));
		await passes(user(() => gateArmCall(undefined, 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
		await passes(user(() => gateArmCall('anywhere', 'POST', '/servos/1/jog', {}, OFF_FLOOR)));
		await passes(user(() => gateArmCall('floor', 'GET', '/servos', undefined, OFF_FLOOR)));
		await passes(device(() => gateArmCall('floor', 'POST', '/replay/start', {}, OFF_FLOOR)));
		expect(reader).not.toHaveBeenCalled();
	});
});

describe('Opentron calls', () => {
	it("a run's stop is Stop; every other non-GET is a command", () => {
		expect(ot2CallKind('POST', '/runs/r1/actions', { data: { actionType: 'stop' } })).toBe('stop');
		expect(ot2CallKind('POST', '/maintenance_runs/r1/actions', { data: { actionType: 'stop' } })).toBe('stop');
		expect(ot2CallKind('POST', '/runs/r1/actions', { data: { actionType: 'play' } })).toBe('command');
		expect(ot2CallKind('POST', '/robot/home', { target: 'robot' })).toBe('command');
		expect(ot2CallKind('POST', '/robot/lights', { on: true })).toBe('command');
		expect(ot2CallKind('DELETE', '/runs/r1')).toBe('command');
		expect(ot2CallKind('GET', '/health')).toBe('free');
	});

	it('refuses a command off the floor; Stop and reads never look the Set up', async () => {
		const setFor = vi.fn(async () => ({ robotControl: 'floor' as const }));
		await expect(user(() => gateOt2Call('b07', 'POST', '/robot/home', {}, setFor, OFF_FLOOR)) as Promise<void>).rejects.toThrow(ROBOT_CONTROL_ON_FLOOR);
		expect(setFor).toHaveBeenCalledWith('b07');
		setFor.mockClear();
		reader.mockClear();
		await user(() => gateOt2Call('b07', 'POST', '/runs/r1/actions', { data: { actionType: 'stop' } }, setFor, OFF_FLOOR));
		await user(() => gateOt2Call('b07', 'GET', '/runs/r1', undefined, setFor, OFF_FLOOR));
		await user(() => gateOt2Call('b07', 'POST', '/robot/home', {}, setFor, ON_FLOOR));
		await device(() => gateOt2Call('b07', 'POST', '/robot/home', {}, setFor, OFF_FLOOR));
		expect(setFor).not.toHaveBeenCalled();
		expect(reader).not.toHaveBeenCalled();
	});

	it('floor silent: an Opentron command goes through', async () => {
		lastSeen = Date.now() - 2 * 60_000;
		await passes(user(() => gateOt2Call('b07', 'POST', '/robot/home', {}, async () => ({ robotControl: 'floor' as const }), OFF_FLOOR)));
	});

	it("a robot whose Set is 'anywhere' (or in no Set) is not refused", async () => {
		await user(() => gateOt2Call('b14', 'POST', '/robot/home', {}, async () => ({ robotControl: 'anywhere' as const }), OFF_FLOOR));
		await user(() => gateOt2Call('r04', 'POST', '/robot/home', {}, async () => null, OFF_FLOOR));
	});
});
