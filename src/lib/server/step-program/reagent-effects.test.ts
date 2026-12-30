/**
 * The reagent run's cart records (reagent-effects.ts) against the in-memory
 * database: the admission rule, a cart put on the run, the end (only filled
 * carts kept, finalizeReagentRun for them, Aborted on a stop), a late fill,
 * and the Setup checks at Start. finalizeReagentRun itself is mocked: it is
 * the wizard's, unchanged, and has its own tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ finalized: [] as string[], labels: new Map<string, string>() }));

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	const { fillLotDay, fakeFindOrOpenDayFillLot } = await import('./__tests__/fake-fill-lots');
	const models = fakeModels(['ReagentBatchRecord', 'CartridgeRecord', 'AuditLog', 'AssayDefinition', 'FillLot', 'ReagentSetLot']);
	return {
		connectDB: async () => {},
		generateId: (() => {
			let n = 0;
			return () => `id${++n}`;
		})(),
		NON_CALIBRATED_LOT_LABEL: 'non-calibrated',
		NON_CALIBRATED_REAGENT_LOT: 'non-calibrated',
		fillLotDay,
		findOrOpenDayFillLot: fakeFindOrOpenDayFillLot(() => models.FillLot),
		...models
	};
});
vi.mock('$lib/server/services/bucket-service', () => ({
	findBucketLabels: async (codes: string[]) => new Map(codes.filter((c) => h.labels.has(c)).map((c) => [c, h.labels.get(c)!]))
}));
vi.mock('$lib/server/opentrons/run-lifecycle-records', async () => {
	const { ReagentBatchRecord } = (await import('$lib/server/db')) as any;
	return {
		PRE_REAGENT_STATUSES: ['backing', 'wax_filled', 'wax_qc', 'wax_ready', 'wax_stored'],
		finalizeReagentRun: vi.fn(async (id: string) => {
			h.finalized.push(id);
			const now = new Date();
			await ReagentBatchRecord.updateOne({ _id: id }, { $set: { status: 'Completed', finalizedAt: now, robotReleasedAt: now } });
			return { ok: true };
		})
	};
});
vi.mock('./cart-effects', () => ({ AttachError: class AttachError extends Error {} }));

import * as db from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import { AttachError } from './cart-effects';
import { attachReagentCart, finalizeReagentStepRun, reagentCartProblem, reagentStartRecord, recordLateReagentFill } from './reagent-effects';

const M = db as unknown as Record<string, FakeModel>;
const USER = { _id: 'u1', username: 'alejandro' };
const RUN = { _id: 'r1', cartPosition: 4 };

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	h.finalized = [];
	h.labels = new Map();
	M.CartridgeRecord.reset([
		{ _id: 'C1', status: 'wax_filled' },
		{ _id: 'C2', status: 'wax_ready' },
		{ _id: 'C3', status: 'wax_filling' },
		{ _id: 'C4', status: 'reagent_filled' }
	]);
	M.ReagentBatchRecord.reset([{ _id: 'rb1', status: 'Running', robot: { _id: 'robot-b14', name: 'B14' }, operator: { _id: 'u1', username: 'alejandro' }, cartridgesFilled: [] }]);
});

describe('reagentCartProblem: the wizard admission rule', () => {
	it('wax-stage carts pass; others are refused in the wizard words', async () => {
		expect(await reagentCartProblem('C1')).toBeNull();
		expect(await reagentCartProblem('C2')).toBeNull();
		expect(await reagentCartProblem('C3')).toBe("Cartridge C3 can't be reagent-filled — it hasn't finished wax filling.");
		expect(await reagentCartProblem('C4')).toMatch(/already past wax/);
		expect(await reagentCartProblem('NOPE')).toBe('Cartridge NOPE not found. It must go through wax filling first.');
		h.labels.set('BKT', 'Bucket 7');
		expect(await reagentCartProblem('BKT')).toBe('BKT is the label on bucket Bucket 7, not a cartridge.');
	});
});

describe('attachReagentCart', () => {
	it('puts the cart on the run once, at the Setup cart position; a refused cart throws', async () => {
		await attachReagentCart(RUN, 'rb1', 'C1');
		await attachReagentCart(RUN, 'rb1', 'C1');
		expect(M.ReagentBatchRecord.get('rb1')!.cartridgesFilled).toEqual([{ cartridgeId: 'C1', deckPosition: 4 }]);
		await expect(attachReagentCart(RUN, 'rb1', 'C3')).rejects.toBeInstanceOf(AttachError);
		expect(M.CartridgeRecord.get('C1')!.status).toBe('wax_filled');
	});
});

describe('finalizeReagentStepRun', () => {
	const end = (over: Record<string, unknown>) =>
		finalizeReagentStepRun(USER, { stepRunId: 'r1', reagentRunId: 'rb1', status: 'completed', recordsCarts: true, leaveCarts: false, filledBarcodes: [], reason: null, ...over } as any);
	beforeEach(async () => {
		await attachReagentCart(RUN, 'rb1', 'C1');
		await attachReagentCart(RUN, 'rb1', 'C2');
	});

	it('completed: only the filled carts stay on the run and finalizeReagentRun records them', async () => {
		const r = await end({ filledBarcodes: ['C1'] });
		expect(M.ReagentBatchRecord.get('rb1')!.cartridgesFilled).toEqual([{ cartridgeId: 'C1', deckPosition: 4 }]);
		expect(h.finalized).toEqual(['rb1']);
		expect(r).toMatchObject({ status: 'Completed', recorded: 1, dropped: 1 });
		expect(M.AuditLog.all().map((a) => a.action)).toContain('step_program.reagent_run_end');
	});
	it('stopped with filled carts: they are recorded, the run is then Aborted with the reason', async () => {
		await end({ status: 'stopped', filledBarcodes: ['C2'], reason: 'Operator Stop' });
		expect(h.finalized).toEqual(['rb1']);
		expect(M.ReagentBatchRecord.get('rb1')).toMatchObject({ status: 'Aborted', abortReason: 'Operator Stop', cartridgesFilled: [{ cartridgeId: 'C2', deckPosition: 4 }] });
	});
	it('failed with nothing filled: Aborted, robot released, nothing recorded', async () => {
		await end({ status: 'failed', filledBarcodes: [], reason: 'Arm Link Lost' });
		expect(h.finalized).toEqual([]);
		const rb = M.ReagentBatchRecord.get('rb1')!;
		expect(rb).toMatchObject({ status: 'Aborted', abortReason: 'Arm Link Lost', cartridgesFilled: [] });
		expect(rb.robotReleasedAt).toBeInstanceOf(Date);
	});
	it('Recover (leaveCarts) records no cart even when the runner said filled', async () => {
		await end({ status: 'failed', filledBarcodes: ['C1'], leaveCarts: true, reason: 'Recover' });
		expect(h.finalized).toEqual([]);
		expect(M.ReagentBatchRecord.get('rb1')!.status).toBe('Aborted');
	});
	it("the run's Batch Note goes on each recorded cart, the wizard's pull-then-push (one reagent_prep note, other notes kept)", async () => {
		const note = { _id: 'n2', body: 'Lot 7 beads', phase: 'reagent_prep', author: { _id: 'u1', username: 'alejandro' }, createdAt: new Date('2026-12-10T15:00:00Z') };
		await M.ReagentBatchRecord.updateOne({ _id: 'rb1' }, { $set: { notes: [{ _id: 'r0', phase: 'reagent_run', body: 'arm run' }, note] } });
		await M.CartridgeRecord.updateOne({ _id: 'C1' }, { $set: { notes: [{ _id: 'w1', phase: 'wax', body: 'wax ok' }, { _id: 'n1', phase: 'reagent_prep', body: 'old' }] } });
		await end({ filledBarcodes: ['C1'] });
		expect(M.CartridgeRecord.get('C1')!.notes).toEqual([{ _id: 'w1', phase: 'wax', body: 'wax ok' }, note]);
		// C2 was not filled: no note.
		expect(M.CartridgeRecord.get('C2')!.notes).toBeUndefined();
		const runNotes = M.ReagentBatchRecord.get('rb1')!.notes as any[];
		expect(runNotes.filter((n) => n.phase === 'reagent_prep')).toEqual([note]);
		expect(runNotes.filter((n) => n.phase === 'reagent_run')).toHaveLength(1);
	});
	it('no Batch Note on the run: the carts get none', async () => {
		await end({ filledBarcodes: ['C1'] });
		expect(M.CartridgeRecord.get('C1')!.notes).toBeUndefined();
	});
	it('Accept Any Barcode: completed with no cart on the run', async () => {
		await end({ recordsCarts: false, filledBarcodes: ['ANY'] });
		expect(M.ReagentBatchRecord.get('rb1')!.cartridgesFilled).toEqual([]);
		expect(M.ReagentBatchRecord.get('rb1')!.status).toBe('Completed');
	});
});

describe('recordLateReagentFill', () => {
	it('a run that ended with nothing filled is finalized with the late cart and stays Aborted', async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rb1', status: 'Aborted', cartridgesFilled: [] }]);
		await recordLateReagentFill(USER, RUN, 'rb1', 'C1');
		expect(h.finalized).toEqual(['rb1']);
		expect(M.ReagentBatchRecord.get('rb1')).toMatchObject({ status: 'Aborted', cartridgesFilled: [{ cartridgeId: 'C1', deckPosition: 4 }] });
	});
	it('a finalized run: the cart is put back on it and stamped reagent_filled with the run data', async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rb1', status: 'Completed', finalizedAt: new Date(), isResearch: false, assayType: { _id: 'a1', name: 'Cortisol' }, fillLotId: 'fl1', cartridgesFilled: [] }]);
		expect(await recordLateReagentFill(USER, RUN, 'rb1', 'C2')).toEqual({ advanced: 1 });
		expect(M.CartridgeRecord.get('C2')).toMatchObject({ status: 'reagent_filled', assayId: 'a1', reagentFilling: { runId: 'rb1', deckPosition: 4, fillLotId: 'fl1', isResearch: false } });
		expect(h.finalized).toEqual([]);
		await expect(recordLateReagentFill(USER, RUN, 'rb1', 'C3')).rejects.toBeInstanceOf(AttachError);
	});
	it("a late cart gets the run's Batch Note too", async () => {
		const note = { _id: 'n2', body: 'Lot 7 beads', phase: 'reagent_prep' };
		M.ReagentBatchRecord.reset([{ _id: 'rb1', status: 'Completed', finalizedAt: new Date(), isResearch: false, assayType: { _id: 'a1', name: 'Cortisol' }, cartridgesFilled: [], notes: [note] }]);
		await recordLateReagentFill(USER, RUN, 'rb1', 'C2');
		expect(M.CartridgeRecord.get('C2')!.notes).toEqual([note]);
	});
});

describe('reagentStartRecord: Setup checked at Start', () => {
	// 2026-12-10 in the lab's day (America/Chicago).
	const NOW = new Date('2026-12-10T18:00:00Z');
	const NONE = { fillLotDay: null, fillLotId: null, fillLotNumber: null, reagentLotId: null, reagentLotNumber: null };
	const TODAY = (fillLotId: string | null) => ({ ...NONE, fillLotDay: '20261210', fillLotId });
	const start = (s: Record<string, unknown>) => reagentStartRecord({ ...NONE, ...s } as any, { actor: 'alejandro', now: NOW });
	// The shared fill lot opener reads the clock itself: pin it to NOW.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});
	afterEach(() => vi.useRealTimers());
	beforeEach(() => {
		M.AssayDefinition.reset([{ _id: 'a1', name: 'Cortisol', skuCode: 'CRT' }]);
		M.FillLot.reset([
			{ _id: 'fl1', fillLotNumber: 'FL-20261210-001', status: 'open', reagentLotId: 'rl1' },
			{ _id: 'fl0', fillLotNumber: 'FL-20261209-001', status: 'closed', reagentLotId: 'rl1' },
			{ _id: 'flnc', fillLotNumber: 'FL-20261210-002', status: 'open', reagentLotId: '', reagentLotSource: 'non-calibrated' }
		]);
		M.ReagentSetLot.reset([{ _id: 'rl1', lotNumber: 'RL-9', status: 'active' }]);
	});
	it('needs an assay unless Research Run; the assay must exist', async () => {
		expect(await start({ assayTypeId: null, isResearch: false })).toEqual({ error: 'Choose An Assay' });
		expect(await start({ assayTypeId: 'gone', isResearch: false })).toEqual({ error: 'Assay Not Found' });
		const r = (await start({ assayTypeId: 'a1', isResearch: false, ...TODAY(null) })) as { fields: any };
		expect(r.fields).toMatchObject({ assayType: { _id: 'a1', name: 'Cortisol', skuCode: 'CRT' }, isResearch: false, fillLotId: '', fillLotNumber: '', reagentLotId: '', reagentLotNumber: '' });
		const research = (await start({ assayTypeId: 'a1', isResearch: true, ...TODAY(null) })) as { fields: any };
		expect(research.fields).toMatchObject({ assayType: null, isResearch: true });
	});
	it("today's chosen fill lot must still be open with an active reagent lot (non-calibrated needs none), the wizard's words", async () => {
		expect(await start({ assayTypeId: 'a1', isResearch: false, ...TODAY('fl0') })).toEqual({ error: 'Fill lot not found or closed' });
		expect(await start({ assayTypeId: 'a1', isResearch: false, ...TODAY('gone') })).toEqual({ error: 'Fill lot not found or closed' });
		const ok = (await start({ assayTypeId: 'a1', isResearch: false, ...TODAY('fl1') })) as { fields: any };
		expect(ok.fields).toMatchObject({ fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' });
		const nc = (await start({ assayTypeId: 'a1', isResearch: false, ...TODAY('flnc') })) as { fields: any };
		expect(nc.fields).toMatchObject({ fillLotId: 'flnc', reagentLotId: '', reagentLotNumber: 'non-calibrated' });
		M.ReagentSetLot.reset([{ _id: 'rl1', lotNumber: 'RL-9', status: 'retired' }]);
		expect(await start({ assayTypeId: 'a1', isResearch: false, ...TODAY('fl1') })).toEqual({ error: "The fill lot's reagent lot is missing or retired" });
	});
	it("a choice from an earlier day is not used: today's default (today's last deck's reagent lot), else no fill lot", async () => {
		const yesterday = { fillLotDay: '20261209', fillLotId: 'fl0', fillLotNumber: 'FL-20261209-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' };
		// No deck on a fill lot today: no fill lot.
		const none = (await start({ assayTypeId: 'a1', isResearch: false, ...yesterday })) as { fields: any };
		expect(none.fields).toMatchObject({ fillLotId: '', fillLotNumber: '', reagentLotId: '', reagentLotNumber: '' });
		// Today's last deck was on fl1 (RL-9): the run joins today's fill lot for RL-9.
		M.ReagentBatchRecord.reset([
			{ _id: 'old', fillLotId: 'flnc', fillLotNumber: 'FL-20261210-002', createdAt: new Date('2026-12-10T14:00:00Z') },
			{ _id: 'last', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', createdAt: new Date('2026-12-10T16:00:00Z') }
		]);
		const def = (await start({ assayTypeId: 'a1', isResearch: false, ...yesterday })) as { fields: any };
		expect(def.fields).toMatchObject({ fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' });
		// A never-chosen Setup takes the default too; today's "No fill lot" does not.
		expect(((await start({ assayTypeId: 'a1', isResearch: false })) as { fields: any }).fields.fillLotId).toBe('fl1');
		expect(((await start({ assayTypeId: 'a1', isResearch: false, ...TODAY(null) })) as { fields: any }).fields.fillLotId).toBe('');
	});
});
