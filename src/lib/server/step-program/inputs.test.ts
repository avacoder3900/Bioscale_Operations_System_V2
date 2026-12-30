/**
 * resolveCompileInputs (STEP-PROGRAM-1 §5) — the per-animation frame rate
 * (§14.13): every animation carries its own rateHz, the rate Protocol mode
 * plays it at (a move set at its own rateHz, a sequence at the default).
 * resolveReagentCompileInputs (docs/agent/REAGENT-STEP-PROGRAM.md §3.5): the
 * reagent teach, the reagent calibrator and racks, and each refusal.
 * Every BIMS helper is mocked; nothing touches a database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: {} as any,
	moveSets: new Map<string, { name: string; rateHz?: unknown; archived?: boolean }>(),
	sequences: new Map<string, { name: string }>(),
	reagentCal: null as any,
	missingLabware: '' as string,
	tipUnavailable: false,
	reagentRtp: {} as Record<string, number | boolean>,
	defs: {} as Record<string, unknown>,
	slot: 'b14' as string | null,
	/** Stored rack offset rows by `${line}:${loadName}`; absent = never taught on that line. */
	rackRows: new Map<string, { x: number; y: number; z: number }>(),
	calls: [] as { fn: string; args: unknown[] }[],
	/** Robot Arm Sets by their Opentron (setForRobot); a robot in none answers null. */
	sets: new Map<string, { _id: string; number: number }>(),
	/** The Set each animation was resolved in. */
	animationSets: [] as unknown[]
}));

vi.mock('$lib/server/robot-arm-set', () => ({ setForRobot: async (robotId: string) => h.sets.get(robotId) ?? null }));

const kf = [{ poseId: 'p1', positions: [0, 0, 0, 0, 0, 0], holdS: 0, durationS: 1, easing: 'ease' }];

vi.mock('$lib/server/arm-wax-fill', () => ({
	getSettings: async () => h.settings,
	getCalibration: async (robotId: string, line?: string) => {
		h.calls.push({ fn: 'getCalibration', args: [robotId, line] });
		if (line === 'reagent') return h.reagentCal;
		return {
		cartLocation: { x: 100, y: 200, z: 50, tipAdjust: { x: 0, y: 0 } },
		pipetteName: 'p20_single_gen2',
		dispenseDepth: { mm: -1 },
		scanPosition: { x: 10, y: 20, z: 30 },
		stageRotationDeg: 0,
		holes: Array.from({ length: 12 }, (_, i) => ({ index: i, offset: { dx: i, dy: 0, dz: 0 } }))
		};
	}
}));
vi.mock('$lib/server/opentrons/calibration-rtps', () => ({
	calibrationRtpValues: async (...args: unknown[]) => {
		h.calls.push({ fn: 'calibrationRtpValues', args });
		return args[1] === 'reagent-filling' ? { ...h.reagentRtp } : { cal_x: 1, cal_y: 2, z_cal: 3, use_tip_calibration: true };
	}
}));
vi.mock('$lib/server/services/deck-calibration/tip-calibrator', () => ({ loadCalibratorFixture: async () => ({ source: 'robot' }) }));
vi.mock('$lib/server/opentrons/run-lifecycle-records', () => ({
	bimsNextTipIndex: async (...args: unknown[]) => {
		h.calls.push({ fn: 'bimsNextTipIndex', args });
		if (args[1] !== 'cosmas_and_damian_biotix_96_200ul_tiprack') return { index: 4, exact: false };
		return h.tipUnavailable ? { index: -1, exact: false } : { index: 7, exact: true };
	},
	rackLineForSchema: (declared: ReadonlySet<string>) => (declared.has('arm_cart_x') ? 'arm' : 'standard'),
	rackLoadNamesFor: (kind: string) =>
		kind === 'reagent' ? { '10': 'custom_2ml_24_tube_rack', '11': 'cosmas_and_damian_biotix_96_200ul_tiprack' } : { '10': 'tube_rack', '11': 'tip_rack' }
}));
vi.mock('$lib/server/services/deck-calibration/rack-offsets', () => ({
	RACK_RTP: { '10': { x: 'tuberack_offset_x', y: 'tuberack_offset_y', z: 'tuberack_offset_z' }, '11': { x: 'tiprack_offset_x', y: 'tiprack_offset_y', z: 'tiprack_offset_z' } },
	findRackOffset: async (...args: unknown[]) => {
		h.calls.push({ fn: 'findRackOffset', args });
		const v = h.rackRows.get(`${args[2]}:${args[1]}`);
		return v ? { vector: { ...v } } : null;
	},
	saveRackOffset: async (...args: unknown[]) => h.calls.push({ fn: 'saveRackOffset', args }),
	rackOffsetRtpValues: async (...args: unknown[]) => {
		h.calls.push({ fn: 'rackOffsetRtpValues', args });
		const names = args[2] as Record<string, string>;
		return names['10'] === 'custom_2ml_24_tube_rack'
			? { rtp: { tuberack_offset_x: 0.5, tuberack_offset_y: -0.25, tuberack_offset_z: 1, tiprack_offset_x: -1, tiprack_offset_y: 0.75, tiprack_offset_z: 0 } }
			: { rtp: { tuberack_offset_x: 0.1, tuberack_offset_y: 0.2, tuberack_offset_z: 0.3, tiprack_offset_x: -0.4, tiprack_offset_y: -0.5, tiprack_offset_z: 0 } };
	}
}));
vi.mock('$lib/server/opentrons/maintenance-records', () => ({
	resolveLabwareForRobot: async (n: string, o: unknown) => {
		h.calls.push({ fn: 'resolveLabwareForRobot', args: [n, o] });
		if (n === h.missingLabware) throw new Error('no such labware');
		return { definition: h.defs[n] ?? { n } };
	}
}));
vi.mock('$lib/server/robot-arm-animation', () => ({
	resolveMoveSet: async (id: string, set?: unknown) => {
		h.animationSets.push(set);
		const m = h.moveSets.get(id);
		if (!m) throw new Error('Move set not found.');
		return { summary: { _id: id, archived: false, ...m }, keyframes: kf };
	},
	resolveSequence: async (id: string, set?: unknown) => {
		h.animationSets.push(set);
		const s = h.sequences.get(id);
		if (!s) throw new Error('Sequence not found.');
		return { summary: { _id: id, archived: false, ...s }, keyframes: kf, items: [] };
	}
}));
vi.mock('./devices', () => ({ robotSlot: () => h.slot }));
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

import { animationRateHz, resolveCompileInputs, resolveReagentCompileInputs } from './inputs';
import { REAGENT_STAGE_PY_SCHEMA } from './py-defaults';
import { REAGENT_WELL_NAMES } from '$lib/robot-arm/stage-geometry';
import { compileArmReagentLine } from '$lib/step-program/compile';
import { checkProgram } from '$lib/step-program/check';
import { reagentVectorInputs } from '$lib/step-program/__vectors__/build';
import reagentLabware from '$lib/step-program/__fixtures__/reagent-labware-2026-07-29.json';
import { DEFAULT_RATE_HZ } from '$lib/robot-arm/animation';

const ROBOT = { _id: 'robot-b14', name: 'OT-2 B14' };
const OPTIONS = { carts: 1, fluid: 'wax' as const, liftMode: 'home' as const, finalHome: true, chainGrab: true, scanSource: 'ot2-scanner' as const, lookahead: 1 };

const REAGENT_OPTIONS = { ...OPTIONS, fluid: 'reagent' as const, carts: 2 };

function reagentCal(): any {
	return {
		line: 'reagent',
		cartLocationDerived: false,
		cartLocation: { x: 150, y: 120, z: 70, tipAdjust: { x: -1.2, y: 0.4 } },
		pipetteName: 'p300_single_gen2', // reagent.pipetteName: the pipette the first reagent well was taught with
		dispenseDepth: { mm: -2 },
		scanPosition: { x: 10, y: 20, z: 30 },
		stageRotationDeg: 90,
		holeOffsets: { X1: { dx: 0.1, dy: 0, dz: 0 }, W5: { dx: 0, dy: -0.2, dz: 0.3 } },
		holes: []
	};
}

beforeEach(() => {
	h.calls = [];
	h.sets = new Map();
	h.animationSets = [];
	h.missingLabware = '';
	h.tipUnavailable = false;
	h.reagentRtp = { cal_x: 11, cal_y: 12, z_cal: 40.8, max_tip_adjust: 5, use_tip_calibration: true };
	h.defs = {};
	h.slot = 'b14';
	// Every rack taught on the arm line (the vectors come through rackOffsetRtpValues).
	h.rackRows = new Map(
		['tube_rack', 'tip_rack', 'custom_2ml_24_tube_rack', 'cosmas_and_damian_biotix_96_200ul_tiprack'].map((n) => [`arm:${n}`, { x: 9, y: 9, z: 9 }])
	);
	h.reagentCal = reagentCal();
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

describe('the run reads its own Robot Arm Set (2026-12-11)', () => {
	it("resolves every animation in the robot's Set's Teach library", async () => {
		const set2 = { _id: 's2', number: 2 };
		h.sets.set('robot-b14', set2);
		await resolveCompileInputs(ROBOT, OPTIONS);
		await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(h.animationSets).toEqual([set2, set2, set2, set2, set2, set2]);
	});

	it('a robot in no Set reads every Set\'s library, as before Sets', async () => {
		await resolveCompileInputs(ROBOT, OPTIONS);
		expect(h.animationSets).toEqual([null, null, null]);
	});
});

describe('resolveReagentCompileInputs (§3.5)', () => {
	it('resolves the reagent teach, calibrator, racks, tip cursor and arm', async () => {
		const i = await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(i.robot).toEqual({ id: 'robot-b14', name: 'OT-2 B14', slot: 'b14' });
		expect(i.cart).toMatchObject({ x: 150, y: 120, z: 70, rotationDeg: 90 });
		expect(i.cart.holeOffsets).toHaveLength(12);
		expect(i.cart.holeOffsets[REAGENT_WELL_NAMES.indexOf('X1')]).toEqual({ dx: 0.1, dy: 0, dz: 0 });
		expect(i.cart.holeOffsets[REAGENT_WELL_NAMES.indexOf('W5')]).toEqual({ dx: 0, dy: -0.2, dz: 0.3 });
		expect(i.cart.holeOffsets[REAGENT_WELL_NAMES.indexOf('V7')]).toEqual({ dx: 0, dy: 0, dz: 0 });
		expect(i.scan).toEqual({ x: 10, y: 20, z: 30 });
		expect(i.dispenseDepth).toBe(-2);
		expect(i.channels).toEqual({ c: true, b: true, a: true });
		// Reagent calibrator: z_cal and max adjust from the fixture; min clearance the reagent .py default.
		expect(i.calibrator).toEqual({ x: 11, y: 12, zCal: 40.8, maxTipAdjust: 5, minTipClearance: 1.5 });
		expect(i.useTipCalibration).toBe(true);
		expect(i.tuberack).toEqual({ loadName: 'custom_2ml_24_tube_rack', definition: { n: 'custom_2ml_24_tube_rack' }, offset: { x: 0.5, y: -0.25, z: 1 } });
		expect(i.tiprack).toEqual({
			loadName: 'cosmas_and_damian_biotix_96_200ul_tiprack',
			definition: { n: 'cosmas_and_damian_biotix_96_200ul_tiprack' },
			offset: { x: -1, y: 0.75, z: 0 }
		});
		expect(i.tip).toEqual({ firstTipIndex: 7, exact: true, refilled: false });
		expect(i.arm.grab.rateHz).toBe(50);
		expect(i.arm.fail?.name).toBe('Fail');
		expect(i.sources.cart).toContain('reagent.cartLocation');
		expect(i.sources.calibrator).toContain('zCalReagent');
	});

	it('reads the reagent line, the reagent calibrator and the arm-line racks', async () => {
		await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(h.calls.find((c) => c.fn === 'getCalibration')?.args).toEqual(['robot-b14', 'reagent']);
		const cal = h.calls.find((c) => c.fn === 'calibrationRtpValues')!;
		expect(cal.args[1]).toBe('reagent-filling');
		expect(cal.args[2]).toBe(REAGENT_STAGE_PY_SCHEMA);
		const rack = h.calls.find((c) => c.fn === 'rackOffsetRtpValues')!;
		expect(rack.args[1]).toBe(REAGENT_STAGE_PY_SCHEMA);
		expect(rack.args[3]).toBe('arm');
		expect(h.calls.filter((c) => c.fn === 'resolveLabwareForRobot').map((c) => (c.args[1] as { rackLine: string }).rackLine)).toEqual(['arm', 'arm']);
		expect(h.calls.find((c) => c.fn === 'bimsNextTipIndex')?.args).toEqual(['robot-b14', 'cosmas_and_damian_biotix_96_200ul_tiprack', false]);
	});

	it('resolves inputs compileArmReagentLine compiles and the checker passes', async () => {
		// A real teach (the vector inputs) and the real reagent racks behind the mocks.
		const v = reagentVectorInputs();
		h.reagentCal.cartLocation = { x: v.cart.x, y: v.cart.y, z: v.cart.z, tipAdjust: { x: 0, y: 0 } };
		h.reagentCal.stageRotationDeg = v.cart.rotationDeg;
		h.reagentCal.scanPosition = { ...v.scan };
		h.reagentCal.holeOffsets = {};
		h.reagentRtp = { cal_x: v.calibrator.x, cal_y: v.calibrator.y, z_cal: v.calibrator.zCal, max_tip_adjust: v.calibrator.maxTipAdjust, use_tip_calibration: true };
		h.defs = { [reagentLabware.tiprack.loadName]: reagentLabware.tiprack.definition, [reagentLabware.tuberack.loadName]: reagentLabware.tuberack.definition };
		const i = await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		const p = compileArmReagentLine(i, REAGENT_OPTIONS, { compiledAt: '2026-12-10T00:00:00.000Z', compiledBy: 'test', name: 'Reagent' });
		expect(p.meta.fluid).toBe('reagent');
		expect(p.setup.tipTracker).toBe('reagent');
		expect(p.setup.tubeModels?.map((m) => m.well)).toEqual(['D3', 'D4', 'D5', 'D6']);
		expect(checkProgram(p, { checkedAt: '2026-12-10T00:00:00.000Z' }).errors).toEqual([]);
	});

	it('accepts a first well saved before the pipette was recorded (no pipette name)', async () => {
		h.reagentCal.pipetteName = null;
		const i = await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(i.cart).toMatchObject({ x: 150, y: 120, z: 70 });
	});

	it('starts at A1, not exact, when the tip cursor is unavailable', async () => {
		h.tipUnavailable = true;
		const i = await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(i.tip).toEqual({ firstTipIndex: 0, exact: false, refilled: false });
	});

	it('leaves the wax resolver on the wax line', async () => {
		await resolveCompileInputs(ROBOT, OPTIONS);
		expect(h.calls.find((c) => c.fn === 'getCalibration')?.args[1]).toBeUndefined();
		expect(h.calls.find((c) => c.fn === 'calibrationRtpValues')?.args[1]).toBe('wax-filling');
	});

	const refusals: [string, () => void, string][] = [
		['a wax fluid', () => {}, 'Fluid Must Be Reagent'],
		['a robot with no slot name', () => (h.slot = null), 'Robot Has No Slot Name'],
		['another robot', () => (h.settings.robotId = 'robot-b07'), 'Robot Is Not The Arm Line Robot'],
		['no channel', () => (h.settings.channels = { a: false, b: false, c: false }), 'No Channel Selected'],
		['no calibration', () => (h.reagentCal = null), 'First Reagent Well Not Taught'],
		['no first well', () => (h.reagentCal.cartLocation = null), 'First Reagent Well Not Taught'],
		['a first well placed from the wax hole', () => (h.reagentCal.cartLocationDerived = true), 'First Reagent Well Placed From The Wax Hole'],
		['a first well taught without a probed tip', () => (h.reagentCal.cartLocation.tipAdjust = null), 'First Reagent Well Taught Without A Probed Tip'],
		['a first well taught with the p20', () => (h.reagentCal.pipetteName = 'p20_single_gen2'), 'Reagent Cart Location Taught With The p20'],
		['no dispense depth', () => (h.reagentCal.dispenseDepth = null), 'Reagent Dispense Depth Not Taught'],
		['no scan position', () => (h.reagentCal.scanPosition = null), 'Scan Position Not Taught'],
		['a missing rack definition', () => (h.missingLabware = 'custom_2ml_24_tube_rack'), 'Labware Definition Missing: custom_2ml_24_tube_rack'],
		['no grab animation', () => (h.settings.grabAnimation = null), 'Grab Animation Not Chosen'],
		['an unknown withdraw animation', () => h.moveSets.delete('withdraw'), 'Withdraw Animation Not Found: Move set not found.']
	];
	for (const [what, arrange, message] of refusals) {
		it(`refuses ${what}: ${message}`, async () => {
			arrange();
			const options = what === 'a wax fluid' ? OPTIONS : REAGENT_OPTIONS;
			await expect(resolveReagentCompileInputs(ROBOT, options)).rejects.toMatchObject({ status: 409, message });
		});
	}
});

/**
 * Rack positions (2026-12-10): each rack's offset is this robot's arm-line row,
 * else its normal-line (robot_labware_offsets) row, else Start is refused.
 * Nothing is written either way.
 */
describe('rack positions: arm line, else the normal fill, else refused', () => {
	const kinds = [
		{ kind: 'wax', run: () => resolveCompileInputs(ROBOT, OPTIONS), tube: 'tube_rack', tip: 'tip_rack', armTube: { x: 0.1, y: 0.2, z: 0.3 }, armTip: { x: -0.4, y: -0.5, z: 0 } },
		{
			kind: 'reagent',
			run: () => resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS),
			tube: 'custom_2ml_24_tube_rack',
			tip: 'cosmas_and_damian_biotix_96_200ul_tiprack',
			armTube: { x: 0.5, y: -0.25, z: 1 },
			armTip: { x: -1, y: 0.75, z: 0 }
		}
	] as const;
	for (const k of kinds) {
		describe(k.kind, () => {
			it('uses the arm-line rows when both racks have one', async () => {
				const i = await k.run();
				expect(i.tuberack.offset).toEqual(k.armTube);
				expect(i.tiprack.offset).toEqual(k.armTip);
				expect(i.sources.tuberack).toContain('arm_line_labware_offsets slot 10');
				expect(i.sources.tiprack).toContain('arm_line_labware_offsets slot 11');
				// The normal line is not even read when the arm line has the row.
				expect(h.calls.filter((c) => c.fn === 'findRackOffset').map((c) => c.args[2])).toEqual(['arm', 'arm']);
			});

			it('falls back to the normal fill’s row per rack, clamped to the .py range, and writes nothing', async () => {
				h.rackRows.delete(`arm:${k.tube}`);
				h.rackRows.set(`standard:${k.tube}`, { x: 1.25, y: -12, z: 0.5 });
				const i = await k.run();
				expect(i.tuberack.offset).toEqual({ x: 1.25, y: -10, z: 0.5 });
				expect(i.sources.tuberack).toContain("robot_labware_offsets slot 10 (from the normal fill's offset");
				// The tip rack still has its arm-line row.
				expect(i.tiprack.offset).toEqual(k.armTip);
				expect(i.sources.tiprack).toContain('arm_line_labware_offsets slot 11');
				expect(h.calls.some((c) => c.fn === 'saveRackOffset')).toBe(false);

				h.calls = [];
				h.rackRows.delete(`arm:${k.tip}`);
				h.rackRows.set(`standard:${k.tip}`, { x: 0.3, y: 0, z: -0.2 });
				const j = await k.run();
				expect(j.tiprack.offset).toEqual({ x: 0.3, y: 0, z: -0.2 });
				expect(j.sources.tiprack).toContain("robot_labware_offsets slot 11 (from the normal fill's offset");
			});

			it('refuses a tube rack taught on neither line', async () => {
				h.rackRows.delete(`arm:${k.tube}`);
				await expect(k.run()).rejects.toMatchObject({ status: 409, message: 'Tube Rack Position Not Taught' });
			});

			it('refuses a tip rack taught on neither line', async () => {
				h.rackRows.delete(`arm:${k.tip}`);
				await expect(k.run()).rejects.toMatchObject({ status: 409, message: 'Tip Rack Position Not Taught' });
			});
		});
	}

	it('B07 today: reagent tube rack from the normal fill, 200 µL tip rack from the arm line', async () => {
		h.rackRows = new Map([
			['arm:tube_rack', { x: 0, y: 0, z: 0 }],
			['arm:tip_rack', { x: 0, y: 0, z: 0 }],
			['arm:cosmas_and_damian_biotix_96_200ul_tiprack', { x: 0, y: 0, z: 0 }],
			['standard:custom_2ml_24_tube_rack', { x: -0.7, y: 1.1, z: 0 }]
		]);
		const r = await resolveReagentCompileInputs(ROBOT, REAGENT_OPTIONS);
		expect(r.tuberack.offset).toEqual({ x: -0.7, y: 1.1, z: 0 });
		expect(r.tiprack.offset).toEqual({ x: -1, y: 0.75, z: 0 });
		const w = await resolveCompileInputs(ROBOT, OPTIONS);
		expect(w.sources.tuberack).toContain('arm_line_labware_offsets slot 10');
		expect(w.sources.tiprack).toContain('arm_line_labware_offsets slot 11');
	});
});
