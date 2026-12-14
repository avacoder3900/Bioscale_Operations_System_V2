/**
 * Floor Write API wave 3 (2026-12-11), area 1: the opentron.* permissions for Opentron
 * maintenance and labware, through the real handler: strict validation, one record by id,
 * idempotency, kept history, audit rows, queueable flags.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFloorApiHandler, type FloorApiDeps, type FloorDeviceRow } from './handle';
import { generateFloorDeviceKey, signFloorApiRequest, type FloorDeviceKeyFile } from './signing';
import type { FakeModel } from './__tests__/fake-model';

const M = vi.hoisted(() => ({}) as Record<string, any>);
vi.mock('../db/models', async () => {
	const { FakeModel } = await import('./__tests__/fake-model');
	/** FakeModel plus $pull of matching array elements (the robot's protocols[] replace). */
	class PullModel extends FakeModel {
		override async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
			const { $pull, ...rest } = update;
			if ($pull) {
				const d = this.docs.get(String(filter._id));
				if (d)
					for (const [k, cond] of Object.entries($pull as Record<string, Record<string, unknown>>))
						d[k] = (d[k] ?? []).filter((el: Record<string, unknown>) => !Object.entries(cond).every(([ck, cv]) => el[ck] === cv));
			}
			return Object.keys(rest).length ? super.findOneAndUpdate(filter, rest) : super.findOneAndUpdate(filter, { $set: {} });
		}
	}
	const names: Record<string, string> = {
		AuditLog: 'audit_log',
		LabwareDefinition: 'labware_definitions',
		OpentronsRobot: 'opentrons_robots',
		OpentronProtocol: 'opentrons_protocols',
		OpentronsRunRecord: 'opentrons_run_records',
		Ot2BridgeCommand: 'ot2_bridge_commands',
		Ot2DirectCall: 'ot2_direct_calls',
		// The other groups' models the registry loads (motion.ts, opentron.ts).
		RobotArmMoveSet: 'robot_arm_move_sets',
		RobotArmPose: 'robot_arm_poses',
		RobotArmSequence: 'robot_arm_sequences',
		RobotArmTagCalibration: 'robot_arm_tag_calibrations',
		RobotArmPoseCalibration: 'robot_arm_pose_calibrations',
		RobotArmVerifiedRun: 'robot_arm_verified_runs',
		OpentronsScannerSweepRun: 'opentrons_scanner_sweep_runs',
		ScannerTrigger: 'scanner_triggers',
		FloorLiveness: 'floor_liveness'
	};
	for (const [k, n] of Object.entries(names)) M[k] = new PullModel(n);
	return { ...M, ReagentBatchRecord: {}, WaxFillingRun: {} };
});
vi.mock('../db/models/audit-log', () => ({
	get AuditLog() {
		return M.AuditLog;
	}
}));

const { getPermission } = await import('./registry');
const { FakeModel: Fake } = await import('./__tests__/fake-model');

const NOW = Date.parse('2026-12-11T15:00:00Z');
const SID = 'a'.repeat(64);
const BASE = 'https://bims.example';
const MINE = [
	'opentron.saveLabware',
	'opentron.registerRobot',
	'opentron.updateRobot',
	'opentron.robotProtocol',
	'opentron.createProtocol',
	'opentron.updateProtocol',
	'opentron.recordDeployment',
	'opentron.restartServer',
	'opentron.runRecordStatus',
	'opentron.appendDirectCalls'
];

let History: FakeModel;
let Requests: FakeModel;
let key: FloorDeviceKeyFile;
let handle: ReturnType<typeof createFloorApiHandler>;
let seq = 0;

function reset() {
	for (const m of Object.values(M)) (m as FakeModel).docs.clear();
	History = new Fake('floor_api_history');
	Requests = new Fake('floor_api_requests');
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

const audits = (action: string) => M.AuditLog.rows().filter((r: any) => r.action === action);
const at = new Date(NOW).toISOString();

beforeEach(() => {
	seq = 0;
	reset();
});

describe('the registry', () => {
	it('has every wave 3 opentron permission, filed under opentron, queueable only for records of what happened', () => {
		const q = Object.fromEntries(MINE.map((n) => [n, getPermission(n)?.queueable]));
		expect(q).toEqual({
			'opentron.saveLabware': false,
			'opentron.registerRobot': false,
			'opentron.updateRobot': false,
			'opentron.robotProtocol': false,
			'opentron.createProtocol': false,
			'opentron.updateProtocol': false,
			'opentron.recordDeployment': false,
			'opentron.restartServer': false,
			'opentron.runRecordStatus': true,
			'opentron.appendDirectCalls': true
		});
		for (const n of MINE) expect(getPermission(n)?.group).toBe('opentron');
		// The wave 2 opentron permissions are still there beside them.
		expect(getPermission('opentron.maintenanceRecord')).toBeTruthy();
	});
});

describe('opentron.saveLabware', () => {
	const definition = { namespace: 'custom_beta', version: 1, parameters: { loadName: 'rack_a' }, metadata: { displayName: 'Rack A' } };
	const data = { namespace: 'custom_beta', loadName: 'rack_a', version: 1, displayName: 'Rack A', category: 'Other', fileName: 'rack_a.json', definition };

	it('inserts a new definition by id, then updates it with history; audited', async () => {
		expect((await send('opentron.saveLabware', data, { target: 'lw1' })).status).toBe(200);
		expect(M.LabwareDefinition.docs.get('lw1')).toMatchObject({ namespace: 'custom_beta', loadName: 'rack_a', uploadedBy: 'alice' });
		const again = await send('opentron.saveLabware', { ...data, displayName: 'Rack A2', definition: { ...definition, metadata: { displayName: 'Rack A2' } } }, { target: 'lw1' });
		expect(again.body).toEqual({ ok: true, result: { id: 'lw1', changed: true } });
		expect(M.LabwareDefinition.docs.get('lw1').displayName).toBe('Rack A2');
		expect(History.rows()[0]).toMatchObject({ collection: 'labware_definitions', docId: 'lw1', before: { displayName: 'Rack A' } });
		expect(audits('upload')).toHaveLength(2);
	});

	it('refuses a definition that does not match its identity, another identity on the id, and extra keys', async () => {
		expect((await send('opentron.saveLabware', { ...data, loadName: 'rack_b' }, { target: 'lw1' })).status).toBe(400);
		M.LabwareDefinition.docs.set('lw2', { _id: 'lw2', namespace: 'custom_beta', loadName: 'other', version: 1 });
		expect((await send('opentron.saveLabware', data, { target: 'lw2' })).status).toBe(409);
		expect((await send('opentron.saveLabware', { ...data, uploadedBy: 'mallory' }, { target: 'lw1' })).status).toBe(400);
		expect((await send('opentron.saveLabware', data)).status).toBe(400);
	});
});

describe('robots', () => {
	it('registerRobot inserts once per id, as the signed user', async () => {
		const data = { id: 'r1', name: 'Robot 9 Z09', ip: '10.0.0.9', port: 31950, robotSide: null, legacyRobotId: null };
		expect((await send('opentron.registerRobot', data)).status).toBe(200);
		expect((await send('opentron.registerRobot', data)).body).toEqual({ ok: true, result: { id: 'r1', inserted: false } });
		expect(M.OpentronsRobot.docs.get('r1')).toMatchObject({ isActive: true, source: 'alice' });
		expect((await send('opentron.registerRobot', { ...data, isActive: false })).status).toBe(400);
	});

	it('updateRobot sets fields, stamps and audits a line change only when it changes', async () => {
		M.OpentronsRobot.docs.set('b07', { _id: 'b07', name: 'B07', connection: { mode: 'queue', directUrl: '', tailnetHostname: '' } });
		const connection = { mode: 'tailnet', directUrl: 'https://ot2-b07.tailf65a70.ts.net', tailnetHostname: 'ot2-b07' };
		expect((await send('opentron.updateRobot', { set: { name: 'Robot 3 B07' }, connection }, { target: 'b07' })).status).toBe(200);
		expect(M.OpentronsRobot.docs.get('b07')).toMatchObject({ name: 'Robot 3 B07', connection: { ...connection, updatedBy: 'alice' } });
		expect(audits('connection_update')[0]).toMatchObject({ recordId: 'b07', oldData: { mode: 'queue' }, newData: { mode: 'tailnet', changedFields: ['mode', 'directUrl', 'tailnetHostname'] } });
		expect((await send('opentron.updateRobot', { set: { isActive: false }, connection }, { target: 'b07' })).status).toBe(200);
		expect(audits('connection_update')).toHaveLength(1);
		expect(M.OpentronsRobot.docs.get('b07').isActive).toBe(false);
	});

	it('updateRobot refuses an empty change, an unknown field and a missing robot', async () => {
		M.OpentronsRobot.docs.set('b07', { _id: 'b07' });
		expect((await send('opentron.updateRobot', {}, { target: 'b07' })).status).toBe(400);
		expect((await send('opentron.updateRobot', { set: { studioTip: {} } }, { target: 'b07' })).status).toBe(400);
		expect((await send('opentron.updateRobot', { set: { name: 'x' } }, { target: 'nope' })).status).toBe(404);
	});

	it("robotProtocol replaces the robot's entry for the same protocol id, or the same process", async () => {
		M.OpentronsRobot.docs.set('b07', {
			_id: 'b07',
			protocols: [
				{ _id: 'e0', opentronsProtocolId: 'p-old', protocolType: 'wax-filling' },
				{ _id: 'e1', opentronsProtocolId: 'p-1', protocolType: 'reagent-filling' }
			]
		});
		const entry = { opentronsProtocolId: 'p-1', protocolName: 'reagent.py', protocolType: 'reagent-filling', parametersSchema: [], analysisStatus: 'completed', labwareDefinitions: null, pipettesRequired: null };
		expect((await send('opentron.robotProtocol', { replace: 'sameProtocolId', entryId: 'e2', entry, audit: { line: 'queue' } }, { target: 'b07' })).status).toBe(200);
		expect(M.OpentronsRobot.docs.get('b07').protocols.map((p: any) => p._id)).toEqual(['e0', 'e2']);
		expect(M.OpentronsRobot.docs.get('b07').protocols[1]).toMatchObject({ uploadedBy: 'alice', protocolName: 'reagent.py' });
		expect(audits('upload')).toHaveLength(1);
		const resync = { ...entry, opentronsProtocolId: 'p-2', protocolType: 'wax-filling', uploadedBy: 'run-start auto-resync (alice)' };
		expect((await send('opentron.robotProtocol', { replace: 'sameType', entryId: 'e3', entry: resync }, { target: 'b07' })).status).toBe(200);
		expect(M.OpentronsRobot.docs.get('b07').protocols.map((p: any) => p._id)).toEqual(['e2', 'e3']);
		expect(audits('upload')).toHaveLength(1);
		expect((await send('opentron.robotProtocol', { replace: 'all', entryId: 'e4', entry }, { target: 'b07' })).status).toBe(400);
	});
});

describe('stored protocols', () => {
	const proto = { id: 'pr1', protocolName: 'Wax', description: '', processType: 'wax-filling', fileName: 'wax.py', fileHash: 'f'.repeat(64), fileContent: 'print(1)', tags: [] };

	it('createProtocol inserts once; updateProtocol edits and soft deletes with history', async () => {
		expect((await send('opentron.createProtocol', proto)).status).toBe(200);
		expect((await send('opentron.createProtocol', proto)).body).toEqual({ ok: true, result: { id: 'pr1', inserted: false } });
		expect(M.OpentronProtocol.docs.get('pr1')).toMatchObject({ uploadedBy: 'alice' });
		expect((await send('opentron.updateProtocol', { description: 'GEN7' }, { target: 'pr1' })).status).toBe(200);
		expect((await send('opentron.updateProtocol', { isActive: false }, { target: 'pr1' })).status).toBe(200);
		expect(M.OpentronProtocol.docs.get('pr1')).toMatchObject({ description: 'GEN7', isActive: false, lastModifiedBy: 'alice' });
		expect(History.rows().length).toBeGreaterThanOrEqual(2);
		expect((await send('opentron.updateProtocol', { isActive: true }, { target: 'pr1' })).status).toBe(400);
		expect((await send('opentron.updateProtocol', {}, { target: 'pr1' })).status).toBe(400);
		expect((await send('opentron.createProtocol', { ...proto, id: 'pr2', processType: 'cooking' })).status).toBe(400);
	});

	it('recordDeployment writes the requirements, one deployments[] entry and its audit row', async () => {
		M.OpentronProtocol.docs.set('pr1', { _id: 'pr1', deployments: [] });
		const data = {
			requirements: { labwareRequired: [{ loadName: 'rack_a', displayName: 'Rack A', slot: '10', isCustom: true }], pipettesRequired: [{ pipetteName: 'p20_single_gen2', mount: 'left' }], parametersSchema: [] },
			deployment: { _id: 'd1', robotId: 'b07', robotName: 'B07', opentronsProtocolId: 'p-9', analysisStatus: 'completed', analysisErrors: [] },
			line: 'queue'
		};
		const r = await send('opentron.recordDeployment', data, { target: 'pr1' });
		expect(r.body).toMatchObject({ ok: true, result: { deploymentId: 'd1' } });
		const doc = M.OpentronProtocol.docs.get('pr1');
		expect(doc.labwareRequired).toHaveLength(1);
		expect(doc.deployments[0]).toMatchObject({ _id: 'd1', deployedBy: 'alice', robotId: 'b07' });
		expect(audits('deploy')[0]).toMatchObject({ tableName: 'opentrons_protocols', recordId: 'pr1', newData: { line: 'queue' } });
		expect((await send('opentron.recordDeployment', data, { target: 'nope' })).status).toBe(404);
	});
});

describe('opentron.restartServer', () => {
	it('queues one restart job for the robot with its audit row; a retry adds nothing', async () => {
		M.OpentronsRobot.docs.set('b14', { _id: 'b14' });
		const data = { commandId: 'cmd-r1', deviceId: 'ot2-b14-bridge' };
		await send('opentron.restartServer', data, { target: 'b14' });
		const again = await send('opentron.restartServer', data, { target: 'b14' });
		expect(again.body).toEqual({ ok: true, result: { commandId: 'cmd-r1', inserted: false } });
		expect(M.Ot2BridgeCommand.docs.get('cmd-r1')).toMatchObject({ kind: 'restart_robot_server', robotId: 'b14', ttlMs: 150_000, requestedBy: 'alice' });
		expect(audits('restart_robot_server')).toHaveLength(1);
		expect((await send('opentron.restartServer', { ...data, kind: 'http' }, { target: 'b14' })).status).toBe(400);
		expect((await send('opentron.restartServer', { ...data, deviceId: 'rm -rf' }, { target: 'b14' })).status).toBe(400);
	});
});

describe('records of what happened', () => {
	it('runRecordStatus sets one status from the action list', async () => {
		M.OpentronsRunRecord.docs.set('rr1', { _id: 'rr1', status: 'running' });
		expect((await send('opentron.runRecordStatus', { status: 'paused' }, { target: 'rr1' })).status).toBe(200);
		expect(M.OpentronsRunRecord.docs.get('rr1').status).toBe('paused');
		expect((await send('opentron.runRecordStatus', { status: 'succeeded' }, { target: 'rr1' })).status).toBe(400);
	});

	it('appendDirectCalls inserts each row once, stamped with the signed user and a clamped time', async () => {
		const rows = [
			{ _id: 'dc1', verb: 'run.action', method: 'POST', path: '/runs/x/actions', status: 201, ok: true, latencyMs: 40, at },
			{ _id: 'dc2', method: 'GET', path: '/health', status: 0, ok: false, error: 'timeout', at: '2030-01-01T00:00:00Z' }
		];
		expect((await send('opentron.appendDirectCalls', { rows }, { target: 'b07' })).body).toEqual({ ok: true, result: { inserted: 2 } });
		expect((await send('opentron.appendDirectCalls', { rows }, { target: 'b07' })).body).toEqual({ ok: true, result: { inserted: 0 } });
		const dc2 = M.Ot2DirectCall.docs.get('dc2');
		expect(dc2).toMatchObject({ robotId: 'b07', username: 'alice', userId: 'u1' });
		expect(new Date(dc2.at).getTime()).toBe(NOW);
		expect((await send('opentron.appendDirectCalls', { rows: [{ ...rows[0], _id: 'dc3', username: 'mallory' }] }, { target: 'b07' })).status).toBe(400);
		expect((await send('opentron.appendDirectCalls', { rows: [] }, { target: 'b07' })).status).toBe(400);
	});
});
