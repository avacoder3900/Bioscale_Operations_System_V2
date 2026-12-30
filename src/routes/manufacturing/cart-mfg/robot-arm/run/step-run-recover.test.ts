/**
 * The Run tab's Recover around a Step Program run (STEP-PROGRAM-1 §14.19):
 * recoverStepRun ends the step run in BIMS with no motion; recoverArm only
 * stops the arm and never touches a step run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: { robotId: 'robot-b14' as string | null }
}));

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
	const names = ['setNextTip', 'loadArmWaxFill', 'saveAnimations', 'saveSetup', 'switchRobot'];
	return {
		ArmWaxFillError,
		...Object.fromEntries(names.map((n) => [n, vi.fn()])),
		getSettings: vi.fn(async () => ({ ...h.settings })),
		recoverArm: vi.fn(async () => ({ stoppedArm: false, torqueOn: null }))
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
		recoverStepRun: vi.fn(async () => ({ _id: 'sr1', status: 'failed', error: 'Recover' })),
		saveStepRunOptions: vi.fn(),
		startStepRunFromSetup: vi.fn(),
		STEP_RUN_OPTIONS_DEFAULT: {}
	};
});

import * as wax from '$lib/server/arm-wax-fill';
import * as sp from '$lib/server/step-program/service';
import { actions } from './+page.server';

const USER = { _id: 'u1', username: 'alejandro' };

function ev(fields: Record<string, string> = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request('http://bims.test/run', { method: 'POST', body: fd }), locals: { user: { ...USER, role: 'admin' } }, cookies: { get: () => 'set2', set: vi.fn() } } as any;
}

beforeEach(() => {
	vi.clearAllMocks();
	h.settings = { robotId: 'robot-b14' };
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('Recover', () => {
	it('recoverStepRun ends the step run on the chosen robot', async () => {
		const r: any = await actions.recoverStepRun(ev());
		expect(sp.recoverStepRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, 'robot-b14');
		expect(r).toEqual({ stepRun: { _id: 'sr1', status: 'failed', error: 'Recover' } });
		expect(wax.recoverArm).not.toHaveBeenCalled();
	});

	it('recoverArm (the arm step of Recover) never touches a step run', async () => {
		const r: any = await actions.recoverArm(ev());
		expect(wax.recoverArm).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, SET2);
		expect(r).toEqual({ stoppedArm: false, torqueOn: null });
		expect(sp.recoverStepRun).not.toHaveBeenCalled();
	});
});
