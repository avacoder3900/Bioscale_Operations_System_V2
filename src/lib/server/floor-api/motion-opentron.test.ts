/**
 * Floor Write API wave 2 (2026-12-11): the motion.* and opentron.* permissions, through the
 * real handler: strict validation, one record by id, idempotency, kept history, queueable flags.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FakeModel } from './__tests__/fake-model';
import { createFloorApiHandler, type FloorApiDeps, type FloorDeviceRow } from './handle';
import { generateFloorDeviceKey, signFloorApiRequest, type FloorDeviceKeyFile } from './signing';

const M = vi.hoisted(() => ({}) as Record<string, any>);
vi.mock('../db/models', async () => {
	const { FakeModel } = await import('./__tests__/fake-model');
	const names: Record<string, string> = {
		AuditLog: 'audit_log',
		RobotArmMoveSet: 'robot_arm_move_sets',
		RobotArmPose: 'robot_arm_poses',
		RobotArmSequence: 'robot_arm_sequences',
		RobotArmTagCalibration: 'robot_arm_tag_calibrations',
		RobotArmPoseCalibration: 'robot_arm_pose_calibrations',
		RobotArmVerifiedRun: 'robot_arm_verified_runs',
		OpentronsRobot: 'opentrons_robots',
		OpentronsScannerSweepRun: 'opentrons_scanner_sweep_runs',
		Ot2BridgeCommand: 'ot2_bridge_commands',
		ScannerTrigger: 'scanner_triggers',
		FloorLiveness: 'floor_liveness'
	};
	for (const [k, n] of Object.entries(names)) M[k] = new FakeModel(n);
	return { ...M, ReagentBatchRecord: {}, WaxFillingRun: {} };
});
vi.mock('../db/models/audit-log', () => ({ get AuditLog() {
	return M.AuditLog;
} }));

const { getPermission } = await import('./registry');

const NOW = Date.parse('2026-12-11T15:00:00Z');
const SID = 'a'.repeat(64);
const BASE = 'https://bims.example';
const MINE = ['motion.lastPlayed', 'motion.homeCheck', 'motion.poseCheck', 'motion.verifiedRun', 'motion.verifiedRunEnd', 'motion.floorHeartbeat', 'opentron.maintenanceRecord', 'opentron.studioTipPickup', 'opentron.scannerTrigger', 'opentron.deckScan', 'opentron.sweepRun'];

let History: FakeModel;
let Requests: FakeModel;
let key: FloorDeviceKeyFile;
let handle: ReturnType<typeof createFloorApiHandler>;
let seq = 0;

function reset() {
	for (const m of Object.values(M)) (m as FakeModel).docs.clear();
	History = new FakeModel('floor_api_history');
	Requests = new FakeModel('floor_api_requests');
	key = generateFloorDeviceKey('imac');
	const device: FloorDeviceRow = { _id: 'imac', name: 'Lab iMac', publicKey: key.publicKey, keyId: key.keyId, permissions: ['*'], disabledAt: null };
	const nonces = new Set<string>();
	const all = Object.values(M) as FakeModel[];
	const deps: FloorApiDeps = {
		getDevice: async (id) => (id === 'imac' ? device : null),
		takeNonce: async (k) => (nonces.has(k) ? false : (nonces.add(k), true)),
		counter: async () => 1,
		validateSession: async (id) => (id === SID ? { session: { _id: SID }, user: { _id: 'u1', username: 'alice' } } : { session: null, user: null }),
		findUser: async (id) => (id === 'u1' ? { _id: 'u1', username: 'alice' } : null),
		findRequest: async (id) => (Requests.docs.get(id) as never) ?? null,
		transaction: async (fn) => {
			const snaps = [...all, History, Requests].map((m) => [m, m.snapshot()] as const);
			try {
				return await fn('session-1');
			} catch (e) {
				for (const [m, s] of snaps) m.restore(s);
				throw e;
			}
		},
		models: { AuditLog: M.AuditLog, History, Request: Requests },
		getPermission: (n) => getPermission(n),
		now: () => NOW,
		log: vi.fn()
	};
	handle = createFloorApiHandler(deps);
}

async function send(permission: string, data: unknown, o: { target?: string; requestId?: string } = {}) {
	const body = JSON.stringify({
		requestId: o.requestId ?? `req-${++seq}-0123456789`,
		actor: { sessionId: SID, userId: 'u1', username: 'alice', at: new Date(NOW).toISOString() },
		...(o.target ? { target: { id: o.target } } : {}),
		data
	});
	const url = `${BASE}/api/agent/floor/api/${permission}`;
	const headers = signFloorApiRequest(key, { method: 'POST', url, body }, { nowMs: NOW, nonce: `nonce-${++seq}-abcdefghijkl` });
	return handle(new Request(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body }), permission);
}

const at = new Date(NOW).toISOString();

beforeEach(() => {
	seq = 0;
	reset();
});

describe('the registry', () => {
	it('has every motion and opentron permission, queueable only where it records what happened', () => {
		const q = Object.fromEntries(MINE.map((n) => [n, getPermission(n)?.queueable]));
		expect(q).toEqual({
			'motion.lastPlayed': true,
			'motion.homeCheck': true,
			'motion.poseCheck': true,
			'motion.verifiedRun': false,
			'motion.verifiedRunEnd': true,
			'motion.floorHeartbeat': false,
			'opentron.maintenanceRecord': true,
			'opentron.studioTipPickup': true,
			'opentron.scannerTrigger': false,
			'opentron.deckScan': false,
			'opentron.sweepRun': false
		});
	});
});

describe('motion.floorHeartbeat', () => {
	it("one floor_liveness row per 30 s slot, at the cloud's time, with no history", async () => {
		const r = await send('motion.floorHeartbeat', { at: '2020-01-01T00:00:00Z' });
		expect(r.status).toBe(200);
		expect(r.body).toEqual({ ok: true, result: { at, inserted: true } });
		const rows = M.FloorLiveness.rows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ _id: `imac:${Math.floor(NOW / 30_000)}`, deviceId: 'imac' });
		expect(new Date(rows[0].at).getTime()).toBe(NOW);
		expect(new Date(rows[0].expiresAt).getTime()).toBe(NOW + 60 * 60_000);
		const again = await send('motion.floorHeartbeat', { at });
		expect(again.body).toEqual({ ok: true, result: { at, inserted: false } });
		expect(M.FloorLiveness.rows()).toHaveLength(1);
		expect(History.rows()).toHaveLength(0);
	});

	it('refuses extra fields, a bad time and a target', async () => {
		expect((await send('motion.floorHeartbeat', { at, deviceId: 'other' })).status).toBe(400);
		expect((await send('motion.floorHeartbeat', { at: 'yesterday' })).status).toBe(400);
		expect((await send('motion.floorHeartbeat', { at }, { target: 'imac' })).status).toBe(400);
		expect(M.FloorLiveness.rows()).toHaveLength(0);
	});
});

describe('motion.lastPlayed', () => {
	it('stamps lastPlay as the signed user, keeps the prior value, and claims the settle once', async () => {
		M.RobotArmPose.docs.set('p1', { _id: 'p1', name: 'Home', lastPlay: { runId: 'old', settledAt: at } });
		const played = { at, runId: 'run-1', durationS: 2.5, end: { poseId: 'p1', target: [1, 2, 3, 4, 5, 6] } };
		expect((await send('motion.lastPlayed', { kind: 'pose', played }, { target: 'p1' })).status).toBe(200);
		const lp = M.RobotArmPose.docs.get('p1').lastPlay;
		expect(lp).toMatchObject({ runId: 'run-1', durationS: 2.5, settledAt: null, by: { _id: 'u1', username: 'alice' } });
		expect(History.rows()[0]).toMatchObject({ collection: 'robot_arm_poses', docId: 'p1', before: { lastPlay: { runId: 'old' } }, permission: 'motion.lastPlayed' });
		const first = await send('motion.lastPlayed', { kind: 'pose', settled: { runId: 'run-1', at } }, { target: 'p1' });
		const second = await send('motion.lastPlayed', { kind: 'pose', settled: { runId: 'run-1', at } }, { target: 'p1' });
		expect(first.body).toEqual({ ok: true, result: { id: 'p1', claimed: true } });
		expect(second.body).toEqual({ ok: true, result: { id: 'p1', claimed: false } });
		const other = await send('motion.lastPlayed', { kind: 'pose', settled: { runId: 'run-9', at } }, { target: 'p1' });
		expect(other.body).toEqual({ ok: true, result: { id: 'p1', claimed: false } });
	});

	it('refuses both or neither, an unknown key at any depth, and a missing target', async () => {
		const played = { at, runId: 'r', durationS: 1, end: { poseId: '', target: [] } };
		expect((await send('motion.lastPlayed', { kind: 'pose', played, settled: { runId: 'r', at } }, { target: 'p1' })).status).toBe(400);
		expect((await send('motion.lastPlayed', { kind: 'pose' }, { target: 'p1' })).status).toBe(400);
		expect((await send('motion.lastPlayed', { kind: 'pose', played: { ...played, by: 'mallory' } }, { target: 'p1' })).status).toBe(400);
		expect((await send('motion.lastPlayed', { kind: 'pose', played: { ...played, end: { poseId: '', target: [], x: 1 } } }, { target: 'p1' })).status).toBe(400);
		expect((await send('motion.lastPlayed', { kind: 'pose', played })).status).toBe(400);
		expect((await send('motion.lastPlayed', { kind: 'pose', played }, { target: 'missing' })).status).toBe(404);
	});
});

describe('motion.homeCheck and motion.poseCheck', () => {
	it('sets the Return Home stop flag or the last check on one calibration', async () => {
		M.RobotArmTagCalibration.docs.set('c1', { _id: 'c1', homeStopRunId: null });
		expect((await send('motion.homeCheck', { stopRunId: 'loop-7' }, { target: 'c1' })).status).toBe(200);
		expect(M.RobotArmTagCalibration.docs.get('c1').homeStopRunId).toBe('loop-7');
		const lastCheck = { at, kind: 'return', verdict: 'home', visionVerdict: null, residualMax: 3, cameraShiftMm: null, markers: [{ tagId: 4, name: 'Base', status: 'ok', offMm: 0.4 }], strained: [{ sid: 2, load: 300, temperatureC: null, reason: 'high_load' }] };
		expect((await send('motion.homeCheck', { lastCheck }, { target: 'c1' })).status).toBe(200);
		expect(M.RobotArmTagCalibration.docs.get('c1').lastCheck).toMatchObject({ verdict: 'home', by: { username: 'alice' } });
		expect((await send('motion.homeCheck', { lastCheck: { ...lastCheck, markers: [{ tagId: 4, role: 'x' }] } }, { target: 'c1' })).status).toBe(400);
		M.RobotArmPoseCalibration.docs.set('pc1', { _id: 'pc1' });
		const pc = { at, kind: 'run', verdict: 'ok', visionVerdict: 'ok', residualMax: 2, residuals: { '1': 2, '2': -1 }, cameraShiftMm: null, markers: [], runId: 'vr1' };
		expect((await send('motion.poseCheck', { lastCheck: pc }, { target: 'pc1' })).status).toBe(200);
		expect(M.RobotArmPoseCalibration.docs.get('pc1').lastCheck).toMatchObject({ runId: 'vr1', residuals: { '1': 2 } });
	});
});

describe('motion.verifiedRun and motion.verifiedRunEnd', () => {
	const create = {
		kind: 'move_set',
		sourceId: 'ms1',
		name: 'Grab',
		cameraName: 'top',
		startedAt: at,
		rateHz: 30,
		steps: [{ index: 0, poseId: 'p1', name: 'A', positions: [1, 2, 3, 4, 5, 6], holdS: 0, durationS: 1, easing: 'ease', verify: true, calibrationId: 'pc1', tolerances: { positionMm: 3, angleDeg: 5, steps: 20 } }],
		chunks: [{ from: 0, to: 0, verifyStep: 0 }]
	};

	it('makes the run once per request id, then moves its cursor; an ended run takes nothing more', async () => {
		const a = await send('motion.verifiedRun', { create }, { target: 'vr1', requestId: 'req-create-0123456789' });
		const b = await send('motion.verifiedRun', { create }, { target: 'vr1', requestId: 'req-create-0123456789' });
		expect(a.body).toEqual({ ok: true, result: { id: 'vr1', inserted: true } });
		expect(b.body).toMatchObject({ ok: true, replayed: true });
		expect(M.RobotArmVerifiedRun.docs.get('vr1')).toMatchObject({ status: 'running', startedBy: { _id: 'u1', username: 'alice' }, cursor: { chunk: 0, phase: 'play' } });
		const play = { chunk: 0, runId: 'pi-1', startedAt: at, durationS: 2, leadInS: 0.5, frames: 60, warnings: [] };
		expect((await send('motion.verifiedRun', { playStarted: play }, { target: 'vr1' })).status).toBe(200);
		expect((await send('motion.verifiedRun', { playEnded: { runId: 'pi-1', at } }, { target: 'vr1' })).status).toBe(200);
		expect((await send('motion.verifiedRun', { phase: 'verify' }, { target: 'vr1' })).status).toBe(200);
		const run = M.RobotArmVerifiedRun.docs.get('vr1');
		expect(run.cursor.phase).toBe('verify');
		expect(run.plays[0]).toMatchObject({ runId: 'pi-1' });
		expect(new Date(run.plays[0].endedAt).toISOString()).toBe(at);
		const result = { step: 0, at, verdict: 'ok', passed: true, residualMax: 2, visionVerdict: 'ok', cameraShiftMm: null, markers: [{ tagId: 1, role: 'arm' }], tolerances: null, snapshotDataUrl: 'data:image/jpeg;base64,AAAA', message: 'Ok', warnings: [], elapsedMs: 900 };
		expect((await send('motion.verifiedRunEnd', { status: 'passed', at, result }, { target: 'vr1' })).status).toBe(200);
		expect(M.RobotArmVerifiedRun.docs.get('vr1')).toMatchObject({ status: 'passed', cursor: { phase: 'done' }, results: [{ verdict: 'ok' }] });
		expect((await send('motion.verifiedRun', { phase: 'play' }, { target: 'vr1' })).body).toEqual({ ok: true, result: { id: 'vr1', changed: false, status: 'passed' } });
		expect((await send('motion.verifiedRunEnd', { status: 'stopped', at }, { target: 'vr1' })).body).toEqual({ ok: true, result: { id: 'vr1', changed: false, status: 'passed' } });
	});

	it('refuses create with anything else, two cursor changes, and an oversized snapshot', async () => {
		expect((await send('motion.verifiedRun', { create, phase: 'verify' }, { target: 'vr2' })).status).toBe(400);
		expect((await send('motion.verifiedRun', { phase: 'verify', cursor: { chunk: 1, phase: 'play' } }, { target: 'vr2' })).status).toBe(400);
		expect((await send('motion.verifiedRun', {}, { target: 'vr2' })).status).toBe(400);
		const big = { step: 0, at, verdict: 'ok', passed: true, residualMax: null, visionVerdict: null, cameraShiftMm: null, markers: [], tolerances: null, snapshotDataUrl: `data:image/jpeg;base64,${'A'.repeat(40_001)}`, message: '', warnings: [], elapsedMs: null };
		expect((await send('motion.verifiedRunEnd', { status: 'failed', at, result: big }, { target: 'vr2' })).status).toBe(400);
	});
});

describe('opentron permissions', () => {
	it('maintenanceRecord appends one AuditLog row per request id', async () => {
		const data = { event: 'maintenance_run_open', runId: 'mr1', pipetteName: 'p20', mount: 'left', line: 'queue', at };
		await send('opentron.maintenanceRecord', data, { target: 'b07', requestId: 'req-mx-0123456789' });
		await send('opentron.maintenanceRecord', data, { target: 'b07', requestId: 'req-mx-0123456789' });
		const rows = M.AuditLog.rows().filter((r: any) => r.action === 'maintenance_run_open');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ _id: 'floor-api:req-mx-0123456789', tableName: 'opentrons_robots', recordId: 'b07', changedBy: 'alice', newData: { runId: 'mr1', line: 'queue' } });
		expect((await send('opentron.maintenanceRecord', { ...data, event: 'studio_tip_pickup' }, { target: 'b07' })).status).toBe(400);
	});

	it('studioTipPickup moves the cursor past the well and keeps a hand-set tip hand-set', async () => {
		M.OpentronsRobot.docs.set('b07', { _id: 'b07', studioTip: { wax: { index: 3, manual: true } } });
		const r = await send('opentron.studioTipPickup', { profile: 'wax', well: 'H1', at }, { target: 'b07' });
		expect(r.body).toEqual({ ok: true, result: { nextTipWell: 'A2' } });
		expect(M.OpentronsRobot.docs.get('b07').studioTip.wax).toMatchObject({ index: 8, lastWell: 'H1', manual: true });
		expect((await send('opentron.studioTipPickup', { profile: 'wax', well: 'Z9', at }, { target: 'b07' })).status).toBe(400);
	});

	it('scannerTrigger queues one scan as the signed user; no target allowed', async () => {
		const r = await send('opentron.scannerTrigger', { deviceId: 'ot2-b07-scanner', source: 'test' });
		expect(r.status).toBe(200);
		const t = M.ScannerTrigger.rows()[0];
		expect(t).toMatchObject({ deviceId: 'ot2-b07-scanner', requestedBy: 'u1', requestedByUsername: 'alice', consumedAt: null });
		expect(r.body).toEqual({ ok: true, result: { triggerId: t._id } });
		expect((await send('opentron.scannerTrigger', { deviceId: 'ot2-b07-scanner', source: 'test' }, { target: 'x' })).status).toBe(400);
		expect((await send('opentron.scannerTrigger', { deviceId: 'ot2-b07-scanner', source: 'rm -rf' })).status).toBe(400);
	});

	it('deckScan queues one job, and expires it only while nobody has finished it', async () => {
		const payload = { position: { x: 1, y: 2, z: 3 }, pipetteMount: 'left', pipetteName: null, scanTimeoutS: 3 };
		expect((await send('opentron.deckScan', { enqueue: { robotId: 'b07', deviceId: 'ot2-b07-bridge', payload } }, { target: 'cmd1' })).status).toBe(200);
		expect(M.Ot2BridgeCommand.docs.get('cmd1')).toMatchObject({ kind: 'deck_scan', robotId: 'b07', requestedBy: 'alice' });
		M.Ot2BridgeCommand.docs.get('cmd1').status = 'pending';
		expect((await send('opentron.deckScan', { expire: { reason: 'gave up' } }, { target: 'cmd1' })).body).toEqual({ ok: true, result: { id: 'cmd1', changed: true } });
		expect((await send('opentron.deckScan', { expire: { reason: 'gave up' } }, { target: 'cmd1' })).body).toEqual({ ok: true, result: { id: 'cmd1', changed: false, status: 'expired' } });
		expect((await send('opentron.deckScan', { enqueue: { robotId: 'b07', deviceId: 'ot2-b07-bridge', payload: { ...payload, kind: 'http' } } }, { target: 'cmd2' })).status).toBe(400);
	});

	it('sweepRun: record, its job for the same robot only, log lines, and an errored close', async () => {
		const create = { robotId: 'b07', robotName: 'Robot 3 B07', positionSetId: 'ps1', positionSetTitle: 'Arm Scan', deviceId: 'ot2-b07-scanner', source: 'test', contextRef: null, slotsTotal: 2, log: { level: 'info', message: 'Sweep queued' } };
		expect((await send('opentron.sweepRun', { create }, { target: 'sw1' })).status).toBe(200);
		expect(M.OpentronsScannerSweepRun.docs.get('sw1')).toMatchObject({ status: 'running', requestedByUsername: 'alice', log: [{ message: 'Sweep queued' }] });
		const payload = { sweepRunId: 'sw1', positions: [{ slotIndex: 0, x: 1, y: 2, z: 3 }], pipetteMount: 'left', pipetteName: null, scanTimeoutS: 3, retryOnce: true, liftBeforeMove: true };
		expect((await send('opentron.sweepRun', { command: { robotId: 'b14', deviceId: 'ot2-b14-bridge', payload } }, { target: 'cmdA' })).status).toBe(409);
		expect((await send('opentron.sweepRun', { command: { robotId: 'b07', deviceId: 'ot2-b07-bridge', payload } }, { target: 'cmdA' })).status).toBe(200);
		expect(M.Ot2BridgeCommand.docs.get('cmdA')).toMatchObject({ kind: 'sweep', payload: { sweepRunId: 'sw1' } });
		expect((await send('opentron.sweepRun', { log: { level: 'info', message: 'Queued For The Daemon' } }, { target: 'sw1' })).status).toBe(200);
		expect((await send('opentron.sweepRun', { errored: { reason: 'stale' } }, { target: 'sw1' })).status).toBe(200);
		expect(M.OpentronsScannerSweepRun.docs.get('sw1')).toMatchObject({ status: 'errored', abortReason: 'stale' });
		expect((await send('opentron.sweepRun', { create, log: { level: 'info', message: 'x' } }, { target: 'sw2' })).status).toBe(400);
	});
});
