/**
 * The Fill Lot step on the Robot Arm Run page (2026-12-10, the reagent wizard's):
 * the default (same day / earlier day / none today), opening or joining today's
 * fill lot at pick time (reuse vs new, non-calibrated with the run's assay),
 * clearing, and the Batch Note written the wizard's way. In-memory database.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('../step-program/__tests__/fake-db');
	const { fillLotDay, fakeFindOrOpenDayFillLot } = await import('../step-program/__tests__/fake-fill-lots');
	const models = fakeModels(['ReagentBatchRecord', 'CartridgeRecord', 'AssayDefinition', 'FillLot', 'ReagentSetLot']);
	return {
		connectDB: async () => {},
		NON_CALIBRATED_LOT_LABEL: 'non-calibrated',
		NON_CALIBRATED_REAGENT_LOT: 'non-calibrated',
		fillLotDay,
		findOrOpenDayFillLot: fakeFindOrOpenDayFillLot(() => models.FillLot),
		...models
	};
});

import * as db from '$lib/server/db';
import type { FakeModel } from '../step-program/__tests__/fake-db';
import {
	applyBatchNoteToRun,
	armFillLotChoice,
	batchNoteEntryFrom,
	choiceValue,
	resolveFillLotPick,
	todaysBatchNote,
	writeBatchNote,
	type StoredFillLotChoice
} from './fill-lot-choice';

const M = db as unknown as Record<string, FakeModel>;
// 2026-12-10 in the lab's day (America/Chicago); 03:00 UTC on the 11th is still the 10th there.
const NOW = new Date('2026-12-11T03:00:00Z');
const NONE: StoredFillLotChoice = { fillLotDay: null, fillLotId: null, fillLotNumber: null, reagentLotId: null, reagentLotNumber: null };
const ctx = (over: Partial<{ assayTypeId: string | null; isResearch: boolean; assayChanged: boolean }> = {}) => ({
	assayTypeId: 'a1',
	isResearch: false,
	assayChanged: false,
	actor: 'alejandro',
	now: NOW,
	...over
});

// The shared fill lot opener reads the clock itself: pin it to NOW so the tests do not depend on the day they run.
beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	M.ReagentSetLot.reset([
		{ _id: 'rl1', lotNumber: 'RL-9', name: 'Cortisol 9', status: 'active', assayId: 'a1', createdAt: new Date('2026-12-01') },
		{ _id: 'rl2', lotNumber: 'RL-10', status: 'active', createdAt: new Date('2026-12-05') },
		{ _id: 'rlx', lotNumber: 'RL-1', status: 'retired', createdAt: new Date('2026-11-01') }
	]);
	M.FillLot.reset([
		{ _id: 'fl1', fillLotNumber: 'FL-20261210-001', status: 'open', reagentLotId: 'rl1', reagentLotNumber: 'RL-9', runIds: ['rbA', 'rbB'] },
		{ _id: 'fl0', fillLotNumber: 'FL-20261209-001', status: 'open', reagentLotId: 'rl2', reagentLotNumber: 'RL-10', runIds: [] }
	]);
});

describe('the default: the wizard rule', () => {
	it("no deck on a fill lot today: no fill lot; the lists are the wizard's (active reagent lots newest first, today's open lots)", async () => {
		const c = await armFillLotChoice(NONE, NOW);
		expect(c.defaultReagentLotId).toBe('');
		expect(c.reagentLotChoice).toBe('');
		expect(c.reagentLots.map((l) => l._id)).toEqual(['rl2', 'rl1']);
		expect(c.fillLots.map((f) => f._id)).toEqual(['fl1']);
	});
	it("today's last deck on a fill lot: its reagent lot, for a Setup never chosen or chosen on an earlier day", async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rbB', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', createdAt: new Date('2026-12-10T20:00:00Z') }]);
		expect(await armFillLotChoice(NONE, NOW)).toMatchObject({ defaultReagentLotId: 'rl1', reagentLotChoice: 'rl1' });
		const yesterday = { fillLotDay: '20261209', fillLotId: 'fl0', fillLotNumber: 'FL-20261209-001', reagentLotId: 'rl2', reagentLotNumber: 'RL-10' };
		expect(await armFillLotChoice(yesterday, NOW)).toMatchObject({ defaultReagentLotId: 'rl1', reagentLotChoice: 'rl1' });
	});
	it("a choice made today is used, \"No fill lot\" included", async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rbB', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', createdAt: new Date('2026-12-10T20:00:00Z') }]);
		expect((await armFillLotChoice({ ...NONE, fillLotDay: '20261210' }, NOW)).reagentLotChoice).toBe('');
		expect((await armFillLotChoice({ fillLotDay: '20261210', fillLotId: 'flnc', fillLotNumber: 'FL-20261210-002', reagentLotId: null, reagentLotNumber: 'non-calibrated' }, NOW)).reagentLotChoice).toBe('non-calibrated');
	});
	it("the default fill lot must still be open today", async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rbB', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', createdAt: new Date('2026-12-10T20:00:00Z') }]);
		await M.FillLot.updateOne({ _id: 'fl1' }, { $set: { status: 'closed' } });
		expect((await armFillLotChoice(NONE, NOW)).defaultReagentLotId).toBe('');
	});
});

describe('picking a reagent lot opens or joins today\'s fill lot (selectFillLot at pick time)', () => {
	it("a reagent lot with today's lot open: joins it", async () => {
		const r = await resolveFillLotPick('rl1', NONE, ctx());
		expect(r).toEqual({ changed: true, choice: { fillLotDay: '20261210', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' } });
		expect(M.FillLot.all()).toHaveLength(2);
	});
	it('a reagent lot with no lot open today: opens a new one (yesterday\'s stays as it is)', async () => {
		const r = (await resolveFillLotPick('rl2', NONE, ctx())) as { choice: StoredFillLotChoice };
		expect(r.choice).toMatchObject({ fillLotDay: '20261210', fillLotNumber: 'FL-20261210-002', reagentLotId: 'rl2', reagentLotNumber: 'RL-10' });
		expect(M.FillLot.get(r.choice.fillLotId!)).toMatchObject({ status: 'open', reagentLotId: 'rl2', reagentLotSource: 'bims', createdBy: 'alejandro' });
	});
	it("non-calibrated: the run's assay's non-calibrated lot (opened, then joined)", async () => {
		const first = (await resolveFillLotPick('non-calibrated', NONE, ctx())) as { choice: StoredFillLotChoice };
		expect(first.choice).toMatchObject({ fillLotDay: '20261210', reagentLotId: '', reagentLotNumber: 'non-calibrated' });
		expect(M.FillLot.get(first.choice.fillLotId!)).toMatchObject({ reagentLotSource: 'non-calibrated', assayId: 'a1', reagentLotId: '' });
		expect(choiceValue(first.choice)).toBe('non-calibrated');
		// Re-picked from a fresh Setup: the same lot. Another assay: its own lot.
		const again = (await resolveFillLotPick('non-calibrated', NONE, ctx())) as { choice: StoredFillLotChoice };
		expect(again.choice.fillLotId).toBe(first.choice.fillLotId);
		const other = (await resolveFillLotPick('non-calibrated', first.choice, ctx({ assayTypeId: 'a2', assayChanged: true }))) as { choice: StoredFillLotChoice };
		expect(other.choice.fillLotId).not.toBe(first.choice.fillLotId);
		expect(M.FillLot.get(other.choice.fillLotId!)).toMatchObject({ assayId: 'a2' });
		// A Research Run carries no assay: its non-calibrated lot has none.
		const research = (await resolveFillLotPick('non-calibrated', NONE, ctx({ assayTypeId: null, isResearch: true }))) as { choice: StoredFillLotChoice };
		expect(M.FillLot.get(research.choice.fillLotId!)).toMatchObject({ assayId: '' });
	});
	it('non-calibrated before an assay is chosen: Choose An Assay', async () => {
		expect(await resolveFillLotPick('non-calibrated', NONE, ctx({ assayTypeId: null }))).toEqual({ error: 'Choose An Assay' });
	});
	it("today's unchanged pick is kept as saved (no second lookup); a form without the field keeps it", async () => {
		const saved = { fillLotDay: '20261210', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' };
		await M.FillLot.updateOne({ _id: 'fl1' }, { $set: { status: 'closed' } });
		expect(await resolveFillLotPick('rl1', saved, ctx())).toEqual({ choice: saved, changed: false });
		expect(await resolveFillLotPick(undefined, saved, ctx())).toEqual({ choice: saved, changed: false });
	});
	it('the same pick saved on an earlier day joins today\'s lot', async () => {
		const yesterday = { fillLotDay: '20261209', fillLotId: 'fl0', fillLotNumber: 'FL-20261209-001', reagentLotId: 'rl2', reagentLotNumber: 'RL-10' };
		const r = (await resolveFillLotPick('rl2', yesterday, ctx())) as { choice: StoredFillLotChoice; changed: boolean };
		expect(r.changed).toBe(true);
		expect(r.choice).toMatchObject({ fillLotDay: '20261210', fillLotNumber: 'FL-20261210-002' });
	});
	it('"No fill lot" clears it, with the day', async () => {
		const saved = { fillLotDay: '20261210', fillLotId: 'fl1', fillLotNumber: 'FL-20261210-001', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' };
		expect(await resolveFillLotPick('', saved, ctx())).toEqual({ changed: true, choice: { ...NONE, fillLotDay: '20261210' } });
	});
	it("a retired or unknown reagent lot: the wizard's refusal", async () => {
		expect(await resolveFillLotPick('rlx', NONE, ctx())).toEqual({ error: 'Reagent lot not found or retired' });
		expect(await resolveFillLotPick('nope', NONE, ctx())).toEqual({ error: 'Reagent lot not found or retired' });
	});
});

describe('the Batch Note', () => {
	const stored = { noteId: 'n9', body: 'Beads from box 2', author: { _id: 'u1', username: 'alejandro' }, savedAt: '2026-12-10T21:00:00.000Z' };
	it('used on the day it was saved only', () => {
		expect(todaysBatchNote(stored, NOW)).toEqual(stored);
		expect(todaysBatchNote({ ...stored, savedAt: '2026-12-09T21:00:00.000Z' }, NOW)).toBeNull();
		expect(todaysBatchNote(null, NOW)).toBeNull();
	});
	it("writeBatchNote: pull-then-push on the carts and the run, idempotent, other phases kept", async () => {
		M.CartridgeRecord.reset([{ _id: 'C1', notes: [{ _id: 'w', phase: 'wax' }, { _id: 'old', phase: 'reagent_prep' }] }, { _id: 'C2' }]);
		M.ReagentBatchRecord.reset([{ _id: 'rb1', notes: [{ _id: 'old', phase: 'reagent_prep' }] }]);
		const entry = batchNoteEntryFrom(stored);
		expect(entry).toEqual({ _id: 'n9', body: 'Beads from box 2', phase: 'reagent_prep', author: { _id: 'u1', username: 'alejandro' }, createdAt: new Date(stored.savedAt) });
		await writeBatchNote('rb1', ['C1', 'C2'], entry);
		await writeBatchNote('rb1', ['C1', 'C2'], entry);
		expect(M.CartridgeRecord.get('C1')!.notes).toEqual([{ _id: 'w', phase: 'wax' }, entry]);
		expect(M.CartridgeRecord.get('C2')!.notes).toEqual([entry]);
		expect(M.ReagentBatchRecord.get('rb1')!.notes).toEqual([entry]);
	});
	it('Save Note during a run: written on the run and the carts the runner reported filled so far', async () => {
		M.CartridgeRecord.reset([{ _id: 'C1' }, { _id: 'C2' }]);
		M.ReagentBatchRecord.reset([{ _id: 'rb1', cartridgesFilled: [{ cartridgeId: 'C1' }, { cartridgeId: 'C2' }], notes: [] }]);
		const entry = batchNoteEntryFrom(stored);
		expect(await applyBatchNoteToRun('rb1', ['C1'], entry)).toBe(1);
		expect(M.CartridgeRecord.get('C1')!.notes).toEqual([entry]);
		expect(M.CartridgeRecord.get('C2')!.notes).toBeUndefined();
		expect(M.ReagentBatchRecord.get('rb1')!.notes).toEqual([entry]);
		expect(await applyBatchNoteToRun('gone', ['C1'], entry)).toBe(0);
	});
});
