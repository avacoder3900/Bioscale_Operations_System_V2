/**
 * resolveCompileInputs (STEP-PROGRAM-1 §5) — the per-animation frame rate
 * (§14.13): every animation carries its own rateHz, the rate Protocol mode
 * plays it at (a move set at its own rateHz, a sequence at the default).
 * Every BIMS helper is mocked; nothing touches a database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: {} as any,
	moveSets: new Map<string, { name: string; rateHz?: unknown; archived?: boolean }>(),
	sequences: new Map<string, { name: string }>()
}));

const kf = [{ poseId: 'p1', positions: [0, 0, 0, 0, 0, 0], holdS: 0, durationS: 1, easing: 'ease' }];

vi.mock('$lib/server/arm-wax-fill', () => ({
	getSettings: async () => h.settings,
	getCalibration: async () => ({
		cartLocation: { x: 100, y: 200, z: 50, tipAdjust: { x: 0, y: 0 } },
		pipetteName: 'p20_single_gen2',
		dispenseDepth: { mm: -1 },
		scanPosition: { x: 10, y: 20, z: 30 },
		stageRotationDeg: 0,
		holes: Array.from({ length: 12 }, (_, i) => ({ index: i, offset: { dx: i, dy: 0, dz: 0 } }))
	})
}));
vi.mock('$lib/server/opentrons/calibration-rtps', () => ({ calibrationRtpValues: async () => ({ cal_x: 1, cal_y: 2, z_cal: 3, use_tip_calibration: true }) }));
vi.mock('$lib/server/services/deck-calibration/tip-calibrator', () => ({ loadCalibratorFixture: async () => ({ source: 'robot' }) }));
vi.mock('$lib/server/opentrons/run-lifecycle-records', () => ({
	bimsNextTipIndex: async () => ({ index: 4, exact: false }),
	rackLineForSchema: () => 'arm',
	rackLoadNamesFor: () => ({ '10': 'tube_rack', '11': 'tip_rack' })
}));
vi.mock('$lib/server/services/deck-calibration/rack-offsets', () => ({
	RACK_RTP: { '10': { x: 'tx', y: 'ty', z: 'tz' }, '11': { x: 'px', y: 'py', z: 'pz' } },
	rackOffsetRtpValues: async () => ({ rtp: {} })
}));
vi.mock('$lib/server/opentrons/maintenance-records', () => ({ resolveLabwareForRobot: async (n: string) => ({ definition: { n } }) }));
vi.mock('$lib/server/robot-arm-animation', () => ({
	resolveMoveSet: async (id: string) => {
		const m = h.moveSets.get(id);
		if (!m) throw new Error('Move set not found.');
		return { summary: { _id: id, archived: false, ...m }, keyframes: kf };
	},
	resolveSequence: async (id: string) => {
		const s = h.sequences.get(id);
		if (!s) throw new Error('Sequence not found.');
		return { summary: { _id: id, archived: false, ...s }, keyframes: kf, items: [] };
	}
}));
vi.mock('./devices', () => ({ robotSlot: () => 'b14' }));
vi.mock('./service', () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
	return { StepProgramError };
});

import { animationRateHz, resolveCompileInputs } from './inputs';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';

const ROBOT = { _id: 'robot-b14', name: 'OT-2 B14' };
const OPTIONS = { carts: 1, fluid: 'wax' as const, liftMode: 'home' as const, finalHome: true, chainGrab: true, scanSource: 'ot2-scanner' as const, lookahead: 1 };

beforeEach(() => {
	h.moveSets = new Map([
		['grab', { name: 'Grab', rateHz: 50 }],
		['withdraw', { name: 'Withdraw', rateHz: 20 }],
		['fail', { name: 'Fail', rateHz: 40 }]
	]);
	h.sequences = new Map([['seq', { name: 'Seq' }]]);
	h.settings = {
		robotId: 'robot-b14',
		channels: { a: true, b: true, c: true },
		gateVolumes: { g1: 1, g2: 1, g3: 1, g4: 1 },
		grabAnimation: { kind: 'move_set', id: 'grab', name: 'Grab' },
		withdrawAnimation: { kind: 'move_set', id: 'withdraw', name: 'Withdraw' },
		failAnimation: { kind: 'move_set', id: 'fail', name: 'Fail' }
	};
});

describe('animationRateHz', () => {
	it('uses a move set’s own rate and the default for a sequence', () => {
		expect(animationRateHz('move_set', { rateHz: 45 })).toBe(45);
		expect(animationRateHz('sequence', { rateHz: 45 })).toBe(DEFAULT_RATE_HZ);
	});
	it('falls back to the default for a missing, zero or bad rate', () => {
		expect(animationRateHz('move_set', {})).toBe(DEFAULT_RATE_HZ);
		expect(animationRateHz('move_set', { rateHz: 0 })).toBe(DEFAULT_RATE_HZ);
		expect(animationRateHz('move_set', { rateHz: -5 })).toBe(DEFAULT_RATE_HZ);
		expect(animationRateHz('move_set', { rateHz: 'x' })).toBe(DEFAULT_RATE_HZ);
		expect(animationRateHz('move_set', null)).toBe(DEFAULT_RATE_HZ);
	});
});

describe('resolveCompileInputs arm rates (§14.13)', () => {
	it('fills rateHz on every animation from its own move set', async () => {
		const i = await resolveCompileInputs(ROBOT, OPTIONS);
		expect(i.arm.grab.rateHz).toBe(50);
		expect(i.arm.withdraw.rateHz).toBe(20);
		expect(i.arm.fail?.rateHz).toBe(40);
		// The run-wide fallback stays the grab's.
		expect(i.arm.rateHz).toBe(50);
		expect(i.sources.rateHz).toContain('withdraw Withdraw 20 Hz');
	});

	it('gives a sequence the default rate, as Protocol mode plays it', async () => {
		h.settings.withdrawAnimation = { kind: 'sequence', id: 'seq', name: 'Seq' };
		const i = await resolveCompileInputs(ROBOT, OPTIONS);
		expect(i.arm.withdraw.kind).toBe('sequence');
		expect(i.arm.withdraw.rateHz).toBe(DEFAULT_RATE_HZ);
		expect(i.arm.grab.rateHz).toBe(50);
	});

	it('gives a move set with no stored rate the default', async () => {
		h.moveSets.set('grab', { name: 'Grab' });
		const i = await resolveCompileInputs(ROBOT, OPTIONS);
		expect(i.arm.grab.rateHz).toBe(DEFAULT_RATE_HZ);
		expect(i.arm.rateHz).toBe(DEFAULT_RATE_HZ);
	});

	it('leaves fail null when none is chosen', async () => {
		h.settings.failAnimation = null;
		const i = await resolveCompileInputs(ROBOT, OPTIONS);
		expect(i.arm.fail).toBeNull();
		expect(i.arm.withdraw.rateHz).toBe(20);
	});
});
