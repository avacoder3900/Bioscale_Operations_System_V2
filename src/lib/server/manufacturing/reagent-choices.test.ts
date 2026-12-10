/**
 * Setup's reagent fields on the Robot Arm Run page (2026-12-10): the save rules
 * (a field left out keeps its value, a new Assay / Fill Lot must be listed, a
 * Research Run carries no assay) and the Start guard. Pure; no DB.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AssayDefinition: {}, FillLot: {}, fillLotDay: () => '20261210' }));

import { assayLabel, fillLotLabel, reagentSetupNeedsMenus, reagentStartProblem, resolveReagentSetup, todayOpenFillLotFilter, type ReagentSetup } from './reagent-choices';

const WAX: ReagentSetup = { fillKind: 'wax', assayTypeId: null, isResearch: false, fillLotId: null };
const SAVED: ReagentSetup = { fillKind: 'reagent', assayTypeId: 'as-1', isResearch: false, fillLotId: 'fl-1' };
const MENUS = { assays: [{ id: 'as-1' }, { id: 'as-2' }], fillLots: [{ id: 'fl-1' }, { id: 'fl-2' }] };

describe('resolveReagentSetup', () => {
	it('a form without the fields keeps every saved value', () => {
		expect(resolveReagentSetup({}, SAVED, { assays: [], fillLots: [] })).toEqual({ setup: SAVED });
	});

	it('Fill is Wax or Reagent, anything else is refused', () => {
		expect(resolveReagentSetup({ fillKind: 'reagent' }, WAX, MENUS)).toEqual({ setup: { ...WAX, fillKind: 'reagent' } });
		expect(resolveReagentSetup({ fillKind: 'wax' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, fillKind: 'wax' } });
		expect(resolveReagentSetup({ fillKind: 'diluent' }, WAX, MENUS)).toEqual({ error: 'Unknown Fill', status: 400 });
	});

	it('a new Assay or Fill Lot must be on its menu', () => {
		expect(resolveReagentSetup({ assayTypeId: 'as-2', fillLotId: 'fl-2' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, assayTypeId: 'as-2', fillLotId: 'fl-2' } });
		expect(resolveReagentSetup({ assayTypeId: 'nope' }, SAVED, MENUS)).toEqual({ error: 'Assay Not Found', status: 404 });
		expect(resolveReagentSetup({ fillLotId: 'nope' }, SAVED, MENUS)).toEqual({ error: 'Fill Lot Not Found', status: 404 });
	});

	it('the saved choice stays even when no longer listed', () => {
		expect(resolveReagentSetup({ assayTypeId: 'as-1', fillLotId: 'fl-1' }, SAVED, { assays: [], fillLots: [] })).toEqual({ setup: SAVED });
	});

	it('blank clears the Assay and the Fill Lot', () => {
		expect(resolveReagentSetup({ assayTypeId: '', fillLotId: ' ' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, assayTypeId: null, fillLotId: null } });
	});

	it('a Research Run carries no assay; unticked keeps the saved one when the Assay is left out', () => {
		expect(resolveReagentSetup({ isResearch: true, assayTypeId: 'as-1' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, isResearch: true, assayTypeId: null } });
		expect(resolveReagentSetup({ isResearch: false }, SAVED, MENUS)).toEqual({ setup: SAVED });
		expect(resolveReagentSetup({}, { ...SAVED, isResearch: true, assayTypeId: null }, MENUS)).toEqual({ setup: { ...SAVED, isResearch: true, assayTypeId: null } });
	});
});

describe('reagentSetupNeedsMenus', () => {
	it('only a new, non-blank Assay or Fill Lot needs the menus read', () => {
		expect(reagentSetupNeedsMenus({}, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: 'as-1', fillLotId: 'fl-1', fillKind: 'wax' }, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: '' }, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: 'as-2' }, SAVED)).toBe(true);
		expect(reagentSetupNeedsMenus({ fillLotId: 'fl-2' }, SAVED)).toBe(true);
	});
});

describe('reagentStartProblem (the Run page Start)', () => {
	it('Wax starts as before', () => {
		expect(reagentStartProblem(WAX)).toBeNull();
	});
	it('Reagent with no assay and Research Run off: Choose An Assay', () => {
		expect(reagentStartProblem({ fillKind: 'reagent', assayTypeId: null, isResearch: false })).toBe('Choose An Assay');
	});
	it('every other Reagent Start: Reagent Fill Not Ready', () => {
		expect(reagentStartProblem(SAVED)).toBe('Reagent Fill Not Ready');
		expect(reagentStartProblem({ fillKind: 'reagent', assayTypeId: null, isResearch: true })).toBe('Reagent Fill Not Ready');
	});
});

describe('labels and lists', () => {
	it('assay and fill lot labels', () => {
		expect(assayLabel({ name: 'Cortisol', skuCode: 'BT-CORT' })).toBe('Cortisol (BT-CORT)');
		expect(assayLabel({ name: 'CRP' })).toBe('CRP');
		expect(fillLotLabel({ fillLotNumber: 'FL-20261210-001', reagentLotNumber: 'RL-9' })).toBe('FL-20261210-001 · RL-9');
		expect(fillLotLabel({ fillLotNumber: 'FL-20261210-002', name: 'Pilot', reagentLotSource: 'non-calibrated' })).toBe('FL-20261210-002 · Pilot · Non-Calibrated');
	});
	it("Fill Lot menu: today's open lots", () => {
		expect(todayOpenFillLotFilter()).toEqual({ status: 'open', fillLotNumber: { $regex: '^FL-20261210-' } });
	});
});
