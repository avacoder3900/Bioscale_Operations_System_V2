/**
 * Start on the floor (LOCAL-FIRST-1-C Phase 3): a B07 wax step run is made on the
 * floor server, with or without the internet.
 *
 * What Start reads, traced from startStepRunFromSetup and its helpers:
 *   opentrons_robots            getRobot (name, slot)
 *   robot_arm_sets              setForRobot (which Setup)
 *   arm_wax_fill_settings       getSettings, getStepRunOptions (Setup, channels, gate volumes,
 *                               animations, lot, Accept Any Barcode, Skip Tip Cal Error, options)
 *   arm_wax_fill_calibrations   getCalibration (cart location, holes, dispense depth, scan)
 *   tip_calibrator_fixtures     calibrationRtpValues, loadCalibratorFixture
 *   labware_definitions,
 *   arm_line_labware_pins       resolveLabwareForRobot (rack definitions)
 *   arm_line_labware_offsets,
 *   robot_labware_offsets       findRackOffset, rackOffsetRtpValues
 *   robot_arm_move_sets,
 *   robot_arm_sequences (+ poses) resolveMoveSet, resolveSequence
 *   tip cursor (wax_filling_runs, opentrons run records)  bimsNextTipIndex
 *   step_program_runners        runnerState (Runner Offline)
 *   wax lots, other robot runs  waxLotProblem, findRobotConflict
 *
 * Those helpers read through Mongoose models bound to Atlas. Instead of copying
 * ten collections and teaching every helper a second database, the floor keeps
 * one Start Snapshot per robot (floor_start_snapshots): the result of exactly
 * those helpers (resolveCompileInputs and the settings), taken while the cloud
 * answers. Offline, Start compiles from the snapshot as it was when the link
 * dropped, with the pure compiler and checker the cloud uses. The snapshot is
 * refreshed at every online Start, when the Run page loads and every few minutes.
 *
 * Online, Start also runs the cloud's live checks (another run on the robot, the
 * wax lot's remaining wax) and takes the run's lease before the run exists. Offline
 * those two checks are skipped (a chosen lot is still required) and the lease is
 * provisional: the run is new, so no one else can hold it, and the cloud makes
 * the lease real when the run's first outbox entry (run_created) arrives.
 *
 * Reagent runs are not made on the floor: they read research lots and fill lots
 * Start cannot check offline. Online they start in the cloud as today; offline
 * Start refuses them.
 */
import { generateId } from '$lib/server/db';
import { STEP_PROGRAM_SCHEMA, type CompileOptions, type StepProgram } from '$lib/step-program/types';
import { CART_CHECK_MAX_AGE_DEFAULT_S } from '$lib/step-program/cart-check';
import { LOOKAHEAD_DEFAULT } from '$lib/step-program/compile/constants';
import type { CompileInputs } from '$lib/step-program/compile';
import { ACTIVE_STATUSES, opRef, runChecker, runCompiler, stampOf, type User } from '$lib/server/step-program/common';
import { RUNNER_FRESH_MS } from '$lib/server/step-program/runs';
import { StepProgramError, TIP_UNREAD, type StepRunOptions, type StepRunView } from '$lib/server/step-program/service';
import { readOnly, writable, type Doc, type FloorDb } from './db';
import { addEntry, runScope } from './outbox';
import { HEARTBEATS } from './heartbeat';
import { OWNED, TIP_CURSOR, activeOwnedForRobot, getOwned, ownedView, type OwnedCtx } from './owned';
import type { CloudClient } from './cloud';

export const SNAPSHOTS = 'floor_start_snapshots';
/** A snapshot newer than this is not taken again when the Run page loads. */
export const SNAPSHOT_FRESH_MS = 60_000;
/** Every stored snapshot is taken again this often while the cloud answers. */
export const SNAPSHOT_REFRESH_MS = 5 * 60_000;
export const REAGENT_OFFLINE = 'Reagent Start Needs The Internet';
export const NO_SNAPSHOT = 'Setup Not Copied To The Floor Yet';

const ROBOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface StartSnapshot {
	_id: string;
	robot: { _id: string; name: string; slot: string | null; deviceId: string | null };
	set: Doc | null;
	settings: { robotId: string | null; fillKind: 'wax' | 'reagent'; scanPresenceOnly: boolean; skipTipCalError: boolean; cartPosition: number; waxSourceLot: string | null };
	options: StepRunOptions;
	/** resolveCompileInputs's answer, or the refusal it threw (shown again offline). */
	inputs: CompileInputs | null;
	error: string | null;
	takenAt: Date;
}

/** The live (cloud) reads Start needs; tests replace them. */
export interface StartDeps {
	/** The robot's Start Snapshot, read now from the cloud. Throws when the cloud cannot be read. */
	takeSnapshot(robotId: string): Promise<StartSnapshot>;
	/** The cloud's live checks; null = fine. Only called online. */
	liveProblem(robotId: string, waxSourceLot: string | null, carts: number): Promise<string | null>;
}

/** The real reads, through the same helpers startStepRunFromSetup uses (loaded only on the floor). */
export const liveDeps: StartDeps = {
	async takeSnapshot(robotId) {
		const [{ getRobot }, { setForRobot }, { getSettings }, svc, { resolveCompileInputs }, { robotSlot, runnerDeviceIdForRobot }] = await Promise.all([
			import('$lib/server/opentrons/proxy'),
			import('$lib/server/robot-arm-set'),
			import('$lib/server/arm-wax-fill'),
			import('$lib/server/step-program/service'),
			import('$lib/server/step-program/inputs'),
			import('$lib/server/step-program/devices')
		]);
		const robot = (await getRobot(robotId)) as Doc | null;
		if (!robot) throw new StepProgramError(404, 'Robot Not Found');
		const set = await setForRobot(robotId);
		const settings = await getSettings(set);
		const options = await svc.getStepRunOptions(set);
		const fillKind = settings.fillKind === 'reagent' ? 'reagent' : 'wax';
		let inputs: CompileInputs | null = null;
		let error: string | null = null;
		if (fillKind === 'wax') {
			try {
				inputs = await resolveCompileInputs(robot as { _id: string; name?: string; bridgeDeviceId?: string }, compileOptions(1, options));
			} catch (e) {
				if (!(e instanceof StepProgramError)) throw e;
				error = e.message;
			}
		}
		return {
			_id: robotId,
			robot: { _id: String(robot._id), name: String(robot.name ?? robot._id), slot: robotSlot(robot), deviceId: runnerDeviceIdForRobot(robot) },
			set: set ? (JSON.parse(JSON.stringify(set)) as Doc) : null,
			settings: {
				robotId: settings.robotId ?? null,
				fillKind,
				scanPresenceOnly: !!settings.scanPresenceOnly,
				skipTipCalError: !!settings.skipTipCalError,
				cartPosition: Number(settings.cartPosition) || 1,
				waxSourceLot: settings.waxSourceLot ?? null
			},
			options,
			inputs,
			error,
			takenAt: new Date()
		};
	},
	async liveProblem(robotId, lot, carts) {
		const [{ findRobotConflict }, { waxLotProblem }] = await Promise.all([import('$lib/server/manufacturing/resource-locks'), import('$lib/server/manufacturing/wax-lots')]);
		const conflict = await findRobotConflict(robotId);
		if (conflict) return `Robot Busy: ${conflict.message}`;
		return waxLotProblem(lot, carts);
	}
};

/** The CompileOptions startStepRunFromSetup builds for a wax run (Cart Check always Pre-fetched, 30 min). */
export function compileOptions(carts: number, o: StepRunOptions): CompileOptions {
	return {
		carts,
		fluid: 'wax',
		liftMode: o.liftMode,
		...(o.liftMode === 'safeHeight' ? { safeTravelZ: o.safeTravelZ } : {}),
		rowsPerTrip: o.rowsPerTrip,
		finalHome: false,
		chainGrab: true,
		scanSource: 'ot2-scanner',
		lookahead: LOOKAHEAD_DEFAULT,
		cartCheck: 'prefetched',
		cartCheckMaxAgeS: CART_CHECK_MAX_AGE_DEFAULT_S,
		touchTipSpeed: o.touchTipSpeed,
		touchTipRadius: o.touchTipRadius
	};
}

export async function readSnapshot(db: FloorDb, robotId: string): Promise<StartSnapshot | null> {
	return (await writable(db, SNAPSHOTS).findOne({ _id: robotId })) as StartSnapshot | null;
}

/** Takes the robot's snapshot from the cloud and keeps it. Throws when the cloud cannot be read. */
export async function refreshSnapshot(db: FloorDb, robotId: string, deps: StartDeps = liveDeps): Promise<StartSnapshot> {
	const snap = await deps.takeSnapshot(robotId);
	await writable(db, SNAPSHOTS).replaceOne({ _id: robotId }, snap as unknown as Doc, { upsert: true });
	return snap;
}

export interface FloorStartEnv {
	ctx: OwnedCtx;
	cloud: CloudClient;
	/** True while the cloud answers (runtime.cloudOnline). */
	online: boolean;
	deps?: StartDeps;
	/** A snapshot the caller just took from the cloud (not taken again). */
	snapshot?: StartSnapshot | null;
}

/** The runner's last heartbeat on the floor (ms), or null. */
export async function runnerSeenAt(db: FloorDb, deviceId: string | null): Promise<number | null> {
	if (!deviceId) return null;
	const hb = await writable(db, HEARTBEATS).findOne({ _id: deviceId });
	const t = hb?.receivedAt ? new Date(hb.receivedAt).getTime() : NaN;
	return Number.isFinite(t) ? t : null;
}

/** The snapshot to start from: a fresh one while online (kept), else the stored one. */
async function snapshotForStart(env: FloorStartEnv, robotId: string): Promise<{ snap: StartSnapshot; live: boolean }> {
	const deps = env.deps ?? liveDeps;
	if (env.snapshot && env.snapshot._id === robotId) return { snap: env.snapshot, live: env.online };
	if (env.online) {
		try {
			return { snap: await refreshSnapshot(env.ctx.db, robotId, deps), live: true };
		} catch (e) {
			if (e instanceof StepProgramError) throw e;
			console.warn('[floor start] snapshot not taken, using the stored one:', e instanceof Error ? e.message : e);
		}
	}
	const snap = await readSnapshot(env.ctx.db, robotId);
	if (!snap) throw new StepProgramError(503, NO_SNAPSHOT);
	return { snap, live: false };
}

/**
 * The tip the run starts at: the snapshot's (the BIMS tip cursor when it was
 * taken), unless a run of this floor picked tips up after that (its tips events
 * may still be on their way to the cloud): then where that run left the rack.
 */
async function firstTip(db: FloorDb, snap: StartSnapshot): Promise<CompileInputs['tip']> {
	const base = snap.inputs!.tip;
	const cur = await writable(db, TIP_CURSOR).findOne({ _id: snap._id });
	const at = cur?.at ? new Date(cur.at).getTime() : 0;
	if (cur && at > new Date(snap.takenAt).getTime() && Number.isInteger(cur.nextTipIndex)) return { firstTipIndex: Number(cur.nextTipIndex), exact: true, refilled: false };
	return base;
}

/**
 * The Run card's Start on the floor (wax): compile from the Start Snapshot,
 * check, take the lease (online) and make the run in the floor's own database.
 * Its run_created entry carries the Step Program, the wax run and the run to the
 * cloud, which makes them with the same ids.
 */
export async function floorStartStepRun(env: FloorStartEnv, user: User, input: { robotId: string; carts: number; tiprackRefilled: boolean }): Promise<StepRunView> {
	const { ctx } = env;
	const db = ctx.db;
	const robotId = String(input?.robotId ?? '');
	if (!ROBOT_ID_RE.test(robotId)) throw new StepProgramError(400, 'No Robot Chosen');
	const carts = Number(input?.carts);
	if (!Number.isInteger(carts) || carts < 1 || carts > 24) throw new StepProgramError(400, 'Runs Must Be 1 To 24');
	const tiprackRefilled = input?.tiprackRefilled === true;
	if (await activeOwnedForRobot(db, robotId)) throw new StepProgramError(409, 'Step Program Run Active');
	// A run the cloud owns on this robot (the mirror's copy, as of the last change it saw).
	if (await readOnly(db, 'step_program_runs').findOne({ 'robot._id': robotId, status: { $in: [...ACTIVE_STATUSES] } }, { projection: { _id: 1 } })) {
		throw new StepProgramError(409, 'Step Program Run Active');
	}

	const { snap, live } = await snapshotForStart(env, robotId);
	if (snap.settings.fillKind === 'reagent') throw new StepProgramError(409, REAGENT_OFFLINE);
	if (snap.settings.robotId !== robotId) throw new StepProgramError(409, 'Robot Is Not The Arm Line Robot');
	if (snap.error || !snap.inputs) throw new StepProgramError(409, snap.error ?? NO_SNAPSHOT);
	const deviceId = snap.robot.deviceId;
	if (!deviceId || !snap.robot.slot) throw new StepProgramError(409, 'Robot Has No Slot Name');
	const seen = await runnerSeenAt(db, deviceId);
	if (seen === null || Date.now() - seen > RUNNER_FRESH_MS) throw new StepProgramError(409, 'Runner Offline');
	const waxSourceLot = snap.settings.waxSourceLot ?? null;
	if (!waxSourceLot) throw new StepProgramError(409, 'No Wax Lot Chosen');
	if (live) {
		const problem = await (env.deps ?? liveDeps).liveProblem(robotId, waxSourceLot, carts);
		if (problem) throw new StepProgramError(409, problem);
	}

	// Compile and check: the pure compiler and checker the cloud runs.
	const options = compileOptions(carts, snap.options);
	const inputs: CompileInputs = { ...snap.inputs, tip: await firstTip(db, snap) };
	const name = `${carts} Cart${carts === 1 ? '' : 's'}`;
	const now = new Date();
	const program = runCompiler(inputs, options, { compiledAt: now.toISOString(), compiledBy: user.username, name });
	if (program?.schema !== STEP_PROGRAM_SCHEMA) throw new StepProgramError(500, 'Compiler Returned An Unknown Schema');
	const programJson = JSON.stringify(program);
	const stamp = stampOf(programJson);
	const check = runChecker(program, now.toISOString());
	if (!check.ok) {
		const msgs = (check.errors ?? []).map((e) => e.message).filter(Boolean);
		throw new StepProgramError(409, msgs.length ? `Check Failed: ${msgs.slice(0, 3).join(' · ')}${msgs.length > 3 ? ` (+${msgs.length - 3})` : ''}` : 'Check Failed');
	}
	// The tip BIMS shows is the tip the run takes (2026-12-09): an unread cursor is refused unless the rack is new.
	if (!tiprackRefilled && !(program as StepProgram).setup.tipIndexExact) throw new StepProgramError(409, TIP_UNREAD);

	const runId = generateId();
	const scope = runScope(runId);
	// Online: the lease before the run exists. No answer: provisional, made good by run_created.
	let provisional = true;
	if (env.online) {
		const ans = await env.cloud.floorPost('lease', { floorId: ctx.floorId, scope });
		if (ans.status === 200) provisional = false;
		else if (ans.status !== null && ans.status >= 400 && ans.status < 500 && ans.status !== 401 && ans.status !== 408 && ans.status !== 429) {
			throw new StepProgramError(409, `Lease Refused: ${ans.error ?? ans.status}`);
		}
	}

	const programId = generateId();
	const waxRunId = generateId();
	const by = opRef(user);
	const robotRef = { _id: snap.robot._id, name: snap.robot.name };
	const plural = carts === 1 ? '' : 's';
	const s = snap.settings;
	const firstTipIndex = (program as StepProgram).setup.firstTipIndex;
	const programDoc = {
		_id: programId,
		name,
		robot: { ...robotRef, slot: snap.robot.slot },
		fluid: 'wax',
		carts,
		options,
		stamp,
		check,
		version: 1,
		archived: false,
		createdBy: by,
		updatedBy: by
	};
	const waxRun = {
		_id: waxRunId,
		robot: robotRef,
		operator: by,
		status: 'Loading',
		waxSourceLot,
		cartridgeIds: [],
		plannedCartridgeCount: carts,
		setupTimestamp: now,
		armWaxFill: { oneRunPerLoop: true },
		pipetteTipState: { before: { nextTipIndex: tiprackRefilled ? 0 : firstTipIndex, capturedAt: now } },
		notes: [
			{
				_id: generateId(),
				body: s.scanPresenceOnly
					? `Robot-arm Step Program run (experimental, made on the floor), BARCODE PRESENT ONLY: run ${runId} of "${name}" (${carts} cart${plural}); wax is dispensed but no cart is put on this run.`
					: `Robot-arm Step Program run (experimental, made on the floor): run ${runId} of "${name}" (${carts} cart${plural}) at the taught stage location.`,
				phase: 'wax_run',
				author: by,
				createdAt: now
			}
		]
	};
	const run: Doc = {
		_id: runId,
		programId,
		programName: name,
		programVersion: 1,
		stamp,
		robot: { ...robotRef, slot: snap.robot.slot },
		deviceId,
		status: 'queued',
		fluid: 'wax',
		carts,
		tiprackRefilled,
		scanPresenceOnly: s.scanPresenceOnly,
		skipTipCalError: s.skipTipCalError,
		cartPosition: s.cartPosition,
		control: [],
		controlSeq: 0,
		cartOutcomes: Array.from({ length: carts }, (_, k) => ({ cart: k + 1 })),
		current: { ot2: null, arm: null },
		links: { arm: null, bims: null },
		waxRunId,
		reagentRunId: null,
		waxSourceLot,
		startedBy: by,
		startedAt: now,
		createdAt: now
	};
	await db.withTransaction(async (session) => {
		await writable(db, OWNED).insertOne(
			{
				...run,
				programJson,
				floorId: ctx.floorId,
				lease: { epoch: 1, provisional, confirmedAt: provisional ? null : now, releasedAt: null, releaseSeq: null, lostAt: null, lostReason: null }
			},
			{ session }
		);
		await addEntry(db, session, { scope, kind: 'run_created', epoch: 1, at: now, payload: { run, program: programDoc, waxRun, programJson, provisional } });
	});
	ctx.outbox?.added(scope);
	ctx.bus.emit('change', 'floor_runs', runId);
	const made = await getOwned(db, runId);
	return ownedView(made!);
}
