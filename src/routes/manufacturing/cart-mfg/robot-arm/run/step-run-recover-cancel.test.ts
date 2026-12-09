/**
 * The Run tab's Cancel and Recover around a Step Program run (STEP-PROGRAM-1
 * §14.19, §14.20). With no step run, cancelBlockingRun takes exactly the
 * Protocol path it took before; during one, Cancel stops the step run (its own
 * end sorts the carts) and recoverStepRun ends it in BIMS with no motion.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
	guard: false as boolean | Error,
	settings: { robotId: 'robot-b14' as string | null }
}));

vi.mock('$lib/server/permissions', () => ({ requirePermission: vi.fn() }));
vi.mock('$lib/server/robot-arm-animate-actions', () => ({ sharedAnimateActions: { playback: vi.fn(), settle: vi.fn() } }));
vi.mock('$lib/server/arm-loop-drive', () => ({
	armDriverAtStop: vi.fn(async () => null),
	armPiDrives: vi.fn(async () => false),
	startArmDriver: vi.fn(),
	stopArmDriver: vi.fn(async () => {})
}));
vi.mock('$lib/server/arm-wax-fill', () => {
	class ArmWaxFillError extends Error {
		constructor(
			message: string,
			public status = 400
		) {
			super(message);
		}
	}
	const names = [
		'setNextTip', 'cycleAwaitParked', 'cycleDecide', 'cycleFail', 'cycleFailDone', 'cycleFailPrepare', 'cycleSkipAhead',
		'cycleFillWait', 'cycleGrab', 'cycleGrabDone', 'cycleScanRead', 'cycleScanStart', 'cycleWithdraw', 'cycleWithdrawDone',
		'addStageProtocolToLibrary', 'deployStageProtocol', 'failLoop', 'getLoop', 'haltHomeGantry', 'haltLoop', 'loadArmWaxFill',
		'loopFinish', 'saveAnimations', 'saveSetup', 'startLoop', 'stopLoop', 'switchRobot'
	];
	return {
		ArmWaxFillError,
		...Object.fromEntries(names.map((n) => [n, vi.fn()])),
		getSettings: vi.fn(async () => ({ ...h.settings })),
		cancelBlockingRun: vi.fn(async (_u: unknown, runId: string) => ({ runId, warning: null, loop: null })),
		resetLoop: vi.fn(async () => ({ loop: null, stoppedArm: false, torqueOn: null }))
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
		cancelStepRun: vi.fn(async () => ({ stepRun: { _id: 'sr1', status: 'running', control: { seq: 1, action: 'stop', acked: false } }, stopAlreadySent: false })),
		controlStepRun: vi.fn(),
		getActiveStepRun: vi.fn(),
		getRunMode: vi.fn(),
		listStepPrograms: vi.fn(),
		recoverStepRun: vi.fn(async () => ({ _id: 'sr1', status: 'failed', error: 'Recover' })),
		runModeReadiness: vi.fn(),
		saveRunMode: vi.fn(),
		startStepRun: vi.fn(),
		stepRunGuard: vi.fn(async () => {
			if (h.guard instanceof Error) throw h.guard;
			return h.guard;
		})
	};
});
vi.mock('$lib/components/step-program/forms', () => ({ parseRunMode: vi.fn() }));

import * as wax from '$lib/server/arm-wax-fill';
import * as sp from '$lib/server/step-program/service';
import { actions } from './+page.server';

const USER = { _id: 'u1', username: 'alejandro' };

function ev(fields: Record<string, string> = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request('http://bims.test/run', { method: 'POST', body: fd }), locals: { user: { ...USER, role: 'admin' } } } as any;
}

beforeEach(() => {
	vi.clearAllMocks();
	h.guard = false;
	h.settings = { robotId: 'robot-b14' };
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('cancelBlockingRun', () => {
	it('with no step run: the Protocol cancel, exactly as before', async () => {
		const r = await actions.cancelBlockingRun(ev({ runId: 'w1' }));
		expect(sp.stepRunGuard).toHaveBeenCalledWith({ robotId: 'robot-b14', waxRunId: 'w1' });
		expect(wax.cancelBlockingRun).toHaveBeenCalledTimes(1);
		expect(wax.cancelBlockingRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, 'w1');
		expect(r).toEqual({ runId: 'w1', warning: null, loop: null });
		expect(sp.cancelStepRun).not.toHaveBeenCalled();
		expect(sp.recoverStepRun).not.toHaveBeenCalled();
	});

	it('a guard read error still refuses (fail safe)', async () => {
		h.guard = new Error('db down');
		const r: any = await actions.cancelBlockingRun(ev({ runId: 'w1' }));
		expect(r.status).toBe(503);
		expect(r.data.error).toBe('Step Program Check Failed: db down');
		expect(wax.cancelBlockingRun).not.toHaveBeenCalled();
		expect(sp.cancelStepRun).not.toHaveBeenCalled();
	});

	it('during a step run: stops it through cancelStepRun, never the Protocol cancel', async () => {
		h.guard = true;
		const r: any = await actions.cancelBlockingRun(ev({ runId: 'w1' }));
		expect(sp.cancelStepRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, { robotId: 'robot-b14', waxRunId: 'w1' });
		expect(wax.cancelBlockingRun).not.toHaveBeenCalled();
		expect(r).toEqual({ stepProgram: { stepRun: { _id: 'sr1', status: 'running', control: { seq: 1, action: 'stop', acked: false } }, stopAlreadySent: false } });
	});

	it('a step-run refusal comes back as its own status', async () => {
		h.guard = true;
		vi.mocked(sp.cancelStepRun).mockRejectedValueOnce(new sp.StepProgramError(409, 'Step Program Run Active'));
		const r: any = await actions.cancelBlockingRun(ev({ runId: 'w-other' }));
		expect(r.status).toBe(409);
		expect(r.data.error).toBe('Step Program Run Active');
		expect(wax.cancelBlockingRun).not.toHaveBeenCalled();
	});
});

describe('Recover', () => {
	it('recoverStepRun ends the step run on the chosen robot', async () => {
		const r: any = await actions.recoverStepRun(ev());
		expect(sp.recoverStepRun).toHaveBeenCalledWith({ _id: 'u1', username: 'alejandro' }, 'robot-b14');
		expect(r).toEqual({ stepRun: { _id: 'sr1', status: 'failed', error: 'Recover' } });
		expect(wax.resetLoop).not.toHaveBeenCalled();
	});

	it('resetLoop (the Protocol Recover step) never touches a step run', async () => {
		await actions.resetLoop(ev());
		expect(wax.resetLoop).toHaveBeenCalledTimes(1);
		expect(sp.recoverStepRun).not.toHaveBeenCalled();
		expect(sp.stepRunGuard).not.toHaveBeenCalled();
	});
});
