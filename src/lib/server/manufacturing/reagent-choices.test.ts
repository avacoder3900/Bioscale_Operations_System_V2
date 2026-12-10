/**
 * Setup's reagent fields on the Robot Arm Run page (2026-12-10): the save rules
 * (a field left out keeps its value, a new Assay must be listed, a Research
 * Run carries no assay), the Start guard and the wizard's Fill Lot default.
 * Pure; no DB. The Fill Lot step itself: fill-lot-choice.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AssayDefinition: {}, FillLot: {}, ReagentBatchRecord: {}, ReagentSetLot: {}, fillLotDay: () => '20261210', NON_CALIBRATED_REAGENT_LOT: 'non-calibrated' }));

import { assayLabel, defaultReagentLotIdFor, reagentSetupNeedsMenus, reagentStartProblem, resolveReagentSetup, todayOpenFillLotFilter, type ReagentSetup } from './reagent-choices';

const WAX: ReagentSetup = { fillKind: 'wax', assayTypeId: null, isResearch: false };
const SAVED: ReagentSetup = { fillKind: 'reagent', assayTypeId: 'as-1', isResearch: false };
const MENUS = { assays: [{ id: 'as-1' }, { id: 'as-2' }] };

describe('resolveReagentSetup', () => {
	it('a form without the fields keeps every saved value', () => {
		expect(resolveReagentSetup({}, SAVED, { assays: [] })).toEqual({ setup: SAVED });
	});

	it('Fill is Wax or Reagent, anything else is refused', () => {
		expect(resolveReagentSetup({ fillKind: 'reagent' }, WAX, MENUS)).toEqual({ setup: { ...WAX, fillKind: 'reagent' } });
		expect(resolveReagentSetup({ fillKind: 'wax' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, fillKind: 'wax' } });
		expect(resolveReagentSetup({ fillKind: 'diluent' }, WAX, MENUS)).toEqual({ error: 'Unknown Fill', status: 400 });
	});

	it('a new Assay must be on its menu', () => {
		expect(resolveReagentSetup({ assayTypeId: 'as-2' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, assayTypeId: 'as-2' } });
		expect(resolveReagentSetup({ assayTypeId: 'nope' }, SAVED, MENUS)).toEqual({ error: 'Assay Not Found', status: 404 });
	});

	it('the saved choice stays even when no longer listed', () => {
		expect(resolveReagentSetup({ assayTypeId: 'as-1' }, SAVED, { assays: [] })).toEqual({ setup: SAVED });
	});

	it('blank clears the Assay', () => {
		expect(resolveReagentSetup({ assayTypeId: ' ' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, assayTypeId: null } });
	});

	it('a Research Run carries no assay; unticked keeps the saved one when the Assay is left out', () => {
		expect(resolveReagentSetup({ isResearch: true, assayTypeId: 'as-1' }, SAVED, MENUS)).toEqual({ setup: { ...SAVED, isResearch: true, assayTypeId: null } });
		expect(resolveReagentSetup({ isResearch: false }, SAVED, MENUS)).toEqual({ setup: SAVED });
		expect(resolveReagentSetup({}, { ...SAVED, isResearch: true, assayTypeId: null }, MENUS)).toEqual({ setup: { ...SAVED, isResearch: true, assayTypeId: null } });
	});
});

describe('reagentSetupNeedsMenus', () => {
	it('only a new, non-blank Assay needs the menu read', () => {
		expect(reagentSetupNeedsMenus({}, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: 'as-1', fillKind: 'wax' }, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: '' }, SAVED)).toBe(false);
		expect(reagentSetupNeedsMenus({ assayTypeId: 'as-2' }, SAVED)).toBe(true);
	});
});

describe('reagentStartProblem (the Run page Start)', () => {
	it('Wax starts as before', () => {
		expect(reagentStartProblem(WAX)).toBeNull();
	});
	it('Reagent with no assay and Research Run off: Choose An Assay', () => {
		expect(reagentStartProblem({ fillKind: 'reagent', assayTypeId: null, isResearch: false })).toBe('Choose An Assay');
	});
	it('every other Reagent Start goes on to the step program start', () => {
		expect(reagentStartProblem(SAVED)).toBeNull();
		expect(reagentStartProblem({ fillKind: 'reagent', assayTypeId: null, isResearch: true })).toBeNull();
	});
});

describe('labels and lists', () => {
	it('assay labels', () => {
		expect(assayLabel({ name: 'Cortisol', skuCode: 'BT-CORT' })).toBe('Cortisol (BT-CORT)');
		expect(assayLabel({ name: 'CRP' })).toBe('CRP');
	});
	it("today's open fill lots", () => {
		expect(todayOpenFillLotFilter()).toEqual({ status: 'open', fillLotNumber: { $regex: '^FL-20261210-' } });
	});
	it("the wizard's default: the default fill lot's reagent lot when it is open today, else none", () => {
		const open = [
			{ _id: 'fl1', reagentLotId: 'rl1' },
			{ _id: 'flnc', reagentLotId: '', reagentLotSource: 'non-calibrated' }
		];
		expect(defaultReagentLotIdFor('fl1', open)).toBe('rl1');
		expect(defaultReagentLotIdFor('flnc', open)).toBe('non-calibrated');
		expect(defaultReagentLotIdFor('fl-closed', open)).toBe('');
		expect(defaultReagentLotIdFor('', open)).toBe('');
	});
});
