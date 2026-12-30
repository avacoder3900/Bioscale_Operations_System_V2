/**
 * Floor Write API permissions, group 'runs' (Wave 2, 2026-12-11). Only this
 * group's own agent edits this file; permissions/index.ts already includes it.
 *
 * Each permission runs the cloud's own step-program code (the "…With" functions
 * in step-program/service.ts and runs.ts) with apiRunWriter: every write goes
 * through ctx.helpers, one record by id, inside the request's transaction.
 *
 *   runs.startRun     Start from Setup: the program, the wax or reagent run record, the step run, the arm lease
 *   runs.controlRun   Pause / Resume / Stop / Grab Tip From on one run (target = the run)
 *   runs.recoverRun   Recover on one robot: its active step runs ended ('stepRuns'), or its open
 *                     wax / reagent run records aborted, the force reset's records part ('runRecords')
 *   runs.finishRun    one run's end: a stale queued run failed, a terminal run's end applied
 *                     (target = the run; an end that sorts carts is left to the cloud: runs.ts finalizeRunWith)
 *   runs.nextTip      Next Tip set by hand on one robot (opentrons_robots.studioTip)
 *
 * The acting user's BIMS permissions are checked again here, as the page checks them.
 *
 * No runs.runnerReport: the runner's heartbeat, events, check-cart, assignment and
 * control are relayed to the cloud's own /api/agent/step-runner routes (Read-Only
 * Floor), or answered from the floor's local copy and sent up by the floor sync
 * (Phase 3). Neither writes Atlas from the floor.
 */
import { z } from 'zod';
import { User as UserModel, OpentronsRobot, ReagentBatchRecord, WaxFillingRun } from '../../db';
import { definePermission, FloorApiError, type FloorApiCtx, type FloorPermission } from '../define';
import type { ModelLike } from '../helpers';

const ROBOT_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const CONTROL = z.string().regex(/^(?:pause|resume|stop|retryTip:[A-H](?:[1-9]|1[0-2]))$/);
const WELL = z.string().regex(/^[A-H](?:[1-9]|1[0-2])$/);

/** Open wax / reagent run records a force reset aborts (the force-reset route's lists). */
export const WAX_PAGE_OWNED = ['Setup', 'Loading', 'Running', 'Awaiting Removal', 'Cooling', 'QC', 'Storage'];
export const REAGENT_PAGE_OWNED = ['Setup', 'Loading', 'Running', 'Inspection'];
/** At most this many records per force reset (a robot holds one or two). */
const MAX_RESET = 20;

type User = { _id: string; username: string };
type AnyCtx = FloorApiCtx<any>;
const userOf = (ctx: AnyCtx): User => ({ _id: ctx.actor.userId, username: ctx.actor.username });

/** The acting user must hold every permission in `perms` now (403 otherwise). */
async function requireActor(ctx: AnyCtx, perms: string[]): Promise<void> {
	const { hasPermission } = await import('../../permissions');
	const u = (await UserModel.findById(ctx.actor.userId).select('roles isActive').lean()) as { roles?: any[]; isActive?: boolean } | null;
	if (!u || u.isActive === false) throw new FloorApiError(403, 'User Not Active');
	const missing = perms.find((p) => !hasPermission(u as { roles?: { roleId: string; roleName: string; permissions: string[] }[] }, p));
	if (missing) throw new FloorApiError(403, `Permission Denied: Requires ${missing}`);
}

/** A StepProgramError as the API's refusal (status and message kept); anything else stands. */
async function asRefusal<T>(fn: () => Promise<T>): Promise<T> {
	const { StepProgramError } = await import('../../step-program/service');
	try {
		return await fn();
	} catch (e) {
		if (e instanceof StepProgramError) throw new FloorApiError(e.status === 501 ? 503 : e.status, e.message);
		throw e;
	}
}

async function writer(ctx: AnyCtx) {
	const { apiRunWriter } = await import('../../step-program/run-writer');
	return apiRunWriter(ctx.helpers, ctx.now);
}

export const startRun = definePermission({
	name: 'runs.startRun',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 10 },
	target: 'none',
	schema: z.strictObject({
		robotId: ROBOT_ID,
		carts: z.number().int().min(1).max(24),
		tiprackRefilled: z.boolean()
	}),
	handler: async (ctx) => {
		const { getSettings } = await import('../../arm-wax-fill');
		const { setForRobot } = await import('../../robot-arm-set');
		const reagent = (await getSettings(await setForRobot(ctx.data.robotId))).fillKind === 'reagent';
		await requireActor(ctx, ['manufacturing:write', reagent ? 'reagentFilling:write' : 'waxFilling:write']);
		const { startStepRunFromSetupWith } = await import('../../step-program/service');
		const w = await writer(ctx);
		return { stepRun: await asRefusal(() => startStepRunFromSetupWith(w, userOf(ctx), ctx.data)) };
	}
});

export const controlRun = definePermission({
	name: 'runs.controlRun',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({ action: CONTROL }),
	handler: async (ctx) => {
		const action = ctx.data.action as 'pause' | 'resume' | 'stop' | `retryTip:${string}`;
		// Pause and Stop need only manufacturing:write (anyone who can watch the line can halt it), as on the page.
		await requireActor(ctx, action === 'pause' || action === 'stop' ? ['manufacturing:write'] : ['manufacturing:write', 'waxFilling:write']);
		const { controlStepRunWith } = await import('../../step-program/service');
		const w = await writer(ctx);
		return { stepRun: await asRefusal(() => controlStepRunWith(w, userOf(ctx), ctx.target!.id, action)) };
	}
});

export const recoverRun = definePermission({
	name: 'runs.recoverRun',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 20 },
	target: 'none',
	schema: z.strictObject({
		robotId: ROBOT_ID,
		what: z.enum(['stepRuns', 'runRecords'])
	}),
	handler: async (ctx) => {
		await requireActor(ctx, ['manufacturing:write']);
		const { robotId, what } = ctx.data;
		if (what === 'stepRuns') {
			const { recoverStepRunWith } = await import('../../step-program/service');
			const w = await writer(ctx);
			return { stepRun: await asRefusal(() => recoverStepRunWith(w, userOf(ctx), robotId)) };
		}
		// The force reset's records part: each wax / reagent record holding the robot, aborted by id. Carts are left as they are.
		const wax = (await WaxFillingRun.find({ 'robot._id': robotId, status: { $in: WAX_PAGE_OWNED } }).select('_id').limit(MAX_RESET).lean()) as { _id: string }[];
		const rea = (await ReagentBatchRecord.find({ 'robot._id': robotId, status: { $in: REAGENT_PAGE_OWNED } }).select('_id').limit(MAX_RESET).lean()) as { _id: string }[];
		const end = { abortReason: 'force reset to idle', runEndTime: ctx.now, robotReleasedAt: ctx.now };
		let abortedWaxRuns = 0;
		let cancelledReagentRuns = 0;
		for (const r of wax) if ((await ctx.helpers.updateById(WaxFillingRun as unknown as ModelLike, String(r._id), { $set: { status: 'aborted', ...end } })).changed) abortedWaxRuns++;
		for (const r of rea) if ((await ctx.helpers.updateById(ReagentBatchRecord as unknown as ModelLike, String(r._id), { $set: { status: 'Cancelled', ...end } })).changed) cancelledReagentRuns++;
		return { abortedWaxRuns, cancelledReagentRuns };
	}
});

export const finishRun = definePermission({
	name: 'runs.finishRun',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'required',
	schema: z.strictObject({}),
	handler: async (ctx) => {
		await requireActor(ctx, ['manufacturing:write']);
		const runId = ctx.target!.id;
		const { STEP_RUNNER_USER } = await import('../../step-program/common');
		const { endRunWith, finalizeRunWith, isStaleQueued, staleQueuedReason } = await import('../../step-program/runs');
		const w = await writer(ctx);
		const run = await w.find('StepProgramRun', runId);
		if (!run) throw new FloorApiError(404, 'Run Not Found');
		if (run.floorHeld) throw new FloorApiError(409, 'Held By The Floor');
		// A queued run nobody took: failed as the cloud's reaper fails it (as the Step Runner).
		if (isStaleQueued(run, ctx.now)) {
			const ended = await endRunWith(w, runId, 'failed', staleQueuedReason(run), STEP_RUNNER_USER, { now: ctx.now });
			const after = await w.find('StepProgramRun', runId);
			return { ended, status: String(after?.status ?? run.status), finalized: !!after?.finalizedAt };
		}
		const r = await finalizeRunWith(w, runId, STEP_RUNNER_USER, ctx.now);
		return { ended: false, status: String(run.status), ...r };
	}
});

export const nextTip = definePermission({
	name: 'runs.nextTip',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'none',
	schema: z.strictObject({ robotId: ROBOT_ID, well: WELL }),
	handler: async (ctx) => {
		await requireActor(ctx, ['manufacturing:write']);
		const { indexFromWell, wellFromIndex } = await import('../../opentrons/tip-cursor');
		const { stageTipProfile } = await import('../../arm-wax-fill');
		const { robotId, well } = ctx.data;
		const robot = await ctx.helpers.findById(OpentronsRobot as unknown as ModelLike, robotId, ['name']);
		if (!robot) throw new FloorApiError(404, 'Robot Not Found');
		const index = indexFromWell(well);
		if (index == null) throw new FloorApiError(400, 'Not A Tip Position');
		const profile = stageTipProfile(null);
		// setManualNextTip's write, one robot by id.
		await ctx.helpers.updateById(OpentronsRobot as unknown as ModelLike, robotId, {
			$set: { [`studioTip.${profile}`]: { index, at: ctx.now, lastWell: null, manual: true, setBy: ctx.actor.username } }
		});
		await ctx.helpers.audit('arm_wax_fill.next_tip', { tableName: 'opentrons_robots', recordId: robotId, newData: { well: wellFromIndex(index), index, profile, userId: ctx.actor.userId } });
		return { well: wellFromIndex(index), index, robotName: robot.name ?? null };
	}
});

export const runs: FloorPermission[] = [startRun, controlRun, recoverRun, finishRun, nextTip];
