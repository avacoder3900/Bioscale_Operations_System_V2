/**
 * The Run page's writes on the floor (Floor Write API Wave 2, 2026-12-11).
 *
 * On the floor (floorEnabled()) Start, Pause / Resume / Stop / Grab Tip From,
 * Recover, the force reset's records and Next Tip go to the cloud as runs.*
 * permissions, as the logged-in user. Off the floor every function here answers
 * null at once and the caller runs the cloud's own code as before.
 *
 * Phase 3 (FLOOR_OWNS_RUNS=1) comes first: page-gate.ts makes and controls the
 * runs the floor holds locally. These are for what it declines (a reagent Start
 * online, a run the cloud owns, Recover with nothing held) and for a floor without
 * Phase 3.
 *
 * Not queued: each needs the cloud's answer now. Offline they answer Needs The Internet.
 */
import { floorEnabled } from './config';
import { floorLogActor } from './log-writer';
import type { FloorApiResult } from './api-client';
import type { StepRunView } from '$lib/server/step-program/service';
import type { RunnerControlAction } from '$lib/step-program/types';

type Call = (permission: string, req: { target?: { id: string }; data: unknown }) => Promise<FloorApiResult>;

/** The live sender: floorApi as the request's user (tests pass their own). */
async function liveCall(): Promise<Call> {
	const actor = floorLogActor();
	const { floorApi } = await import('./api-client');
	return async (permission, req) => {
		if (!actor) return { ok: false, status: 401, error: 'Session Expired' };
		return floorApi(permission, req, { actor });
	};
}

/** The result of one runs.* call, or a StepProgramError with the cloud's status and words. */
async function call<T>(permission: string, req: { target?: { id: string }; data: unknown }, send?: Call): Promise<T> {
	const r = await (send ?? (await liveCall()))(permission, req);
	if (r.ok && 'result' in r) return r.result as T;
	const { StepProgramError } = await import('$lib/server/step-program/service');
	const status = !r.ok && r.status && r.status >= 400 && r.status < 600 ? r.status : 503;
	throw new StepProgramError(status, r.ok ? 'Not Sent' : r.error);
}

/**
 * Start from Setup. A queued run nobody took is ended first with runs.finishRun (the
 * cloud's Start reaps it itself; through the API that end commits on its own, so
 * the Start's active check sees it).
 */
export async function floorApiStart(input: { robotId: string; carts: number; tiprackRefilled: boolean }, send?: Call): Promise<StepRunView | null> {
	if (!floorEnabled()) return null;
	const { staleQueuedRuns } = await import('$lib/server/step-program/runs');
	for (const s of await staleQueuedRuns({ 'robot._id': input.robotId })) await call('runs.finishRun', { target: { id: String(s._id) }, data: {} }, send);
	return (await call<{ stepRun: StepRunView }>('runs.startRun', { data: input }, send)).stepRun;
}

/** Pause / Resume / Stop / Grab Tip From on a run the cloud owns. */
export async function floorApiControl(runId: string, action: RunnerControlAction, send?: Call): Promise<StepRunView | null> {
	if (!floorEnabled()) return null;
	return (await call<{ stepRun: StepRunView }>('runs.controlRun', { target: { id: runId }, data: { action } }, send)).stepRun;
}

/** Recover's step-run part on a robot: `{ stepRun }` (null when none was active), or null off the floor. */
export async function floorApiRecover(robotId: string, send?: Call): Promise<{ stepRun: StepRunView | null } | null> {
	if (!floorEnabled()) return null;
	return call<{ stepRun: StepRunView | null }>('runs.recoverRun', { data: { robotId, what: 'stepRuns' } }, send);
}

/** The force reset's records part: the robot's open wax / reagent records aborted. */
export async function floorApiResetRunRecords(robotId: string, send?: Call): Promise<{ abortedWaxRuns: number; cancelledReagentRuns: number } | null> {
	if (!floorEnabled()) return null;
	return call('runs.recoverRun', { data: { robotId, what: 'runRecords' } }, send);
}

/** Next Tip by hand. */
export async function floorApiNextTip(robotId: string, well: string, send?: Call): Promise<{ well: string; index: number; robotName: string | null } | null> {
	if (!floorEnabled()) return null;
	return call('runs.nextTip', { data: { robotId, well } }, send);
}
