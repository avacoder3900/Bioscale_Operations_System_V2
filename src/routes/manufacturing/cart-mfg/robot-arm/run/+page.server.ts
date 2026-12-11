/**
 * Robot Arm — Wax fill: the arm feeds carts to the OT-2 and both run one Step
 * Program run (Experimental, the only mode since 2026-12-10). Setup (robot,
 * channels, the Step Program options), the grab / withdraw / fail animations
 * (chosen once, changed only on request), Next Tip and the step run's controls.
 * The stage calibration (scan position, tip-neutral cart location, dispense
 * depth, stage geometry) is taught on the sibling stage-calibration route.
 *
 * Robot Arm Sets (2026-12-10): the robot menu picks a Set (SET_COOKIE); Setup,
 * the animations, Next Tip, Recover and Start are all the picked Set's.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { ArmWaxFillError, getSettings, loadArmWaxFill, recoverArm, saveAnimations, saveBatchNote, saveSetup, setNextTip, switchRobot } from '$lib/server/arm-wax-fill';
import { applyBatchNoteToRun, batchNoteEntryFrom } from '$lib/server/manufacturing/fill-lot-choice';
import { listRobotArmSets, selectedRobotArmSet, type RobotArmSetLike } from '$lib/server/robot-arm-set';
// LOCAL-FIRST-1-C Phase 3: on the floor (FLOOR_OWNS_RUNS=1) step runs are made and controlled on the floor; no-ops elsewhere.
import { floorCached, setCacheKey, floorCloudDown, floorControl, floorRecover, floorStart, floorStepPanel } from '$lib/server/floor/page-gate';
// Floor Write API (2026-12-11): what the floor does not hold itself goes to the cloud as runs.*; null off the floor.
import { floorApiControl, floorApiNextTip, floorApiRecover, floorApiStart } from '$lib/server/floor/run-api';
import { pickSet, setMenu } from '$lib/server/robot-arm-set-picker';
import type { Actions, PageServerLoad } from './$types';
import { reagentStartProblem } from '$lib/server/manufacturing/reagent-choices';
// STEP-PROGRAM-1: the Step Program panel and its run's controls.
import {
	StepProgramError,
	controlStepRun,
	getActiveStepRun,
	getStepRunOptions,
	recoverStepRun,
	startStepRunFromSetup,
	STEP_RUN_OPTIONS_DEFAULT
} from '$lib/server/step-program/service';
import type { RunnerControlAction } from '$lib/step-program/types';
import { TIP_WELL_RE } from '$lib/step-program/types';
import type { StepProgramPanelData } from '$lib/components/step-program/step-view';

export const config = { maxDuration: 120 };

export const load: PageServerLoad = async ({ locals, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	const [set, sets] = await floorCached(setCacheKey('arm-sets', cookies), () => Promise.all([selectedRobotArmSet(cookies), listRobotArmSets()]));
	// The Step Program reads run alongside the page's own load, not after it (2026-12-07).
	const [page, stepProgram] = await Promise.all([
		floorCached(`arm-wax-fill:${set?._id ?? 'default'}`, () => loadArmWaxFill(set)),
		robotOf(set).then((robotId) => loadStepProgramPanel(robotId, set))
	]);
	return {
		...(JSON.parse(JSON.stringify(page)) as typeof page),
		...setMenu(sets, set),
		stepProgram: JSON.parse(JSON.stringify(stepProgram)) as StepProgramPanelData
	};
};

// ── Step Program (STEP-PROGRAM-1 §10) ─────────────────────────────────────
// A StepProgramError(501) (compiler or checker missing) shows the Step Program panel as unavailable.
const notImplemented = (err: unknown) => err instanceof StepProgramError && err.status === 501;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Setup's robot (kept on the floor, so it reads with the internet down). */
const robotOf = (set: RobotArmSetLike | null) => floorCached(`arm-robot:${set?._id ?? 'default'}`, async () => (await getSettings(set)).robotId);

async function loadStepProgramPanel(robotId: string | null, set: RobotArmSetLike | null): Promise<StepProgramPanelData> {
	const empty: StepProgramPanelData = { available: false, error: null, options: { ...STEP_RUN_OPTIONS_DEFAULT }, activeRun: null };
	if (!robotId) return { ...empty, available: true };
	// One settings read (Step Program settings) and the active run, in parallel (2026-12-07).
	// On the floor: a run the floor holds is read from the floor; with the internet down nothing else is read.
	let options: Awaited<ReturnType<typeof getStepRunOptions>>;
	const floorRun = await floorStepPanel(robotId);
	const activeRead = floorRun || (await floorCloudDown()) ? Promise.resolve(floorRun) : getActiveStepRun(robotId);
	activeRead.catch(() => null);
	try {
		options = await floorCached(`step-options:${set?._id ?? 'default'}`, () => getStepRunOptions(set));
	} catch (err) {
		if (notImplemented(err)) return empty;
		console.error('[step-program] settings', err);
		// §14.14: an active step run is shown whatever the settings read answered.
		const activeRun = await activeRead.catch((e: unknown) => {
			console.error('[step-program] active run', e);
			return null;
		});
		return { ...empty, error: errText(err), activeRun };
	}
	const errors: string[] = [];
	const soft = async <T>(p: Promise<T>, fallback: T): Promise<T> => {
		try {
			return await p;
		} catch (err) {
			if (!notImplemented(err)) {
				console.error('[step-program]', err);
				errors.push(errText(err));
			}
			return fallback;
		}
	};
	const activeRun = await soft(activeRead, null);
	return {
		available: true,
		error: errors.length ? errors.join(' · ') : null,
		options,
		activeRun
	};
}

function stepFail(err: unknown) {
	if (err instanceof StepProgramError) return fail(err.status === 501 ? 503 : err.status, { error: err.status === 501 ? 'Step Programs Not Available' : err.message });
	console.error('[step-program]', err);
	return fail(500, { error: errText(err) });
}

async function controlStep(ev: Ev, action: RunnerControlAction) {
	const { d, user } = await writer(ev, action !== 'pause' && action !== 'stop');
	const runId = field(d, 'runId');
	if (!runId) return fail(400, { error: 'runId missing.' });
	try {
		const local = await floorControl(user, runId, action);
		if (local) return { stepRun: json(local) };
		const viaApi = await floorApiControl(runId, action);
		if (viaApi) return { stepRun: json(viaApi) };
		return { stepRun: json(await controlStepRun(user, runId, action)) };
	} catch (err) {
		return stepFail(err);
	}
}

const who = (locals: App.Locals) => ({ _id: locals.user!._id, username: locals.user!.username });
const field = (d: FormData, k: string) => d.get(k)?.toString() ?? null;
/** An HTML checkbox: present as 'on' when ticked, absent when not. */
const checked = (d: FormData, k: string) => {
	const v = field(d, k);
	return v === 'on' || v === 'true';
};

function failFrom(err: unknown) {
	if (err instanceof ArmWaxFillError) return fail(err.status, { error: err.message });
	console.error('[arm-wax-fill]', err);
	return fail(500, { error: err instanceof Error ? err.message : 'Unexpected error.' });
}

type Ev = { request: Request; locals: App.Locals; cookies: import('@sveltejs/kit').Cookies };

/** manufacturing:write, plus waxFilling:write for the actions that create wax runs. */
async function writer({ request, locals, cookies }: Ev, wax = false) {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:write');
	if (wax) requirePermission(locals.user, 'waxFilling:write');
	// The Robot Arm Set picked on the page: every action below is that Set's.
	return { d: await request.formData(), user: who(locals), set: await floorCached(setCacheKey('arm-set', cookies), () => selectedRobotArmSet(cookies)) };
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Next Tip on the floor: setNextTip's checks, the write as runs.nextTip. Null off the floor. */
async function nextTipOnFloor(rawWell: string | null, set: RobotArmSetLike | null): Promise<{ well: string; robotName: string | null } | null> {
	const { floorEnabled } = await import('$lib/server/floor/config');
	if (!floorEnabled()) return null;
	const settings = await getSettings(set);
	if (!settings.robotId) throw new ArmWaxFillError('Setup: pick the OT-2 the arm feeds first.');
	const well = String(rawWell ?? '').trim().toUpperCase();
	if (!TIP_WELL_RE.test(well)) throw new ArmWaxFillError(`"${well}" is not a tip position (A1 to H12).`);
	try {
		return await floorApiNextTip(settings.robotId, well);
	} catch (err) {
		throw new ArmWaxFillError(errText(err), err instanceof StepProgramError ? err.status : 503);
	}
}

export const actions: Actions = {
	saveSetup: async (ev) => {
		const { d, user, set } = await writer(ev);
		try {
			await saveSetup(user, {
				robotId: field(d, 'robotId'),
				cartPosition: field(d, 'cartPosition'),
				// Wax Lot menu; a form without it keeps the saved lot.
				waxSourceLot: d.has('waxSourceLot') ? field(d, 'waxSourceLot') : undefined,
				// Fill, and the reagent fields shown only for Reagent (2026-12-10): a form without them keeps the saved values.
				fillKind: d.has('fillKind') ? field(d, 'fillKind') : undefined,
				assayTypeId: d.has('assayTypeId') ? field(d, 'assayTypeId') : undefined,
				isResearch: d.has('reagentFields') ? checked(d, 'isResearch') : undefined,
				// The Fill Lot step's reagent lot select (the reagent wizard's): opens or joins today's fill lot.
				reagentLotId: d.has('reagentLotId') ? field(d, 'reagentLotId') : undefined,
				channels: { c: checked(d, 'channelC'), b: checked(d, 'channelB'), a: checked(d, 'channelA') },
				// Wax per gate is no longer on Setup (2026-11-24): a form without the volume boxes keeps the saved volumes.
				gateVolumes: d.has('volGate1') ? { g1: field(d, 'volGate1'), g2: field(d, 'volGate2'), g3: field(d, 'volGate3'), g4: field(d, 'volGate4') } : undefined,
				scanPresenceOnly: checked(d, 'scanPresenceOnly'),
				skipTipCalError: checked(d, 'skipTipCalError')
			}, set);
		} catch (err) {
			return failFrom(err);
		}
		return { success: 'Setup saved.' };
	},

	// The Fill Lot step's Batch Note (the reagent wizard's Save Note): kept with Setup and written on the carts
	// an arm reagent run fills; a run going now gets it at once on the carts filled so far (re-saving overwrites).
	saveBatchNote: async (ev) => {
		const { d, user, set } = await writer(ev);
		try {
			const { note, settings } = await saveBatchNote(user, field(d, 'noteBody'), set);
			let cartridgeCount = 0;
			const active = settings.robotId ? await getActiveStepRun(settings.robotId).catch(() => null) : null;
			if (active?.fluid === 'reagent' && active.reagentRunId) {
				const filled = active.cartOutcomes.filter((o) => o.outcome === 'filled' && o.barcode).map((o) => String(o.barcode));
				cartridgeCount = await applyBatchNoteToRun(active.reagentRunId, filled, batchNoteEntryFrom(note));
			}
			return { success: true, noteId: note.noteId, cartridgeCount };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The robot menu on the Run card with Robot Arm Sets: pick a Set for this browser. Nothing is saved.
	switchSet: async (ev) => {
		const { d } = await writer(ev);
		return pickSet(ev.cookies, field(d, 'setId'));
	},

	// The robot menu with no Set row: only the robot changes, the rest of Setup stays.
	switchRobot: async (ev) => {
		const { d, user } = await writer(ev);
		try {
			const settings = await switchRobot(user, field(d, 'robotId'));
			return { success: 'Robot switched.', settings: json(settings) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Only reachable after "Change animations" on the page: the choice is kept between runs.
	saveAnimations: async (ev) => {
		const { d, user, set } = await writer(ev);
		try {
			const s = await saveAnimations(user, { grab: field(d, 'grab'), withdraw: field(d, 'withdraw'), fail: field(d, 'fail') }, set);
			return { success: `Animations saved: grab "${s.grabAnimation?.name}", withdraw "${s.withdrawAnimation?.name}", fail "${s.failAnimation?.name}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The next fresh tip, set by hand (the next run starts exactly there).
	setNextTip: async (ev) => {
		const { d, user, set } = await writer(ev);
		try {
			const r = (await nextTipOnFloor(field(d, 'well'), set)) ?? (await setNextTip(user, field(d, 'well'), set));
			return { success: `Next tip on ${r.robotName ?? 'the robot'}: ${r.well}.` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Recover's arm step: stop the arm if it plays; the page then forces the OT-2 back to idle
	// over /api/opentrons-lab/robots/:id/force-reset. Never touches a step run.
	recoverArm: async (ev) => {
		const { user, set } = await writer(ev);
		try {
			return json(await recoverArm(user, set));
		} catch (err) {
			return failFrom(err);
		}
	},

	// ── Step Program (STEP-PROGRAM-1 §10) ──────────────────────────────────
	// The Run card's Start: a program is compiled from Setup and started (Runs = carts).
	startStepRun: async (ev) => {
		const { d, user, set } = await writer(ev);
		try {
			// On the floor: a wax run is made there (with or without the internet); null = the cloud's Start below.
			const floorRun = await floorStart(
				user,
				set,
				{ carts: Number(field(d, 'runs')), tiprackRefilled: checked(d, 'tiprackRefilled') },
				{ liveRobotId: async () => (await getSettings(set)).robotId, requireWax: () => requirePermission(ev.locals.user!, 'waxFilling:write') }
			);
			if (floorRun) return { stepRun: json(floorRun) };
			const settings = await getSettings(set);
			// Fill = Reagent (2026-12-10) creates a reagent run: reagentFilling:write; a wax Start keeps waxFilling:write.
			requirePermission(ev.locals.user!, settings.fillKind === 'reagent' ? 'reagentFilling:write' : 'waxFilling:write');
			const robotId = settings.robotId;
			if (!robotId) return fail(400, { error: 'No Robot Chosen' });
			// Fill = Reagent: no assay chosen is refused before anything is claimed.
			const reagentProblem = reagentStartProblem(settings);
			if (reagentProblem) return fail(400, { error: reagentProblem });
			const input = { robotId, carts: Number(field(d, 'runs')), tiprackRefilled: checked(d, 'tiprackRefilled') };
			const viaApi = await floorApiStart(input);
			if (viaApi) return { stepRun: json(viaApi) };
			return { stepRun: json(await startStepRunFromSetup(user, input)) };
		} catch (err) {
			return stepFail(err);
		}
	},

	// Recover during a step run (spec §14.19): the run is failed in BIMS and the runner stops with no
	// motion; the page then does the usual force-reset and recoverArm (+ restart). Carts are left as they are.
	recoverStepRun: async (ev) => {
		const { user, set } = await writer(ev);
		try {
			const robotId = await robotOf(set);
			if (!robotId) return fail(400, { error: 'No Robot Chosen' });
			// On the floor: the runs it holds are ended there; none held = the cloud's Recover.
			const local = await floorRecover(user, robotId);
			if (local) return { stepRun: json(local) };
			const viaApi = await floorApiRecover(robotId);
			if (viaApi) return { stepRun: json(viaApi.stepRun) };
			return { stepRun: json(await recoverStepRun(user, robotId)) };
		} catch (err) {
			return stepFail(err);
		}
	},

	// Pause and Stop need only manufacturing:write, so anyone who can watch the line can halt it.
	pauseStepRun: (ev) => controlStep(ev, 'pause'),
	resumeStepRun: (ev) => controlStep(ev, 'resume'),
	stopStepRun: (ev) => controlStep(ev, 'stop'),
	// Try Again At <well> (2026-12-08): the OT-2 missed its tip; pick up at this slot instead.
	retryTipStepRun: async (ev) => {
		if (!ev.locals.user) redirect(302, '/login');
		requirePermission(ev.locals.user, 'manufacturing:write');
		const well = String((await ev.request.clone().formData()).get('well') ?? '').trim().toUpperCase();
		if (!TIP_WELL_RE.test(well)) return fail(400, { error: 'Pick A Slot' });
		return controlStep(ev, `retryTip:${well}`);
	}
};
