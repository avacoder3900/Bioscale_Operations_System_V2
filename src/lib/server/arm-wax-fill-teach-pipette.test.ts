/**
 * Which pipette taught each line's cart location (2026-12-10): the wax teach
 * keeps the top-level pipetteMount / pipetteName, the reagent teach saves its
 * own under reagent.*, and each line's view reads its own pair. A reagent teach
 * saved before then has none (null), and the wax pair never leaks into it.
 * The collection is an in-memory fake; nothing touches a database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ doc: null as any, audits: [] as any[] }));

/** Apply a $set with dotted paths to a plain object, the way Mongo does. */
function applySet(doc: any, set: Record<string, unknown>) {
	for (const [path, v] of Object.entries(set)) {
		const keys = path.split('.');
		let o = doc;
		for (const k of keys.slice(0, -1)) o = o[k] ??= {};
		o[keys[keys.length - 1]] = v;
	}
}

vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => 'id1',
	AssayDefinition: {},
	FillLot: {},
	ArmWaxFillSettings: {},
	OpentronsRobot: {},
	OpentronsScannerPositionSet: {},
	TipCalibratorFixture: {},
	AuditLog: { create: async (d: any) => h.audits.push(d) },
	ArmWaxFillCalibration: {
		findById: () => ({ lean: async () => (h.doc ? structuredClone(h.doc) : null) }),
		updateOne: async (_q: unknown, u: { $set: Record<string, unknown> }) => {
			h.doc ??= { _id: 'robot-b07' };
			applySet(h.doc, u.$set);
		}
	}
}));
vi.mock('$lib/server/opentrons/health', () => ({}));
vi.mock('$lib/server/opentrons/protocol-freshness', () => ({}));
vi.mock('$lib/server/opentrons/proxy', () => ({}));
vi.mock('$lib/server/ot2-arm-link', () => ({}));
vi.mock('$lib/server/manufacturing/wax-lots', () => ({}));
vi.mock('$lib/server/manufacturing/reagent-choices', () => ({}));
vi.mock('$lib/server/opentrons/tip-cursor', () => ({}));
vi.mock('$lib/server/services/deck-calibration/tip-calibrator', () => ({ TIP_PROFILE: {}, CAL_Z_LIMITS: {} }));
vi.mock('$lib/server/robot-arm-change-log', () => ({ logChangesFromAudit: async () => {} }));
vi.mock('$lib/server/opentrons/run-lifecycle-records', () => ({}));
vi.mock('$lib/server/robot-arm-animation', () => ({}));

import { getCalibration, saveCartLocation } from './arm-wax-fill';

const USER = { _id: 'u1', username: 'alejandro' };
const teach = (pipetteName: string, pipetteMount: string) => ({ x: 100, y: 200, z: 50, hasTip: 'true', adjustX: '0.5', adjustY: '-0.5', pipetteName, pipetteMount, tipWell: 'a1' });

beforeEach(() => {
	h.doc = null;
	h.audits = [];
});

describe('saveCartLocation pipette per line', () => {
	it('saves the wax teach pipette at the top level, as before', async () => {
		const v = await saveCartLocation(USER, 'robot-b07', teach('p20_single_gen2', 'right'));
		expect(h.doc.pipetteName).toBe('p20_single_gen2');
		expect(h.doc.pipetteMount).toBe('right');
		expect(h.doc.reagent).toBeUndefined();
		expect(v.pipetteName).toBe('p20_single_gen2');
		expect(v.pipetteMount).toBe('right');
	});

	it('saves the reagent teach pipette under reagent and leaves the wax pair alone', async () => {
		await saveCartLocation(USER, 'robot-b07', teach('p20_single_gen2', 'right'));
		const v = await saveCartLocation(USER, 'robot-b07', teach('p300_single_gen2', 'left'), 'reagent');
		expect(h.doc.reagent.pipetteName).toBe('p300_single_gen2');
		expect(h.doc.reagent.pipetteMount).toBe('left');
		expect(h.doc.reagent.cartLocation).toMatchObject({ x: 99.5, y: 200.5, z: 50 });
		expect(h.doc.pipetteName).toBe('p20_single_gen2');
		expect(h.doc.pipetteMount).toBe('right');
		expect(v.line).toBe('reagent');
		expect(v.pipetteName).toBe('p300_single_gen2');
		expect((await getCalibration('robot-b07'))?.pipetteName).toBe('p20_single_gen2');
		expect(h.audits.at(-1)).toMatchObject({ action: 'arm_wax_fill.reagent_cart_location', newData: { pipetteName: 'p300_single_gen2', pipetteMount: 'left' } });
	});

	it('keeps the reagent line’s own last pipette when the form sends none', async () => {
		await saveCartLocation(USER, 'robot-b07', teach('p20_single_gen2', 'right'));
		await saveCartLocation(USER, 'robot-b07', teach('p300_single_gen2', 'left'), 'reagent');
		await saveCartLocation(USER, 'robot-b07', teach('', ''), 'reagent');
		expect(h.doc.reagent.pipetteName).toBe('p300_single_gen2');
		expect(h.doc.reagent.pipetteMount).toBe('left');
	});

	it('reads an old reagent teach (no pipette saved) as null, never the wax pipette', async () => {
		h.doc = {
			_id: 'robot-b07',
			pipetteName: 'p20_single_gen2',
			pipetteMount: 'right',
			cartLocation: { x: 1, y: 2, z: 3, tipAdjust: { x: 0, y: 0 } },
			reagent: { cartLocation: { x: 4, y: 5, z: 6, tipAdjust: { x: 0, y: 0 } } }
		};
		const v = await getCalibration('robot-b07', 'reagent');
		expect(v?.pipetteName).toBeNull();
		expect(v?.pipetteMount).toBe('left');
	});
});
