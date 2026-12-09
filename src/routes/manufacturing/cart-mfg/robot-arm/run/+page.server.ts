/**
 * Robot Arm — Wax fill: the arm feeds one cart at a time to an OT-2 running
 * the stage wax-filling protocol (Wax_Filling_GEN7_ArmStage.py). Setup
 * (robot; deck + deck position only for the legacy carriage protocol), the
 * grab / withdraw animations (chosen once, changed only on request) and the
 * loop itself. The stage calibration (scan position, tip-neutral cart
 * location, dispense depth, stage geometry) is taught on the sibling
 * stage-calibration route.
 *
 * ARM-WAX-LOOP-B: ONE OT-2 run serves the loop (startLoop starts it; the
 * protocol parks its tip in the wax between carts and pauses). The browser
 * drives a cycle one action at a time: awaitParked → cycleGrab → (playback
 * poll, settle) → cycleGrabDone → cycleScanStart → cycleScanRead (until not
 * pending) → cycleDecide → cycleFillWait (until not pending) → cycleWithdraw
 * → (playback poll, settle) → cycleWithdrawDone, and round again; the last
 * withdraw sends `end` first and loopFinish records the run's end. A scan
 * that fails takes the fail route: cycleFailPrepare (skip, until parked) →
 * cycleFail → (playback poll, settle) → cycleFailDone → loopFinish. All
 * logic is in $lib/server/arm-wax-fill; this file only maps form fields to it.
 */
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { sharedAnimateActions } from '$lib/server/robot-arm-animate-actions';
import {
	ArmWaxFillError,
	setNextTip,
	cancelBlockingRun,
	cycleAwaitParked,
	cycleDecide,
	cycleFail,
	cycleFailDone,
	cycleFailPrepare,
	cycleSkipAhead,
	cycleFillWait,
	cycleGrab,
	cycleGrabDone,
	cycleScanRead,
	cycleScanStart,
	cycleWithdraw,
	cycleWithdrawDone,
	addStageProtocolToLibrary,
	deployStageProtocol,
	failLoop,
	getLoop,
	haltHomeGantry,
	haltLoop,
	loadArmWaxFill,
	loopFinish,
	resetLoop,
	saveAnimations,
	saveSetup,
	startLoop,
	stopLoop,
	switchRobot
} from '$lib/server/arm-wax-fill';
import type { Actions, PageServerLoad } from './$types';
import { CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '$lib/step-program/cart-check';
import { armDriverAtStop, armPiDrives, startArmDriver, stopArmDriver } from '$lib/server/arm-loop-drive';
// STEP-PROGRAM-1 (experimental Robot Arm Mode): Run Mode, the Step Program panel and the startLoop guard.
import { getSettings } from '$lib/server/arm-wax-fill';
import {
	StepProgramError,
	cancelStepRun,
	controlStepRun,
	getActiveStepRun,
	getStepModeSettings,
	recoverStepRun,
	saveRunMode,
	saveStepRunOptions,
	startStepRunFromSetup,
	STEP_RUN_OPTIONS_DEFAULT,
	stepRunGuard
} from '$lib/server/step-program/service';
import type { RunnerControlAction } from '$lib/step-program/types';
import { TIP_WELL_RE } from '$lib/step-program/types';
import { parseRunMode } from '$lib/components/step-program/forms';
import type { StepProgramPanelData } from '$lib/components/step-program/step-view';

// startLoop runs the whole OT-2 start (freshness gate, create, play) in one
// action, and the wait actions (awaitParked, cycleScanRead, cycleFillWait,
// cycleFailPrepare, loopFinish) each poll the robot for up to ~85 s.
export const config = { maxDuration: 120 };

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	// The Step Program reads run alongside the page's own load, not after it (2026-12-07).
	const [page, stepProgram] = await Promise.all([loadArmWaxFill(), getSettings().then((s) => loadStepProgramPanel(s.robotId))]);
	return { ...(JSON.parse(JSON.stringify(page)) as typeof page), stepProgram: JSON.parse(JSON.stringify(stepProgram)) as StepProgramPanelData };
};

// ── Step Program (STEP-PROGRAM-1 §10) ─────────────────────────────────────
// The service stubs answer StepProgramError(501) until the server side lands:
// the page then shows Protocol mode and an unavailable Run Mode section.
const notImplemented = (err: unknown) => err instanceof StepProgramError && err.status === 501;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function loadStepProgramPanel(robotId: string | null): Promise<StepProgramPanelData> {
	const empty: StepProgramPanelData = { available: false, error: null, mode: 'protocol', readiness: null, options: { ...STEP_RUN_OPTIONS_DEFAULT }, activeRun: null };
	if (!robotId) return { ...empty, available: true };
	// One settings read (mode + Step Program settings) and the active run, in parallel (2026-12-07).
	let modeSettings: Awaited<ReturnType<typeof getStepModeSettings>>;
	const activeRead = getActiveStepRun(robotId);
	activeRead.catch(() => null);
	try {
		modeSettings = await getStepModeSettings(robotId);
	} catch (err) {
		if (notImplemented(err)) return empty;
		console.error('[step-program] run mode', err);
		// §14.14: an active step run is shown whatever the mode read answered.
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
		mode: modeSettings.mode,
		readiness: null,
		options: modeSettings.options,
		activeRun
	};
}

function stepFail(err: unknown) {
	if (err instanceof StepProgramError) return fail(err.status === 501 ? 503 : err.status, { error: err.status === 501 ? 'Step Programs Not Available' : err.message });
	console.error('[step-program]', err);
	return fail(500, { error: errText(err) });
}

async function controlStep({ request, locals }: Ev, action: RunnerControlAction) {
	const { d, user } = await writer({ request, locals }, action !== 'pause' && action !== 'stop');
	const runId = field(d, 'runId');
	if (!runId) return fail(400, { error: 'runId missing.' });
	try {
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

type Ev = { request: Request; locals: App.Locals };

/** manufacturing:write, plus waxFilling:write for the actions that create wax runs. */
async function writer({ request, locals }: Ev, wax = false) {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:write');
	if (wax) requirePermission(locals.user, 'waxFilling:write');
	return { d: await request.formData(), user: who(locals) };
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

export const actions: Actions = {
	// The Playback helper's end-of-play poll and after-play settle (torque back on, droop learn).
	playback: sharedAnimateActions.playback,
	settle: sharedAnimateActions.settle,

	saveSetup: async (ev) => {
		const { d, user } = await writer(ev);
		try {
			await saveSetup(user, {
				robotId: field(d, 'robotId'),
				cartPosition: field(d, 'cartPosition'),
				waxSourceLot: field(d, 'waxSourceLot'),
				testMode: checked(d, 'testMode'),
				channels: { c: checked(d, 'channelC'), b: checked(d, 'channelB'), a: checked(d, 'channelA') },
				// Wax per gate is no longer on Setup (2026-11-24): a form without the volume boxes keeps the saved volumes.
				gateVolumes: d.has('volGate1') ? { g1: field(d, 'volGate1'), g2: field(d, 'volGate2'), g3: field(d, 'volGate3'), g4: field(d, 'volGate4') } : undefined,
				// Chain withdraw + next grab, cable link and Pi driver are always on (2026-11-24): left out, saveSetup saves them on.
				scanPresenceOnly: checked(d, 'scanPresenceOnly'),
				skipTipCalError: checked(d, 'skipTipCalError')
			});
		} catch (err) {
			return failFrom(err);
		}
		// Step Program mode's own settings: their fields are on the form only while Step Program is on.
		if (d.has('stepCartCheck')) {
			try {
				// Snapshot Max Age is typed in minutes (2026-12-07); it is stored and sent to the Pi in seconds.
				const ageMin = Number(field(d, 'stepCartCheckMaxAgeMin'));
				const ageS = Math.round(ageMin * 60);
				if (!Number.isFinite(ageMin) || ageS < CART_CHECK_MAX_AGE_MIN_S || ageS > CART_CHECK_MAX_AGE_MAX_S) {
					return fail(400, { error: `Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S / 60} To ${CART_CHECK_MAX_AGE_MAX_S / 60} min` });
				}
				await saveStepRunOptions(user, {
					cartCheck: field(d, 'stepCartCheck'),
					cartCheckMaxAgeS: ageS
				});
			} catch (err) {
				return stepFail(err);
			}
		}
		return { success: 'Setup saved.' };
	},

	// The robot menu on the Run card: only the robot changes, the rest of Setup stays.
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
		const { d, user } = await writer(ev);
		try {
			const s = await saveAnimations(user, { grab: field(d, 'grab'), withdraw: field(d, 'withdraw'), fail: field(d, 'fail') });
			return { success: `Animations saved: grab "${s.grabAnimation?.name}", withdraw "${s.withdrawAnimation?.name}", fail "${s.failAnimation?.name}".` };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Put a stage protocol from the library on the arm's OT-2 over the server line, and repoint the robot's wax-filling entry to it.
	// File a stage .py in the library as THE row for that file name (older rows of the
	// same name are archived), so the picker cannot offer a stale copy beside the new one.
	addToLibrary: async (ev) => {
		const { d, user } = await writer(ev);
		try {
			const f = d.get('file');
			if (!(f instanceof File)) return fail(400, { error: 'Pick a .py file.' });
			const r = await addStageProtocolToLibrary(user, { fileName: f.name, content: await f.text() });
			return {
				success:
					`${f.name} (file ${r.fileHash8}) is ${r.reused ? 'already' : 'now'} in the library` +
					`${r.archived.length ? `; ${r.archived.length} older cop${r.archived.length === 1 ? 'y' : 'ies'} of that file archived` : ''}. Pick it and Deploy to robot.`,
				libraryId: r.libraryId
			};
		} catch (err) {
			return failFrom(err);
		}
	},

	deployProtocol: async (ev) => {
		const { d, user } = await writer(ev);
		try {
			const r = await deployStageProtocol(user, field(d, 'libraryId'));
			return {
				success: `${r.protocol.protocolName} is now the wax-filling protocol on the robot.`,
				protocol: json(r.protocol)
			};
		} catch (err) {
			return failFrom(err);
		}
	},

	// The next fresh tip, set by hand (the next loop's run starts exactly there).
	setNextTip: async (ev) => {
		const { d, user } = await writer(ev);
		try {
			const r = await setNextTip(user, field(d, 'well'));
			return { success: `Next tip on ${r.robotName ?? 'the robot'}: ${r.well}.` };
		} catch (err) {
			return failFrom(err);
		}
	},

	startLoop: async (ev) => {
		const { d, user } = await writer(ev, true);
		// STEP-PROGRAM-1: never start a protocol loop on a robot a Step Program run holds.
		// A 501 (service not built yet) lets the loop start as before; any other failure refuses.
		try {
			const robotForGuard = (await getSettings()).robotId;
			if (robotForGuard && (await stepRunGuard({ robotId: robotForGuard }))) return fail(409, { error: 'Step Program Run Active' });
		} catch (err) {
			if (!notImplemented(err)) {
				console.error('[step-program] startLoop guard', err);
				return fail(503, { error: `Step Program Check Failed: ${errText(err)}` });
			}
		}
		try {
			const started = await startLoop(user, field(d, 'runs'), { startAt: 'grab', tiprackRefilled: field(d, 'tiprackRefilled') });
			// Setup "Arm Pi Drives The Loop" (on by default): the Pi runs the steps; else, or when it cannot, the browser does.
			if (await armPiDrives()) {
				await startArmDriver(started._id);
				return { loop: json(await getLoop(started._id)) };
			}
			return { loop: json(started) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Resume with the arm Pi driving (a loop it drove stopped at an arrival miss, or the Pi restarted).
	resumeArmDriver: async (ev) => {
		const { d } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		const r = await startArmDriver(id);
		const loop = await getLoop(id);
		return r.driver === 'arm-pi' ? { loop: json(loop) } : fail(409, { error: `The arm Pi did not take the loop: ${r.reason}`, loop: json(loop) });
	},

	loopState: async (ev) => {
		if (!ev.locals.user) return fail(401, { error: 'Unauthorized' });
		requirePermission(ev.locals.user, 'manufacturing:read');
		const id = field(await ev.request.formData(), 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		const loop = await getLoop(id);
		return loop ? { loop: json(loop) } : fail(404, { error: 'Loop not found.' });
	},

	// Before the grab: wait (bounded) until the run is parked for this cart — `ARM PARKED <i>`.
	awaitParked: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleAwaitParked(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// The arm MOVES (grab animation) — the server refuses unless the run is parked. The page's Playback helper polls ?/playback and settles.
	cycleGrab: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleGrab(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	cycleGrabDone: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return { loop: json(await cycleGrabDone(user, id)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Send `scan`: the protocol lifts and goes to the taught scan position (from PARKED only).
	cycleScanStart: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return { loop: json(await cycleScanStart(user, id)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Wait (bounded) for `ARM AT_SCAN <i>`, then the daemon reads the scanner over serial; nothing read or a
	// cart that cannot be filled → the fail route. { pending: true } means call again.
	cycleScanRead: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleScanRead(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// The cart is good: on the wax run (or checked only, barcode present only), then `fill`.
	cycleDecide: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return { loop: json(await cycleDecide(user, id)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// Wait (bounded) for the fill to end with `ARM PARKED <i+1>`; a run that ends instead fails the loop.
	cycleFillWait: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleFillWait(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// Fail route, part 1: `skip` (the gantry back to the tube), wait (bounded) until parked.
	cycleFailPrepare: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleFailPrepare(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// A loop started at the withdraw: the protocol skips its first cart (its count and the loop's stay in step); pending until parked again.
	cycleSkipAhead: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleSkipAhead(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// Fail route, part 2: the arm MOVES (fail animation) — the server refuses unless the run is parked.
	cycleFail: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleFail(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// The fail animation played: the loop ends failed and `end` goes to the protocol.
	cycleFailDone: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return { loop: json(await cycleFailDone(user, id)) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// The arm MOVES (withdraw animation).
	cycleWithdraw: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleWithdraw(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	cycleWithdrawDone: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await cycleWithdrawDone(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// After `end`: wait (bounded) for the run to finish and record its end on the wax run.
	loopFinish: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await loopFinish(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	stopLoop: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await stopLoop(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// STOP RUN: halt now whatever the step — the arm's play stops where it is, a fill is
	// cancelled, a scan's sweep is cancelled, the loop ends stopped. The page then calls
	// haltHomeGantry and, once the OT-2 confirms home, runs the arm's Return to home.
	haltLoop: async (ev) => {
		const { d, user } = await writer(ev, true);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			// The Pi driver's step as the stop lands (read beside the stop, so STOP RUN waits no longer).
			const [piDriver] = await Promise.all([armDriverAtStop(), stopArmDriver(id)]);
			return json(await haltLoop(user, id, { piDriver }));
		} catch (err) {
			return failFrom(err);
		}
	},

	// After a halt: the OT-2 all the way home (waits for its run to finish stopping first).
	// Synchronous on the robot; refuses while the robot is still stopping.
	haltHomeGantry: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return json(await haltHomeGantry(user, id));
		} catch (err) {
			return failFrom(err);
		}
	},

	// Force reset (the Robots board's "Reset"): end the running loop now, stopping the arm if it
	// moves; the page then forces the OT-2 back to idle over /api/opentrons-lab/robots/:id/force-reset.
	resetLoop: async (ev) => {
		const { user } = await writer(ev);
		try {
			const [piDriver] = await Promise.all([armDriverAtStop(), stopArmDriver(null)]);
			return json(await resetLoop(user, { piDriver }));
		} catch (err) {
			return failFrom(err);
		}
	},

	// The blocking line's Cancel (no loop running): the wax run holding the robot — left open by a
	// loop, or started on the Robots page — is cancelled the way the Robots page cancels it.
	cancelBlockingRun: async (ev) => {
		const { d, user } = await writer(ev, true);
		// STEP-PROGRAM-1: the wax run a Step Program run records on is never cancelled the Protocol
		// way (it would revert carts the runner is still filling). Read-only check; a read error refuses.
		// During a step run Cancel stops it instead (spec §14.20); its own end sorts the carts.
		let stepRunHere = false;
		let robotForGuard: string | null = null;
		try {
			robotForGuard = (await getSettings()).robotId;
			stepRunHere = await stepRunGuard({ robotId: robotForGuard, waxRunId: field(d, 'runId') });
		} catch (err) {
			if (!notImplemented(err)) {
				console.error('[step-program] cancelBlockingRun guard', err);
				return fail(503, { error: `Step Program Check Failed: ${errText(err)}` });
			}
		}
		if (stepRunHere) {
			try {
				return json({ stepProgram: await cancelStepRun(user, { robotId: robotForGuard, waxRunId: field(d, 'runId') }) });
			} catch (err) {
				return stepFail(err);
			}
		}
		try {
			return json(await cancelBlockingRun(user, field(d, 'runId')));
		} catch (err) {
			return failFrom(err);
		}
	},

	// A step failed in the browser (play refused, sweep errored, ...): record it and end the loop.
	failLoop: async (ev) => {
		const { d, user } = await writer(ev);
		const id = field(d, 'loopId');
		if (!id) return fail(400, { error: 'loopId missing.' });
		try {
			return { loop: json(await failLoop(user, id, field(d, 'step') ?? 'unknown', field(d, 'error') ?? 'failed')) };
		} catch (err) {
			return failFrom(err);
		}
	},

	// ── Step Program (STEP-PROGRAM-1 §10) ──────────────────────────────────
	// Run Mode of the selected robot: Protocol (this page's loop) or Step Program (experimental).
	saveRunMode: async (ev) => {
		const { d, user } = await writer(ev);
		const robotId = field(d, 'robotId');
		if (!robotId) return fail(400, { error: 'No Robot Chosen' });
		const mode = parseRunMode(field(d, 'mode'));
		if (!mode.ok) return fail(400, { error: mode.error });
		try {
			return { runMode: (await saveRunMode(user, robotId, mode.value)).mode };
		} catch (err) {
			return stepFail(err);
		}
	},

	// The Run card's Start in Step Program mode: a program is compiled from Setup and started (Runs = carts).
	startStepRun: async (ev) => {
		const { d, user } = await writer(ev, true);
		try {
			const robotId = (await getSettings()).robotId;
			if (!robotId) return fail(400, { error: 'No Robot Chosen' });
			return { stepRun: json(await startStepRunFromSetup(user, { robotId, carts: Number(field(d, 'runs')), tiprackRefilled: checked(d, 'tiprackRefilled') })) };
		} catch (err) {
			return stepFail(err);
		}
	},

	// Recover during a step run (spec §14.19): the run is failed in BIMS and the runner stops with no
	// motion; the page then does the usual resetLoop + force-reset (+ restart). Carts are left as they are.
	recoverStepRun: async (ev) => {
		const { user } = await writer(ev);
		try {
			const robotId = (await getSettings()).robotId;
			if (!robotId) return fail(400, { error: 'No Robot Chosen' });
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
