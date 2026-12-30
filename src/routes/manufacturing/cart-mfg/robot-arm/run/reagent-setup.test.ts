/**
 * The Run page's Fill choice (2026-12-10): saveSetup passes the reagent fields
 * only when the form carries them (left out = the saved value stays), Save Note
 * (the wizard's Batch Note: stored with Setup, written on the carts a reagent
 * run going now has filled), and Start
 * with Fill = Reagent starts a reagent step run (reagentFilling:write) once an
 * assay is chosen or Research Run is ticked. Wax Start is unchanged (waxFilling:write).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: { robotId: 'robot-b14' as string | null, fillKind: 'wax', assayTypeId: null as string | null, isResearch: false, fillLotId: null as string | null },
	applied: [] as unknown[][]
}));
vi.mock('$lib/server/manufacturing/fill-lot-choice', () => ({
	applyBatchNoteToRun: vi.fn(async (...args: unknown[]) => {
		h.applied.push(args);
		return (args[1] as string[]).length;
	}),
	batchNoteEntryFrom: (n: any) => ({ _id: n.noteId, body: n.body, phase: 'reagent_prep' })
}));

vi.mock('$lib/server/db', () => ({ connectDB: async () => {}, AssayDefinition: {}, FillLot: {}, fillLotDay: () => '20261210' }));
vi.mock('$lib/server/permissions', () => ({ requirePermission: vi.fn() }));
// The picked Robot Arm Set (a Set 2 here, so the tests see it reach every call).
const SET2 = vi.hoisted(() => ({ _id: 'set2', number: 2, name: 'Set 2', opentron: { robotId: 'robot-b14' }, armPi: { deviceId: 'pi-2' } }));
vi.mock('$lib/server/robot-arm-set', () => ({ selectedRobotArmSet: async () => SET2, listRobotArmSets: async () => [SET2] }));
vi.mock('$lib/server/arm-wax-fill', () => {
	class ArmWaxFillError extends Error {
		constructor(
			message: string,
			public status = 400
		) {
			super(message);
		}
	}
	const names = ['setNextTip', 'loadArmWaxFill', 'saveAnimations', 'switchRobot', 'recoverArm'];
	return {
		ArmWaxFillError,
		...Object.fromEntries(names.map((n) => [n, vi.fn()])),
		saveSetup: vi.fn(async () => ({})),
		saveBatchNote: vi.fn(async (_u: unknown, body: unknown) => {
			if (!String(body ?? '').trim()) throw new ArmWaxFillError('Note body is empty');
			return { note: { noteId: 'n1', body: String(body).trim() }, settings: { robotId: 'robot-b14' } };
		}),
		getSettings: vi.fn(async () => ({ ...h.settings }))
	};
});
vi.mock('$lib/server/step-program/service', () => {
	class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
	return {
		StepProgramError,
		controlStepRun: vi.fn(),
		getActiveStepRun: vi.fn(),
		getStepRunOptions: vi.fn(),
		recoverStepRun: vi.fn(),
		saveStepRunOptions: vi.fn(),
		startStepRunFromSetup: vi.fn(async () => ({ _id: 'sr1', status: 'starting' })),
		STEP_RUN_OPTIONS_DEFAULT: {}
	};
});

import * as wax from '$lib/server/arm-wax-fill';
import * as sp from '$lib/server/step-program/service';
import { requirePermission } from '$lib/server/permissions';
import { actions } from './+page.server';

function ev(fields: Record<string, string> = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request('http://bims.test/run', { method: 'POST', body: fd }), locals: { user: { _id: 'u1', username: 'alejandro', role: 'admin' } }, cookies: { get: () => 'set2', set: vi.fn() } } as any;
}
const saved = () => (wax.saveSetup as any).mock.calls[0][1];

beforeEach(() => {
	vi.clearAllMocks();
	h.settings = { robotId: 'robot-b14', fillKind: 'wax', assayTypeId: null, isResearch: false, fillLotId: null };
	h.applied = [];
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('saveSetup: the Fill fields', () => {
	it('a Wax form (no reagent fields) leaves them out, so the saved values stay', async () => {
		await actions.saveSetup(ev({ fillKind: 'wax', waxSourceLot: 'WBC-001', channelA: 'on' }));
		expect(saved()).toMatchObject({ fillKind: 'wax', waxSourceLot: 'WBC-001', assayTypeId: undefined, isResearch: undefined, reagentLotId: undefined });
		// Robot Arm Sets: the Setup saved is the picked Set's.
		expect((wax.saveSetup as any).mock.calls[0][2]).toBe(SET2);
	});

	it('a Reagent form sends them; the Wax Lot left off stays', async () => {
		await actions.saveSetup(ev({ fillKind: 'reagent', reagentFields: '1', assayTypeId: 'as-1', reagentLotId: '', channelA: 'on' }));
		expect(saved()).toMatchObject({ fillKind: 'reagent', waxSourceLot: undefined, assayTypeId: 'as-1', isResearch: false, reagentLotId: '' });
	});

	it('Research Run ticked', async () => {
		await actions.saveSetup(ev({ fillKind: 'reagent', reagentFields: '1', isResearch: 'on', reagentLotId: 'non-calibrated', channelA: 'on' }));
		expect(saved()).toMatchObject({ isResearch: true, assayTypeId: undefined, reagentLotId: 'non-calibrated' });
	});

	it('a refused value comes back as the form error', async () => {
		(wax.saveSetup as any).mockRejectedValueOnce(new (wax as any).ArmWaxFillError('Assay Not Found', 404));
		const r: any = await actions.saveSetup(ev({ fillKind: 'reagent', reagentFields: '1', assayTypeId: 'nope' }));
		expect(r.status).toBe(404);
		expect(r.data).toEqual({ error: 'Assay Not Found' });
	});
});

describe('Save Note', () => {
	it('no run going: stored with Setup, written on no cart yet', async () => {
		(sp.getActiveStepRun as any).mockResolvedValueOnce(null);
		expect(await actions.saveBatchNote(ev({ noteBody: ' Beads box 2 ' }))).toEqual({ success: true, noteId: 'n1', cartridgeCount: 0 });
		expect((wax.saveBatchNote as any).mock.calls[0][2]).toBe(SET2);
		expect(h.applied).toEqual([]);
	});
	it('a reagent run going: written on the carts it has filled so far', async () => {
		(sp.getActiveStepRun as any).mockResolvedValueOnce({
			fluid: 'reagent',
			reagentRunId: 'rb1',
			cartOutcomes: [
				{ cart: 1, barcode: 'C1', outcome: 'filled' },
				{ cart: 2, barcode: 'C2', outcome: 'skipped' },
				{ cart: 3, barcode: null, outcome: null }
			]
		});
		expect(await actions.saveBatchNote(ev({ noteBody: 'Beads box 2' }))).toEqual({ success: true, noteId: 'n1', cartridgeCount: 1 });
		expect(h.applied).toEqual([['rb1', ['C1'], { _id: 'n1', body: 'Beads box 2', phase: 'reagent_prep' }]]);
	});
	it('a wax run going: nothing applied', async () => {
		(sp.getActiveStepRun as any).mockResolvedValueOnce({ fluid: 'wax', reagentRunId: null, cartOutcomes: [] });
		expect(await actions.saveBatchNote(ev({ noteBody: 'x' }))).toMatchObject({ cartridgeCount: 0 });
		expect(h.applied).toEqual([]);
	});
	it("an empty note: the wizard's words", async () => {
		const r: any = await actions.saveBatchNote(ev({ noteBody: '  ' }));
		expect(r.data).toEqual({ error: 'Note body is empty' });
	});
});

describe('Start', () => {
	it('Wax starts as before', async () => {
		const r: any = await actions.startStepRun(ev({ runs: '3', tiprackRefilled: 'false' }));
		expect(sp.startStepRunFromSetup).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, { robotId: 'robot-b14', carts: 3, tiprackRefilled: false });
		expect(r).toEqual({ stepRun: { _id: 'sr1', status: 'starting' } });
		const perms = (requirePermission as any).mock.calls.map((c: any[]) => c[1]);
		expect(perms).toContain('waxFilling:write');
		expect(perms).not.toContain('reagentFilling:write');
	});

	it('Reagent with an assay starts the reagent step run under reagentFilling:write', async () => {
		h.settings = { ...h.settings, fillKind: 'reagent', assayTypeId: 'as-1' };
		const r: any = await actions.startStepRun(ev({ runs: '3' }));
		expect(sp.startStepRunFromSetup).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, { robotId: 'robot-b14', carts: 3, tiprackRefilled: false });
		expect(r).toEqual({ stepRun: { _id: 'sr1', status: 'starting' } });
		const perms = (requirePermission as any).mock.calls.map((c: any[]) => c[1]);
		expect(perms).toContain('reagentFilling:write');
		expect(perms).not.toContain('waxFilling:write');
	});

	it('Reagent Research Run starts with no assay', async () => {
		h.settings = { ...h.settings, fillKind: 'reagent', isResearch: true };
		await actions.startStepRun(ev({ runs: '3' }));
		expect(sp.startStepRunFromSetup).toHaveBeenCalled();
	});

	it('Reagent with no assay and Research Run off: Choose An Assay', async () => {
		h.settings = { ...h.settings, fillKind: 'reagent' };
		const r: any = await actions.startStepRun(ev({ runs: '3' }));
		expect(r.data).toEqual({ error: 'Choose An Assay' });
		expect(sp.startStepRunFromSetup).not.toHaveBeenCalled();
	});
});
