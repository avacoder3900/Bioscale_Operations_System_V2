/**
 * The Run page's step-run actions on the floor (Floor Write API Wave 2, 2026-12-11):
 * on the floor Start, Pause / Stop, Recover and Next Tip go through run-api.ts
 * (runs.* permissions) and the cloud's service functions are never called; off
 * the floor (run-api answers null) the service runs exactly as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	settings: { robotId: 'robot-b14' as string | null },
	floor: true
}));
const VIEW = vi.hoisted(() => ({ _id: 'sr9', status: 'queued' }));
vi.mock('$lib/server/floor/run-api', () => ({
	floorApiStart: vi.fn(async () => (h.floor ? VIEW : null)),
	floorApiControl: vi.fn(async () => (h.floor ? VIEW : null)),
	floorApiRecover: vi.fn(async () => (h.floor ? { stepRun: VIEW } : null)),
	floorApiNextTip: vi.fn(async () => (h.floor ? { well: 'B3', index: 17, robotName: 'B07' } : null))
}));
vi.mock('$lib/server/floor/config', async (orig) => ({ ...((await orig()) as object), floorEnabled: () => h.floor }));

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
	const names = ['loadArmWaxFill', 'saveAnimations', 'saveSetup', 'switchRobot'];
	return {
		ArmWaxFillError,
		...Object.fromEntries(names.map((n) => [n, vi.fn()])),
		getSettings: vi.fn(async () => ({ ...h.settings })),
		setNextTip: vi.fn(async () => ({ well: 'B3', robotName: 'B07' })),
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
import * as api from '$lib/server/floor/run-api';
import { actions } from './+page.server';

function ev(fields: Record<string, string> = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request('http://bims.test/run', { method: 'POST', body: fd }), locals: { user: { _id: 'u1', username: 'alejandro', role: 'admin' } }, cookies: { get: () => 'set2', set: vi.fn() } } as any;
}

beforeEach(() => {
	vi.clearAllMocks();
	h.settings = { robotId: 'robot-b14' };
	h.floor = true;
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('on the floor: runs.* through the Floor Write API', () => {
	it('Start, Pause, Stop, Recover and Next Tip never call the cloud service', async () => {
		expect(await actions.startStepRun(ev({ runs: '2' }))).toEqual({ stepRun: VIEW });
		expect(api.floorApiStart).toHaveBeenCalledWith({ robotId: 'robot-b14', carts: 2, tiprackRefilled: false });
		expect(await actions.pauseStepRun(ev({ runId: 'sr9' }))).toEqual({ stepRun: VIEW });
		expect(await actions.stopStepRun(ev({ runId: 'sr9' }))).toEqual({ stepRun: VIEW });
		expect(api.floorApiControl).toHaveBeenCalledWith('sr9', 'stop');
		expect(await actions.recoverStepRun(ev())).toEqual({ stepRun: VIEW });
		expect(await actions.setNextTip(ev({ well: 'b3' }))).toEqual({ success: 'Next tip on B07: B3.' });
		expect(api.floorApiNextTip).toHaveBeenCalledWith('robot-b14', 'B3');
		expect(sp.startStepRunFromSetup).not.toHaveBeenCalled();
		expect(sp.controlStepRun).not.toHaveBeenCalled();
		expect(sp.recoverStepRun).not.toHaveBeenCalled();
		expect(wax.setNextTip).not.toHaveBeenCalled();
	});
});

describe('off the floor (Vercel): unchanged', () => {
	it('the cloud service runs as before', async () => {
		h.floor = false;
		await actions.startStepRun(ev({ runs: '2' }));
		expect(sp.startStepRunFromSetup).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, { robotId: 'robot-b14', carts: 2, tiprackRefilled: false });
		await actions.pauseStepRun(ev({ runId: 'sr9' }));
		expect(sp.controlStepRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, 'sr9', 'pause');
		await actions.recoverStepRun(ev());
		expect(sp.recoverStepRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, 'robot-b14');
		await actions.setNextTip(ev({ well: 'B3' }));
		expect(wax.setNextTip).toHaveBeenCalled();
	});
});
