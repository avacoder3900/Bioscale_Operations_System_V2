/**
 * The reagent wizard's Fill Lot actions after their server halves moved to
 * fill-lot-choice.ts (2026-12-10): selectFillLot, createFillLot and
 * recordBatchNote answer and write as before. In-memory database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('../step-program/__tests__/fake-db');
	const { fillLotDay, fakeFindOrOpenDayFillLot } = await import('../step-program/__tests__/fake-fill-lots');
	const models = fakeModels(['ReagentBatchRecord', 'CartridgeRecord', 'AssayDefinition', 'FillLot', 'ReagentSetLot', 'AuditLog']);
	let n = 0;
	return {
		connectDB: async () => {},
		generateId: () => `note${++n}`,
		NON_CALIBRATED_LOT_LABEL: 'non-calibrated',
		NON_CALIBRATED_REAGENT_LOT: 'non-calibrated',
		fillLotDay,
		findOrOpenDayFillLot: fakeFindOrOpenDayFillLot(() => models.FillLot),
		...models
	};
});
vi.mock('$lib/server/services/inventory-transaction', () => ({}));
vi.mock('$lib/server/services/bucket-service', () => ({}));
vi.mock('$lib/server/manufacturing/resource-locks', () => ({}));
vi.mock('$lib/server/manufacturing/locked-cartridges', () => ({}));
vi.mock('$lib/server/opentrons/proxy', () => ({}));
vi.mock('$lib/server/opentrons/bridge-token', () => ({}));
vi.mock('$lib/server/permissions', () => ({ requirePermission: vi.fn() }));
vi.mock('$lib/server/manufacturing/reagent-wizard', () => ({}));
vi.mock('$lib/server/opentrons/run-lifecycle-records', () => ({ lifecycleActions: () => ({}) }));

import * as db from '$lib/server/db';
import type { FakeModel } from '../step-program/__tests__/fake-db';
import { actions } from '../../../routes/manufacturing/cart-mfg/(robots)/reagent-filling/+page.server';
import { fillLotDay } from '../step-program/__tests__/fake-fill-lots';

const M = db as unknown as Record<string, FakeModel>;
const A = actions as Record<string, (ev: any) => Promise<any>>;
const TODAY = fillLotDay(new Date());

function ev(fields: Record<string, string>) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request('http://bims.test/x', { method: 'POST', body: fd }), locals: { user: { _id: 'u1', username: 'alejandro' } } };
}

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	M.ReagentSetLot.reset([
		{ _id: 'rl1', lotNumber: 'RL-9', status: 'active', assayId: 'a1' },
		{ _id: 'rlx', lotNumber: 'RL-1', status: 'retired' }
	]);
	M.FillLot.reset([{ _id: 'fl1', fillLotNumber: `FL-${TODAY}-001`, status: 'open', reagentLotId: 'rl1', reagentLotNumber: 'RL-9', runIds: ['rbA'] }]);
	M.ReagentBatchRecord.reset([{ _id: 'run1', assayType: { _id: 'a1', name: 'Cortisol' }, cartridgesFilled: [{ cartridgeId: 'C1' }, { cartridgeId: 'C2' }], notes: [] }]);
	M.CartridgeRecord.reset([{ _id: 'C1', notes: [{ _id: 'old', phase: 'reagent_prep', body: 'old' }, { _id: 'w', phase: 'wax' }] }, { _id: 'C2' }]);
});

describe('selectFillLot', () => {
	it("a reagent lot joins today's fill lot and stamps the run", async () => {
		const r = await A.selectFillLot(ev({ runId: 'run1', reagentLotId: 'rl1' }));
		expect(r).toEqual({ success: true, fillLot: { _id: 'fl1', fillLotNumber: `FL-${TODAY}-001`, decksSoFar: 1 } });
		expect(M.ReagentBatchRecord.get('run1')).toMatchObject({ status: 'Loading', fillLotId: 'fl1', fillLotNumber: `FL-${TODAY}-001`, reagentLotId: 'rl1', reagentLotNumber: 'RL-9' });
		expect(M.ReagentBatchRecord.get('run1')!.fillLotSelectedAt).toBeInstanceOf(Date);
	});
	it("non-calibrated opens the run's assay's lot; no lot clears the fields", async () => {
		await A.selectFillLot(ev({ runId: 'run1', reagentLotId: 'non-calibrated' }));
		const run = M.ReagentBatchRecord.get('run1')!;
		expect(run).toMatchObject({ reagentLotId: '', reagentLotNumber: 'non-calibrated', fillLotNumber: `FL-${TODAY}-002` });
		expect(M.FillLot.get(run.fillLotId)).toMatchObject({ assayId: 'a1', reagentLotSource: 'non-calibrated' });
		expect(await A.selectFillLot(ev({ runId: 'run1' }))).toEqual({ success: true });
		expect(M.ReagentBatchRecord.get('run1')).toMatchObject({ fillLotId: '', fillLotNumber: '', reagentLotId: '', reagentLotNumber: '' });
	});
	it('refusals, in its words', async () => {
		expect((await A.selectFillLot(ev({ runId: 'run1', reagentLotId: 'rlx' }))).data).toEqual({ error: 'Reagent lot not found or retired' });
		await M.FillLot.updateOne({ _id: 'fl1' }, { $set: { status: 'closed' } });
		expect((await A.selectFillLot(ev({ runId: 'run1', fillLotId: 'fl1' }))).data).toEqual({ error: 'Fill lot not found or closed' });
		M.FillLot.reset([{ _id: 'fl2', fillLotNumber: `FL-${TODAY}-001`, status: 'open', reagentLotId: 'rlx' }]);
		expect((await A.selectFillLot(ev({ runId: 'run1', fillLotId: 'fl2' }))).data).toEqual({ error: "The fill lot's reagent lot is missing or retired" });
	});
});

describe('createFillLot', () => {
	it('reuses today\'s lot for the reagent lot', async () => {
		const r = await A.createFillLot(ev({ reagentLotId: 'rl1' }));
		expect(r).toMatchObject({ success: true, reused: true, fillLot: { _id: 'fl1' } });
		expect((await A.createFillLot(ev({}))).data).toEqual({ error: 'Pick a reagent lot, or "Non-calibrated reagent lot chemicals"' });
	});
});

describe('recordBatchNote', () => {
	it('one reagent_prep note on every cart and the run, pull-then-push', async () => {
		const r = await A.recordBatchNote(ev({ runId: 'run1', noteBody: '  Beads box 2 ' }));
		expect(r).toMatchObject({ success: true, cartridgeCount: 2 });
		const c1 = M.CartridgeRecord.get('C1')!.notes as any[];
		expect(c1.map((n) => n.phase)).toEqual(['wax', 'reagent_prep']);
		expect(c1[1]).toMatchObject({ _id: r.noteId, body: 'Beads box 2', author: { _id: 'u1', username: 'alejandro' } });
		expect(M.CartridgeRecord.get('C2')!.notes).toEqual([c1[1]]);
		expect(M.ReagentBatchRecord.get('run1')!.notes).toEqual([c1[1]]);
	});
	it('refusals, in its words', async () => {
		expect((await A.recordBatchNote(ev({ runId: 'run1', noteBody: ' ' }))).data).toEqual({ error: 'Note body is empty' });
		M.ReagentBatchRecord.reset([{ _id: 'run1', cartridgesFilled: [] }]);
		expect((await A.recordBatchNote(ev({ runId: 'run1', noteBody: 'x' }))).data).toEqual({ error: 'No cartridges loaded on this run yet — load the deck first.' });
	});
});
