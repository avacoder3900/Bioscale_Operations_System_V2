/**
 * Robot arm physical tests — the runs (2026-11-06).
 *
 * runArmTest() drives one catalog test ($lib/robot-arm/arm-tests) against the
 * real arm from the Maintenance Tests page, judges it with the pure judges,
 * and logs it twice: a RobotArmTestRun row (the page's Test Log) and a change
 * row keyed test.<name> (the Change Log). Nothing here runs in CI.
 *
 * Rules the tests keep:
 *   - a test that moves the arm refuses while a session holds the bus or a
 *     servo is at its stop temperature (requireIdle / requireCool);
 *   - the camera is never written (camera_preset_readback only reads);
 *   - a Pi route that is not installed makes the test "skipped", not "error".
 *
 * Per Robot Arm Set (2026-12-10): a test runs against the picked Set's Pi,
 * the tests that move the arm hold that Set's motion lease while they move
 * it, and the run is logged with the Set's setId. The tests that read data
 * not yet kept per Set (Home, tag calibrations, camera presets) run only on
 * the default Set and are skipped on another.
 */
import { env } from '$env/dynamic/private';
import { connectDB } from './db/connection';
import { ArmWaxFillSettings, RobotArmCameraPreset, RobotArmEndpoint, RobotArmTagCalibration, RobotArmTestRun, RobotArmUnitRun } from './db/models';
import { getRobotArmSet, setKeys, setStamp, type RobotArmSetLike } from './robot-arm-set';
import { armClientFor, armTarget, type ArmClient, type ServoState } from './robot-arm-client';
import { claimArmMotion, releaseArmMotion } from './robot-arm-motion';
import { setIdStamp, setLogFilter } from './robot-arm-set-logs';
import { readArm, requireCool, requireIdle, type ArmNow } from './robot-arm-animation';
import { checkHome, returnToHome } from './robot-arm-vision';
import { lastLoggedValue, logArmChange } from './robot-arm-change-log';
import {
	ARM_TEST_LIMITS as L,
	REQUIRED_PI_ROUTES,
	armTest,
	awayFromLimit,
	judgeDepth,
	judgeDrift,
	judgeGains,
	judgePresetReadback,
	judgeRoutes,
	judgeServoCount,
	judgeSpread,
	judgeThermals,
	judgeVoltage,
	maxDelta,
	statusTitle,
	type ArmTestDef,
	type ArmTestStatus
} from '$lib/robot-arm/arm-tests';
import { shouldRetryHome } from '$lib/robot-arm/home-calibration';

type User = { _id: string; username: string };

/** The Set a test run is for: its Pi client, the Set (undefined = the default Set), and whether it is the default Set. */
interface TestCtx {
	client: ArmClient;
	set: RobotArmSetLike | null | undefined;
	isDefault: boolean;
	user: User;
}

/** The lease a moving test holds: long enough for the slowest test (the page's maxDuration is 120 s). */
const TEST_LEASE_MS = 150_000;

export interface ArmTestResult {
	key: string;
	title: string;
	status: ArmTestStatus;
	message: string;
	expected: string;
	measured: unknown;
	durationMs: number;
	at: string;
}

export interface ArmTestRunRow {
	_id: string;
	at: string;
	key: string;
	title: string;
	hardware: string;
	status: ArmTestStatus;
	message: string;
	expected: string;
	measured: unknown;
	durationMs: number | null;
	ranBy: { username?: string } | null;
}

interface Outcome {
	status: ArmTestStatus;
	message: string;
	measured?: unknown;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const notInstalled = (err: unknown) => /robot-arm 404/.test((err as Error)?.message ?? '');
const skipped = (message: string): Outcome => ({ status: 'skipped', message });
const verdict = (v: { pass: boolean; message: string }, measured?: unknown): Outcome => ({ status: v.pass ? 'pass' : 'fail', message: v.message, measured });

// ── servo helpers ───────────────────────────────────────────────────────────

async function servos(c: TestCtx): Promise<ServoState[]> {
	return c.client.listServosRetry();
}

/** Move the arm only while holding this Set's motion lease, so no other BIMS mover (Return Home, Play, a Step Program run) moves it meanwhile. */
async function withLease(c: TestCtx, label: string, fn: () => Promise<Outcome>): Promise<Outcome> {
	const owner = `arm-test:${crypto.randomUUID()}`;
	await claimArmMotion({ owner, label, username: c.user.username, ttlMs: TEST_LEASE_MS, ...(c.set !== undefined ? { set: c.set } : {}) });
	try {
		return await fn();
	} finally {
		await releaseArmMotion(owner, 0, c.set);
	}
}

/** A test that reads data only the default Set has so far. */
const NOT_PER_SET = skipped('Not Kept Per Set Yet');

function positionsOf(list: ServoState[]): number[] {
	const out: number[] = [];
	for (let sid = 1; sid <= L.servoCount; sid++) {
		const s = list.find((x) => x?.id === sid);
		out.push(s && Number.isFinite(s.position) ? Math.round(s.position) : NaN);
	}
	return out;
}

/** Poll the servos until every goal is within `tol`, or `timeoutMs` passes. */
async function waitArrival(c: TestCtx, goals: Map<number, number>, tol: number, timeoutMs: number): Promise<{ arrived: boolean; elapsedMs: number; list: ServoState[] }> {
	const t0 = Date.now();
	let list: ServoState[] = [];
	for (;;) {
		await sleep(250);
		list = await servos(c);
		const off = [...goals].filter(([sid, goal]) => {
			const s = list.find((x) => x.id === sid);
			return !s || Math.abs(s.position - goal) > tol;
		});
		if (!off.length) return { arrived: true, elapsedMs: Date.now() - t0, list };
		if (Date.now() - t0 > timeoutMs) return { arrived: false, elapsedMs: Date.now() - t0, list };
	}
}

/** The arm is free, cool enough and holding torque; the current reading comes back. */
async function readyToMove(c: TestCtx): Promise<ArmNow> {
	await requireIdle(c.client);
	const now = await readArm(c.client);
	requireCool(now);
	if (now.torqueOn === false) throw new Error('Torque Is Off. Turn It On First.');
	return now;
}

// ── the tests ───────────────────────────────────────────────────────────────

async function busEcho(c: TestCtx): Promise<Outcome> {
	const list = await servos(c);
	const v = judgeServoCount(list.map((s) => s.id));
	return verdict(v, { ids: list.map((s) => s.id), positions: positionsOf(list), temps: list.map((s) => s.temperature) });
}

async function holdNoJump(c: TestCtx): Promise<Outcome> {
	await requireIdle(c.client);
	const before = positionsOf(await servos(c));
	try {
		await c.client.holdServos();
	} catch (err) {
		if (notInstalled(err)) return skipped('Pi Has No Hold Route');
		throw err;
	}
	await sleep(L.holdWaitMs);
	const after = positionsOf(await servos(c));
	return verdict(judgeDrift(before, after, L.holdJumpSteps, 'Jump'), { before, after });
}

async function shortMove(c: TestCtx): Promise<Outcome> {
	const now = await readyToMove(c);
	const legs: { sid: number; out: number; back: number; outMs: number; backMs: number; landed: number[] }[] = [];
	const failed: string[] = [];
	// Servos 1-5: the gripper has its own test.
	for (let sid = 1; sid <= 5; sid++) {
		const start = now.positions[sid - 1];
		const delta = awayFromLimit(start, L.shortMoveSteps);
		await c.client.moveJoint(sid, start + delta);
		const a = await waitArrival(c, new Map([[sid, start + delta]]), L.arrivalSteps, L.moveTimeoutMs);
		await c.client.moveJoint(sid, start);
		const b = await waitArrival(c, new Map([[sid, start]]), L.arrivalSteps, L.moveTimeoutMs);
		const landed = [a.list.find((s) => s.id === sid)?.position ?? NaN, b.list.find((s) => s.id === sid)?.position ?? NaN];
		legs.push({ sid, out: start + delta, back: start, outMs: a.elapsedMs, backMs: b.elapsedMs, landed });
		if (!a.arrived) failed.push(`Servo ${sid} Out (${landed[0]} For ${start + delta})`);
		if (!b.arrived) failed.push(`Servo ${sid} Back (${landed[1]} For ${start})`);
	}
	const times = legs.map((l) => `${l.sid}: ${((l.outMs + l.backMs) / 1000).toFixed(1)} s`).join(', ');
	return failed.length ? { status: 'fail', message: `Did Not Land: ${failed.join('; ')}`, measured: legs } : { status: 'pass', message: `All Landed (${times})`, measured: legs };
}

async function repeatability(c: TestCtx): Promise<Outcome> {
	const now = await readyToMove(c);
	const A = now.positions.slice();
	const moving = [2, 3, 4, 5];
	const B = A.slice();
	for (const sid of moving) B[sid - 1] = A[sid - 1] + awayFromLimit(A[sid - 1], L.repeatOffsetSteps);
	const samples: number[][] = [];
	const misses: string[] = [];
	for (let round = 1; round <= L.repeatRounds; round++) {
		for (const sid of moving) await c.client.moveJoint(sid, B[sid - 1]);
		const toB = await waitArrival(c, new Map(moving.map((sid) => [sid, B[sid - 1]])), L.arrivalSteps, L.moveTimeoutMs);
		if (!toB.arrived) misses.push(`Round ${round} Out`);
		for (const sid of moving) await c.client.moveJoint(sid, A[sid - 1]);
		const toA = await waitArrival(c, new Map(moving.map((sid) => [sid, A[sid - 1]])), L.arrivalSteps, L.moveTimeoutMs);
		if (!toA.arrived) misses.push(`Round ${round} Back`);
		await sleep(300);
		samples.push(positionsOf(await servos(c)));
	}
	const v = judgeSpread(samples, L.repeatSpreadSteps);
	const message = misses.length ? `${v.message}; Did Not Land: ${misses.join(', ')}` : v.message;
	return { status: v.pass && !misses.length ? 'pass' : 'fail', message, measured: { start: A, far: B, samples, spread: v.spread } };
}

async function droop(c: TestCtx): Promise<Outcome> {
	await requireIdle(c.client);
	const now = await readArm(c.client);
	if (now.torqueOn === false) return skipped('Torque Is Off');
	await sleep(L.droopWaitMs);
	const after = positionsOf(await servos(c));
	return verdict(judgeDrift(now.positions, after, L.droopSteps), { before: now.positions, after });
}

async function returnHome(c: TestCtx): Promise<Outcome> {
	// Return Home and its Home are the default Set's until Home is read per Set.
	if (!c.isDefault) return NOT_PER_SET;
	const now = await readyToMove(c);
	// Shoulder lift (servo 2) off home by the test's offset, away from its end.
	const sid = 2;
	const start = now.positions[sid - 1];
	const goal = start + awayFromLimit(start, L.homeOffsetSteps);
	await c.client.moveJoint(sid, goal);
	const away = await waitArrival(c, new Map([[sid, goal]]), L.arrivalSteps, L.moveTimeoutMs);
	const t0 = Date.now();
	let attempt = 1;
	// One runId for the loop, so its attempts share one hold on the arm-motion lease.
	const runId = crypto.randomUUID();
	let last = await returnToHome(c.user, { attempt, runId });
	let clawClosed = last.clawClosed ?? null;
	for (;;) {
		const r = shouldRetryHome({ verdict: last.home.verdict, elapsedMs: Date.now() - t0, residualMax: last.home.residualMax ?? null, clawClosed, limitMs: L.homeLoopMs });
		if (!r.retry) break;
		attempt++;
		last = await returnToHome(c.user, { attempt, runId });
		if (last.clawClosed != null) clawClosed = last.clawClosed;
	}
	const elapsedMs = Date.now() - t0;
	const home = last.home.verdict === 'home';
	const measured = { movedOffBy: goal - start, movedOffLanded: away.arrived, attempts: attempt, elapsedMs, verdict: last.home.verdict, residualMax: last.home.residualMax ?? null, residuals: last.residuals, clawClosed };
	return { status: home ? 'pass' : 'fail', message: home ? `Home In ${attempt} Attempt${attempt === 1 ? '' : 's'}, ${(elapsedMs / 1000).toFixed(0)} s` : last.message, measured };
}

async function homeCheck(c: TestCtx): Promise<Outcome> {
	if (!c.isDefault) return NOT_PER_SET;
	const r = await checkHome(c.user, { kind: 'check' });
	const markers = (r.vision?.markers ?? []).map((m) => ({ name: m.name, status: m.status, offMm: m.offMm, offDeg: m.offDeg }));
	const measured = { verdict: r.home.verdict, residualMax: r.home.residualMax ?? null, residuals: r.residuals, markers, warnings: r.warnings };
	if (r.home.verdict === 'home') {
		const off = markers.map((m) => `${m.name} ${m.offMm == null ? '?' : m.offMm.toFixed(1)}`).join(', ');
		return { status: 'pass', message: `Encoders Within ${r.home.residualMax ?? '?'} Steps; Tags ${off} mm`, measured };
	}
	return { status: 'fail', message: r.message, measured };
}

async function depthSanity(c: TestCtx): Promise<Outcome> {
	// Tag calibrations are not kept per Set yet: only the default Set's camera is compared with them.
	if (!c.isDefault) return NOT_PER_SET;
	await connectDB();
	const doc = (await RobotArmTagCalibration.findOne({ status: 'active' }).sort({ capturedAt: -1 }).select('cameraName tags').lean()) as any;
	if (!doc) return skipped('No Active Calibration');
	const fixed = (doc.tags ?? []).filter((t: any) => t.role === 'fixed' && typeof t.depthMm === 'number' && t.depthMm > 0);
	if (!fixed.length) return skipped('Calibration Has No Fixed Tag With Depth');
	const sizes: Record<string, number> = {};
	for (const t of fixed) sizes[String(t.tagId)] = t.sizeMm;
	const det = await c.client.detectAprilTags(doc.cameraName, { tag_sizes_mm: sizes, depth: true, frames: 1, average: 5 });
	if (!det.available) return skipped(det.reason ?? 'No Detection');
	const pairs = fixed.map((t: any) => ({ name: t.name, calibrationMm: t.depthMm, nowMm: det.tags.find((d) => d.id === t.tagId)?.depth_mm ?? null }));
	return verdict(judgeDepth(pairs), { camera: doc.cameraName, pairs });
}

async function cameraPresetReadback(c: TestCtx): Promise<Outcome> {
	// Camera presets are not kept per Set yet.
	if (!c.isDefault) return NOT_PER_SET;
	await connectDB();
	const preset = (await RobotArmCameraPreset.findOne({ archivedAt: null, lastAppliedAt: { $ne: null } }).sort({ lastAppliedAt: -1 }).lean()) as any;
	if (!preset) return skipped('No Preset Has Been Applied');
	const values: Record<string, number> = preset.values instanceof Map ? Object.fromEntries(preset.values) : { ...(preset.values ?? {}) };
	let controls;
	try {
		controls = await c.client.getCameraControls(preset.cameraName);
	} catch (err) {
		if (notInstalled(err)) return skipped('Pi Has No Camera Controls Route');
		throw err;
	}
	if (!controls.available) return skipped(controls.reason ?? 'Camera Controls Unavailable');
	const v = judgePresetReadback(values, controls.controls);
	return { status: v.pass ? 'pass' : 'fail', message: `${preset.name}: ${v.message}`, measured: { preset: preset.name, camera: preset.cameraName, values, differs: v.differs } };
}

async function gripper(c: TestCtx): Promise<Outcome> {
	const now = await readyToMove(c);
	const sid = 6;
	const closed = now.positions[sid - 1];
	const open = closed + L.gripperOpenSteps;
	await c.client.moveJoint(sid, open);
	const a = await waitArrival(c, new Map([[sid, open]]), L.gripperArrivalSteps, L.moveTimeoutMs);
	const openRead = a.list.find((s) => s.id === sid);
	await c.client.moveJoint(sid, closed);
	const b = await waitArrival(c, new Map([[sid, closed]]), L.gripperArrivalSteps, L.moveTimeoutMs);
	const closedRead = b.list.find((s) => s.id === sid);
	const loads = [openRead?.load ?? 0, closedRead?.load ?? 0];
	const loadOk = loads.every((l) => Math.abs(l) < L.gripperLoadMax);
	const measured = { closed, open, landedOpen: openRead?.position ?? null, landedClosed: closedRead?.position ?? null, loads };
	const problems: string[] = [];
	if (!a.arrived) problems.push(`Open Landed ${openRead?.position ?? '?'} For ${open}`);
	if (!b.arrived) problems.push(`Close Landed ${closedRead?.position ?? '?'} For ${closed}`);
	if (!loadOk) problems.push(`Load ${loads.join(' / ')} (Limit ${L.gripperLoadMax})`);
	return problems.length ? { status: 'fail', message: problems.join('; '), measured } : { status: 'pass', message: `Open ${openRead?.position}, Closed ${closedRead?.position}, Load ${loads.join(' / ')}`, measured };
}

async function conveyorPulse(c: TestCtx): Promise<Outcome> {
	await connectDB();
	// The Set's own Setup (Set 1 keeps 'default').
	const settings = (await ArmWaxFillSettings.findById(setKeys(c.set ?? null).settingsId).select('conveyorPulseMs').lean()) as { conveyorPulseMs?: number } | null;
	const ms = settings?.conveyorPulseMs ?? 600;
	let st;
	try {
		st = await c.client.conveyorPulse({ ms, delay_ms: 0 });
	} catch (err) {
		if (notInstalled(err)) return skipped('Pi Has No Conveyor Route');
		throw err;
	}
	const t0 = Date.now();
	let sawOn = st.running;
	let last = st;
	while (Date.now() - t0 < ms + 3000) {
		await sleep(200);
		last = await c.client.conveyorStatus();
		if (last.running) sawOn = true;
		else break;
	}
	const elapsedMs = Date.now() - t0;
	const measured = { pin: last.pin, ms, elapsedMs, sawOn, finalState: last.state, simulated: last.simulated };
	if (last.running) return { status: 'fail', message: `Still Running After ${elapsedMs} ms`, measured };
	if (last.state !== 0) return { status: 'fail', message: `Pin ${last.pin} Stayed High`, measured };
	return { status: 'pass', message: `${ms} ms On Pin ${last.pin}, Low Again After ${elapsedMs} ms${last.simulated ? ' (Simulated)' : ''}`, measured };
}

async function solenoidPulse(c: TestCtx): Promise<Outcome> {
	let gs;
	try {
		gs = await c.client.gpioStatus();
	} catch (err) {
		if (notInstalled(err)) return skipped('Pi Has No GPIO Route');
		throw err;
	}
	const pins = (gs.allowed_pins ?? Object.keys(gs.pins).map(Number)).filter((p) => Number.isInteger(p));
	if (!pins.length) return skipped('No Solenoid Pins');
	const fired: { pin: number; elapsed_ms: number }[] = [];
	for (const pin of pins) {
		const r = await c.client.pulseGpio({ pin, ms: L.solenoidPulseMs });
		fired.push({ pin, elapsed_ms: r.elapsed_ms });
		await sleep(300);
	}
	const after = await c.client.gpioStatus();
	const high = pins.filter((p) => after.pins[String(p)]?.state === 1);
	const slow = fired.filter((f) => f.elapsed_ms < L.solenoidPulseMs || f.elapsed_ms > L.solenoidPulseMs + L.pulseSlackMs);
	const measured = { pins, fired, simulated: gs.simulated };
	const problems: string[] = [];
	if (high.length) problems.push(`Pin ${high.join(', ')} Stayed High`);
	if (slow.length) problems.push(`Pin ${slow.map((f) => `${f.pin} ${f.elapsed_ms} ms`).join(', ')} Off ${L.solenoidPulseMs} ms`);
	return problems.length ? { status: 'fail', message: problems.join('; '), measured } : { status: 'pass', message: `Pins ${pins.join(', ')} Fired ${L.solenoidPulseMs} ms${gs.simulated ? ' (Simulated)' : ''}`, measured };
}

async function thermals(c: TestCtx): Promise<Outcome> {
	let pi: { temp_c: number | null; hot_c: number | null; now: string[] } | null = null;
	try {
		const t = await c.client.getThermal();
		pi = { temp_c: t.temp_c, hot_c: t.thresholds?.hot_c ?? null, now: t.now ?? [] };
	} catch (err) {
		if (!notInstalled(err)) throw err;
	}
	const list = await servos(c);
	return verdict(judgeThermals(pi, list), { pi, servos: list.map((s) => ({ id: s.id, temperature: s.temperature })) });
}

async function voltage(c: TestCtx): Promise<Outcome> {
	const list = await servos(c);
	return verdict(judgeVoltage(list), list.map((s) => ({ id: s.id, voltage: s.voltage })));
}

async function servoGains(c: TestCtx): Promise<Outcome> {
	let cfg: { servos?: { id: number; P_Coefficient?: number }[] };
	try {
		cfg = await c.client.fetch('/servos/config', { timeoutMs: 6000 });
	} catch (err) {
		if (notInstalled(err)) return skipped('Pi Has No Servo Config Route');
		throw err;
	}
	const actual: Record<number, number> = {};
	for (const s of cfg.servos ?? []) if (typeof s.P_Coefficient === 'number') actual[s.id] = s.P_Coefficient;
	const expected: Record<number, number> = {};
	for (const sid of Object.keys(actual).map(Number)) {
		const logged = await lastLoggedValue('servo.p_coefficient', `servo:${sid}`, c.set);
		if (logged && typeof logged.newValue === 'number') expected[sid] = logged.newValue;
	}
	const v = judgeGains(expected, actual);
	if (!v.judged) return { status: 'skipped', message: v.message, measured: { actual } };
	return verdict(v, { actual, expected });
}

async function routesPresent(c: TestCtx): Promise<Outcome> {
	const spec = await c.client.fetch<{ paths?: Record<string, unknown> }>('/openapi.json', { timeoutMs: 6000 });
	const present = Object.keys(spec.paths ?? {});
	let version: string | null = null;
	try {
		version = (await c.client.health()).version ?? null;
	} catch {
		/* the route list is the test */
	}
	const v = judgeRoutes(present);
	return verdict(v, { version, routes: present.length, missing: v.missing });
}

async function probeLine(base: string): Promise<{ ok: boolean; ms: number; detail: string }> {
	const t0 = Date.now();
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), L.lineTimeoutMs);
		const res = await fetch(`${base.replace(/\/$/, '')}/health`, { headers: { 'x-api-key': env.ROBOT_ARM_API_KEY ?? '' }, signal: controller.signal }).finally(() => clearTimeout(timer));
		return { ok: res.ok, ms: Date.now() - t0, detail: `HTTP ${res.status}` };
	} catch (err) {
		return { ok: false, ms: Date.now() - t0, detail: (err as Error)?.name === 'AbortError' ? 'Timed Out' : ((err as Error)?.message ?? 'Failed') };
	}
}

async function linesReachable(c: TestCtx): Promise<Outcome> {
	// The Set's Funnel and tunnel row; with no Set row, ROBOT_ARM_BASE_URL and 'tunnel' as before.
	const target = armTarget(c.set ?? null);
	const funnelUrl = target.funnelUrl;
	await connectDB();
	const row = (await RobotArmEndpoint.findById(target.endpointId).lean()) as { url?: string; registeredAt?: Date } | null;
	const tunnelAge = row?.registeredAt ? Date.now() - new Date(row.registeredAt).getTime() : Infinity;
	const tunnelUrl = row?.url && tunnelAge < 48 * 3600 * 1000 ? row.url : null;
	const [funnel, tunnel] = await Promise.all([funnelUrl ? probeLine(funnelUrl) : null, tunnelUrl ? probeLine(tunnelUrl) : null]);
	let wifi: { ssid: string | null; expected: string | null } | null = null;
	try {
		const t = await c.client.getThermal();
		if (t.network) wifi = { ssid: t.network.ssid, expected: t.network.expected_ssid };
	} catch {
		/* no thermal route: no Wi-Fi reading */
	}
	const problems: string[] = [];
	if (!funnel) problems.push('No Funnel URL Set');
	else if (!funnel.ok) problems.push(`Funnel ${funnel.detail}`);
	if (tunnel && !tunnel.ok) problems.push(`Tunnel ${tunnel.detail}`);
	if (wifi?.expected && wifi.ssid !== wifi.expected) problems.push(`Wi-Fi ${wifi.ssid ?? 'None'} (Expected ${wifi.expected})`);
	const measured = { funnel: funnel ? { url: funnelUrl, ...funnel } : null, tunnel: tunnel ? { url: tunnelUrl, ...tunnel } : null, wifi };
	const okLine = [funnel ? `Funnel ${funnel.ms} ms` : null, tunnel ? `Tunnel ${tunnel.ms} ms` : 'No Tunnel Registered', wifi?.ssid ? `Wi-Fi ${wifi.ssid}` : null].filter(Boolean).join(', ');
	return problems.length ? { status: 'fail', message: problems.join('; '), measured } : { status: 'pass', message: okLine, measured };
}

// ── runner ──────────────────────────────────────────────────────────────────

async function runOne(def: ArmTestDef, c: TestCtx): Promise<Outcome> {
	switch (def.key) {
		case 'test.bus_echo':
			return busEcho(c);
		case 'test.hold_no_jump':
			return withLease(c, def.title, () => holdNoJump(c));
		case 'test.short_move':
			return withLease(c, def.title, () => shortMove(c));
		case 'test.repeatability':
			return withLease(c, def.title, () => repeatability(c));
		case 'test.droop':
			return droop(c);
		case 'test.return_to_home':
			// Return Home holds the lease itself, for each attempt.
			return returnHome(c);
		case 'test.home_check':
			return homeCheck(c);
		case 'test.depth_sanity':
			return depthSanity(c);
		case 'test.camera_preset_readback':
			return cameraPresetReadback(c);
		case 'test.gripper':
			return withLease(c, def.title, () => gripper(c));
		case 'test.conveyor_pulse':
			return conveyorPulse(c);
		case 'test.solenoid_pulse':
			return solenoidPulse(c);
		case 'test.thermals':
			return thermals(c);
		case 'test.voltage':
			return voltage(c);
		case 'test.servo_gains':
			return servoGains(c);
		case 'test.routes_present':
			return routesPresent(c);
		case 'test.lines_reachable':
			return linesReachable(c);
		default:
			return { status: 'error', message: 'Not Implemented' };
	}
}

/** The run's Set: given (the picked one), or left out = the default Set through robotArm. */
async function testCtx(user: User, set: RobotArmSetLike | null | undefined): Promise<TestCtx> {
	if (set === undefined) return { client: armClientFor(undefined), set, isDefault: true, user };
	const def = set ? await getRobotArmSet() : null;
	return { client: armClientFor(set), set, isDefault: !set || !def || def._id === set._id, user };
}

/**
 * Run one catalog test, log it, and answer with the result. Throws only for an unknown key.
 * `set`: the Robot Arm Set whose arm is tested (the picked one); left out = the default Set.
 */
export async function runArmTest(user: User, key: string, set?: RobotArmSetLike | null): Promise<ArmTestResult> {
	const def = armTest(key);
	if (!def) throw new Error(`Unknown test ${key}`);
	const t0 = Date.now();
	let out: Outcome;
	try {
		out = await runOne(def, await testCtx(user, set));
	} catch (err) {
		out = { status: 'error', message: (err as Error)?.message ?? String(err) };
	}
	const durationMs = Date.now() - t0;
	const at = new Date();
	const measured = out.measured === undefined ? null : JSON.parse(JSON.stringify(out.measured));
	try {
		await connectDB();
		await RobotArmTestRun.create({ ...(set ? setIdStamp(set) : await setStamp()), at, key: def.key, title: def.title, hardware: def.hardware, status: out.status, message: out.message.slice(0, 1000), expected: def.expected, measured, durationMs, ranBy: { _id: user._id, username: user.username } });
	} catch (err) {
		console.warn('[arm-tests] run not logged:', err instanceof Error ? err.message : err);
	}
	await logArmChange(user, { page: 'maintenance.tests', hardware: def.hardware, key: def.key, newValue: statusTitle(out.status), source: 'test', note: out.message.slice(0, 300), details: measured, at }, { set });
	return { key: def.key, title: def.title, status: out.status, message: out.message, expected: def.expected, measured, durationMs, at: at.toISOString() };
}

/** Newest first; one Robot Arm Set's runs when `set` is given (robot-arm-set-logs). */
export async function listArmTestRuns(o: { limit?: number; set?: RobotArmSetLike | null } = {}): Promise<ArmTestRunRow[]> {
	await connectDB();
	const rows = await RobotArmTestRun.find(setLogFilter(o.set))
		.sort({ at: -1 })
		.limit(Math.min(Math.max(o.limit ?? 200, 1), 1000))
		.select('at key title hardware status message expected measured durationMs ranBy')
		.lean();
	return JSON.parse(JSON.stringify(rows));
}

/** The newest run per test, keyed by test key; of one Robot Arm Set when `set` is given. */
export async function latestArmTestRuns(set?: RobotArmSetLike | null): Promise<Record<string, ArmTestRunRow>> {
	await connectDB();
	const match = setLogFilter(set);
	const rows = (await RobotArmTestRun.aggregate([
		...(Object.keys(match).length ? [{ $match: match }] : []),
		{ $sort: { at: -1 } },
		{ $group: { _id: '$key', doc: { $first: '$$ROOT' } } }
	])) as { _id: string; doc: unknown }[];
	const out: Record<string, ArmTestRunRow> = {};
	for (const r of rows) out[r._id] = JSON.parse(JSON.stringify(r.doc));
	return out;
}

// ── automated unit test runs (2026-11-06; written by scripts/report-arm-unit-tests.ts) ──

export interface ArmUnitRunRow {
	_id: string;
	at: string;
	total: number;
	passed: number;
	failed: number;
	skipped: number;
	durationMs: number | null;
	files: { file: string; total: number; passed: number; failures: string[] }[];
	branch: string | null;
	commit: string | null;
	ranBy: string | null;
}

/** Newest first. */
export async function listArmUnitRuns(o: { limit?: number } = {}): Promise<ArmUnitRunRow[]> {
	await connectDB();
	const rows = await RobotArmUnitRun.find({})
		.sort({ at: -1 })
		.limit(Math.min(Math.max(o.limit ?? 50, 1), 500))
		.lean();
	return JSON.parse(JSON.stringify(rows));
}

/** A unit run as a Test Log row beside the physical tests. */
export function unitRunLogRow(u: ArmUnitRunRow): ArmTestRunRow {
	return {
		_id: u._id,
		at: u.at,
		key: 'unit',
		title: 'Unit Tests',
		hardware: 'code',
		status: u.failed > 0 ? 'fail' : 'pass',
		message: `${u.passed}/${u.total} Passed`,
		expected: '',
		measured: null,
		durationMs: u.durationMs,
		ranBy: u.ranBy ? { username: u.ranBy } : null
	};
}
