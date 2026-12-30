/**
 * Wax source lots (wax-lots.ts): the Wax Lot menu, the remaining-volume
 * lookup the wax wizard's recordWaxPrep uses, and the Experimental run's
 * Start check. Models are the Step Program's in-memory fakes; no DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('../step-program/__tests__/fake-db');
	return { connectDB: async () => {}, ...fakeModels(['WaxBatch', 'ReceivingLot', 'ManufacturingSettings']) };
});

import * as db from '$lib/server/db';
import type { FakeModel } from '../step-program/__tests__/fake-db';
import { computeFillVolumeUl, listWaxLots, setupWaxLot, waxLotProblem, waxLotRemainingUl, waxRunFillVolumeUl } from './wax-lots';

const M = db as unknown as Record<string, FakeModel>;
const T = (n: number) => new Date(Date.UTC(2026, 11, n));

beforeEach(() => {
	M.WaxBatch.reset([
		{ _id: 'b1', lotNumber: 'WB-001', lotBarcode: 'WBC-001', remainingVolumeUl: 5000, createdAt: T(1) },
		{ _id: 'b2', lotNumber: 'WB-002', remainingVolumeUl: 100, createdAt: T(2) },
		{ _id: 'b3', lotNumber: 'WB-003', lotBarcode: 'WBC-003', remainingVolumeUl: 0, createdAt: T(3) }
	]);
	M.ReceivingLot.reset([
		{ _id: 'r1', lotId: 'RL-1', lotNumber: 'SUP-77', bagBarcode: 'BAG-1', part: { partNumber: 'PT-CT-114' }, status: 'accepted', quantity: 2, consumedUl: 4000, createdAt: T(4) },
		{ _id: 'r2', lotId: 'RL-2', lotNumber: 'SUP-78', part: { partNumber: 'PT-CT-114' }, status: 'rejected', quantity: 1, consumedUl: 0, createdAt: T(5) },
		{ _id: 'r3', lotId: 'RL-3', lotNumber: 'OTHER', part: { partNumber: 'PT-XX-1' }, status: 'accepted', quantity: 1, consumedUl: 0, createdAt: T(6) },
		{ _id: 'r4', lotId: 'RL-4', lotNumber: 'SUP-79', part: { partNumber: 'PT-CT-114' }, status: 'accepted', quantity: 1, consumedUl: 12000, createdAt: T(7) }
	]);
	M.ManufacturingSettings.reset([{ _id: 'default', waxFilling: { waxPerCartridgeUl: 20, waxFillDeadVolumeUl: 80 } }]);
});

describe('listWaxLots (the Wax Lot menu)', () => {
	it('in-house batches then purchased PT-CT-114 lots, only those with wax left', async () => {
		expect(await listWaxLots()).toEqual([
			{ barcode: 'WB-002', label: 'WB-002 (in-house)', remainingVolumeUl: 100, source: 'wax_batch' },
			{ barcode: 'WBC-001', label: 'WB-001 (in-house)', remainingVolumeUl: 5000, source: 'wax_batch' },
			{ barcode: 'RL-1', label: 'SUP-77 (purchased)', remainingVolumeUl: 20000, source: 'receiving_lot' }
		]);
	});
});

describe('waxLotRemainingUl', () => {
	it('finds a batch by barcode or lot number, a purchased lot by lot id, bag barcode or lot number', async () => {
		expect(await waxLotRemainingUl('WBC-001')).toBe(5000);
		expect(await waxLotRemainingUl('WB-001')).toBe(5000);
		expect(await waxLotRemainingUl('RL-1')).toBe(20000);
		expect(await waxLotRemainingUl('BAG-1')).toBe(20000);
		expect(await waxLotRemainingUl('SUP-77')).toBe(20000);
		expect(await waxLotRemainingUl('RL-4')).toBe(0);
	});
	it('null for an unknown key or a lot of another part', async () => {
		expect(await waxLotRemainingUl('NOPE')).toBeNull();
		expect(await waxLotRemainingUl('RL-3')).toBeNull();
	});
});

describe('fill volume', () => {
	it('the wizard formula: wax per cart × carts + dead volume, rounded up', async () => {
		expect(computeFillVolumeUl({ waxPerCartridgeUl: 19.2, waxFillDeadVolumeUl: 80 }, 24)).toBe(541);
		expect(computeFillVolumeUl(null, 0)).toBe(100);
		expect(await waxRunFillVolumeUl(3)).toBe(140);
	});
});

describe('setupWaxLot (Robot Arm Run page Setup)', () => {
	it('a new lot must be found with wax left; blank clears; the saved lot is kept even when emptied', async () => {
		expect(await setupWaxLot(' WBC-001 ', null)).toEqual({ lot: 'WBC-001' });
		expect(await setupWaxLot('', 'WBC-001')).toEqual({ lot: null });
		expect(await setupWaxLot(null, 'WBC-001')).toEqual({ lot: null });
		expect(await setupWaxLot('NOPE', null)).toEqual({ error: 'Wax Lot NOPE Not Found', status: 404 });
		expect(await setupWaxLot('RL-4', null)).toEqual({ error: 'Wax Lot RL-4 Is Empty', status: 400 });
		expect(await setupWaxLot('RL-4', 'RL-4')).toEqual({ lot: 'RL-4' });
	});
});

describe('waxLotProblem (Experimental Start)', () => {
	it('a chosen lot with enough wax passes', async () => {
		expect(await waxLotProblem('WBC-001', 24)).toBeNull();
		expect(await waxLotProblem('RL-1', 1)).toBeNull();
	});
	it('refuses no lot, an unknown lot and a lot short of the run', async () => {
		expect(await waxLotProblem(null, 2)).toBe('No Wax Lot Chosen');
		expect(await waxLotProblem('  ', 2)).toBe('No Wax Lot Chosen');
		expect(await waxLotProblem('NOPE', 2)).toBe('Wax Lot NOPE Not Found');
		expect(await waxLotProblem('WB-002', 2)).toBe('Wax Lot WB-002 Has 100 µL, Run Needs 120 µL');
		expect(await waxLotProblem('RL-4', 1)).toBe('Wax Lot RL-4 Has 0 µL, Run Needs 100 µL');
	});
});
