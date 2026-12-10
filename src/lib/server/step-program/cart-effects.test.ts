/**
 * Cart record changes of a Step Program run (STEP-PROGRAM-1 §9.2): the
 * Protocol mode's scan rules, its attachCart, and the end of the run — filled
 * carts to wax_filled, the rest back to backing, the wax run closed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	labels: new Map<string, string>(),
	consumed: [] as { cycleId: string; barcodes: string[]; waxRunId: string }[],
	consumeFail: null as null | Error,
	returned: [] as string[][],
	advanced: [] as { cartIds: string[]; via: string }[],
	/** The wax run handed to advanceCartsToWaxFilled (it stamps waxFilling.* from it). */
	advancedRuns: [] as any[],
	hardDeleted: [] as unknown[]
}));

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	return { connectDB: async () => {}, generateId: () => 'gid', ...fakeModels(['CartridgeRecord', 'BucketCycle', 'WaxFillingRun', 'AuditLog']) };
});
vi.mock('$lib/server/services/bucket-service', () => {
	class BucketError extends Error {
		constructor(
			message: string,
			public status = 400
		) {
			super(message);
		}
	}
	return {
		BucketError,
		BACKED_STAGE: 'backing',
		STAGE_LABELS: { barcoded: 'Barcoded', unpressed: 'Unpressed', backing: 'Backed' },
		cycleLabel: (bucketId: string, cycleNumber: number) => `${bucketId} #${cycleNumber}`,
		findBucketLabels: async (codes: string[]) => new Map(codes.filter((c) => h.labels.has(c)).map((c) => [c, h.labels.get(c)!])),
		consumeCarts: async (i: { cycleId: string; barcodes: string[]; waxRunId: string }) => {
			if (h.consumeFail) throw h.consumeFail;
			h.consumed.push({ cycleId: i.cycleId, barcodes: i.barcodes, waxRunId: i.waxRunId });
			return { qtyBefore: 1, qtyAfter: 0, consumed: i.barcodes };
		},
		returnCarts: async (i: { barcodes: string[] }) => {
			h.returned.push(i.barcodes);
			return { returned: i.barcodes, loose: [] };
		}
	};
});
vi.mock('$lib/server/services/cartridge-hard-delete', () => ({ hardDeleteUnfinalizedCartridges: async (f: unknown) => h.hardDeleted.push(f) }));
vi.mock('$lib/server/opentrons/run-lifecycle-records', () => ({
	advanceCartsToWaxFilled: async (run: unknown, cartIds: string[], _u: unknown, via: string) => {
		h.advanced.push({ cartIds, via });
		h.advancedRuns.push(run);
		return { advanced: cartIds.length, skipped: 0 };
	}
}));

import * as db from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import { AttachError, attachCart, bucketRefusal, bucketRefusedBarcodes, cartScanProblem, finalizeWaxRun, recordLateFill } from './cart-effects';

const M = db as unknown as Record<string, FakeModel>;
const RUNNER = { _id: 'step-runner', username: 'Step Runner' };
const RUN = { _id: 'r1', robot: { _id: 'robot-b14', name: 'OT-2 B14' }, cartPosition: 1 };

beforeEach(() => {
	for (const k of ['CartridgeRecord', 'BucketCycle', 'WaxFillingRun', 'AuditLog']) M[k].reset();
	h.labels = new Map();
	h.consumed = [];
	h.consumeFail = null;
	h.returned = [];
	h.advanced = [];
	h.advancedRuns = [];
	h.hardDeleted = [];
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('cartScanProblem (Protocol mode rules)', () => {
	it('backed carts pass; other statuses, bucket labels and unknown carts do not; test mode passes unknown carts', async () => {
		M.CartridgeRecord.reset([
			{ _id: 'OK', status: 'backing' },
			{ _id: 'DONE', status: 'wax_filled' }
		]);
		h.labels.set('LBL', 'B-7');
		expect(await cartScanProblem('OK', false)).toBeNull();
		expect(await cartScanProblem('DONE', false)).toContain('"wax_filled"');
		expect(await cartScanProblem('LBL', true)).toBe('LBL is the label on bucket B-7, not a cartridge.');
		expect(await cartScanProblem('NEW', false)).toContain('is not in the system');
		expect(await cartScanProblem('NEW', true)).toBeNull();
	});
});

describe('attachCart', () => {
	it('draws a backed cart from its open bucket pass and puts it on the wax run at wax_filling', async () => {
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		M.BucketCycle.reset([{ _id: 'cyc1', status: 'open', cartridgeIds: ['CART-A'], bucketId: 'B1', cycleNumber: 2 }]);
		M.WaxFillingRun.reset([{ _id: 'w1', cartridgeIds: [] }]);
		await attachCart(RUNNER, RUN, 'w1', 'CART-A', false);
		expect(h.consumed).toEqual([{ cycleId: 'cyc1', barcodes: ['CART-A'], waxRunId: 'w1' }]);
		expect(M.CartridgeRecord.get('CART-A')).toMatchObject({ status: 'wax_filling', waxFilling: { runId: 'w1', robotId: 'robot-b14', robotName: 'OT-2 B14', deckPosition: 1 } });
		expect(M.WaxFillingRun.get('w1')!.cartridgeIds).toEqual(['CART-A']);
		// Again for the same run: a no-op, still on the run once.
		await attachCart(RUNNER, RUN, 'w1', 'CART-A', false);
		expect(h.consumed).toHaveLength(1);
		expect(M.WaxFillingRun.get('w1')!.cartridgeIds).toEqual(['CART-A']);
	});
	it('test mode synthesises an unknown cart; production refuses it; a bucket refusal is an AttachError', async () => {
		M.WaxFillingRun.reset([{ _id: 'w1', cartridgeIds: [] }]);
		await expect(attachCart(RUNNER, RUN, 'w1', 'NEW', false)).rejects.toBeInstanceOf(AttachError);
		await attachCart(RUNNER, RUN, 'w1', 'NEW', true);
		expect(M.CartridgeRecord.get('NEW')).toMatchObject({ status: 'wax_filling', backing: { synthetic: true } });
		expect(M.AuditLog.all().some((a) => a.action === 'step_program.synthetic_cart')).toBe(true);
		M.CartridgeRecord.reset([{ _id: 'CART-B', status: 'backing' }]);
		M.BucketCycle.reset([{ _id: 'cyc2', status: 'open', cartridgeIds: ['CART-B'], bucketId: 'B2', cycleNumber: 1 }]);
		const { BucketError } = await import('$lib/server/services/bucket-service');
		h.consumeFail = new BucketError('Pass is not open.', 404);
		await expect(attachCart(RUNNER, RUN, 'w1', 'CART-B', false)).rejects.toThrow('Bucket B2 #1: Pass is not open.');
		expect(M.CartridgeRecord.get('CART-B')!.status).toBe('backing');
	});
});

describe('bucketRefusal (Cart Check Pre-fetched)', () => {
	it('an open pass past backing that lists the cart is refused with the attach text; a backed pass, a closed pass or no pass is not', async () => {
		M.BucketCycle.reset([
			{ _id: 'c1', status: 'open', stage: 'unpressed', cartridgeIds: ['EARLY'], bucketId: 'B1', cycleNumber: 2 },
			{ _id: 'c2', status: 'open', stage: 'backing', cartridgeIds: ['OK'], bucketId: 'B2', cycleNumber: 1 },
			{ _id: 'c3', status: 'closed', stage: 'unpressed', cartridgeIds: ['GONE'], bucketId: 'B3', cycleNumber: 4 }
		]);
		expect(await bucketRefusal('EARLY')).toBe('Bucket B1 #2: B1 #2 is at Unpressed — only Backed buckets feed wax filling. Advance it on the board first.');
		expect(await bucketRefusal('OK')).toBeNull();
		expect(await bucketRefusal('GONE')).toBeNull();
		expect(await bucketRefusal('LOOSE')).toBeNull();
		expect([...(await bucketRefusedBarcodes(['EARLY', 'OK', 'GONE', 'LOOSE']))]).toEqual(['EARLY']);
		expect([...(await bucketRefusedBarcodes([]))]).toEqual([]);
	});
});

describe('finalizeWaxRun', () => {
	it('completed: filled carts to wax_filled, the unfilled one back to backing, the wax run completed', async () => {
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'Running', cartridgeIds: ['A', 'B'] }]);
		M.CartridgeRecord.reset([{ _id: 'B', status: 'wax_filling', waxFilling: { runId: 'w1' }, bucket: { cycleId: 'c1' } }]);
		const r = await finalizeWaxRun(RUNNER, { stepRunId: 'r1', waxRunId: 'w1', status: 'completed', recordsCarts: true, filledBarcodes: ['A'], reason: null });
		expect(h.advanced).toEqual([{ cartIds: ['A'], via: 'step-program run completed' }]);
		expect(h.returned).toEqual([['B']]);
		expect(M.CartridgeRecord.get('B')!.status).toBe('backing');
		expect(M.WaxFillingRun.get('w1')).toMatchObject({ status: 'completed', opentronsRunFinalStatus: 'succeeded' });
		expect(r).toMatchObject({ status: 'completed', advanced: 1, reverted: 1 });
		expect(M.AuditLog.all().some((a) => a.action === 'step_program.wax_run_end')).toBe(true);
	});
	it('filled carts are advanced from the wax run itself, so they take its waxSourceLot as the wizard\'s carts do (2026-12-10)', async () => {
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'Running', cartridgeIds: ['A'], waxSourceLot: 'WAX-LOT-7' }]);
		await finalizeWaxRun(RUNNER, { stepRunId: 'r1', waxRunId: 'w1', status: 'completed', recordsCarts: true, filledBarcodes: ['A'], reason: null });
		expect(h.advancedRuns).toHaveLength(1);
		expect(h.advancedRuns[0]).toMatchObject({ _id: 'w1', waxSourceLot: 'WAX-LOT-7' });
	});
	it('stopped: filled carts still advance (they hold wax); the wax run is aborted with the reason', async () => {
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'Running', cartridgeIds: ['A'] }]);
		await finalizeWaxRun(RUNNER, { stepRunId: 'r1', waxRunId: 'w1', status: 'stopped', recordsCarts: true, filledBarcodes: ['A'], reason: 'Stopped By Operator' });
		expect(h.advanced).toHaveLength(1);
		expect(M.WaxFillingRun.get('w1')).toMatchObject({ status: 'aborted', abortReason: 'Stopped By Operator', opentronsRunFinalStatus: 'stopped' });
	});
	it('dry / presence-only: no cart is touched, the wax run still closes', async () => {
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'Running', cartridgeIds: [] }]);
		await finalizeWaxRun(RUNNER, { stepRunId: 'r1', waxRunId: 'w1', status: 'completed', recordsCarts: false, filledBarcodes: ['X'], reason: null });
		expect(h.advanced).toEqual([]);
		expect(h.returned).toEqual([]);
		expect(M.WaxFillingRun.get('w1')!.status).toBe('completed');
	});
});

describe('recordLateFill (runner 0.5.0: a fill reported after BIMS ended the run)', () => {
	it('a cart the end sent back to backing is drawn again, put on the closed wax run and advanced to wax_filled', async () => {
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'backing' }]);
		M.BucketCycle.reset([{ _id: 'cyc1', status: 'open', cartridgeIds: ['CART-A'], bucketId: 'B1', cycleNumber: 2 }]);
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'aborted', cartridgeIds: [] }]);
		expect(await recordLateFill(RUNNER, RUN, 'w1', 'CART-A', false)).toEqual({ advanced: 1 });
		expect(h.consumed).toEqual([{ cycleId: 'cyc1', barcodes: ['CART-A'], waxRunId: 'w1' }]);
		expect(M.WaxFillingRun.get('w1')!.cartridgeIds).toEqual(['CART-A']);
		expect(h.advanced).toEqual([{ cartIds: ['CART-A'], via: 'step-program late journal' }]);
	});

	it('a cart that moved on since is refused with an AttachError and not advanced', async () => {
		M.CartridgeRecord.reset([{ _id: 'CART-A', status: 'wax_filled' }]);
		M.WaxFillingRun.reset([{ _id: 'w1', status: 'aborted', cartridgeIds: [] }]);
		await expect(recordLateFill(RUNNER, RUN, 'w1', 'CART-A', false)).rejects.toBeInstanceOf(AttachError);
		expect(h.advanced).toEqual([]);
	});
});
