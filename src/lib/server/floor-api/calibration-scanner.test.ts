/**
 * Floor Write API wave 3, Area 2 (2026-12-11): the calibration and scanner permissions
 * (permissions/calibration.ts) through their handlers over fake collections: strict
 * schemas, values computed from the stored records, one record per write by id,
 * history kept, archive never deletes.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FakeModel } from './__tests__/fake-model';
import { createHelpers } from './helpers';
import { getPermission } from './registry';
import { forbiddenIn } from './forbidden-calls.test';
import { calibrationPermissions, TIP_CAL_TTL_MS } from './permissions/calibration';
import type { FloorPermission } from './define';

const NOW = new Date('2026-12-11T15:00:00Z');
const REQ = 'req-0123456789';

function models() {
	return {
		LabwareDefinition: new FakeModel('labware_definitions'),
		DeckCalibrationEdit: new FakeModel('deck_calibration_edits'),
		DeckVersion: new FakeModel('deck_versions'),
		OpentronsRobot: new FakeModel('opentrons_robots'),
		ScannerPositionSet: new FakeModel('opentrons_scanner_position_sets', ['archivedAt', 'archivedBy']),
		SweepRun: new FakeModel('opentrons_scanner_sweep_runs'),
		BridgeCommand: new FakeModel('ot2_bridge_commands'),
		ReagentBatchRecord: new FakeModel('reagent_batch_records')
	};
}

function setup() {
	const m = models();
	const perms = calibrationPermissions(m);
	const all = [...perms.settings, ...perms.opentron];
	const History = new FakeModel('floor_api_history');
	const Audit = new FakeModel('audit_log');
	async function run(name: string, body: { target?: string; data: unknown }) {
		const p = all.find((x) => x.name === name) as FloorPermission;
		const parsed = p.schema.safeParse(body.data);
		if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`);
		const helpers = createHelpers({ session: 's', device: 'imac', actor: { verified: true, userId: 'u1', username: 'alice' }, requestId: REQ, permission: name, operators: p.operators, now: NOW, AuditLog: Audit, History });
		return (await p.handler({ device: { id: 'imac', name: 'Lab iMac' }, actor: { verified: true, userId: 'u1', username: 'alice' }, target: body.target ? { id: body.target } : null, data: parsed.data, requestId: REQ, permission: name, now: NOW, helpers })) as any;
	}
	const valid = (name: string, data: unknown) => all.find((x) => x.name === name)!.schema.safeParse(data).success;
	return { m, run, valid, History, Audit };
}

const deckDef = () => ({
	_id: 'def1',
	loadName: 'gen4deck_gen7cartridge_004',
	namespace: 'custom_beta',
	version: 3,
	definition: { version: 3, dimensions: { xDimension: 127, yDimension: 85, zDimension: 12.7 }, wells: { A1: { x: 10, y: 10, z: 5, depth: 3 }, A2: { x: 20, y: 0.5, z: 5, depth: 3 } } }
});

describe('wave 3 calibration and scanner permissions are registered', () => {
	it('every name is in the registry under its group, and the file passes the lint', () => {
		const names = {
			settings: ['applyDeckEdits', 'publishDeckVersion', 'rollbackDeckVersion', 'recordDeckSync', 'resolveWellIssues', 'setDefaultScannerPositionSet', 'archiveScannerPositionSet'],
			opentron: ['tipCalibrationJob', 'sweepControl']
		};
		for (const [group, list] of Object.entries(names)) {
			for (const n of list) {
				const p = getPermission(`${group}.${n}`);
				expect(p?.group).toBe(group);
				expect(p?.queueable).toBe(false);
				expect(p?.target).toBe('required');
			}
		}
		const src = readFileSync(fileURLToPath(new URL('./permissions/calibration.ts', import.meta.url)), 'utf8');
		expect(forbiddenIn(src)).toEqual([]);
	});

	it('the generic scanner set and tip calibrator permissions it relies on exist', () => {
		for (const n of ['settings.createScannerPositionSet', 'settings.updateScannerPositionSet', 'settings.createTipCalibratorFixture', 'settings.updateTipCalibratorFixture']) expect(getPermission(n)).toBeTruthy();
	});
});

describe('settings.applyDeckEdits', () => {
	it('moves holes from the stored coordinates, keeps history and writes one row per hole', async () => {
		const { m, run, History, Audit } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		const r = await run('settings.applyDeckEdits', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', mode: 'batch', edits: [{ wellName: 'A1', delta: { x: 1, y: 2, z: 0 } }], robotId: 'r04', deckEquipmentId: null } });
		expect(r.applied).toBe(1);
		const def = m.LabwareDefinition.docs.get('def1')!;
		expect(def.definition.wells.A1).toEqual({ x: 11, y: 12, z: 5, depth: 3 });
		expect(def.hasUnpublishedEdits).toBe(true);
		expect(m.DeckCalibrationEdit.rows()).toEqual([expect.objectContaining({ _id: `floor-api:${REQ}:0`, wellName: 'A1', before: { x: 10, y: 10, z: 5 }, after: { x: 11, y: 12, z: 5 }, createdBy: 'alice' })]);
		expect(History.rows()[0].before.definition.wells.A1.x).toBe(10);
		expect(Audit.rows()[0]).toMatchObject({ action: 'deck_calibration_edit_batch', tableName: 'labware_definitions' });
		// Only ever addressed by id.
		expect(m.LabwareDefinition.filters.every((f) => Object.keys(f).join() === '_id')).toBe(true);
	});

	it('a batch that cannot fully apply writes nothing; per-well applies the holes that fit', async () => {
		const { m, run } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		const edits = [
			{ wellName: 'A1', delta: { x: 0, y: -1, z: 0 } },
			{ wellName: 'A2', delta: { x: 0, y: -1, z: 0 } }
		];
		const batch = await run('settings.applyDeckEdits', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', mode: 'batch', edits, robotId: null, deckEquipmentId: null } });
		expect(batch.applied).toBe(0);
		expect(batch.failed.map((f: any) => f.wellName)).toEqual(['A2']);
		expect(m.LabwareDefinition.docs.get('def1')!.definition.wells.A1.y).toBe(10);
		expect(m.DeckCalibrationEdit.rows()).toEqual([]);
		const per = await run('settings.applyDeckEdits', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', mode: 'per-well', edits, robotId: null, deckEquipmentId: null } });
		expect(per.applied).toBe(1);
		expect(m.LabwareDefinition.docs.get('def1')!.definition.wells.A1.y).toBe(9);
	});

	it('refuses another labware, unknown keys and a hole name that is not one', async () => {
		const { m, run, valid } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		await expect(run('settings.applyDeckEdits', { target: 'def1', data: { deckLoadName: 'other_deck', mode: 'batch', edits: [{ wellName: 'A1', delta: { x: 1, y: 0, z: 0 } }], robotId: null, deckEquipmentId: null } })).rejects.toMatchObject({ status: 409 });
		const ok = { deckLoadName: 'd', mode: 'batch', edits: [{ wellName: 'A1', delta: { x: 1, y: 0, z: 0 } }], robotId: null, deckEquipmentId: null };
		expect(valid('settings.applyDeckEdits', ok)).toBe(true);
		expect(valid('settings.applyDeckEdits', { ...ok, after: {} })).toBe(false);
		expect(valid('settings.applyDeckEdits', { ...ok, edits: [{ wellName: 'definition.x', delta: { x: 1, y: 0, z: 0 } }] })).toBe(false);
		expect(valid('settings.applyDeckEdits', { ...ok, edits: [{ wellName: 'A1', delta: { x: 1, y: 0, z: 0, w: 1 } }] })).toBe(false);
	});
});

describe('settings.publishDeckVersion and settings.rollbackDeckVersion', () => {
	it('freezes the stored definition as the next version and bumps the live one', async () => {
		const { m, run } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		m.DeckVersion.docs.set('v3', { _id: 'v3', deckLoadName: 'gen4deck_gen7cartridge_004', version: 3, definitionHash: 'old' });
		const r = await run('settings.publishDeckVersion', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', latestVersionId: 'v3', editsSincePrevious: 2 } });
		expect(r).toMatchObject({ published: true, version: 4, previousVersion: 3, id: `floor-api:${REQ}` });
		const v = m.DeckVersion.docs.get(`floor-api:${REQ}`)!;
		expect(v).toMatchObject({ version: 4, namespace: 'custom_beta', publishedBy: 'alice', editsSincePrevious: 2, rolledBackFrom: null });
		expect(v.definition.version).toBe(4);
		expect(v.definition.wells.A1.x).toBe(10);
		expect(m.LabwareDefinition.docs.get('def1')).toMatchObject({ version: 4, lastPublishedVersion: 4, hasUnpublishedEdits: false });
		expect(m.LabwareDefinition.docs.get('def1')!.definition.version).toBe(4);
	});

	it('does nothing when the geometry is unchanged, and refuses a version of another deck or a rack', async () => {
		const { m, run } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		const { definitionHash } = await import('../services/deck-calibration/definition-hash');
		m.DeckVersion.docs.set('v3', { _id: 'v3', deckLoadName: 'gen4deck_gen7cartridge_004', version: 3, definitionHash: definitionHash(deckDef().definition) });
		expect(await run('settings.publishDeckVersion', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', latestVersionId: 'v3', editsSincePrevious: 0 } })).toMatchObject({ published: false, version: 3 });
		expect(m.DeckVersion.rows()).toHaveLength(1);
		m.DeckVersion.docs.set('vx', { _id: 'vx', deckLoadName: 'gen4deck_gen7cartridge_003', version: 9 });
		await expect(run('settings.publishDeckVersion', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', latestVersionId: 'vx', editsSincePrevious: 0 } })).rejects.toMatchObject({ status: 409 });
		await expect(run('settings.publishDeckVersion', { target: 'def1', data: { deckLoadName: 'cosmasanddamian_96_tiprack_20ul', latestVersionId: null, editsSincePrevious: 0 } })).rejects.toMatchObject({ status: 400 });
	});

	it('rollback copies the old geometry forward as a new version', async () => {
		const { m, run } = setup();
		m.LabwareDefinition.docs.set('def1', deckDef());
		m.DeckVersion.docs.set('v1', { _id: 'v1', deckLoadName: 'gen4deck_gen7cartridge_004', namespace: 'custom_beta', version: 1, definition: { version: 1, wells: { A1: { x: 1, y: 1, z: 1 } } } });
		m.DeckVersion.docs.set('v3', { _id: 'v3', deckLoadName: 'gen4deck_gen7cartridge_004', version: 3 });
		const r = await run('settings.rollbackDeckVersion', { target: 'def1', data: { deckLoadName: 'gen4deck_gen7cartridge_004', sourceVersionId: 'v1', latestVersionId: 'v3' } });
		expect(r).toMatchObject({ published: true, version: 4 });
		expect(m.DeckVersion.docs.get(`floor-api:${REQ}`)).toMatchObject({ version: 4, rolledBackFrom: 1, note: 'rollback to v1' });
		expect(m.LabwareDefinition.docs.get('def1')!.definition).toEqual({ version: 4, wells: { A1: { x: 1, y: 1, z: 1 } } });
		expect(m.DeckVersion.docs.get('v1')!.version).toBe(1);
	});
});

describe('settings.recordDeckSync', () => {
	it("replaces the process's protocol entry and stamps each deck version", async () => {
		const { m, run } = setup();
		m.OpentronsRobot.docs.set('r04', { _id: 'r04', name: 'Robot R04', protocols: [{ _id: 'p1', protocolType: 'wax-filling', opentronsProtocolId: 'old' }, { _id: 'p2', protocolType: 'reagent-filling' }] });
		m.DeckVersion.docs.set('v4', { _id: 'v4', deckLoadName: 'd', version: 4, publishedToRobots: [] });
		await run('settings.recordDeckSync', {
			target: 'r04',
			data: { processType: 'wax-filling', fileName: 'wax.py', uploaded: { opentronsProtocolId: 'new-1', analysisStatus: 'completed', parametersSchema: [], labwareDefinitions: null, pipettesRequired: null }, deckVersionIds: ['v4'] }
		});
		const protos = m.OpentronsRobot.docs.get('r04')!.protocols;
		expect(protos.map((p: any) => p.opentronsProtocolId ?? p._id)).toEqual(['p2', 'new-1']);
		expect(protos[1]).toMatchObject({ protocolType: 'wax-filling', protocolName: 'wax.py', uploadedBy: 'alice' });
		expect(m.DeckVersion.docs.get('v4')!.publishedToRobots[0]).toMatchObject({ robotId: 'r04', robotName: 'Robot R04', opentronsProtocolId: 'new-1' });
	});
});

describe('settings.resolveWellIssues', () => {
	it('stamps the named entries only, on a finalized run too (the sacred annotation opt-in)', async () => {
		const { m, run, Audit } = setup();
		m.ReagentBatchRecord.docs.set('run1', { _id: 'run1', wellIssues: [{ _id: 'w1', well: 1 }, { _id: 'w2', well: 2 }] });
		const r = await run('settings.resolveWellIssues', { target: 'run1', data: { issueIds: ['w2'], reopen: false, note: 'fixed', deckLoadName: 'd', robotId: 'r04' } });
		expect(r.touched).toBe(1);
		const w = m.ReagentBatchRecord.docs.get('run1')!.wellIssues;
		expect(w[0].resolvedAt).toBeUndefined();
		expect(w[1]).toMatchObject({ resolvedBy: { _id: 'u1', username: 'alice' }, resolvedNote: 'fixed' });
		expect(Audit.rows()[0]).toMatchObject({ action: 'reagent_well_issues_resolved', recordId: 'run1' });
		m.ReagentBatchRecord.docs.set('run2', { _id: 'run2', finalizedAt: NOW, wellIssues: [{ _id: 'w1' }] });
		m.ReagentBatchRecord.docs.get('run2')!.wellIssues[0].resolvedAt = NOW;
		const r2 = await run('settings.resolveWellIssues', { target: 'run2', data: { issueIds: ['w1'], reopen: true, deckLoadName: 'd', robotId: 'r' } });
		expect(r2.touched).toBe(1);
		expect(m.ReagentBatchRecord.docs.get('run2')!.wellIssues[0]).toMatchObject({ resolvedAt: null, resolvedBy: null });
		expect(m.ReagentBatchRecord.docs.get('run2')!.finalizedAt).toBe(NOW);
	});
});

describe('scanner position sets', () => {
	it('setDefault clears the robot’s other defaults in the same call, never another robot’s', async () => {
		const { m, run } = setup();
		m.ScannerPositionSet.docs.set('s1', { _id: 's1', robotId: 'r04', isDefault: false });
		m.ScannerPositionSet.docs.set('s2', { _id: 's2', robotId: 'r04', isDefault: true });
		m.ScannerPositionSet.docs.set('s3', { _id: 's3', robotId: 'b07', isDefault: true });
		const r = await run('settings.setDefaultScannerPositionSet', { target: 's1', data: { isDefault: true, clearIds: ['s2'] } });
		expect(r.cleared).toBe(1);
		expect(m.ScannerPositionSet.docs.get('s1')).toMatchObject({ isDefault: true, updatedBy: { _id: 'u1', username: 'alice' } });
		expect(m.ScannerPositionSet.docs.get('s2')!.isDefault).toBe(false);
		await expect(run('settings.setDefaultScannerPositionSet', { target: 's1', data: { isDefault: true, clearIds: ['s3'] } })).rejects.toMatchObject({ status: 409 });
		expect(m.ScannerPositionSet.docs.get('s3')!.isDefault).toBe(true);
	});

	it('archive frees the title, drops the default flag and never deletes', async () => {
		const { m, run, valid } = setup();
		m.ScannerPositionSet.docs.set('s1', { _id: 's1', robotId: 'r04', title: 'Main', isDefault: true });
		expect(await run('settings.archiveScannerPositionSet', { target: 's1', data: {} })).toMatchObject({ archived: true });
		expect(m.ScannerPositionSet.docs.get('s1')).toMatchObject({ title: 'Main (Archived s1)', isDefault: false, archivedBy: { _id: 'u1', username: 'alice' } });
		expect(await run('settings.archiveScannerPositionSet', { target: 's1', data: {} })).toMatchObject({ archived: false });
		expect(m.ScannerPositionSet.docs.size).toBe(1);
		expect(valid('settings.archiveScannerPositionSet', { title: 'x' })).toBe(false);
	});
});

describe('opentron.tipCalibrationJob', () => {
	it('queues the job with the stored tip rack definition, and expires only a live one', async () => {
		const { m, run, valid } = setup();
		m.LabwareDefinition.docs.set('tr1', { _id: 'tr1', loadName: 'cosmasanddamian_96_tiprack_20ul', namespace: 'cd', version: 2, definition: { wells: { A1: {} } } });
		const data = { enqueue: { robotId: 'r04', deviceId: 'ot2-r04-bridge', tiprackId: 'tr1', payload: { pipetteMount: 'left', profile: 'wax', calibrator: { x: 1, y: 2, z: 34 }, tipWell: 'A1' } } };
		await run('opentron.tipCalibrationJob', { target: 'job1', data });
		expect(m.BridgeCommand.docs.get('job1')).toMatchObject({
			kind: 'calibrate_tip',
			ttlMs: TIP_CAL_TTL_MS,
			requestedBy: 'alice',
			payload: { pipetteMount: 'left', profile: 'wax', calibrator: { x: 1, y: 2, z: 34 }, tiprack: { loadName: 'cosmasanddamian_96_tiprack_20ul', namespace: 'cd', version: 2, slot: '11', tipWell: 'A1', definition: { wells: { A1: {} } } } }
		});
		await expect(run('opentron.tipCalibrationJob', { target: 'job2', data: { enqueue: { ...data.enqueue, payload: { ...data.enqueue.payload, profile: 'reagent' } } } })).rejects.toMatchObject({ status: 409 });
		expect(valid('opentron.tipCalibrationJob', { enqueue: { ...data.enqueue, payload: { ...data.enqueue.payload, tiprack: {} } } })).toBe(false);
		expect(valid('opentron.tipCalibrationJob', { ...data, expire: { reason: 'x' } })).toBe(false);
		m.BridgeCommand.docs.get('job1')!.status = 'pending';
		await run('opentron.tipCalibrationJob', { target: 'job1', data: { expire: { reason: 'gave up' } } });
		expect(m.BridgeCommand.docs.get('job1')).toMatchObject({ status: 'expired', error: 'gave up' });
		expect(await run('opentron.tipCalibrationJob', { target: 'job1', data: { expire: { reason: 'again' } } })).toMatchObject({ changed: false, status: 'expired' });
	});
});

describe('opentron.sweepControl', () => {
	it('pause, cancel with its own jobs only, and no control on a finished sweep', async () => {
		const { m, run } = setup();
		m.SweepRun.docs.set('sw1', { _id: 'sw1', status: 'running', robotId: 'r04', positionSetId: 's1', log: [] });
		await run('opentron.sweepControl', { target: 'sw1', data: { action: 'pause' } });
		expect(m.SweepRun.docs.get('sw1')!.pauseRequested).toBe(true);
		m.BridgeCommand.docs.set('c1', { _id: 'c1', kind: 'sweep', status: 'claimed', payload: { sweepRunId: 'sw1' } });
		m.BridgeCommand.docs.set('c2', { _id: 'c2', kind: 'sweep', status: 'pending', payload: { sweepRunId: 'other' } });
		const r = await run('opentron.sweepControl', { target: 'sw1', data: { action: 'cancel', commandIds: ['c1', 'c2'] } });
		expect(r).toMatchObject({ status: 'cancelled', expired: 1 });
		expect(m.SweepRun.docs.get('sw1')).toMatchObject({ status: 'cancelled', cancelRequested: true, abortReason: 'cancelled by operator' });
		expect(m.BridgeCommand.docs.get('c1')!.status).toBe('expired');
		expect(m.BridgeCommand.docs.get('c2')!.status).toBe('pending');
		await expect(run('opentron.sweepControl', { target: 'sw1', data: { action: 'resume' } })).rejects.toMatchObject({ status: 409 });
		// A log line still lands after the cancel (the robot cleanup's).
		await run('opentron.sweepControl', { target: 'sw1', data: { action: 'log', log: { level: 'info', message: 'Closed run' } } });
		expect(m.SweepRun.docs.get('sw1')!.log.at(-1)).toMatchObject({ level: 'info', message: 'Closed run' });
	});

	it('abandon only a tailnet sweep the daemon never reported on, with its audit row', async () => {
		const { m, run, Audit } = setup();
		m.SweepRun.docs.set('sw2', { _id: 'sw2', status: 'running', line: 'tailnet', bridgeJobId: 'job9', positionSetId: 's1', robotId: 'r04', log: [] });
		await expect(run('opentron.sweepControl', { target: 'sw2', data: { action: 'abandon', jobId: 'job8' } })).rejects.toMatchObject({ status: 400 });
		await run('opentron.sweepControl', { target: 'sw2', data: { action: 'abandon', jobId: 'job9', reason: 'submit failed' } });
		expect(m.SweepRun.docs.get('sw2')).toMatchObject({ status: 'errored', abortReason: 'submit failed' });
		expect(Audit.rows()[0]).toMatchObject({ action: 'sweep_submit_failed', tableName: 'opentrons_scanner_sweeps', recordId: 's1' });
	});

	it('stranded closes a running queue sweep and expires only its pending job; a finished one is left alone', async () => {
		const { m, run } = setup();
		m.SweepRun.docs.set('sw3', { _id: 'sw3', status: 'running', log: [] });
		m.BridgeCommand.docs.set('c3', { _id: 'c3', kind: 'sweep', status: 'pending', payload: { sweepRunId: 'sw3' } });
		await run('opentron.sweepControl', { target: 'sw3', data: { action: 'stranded', commandIds: ['c3'] } });
		expect(m.SweepRun.docs.get('sw3')!.status).toBe('errored');
		expect(m.BridgeCommand.docs.get('c3')).toMatchObject({ status: 'expired', error: 'Never claimed by bridge daemon' });
		expect(await run('opentron.sweepControl', { target: 'sw3', data: { action: 'stranded' } })).toMatchObject({ changed: false });
	});

	it('the schema takes a log line only with action log', () => {
		const { valid } = setup();
		expect(valid('opentron.sweepControl', { action: 'pause', log: { level: 'info', message: 'x' } })).toBe(false);
		expect(valid('opentron.sweepControl', { action: 'log' })).toBe(false);
		expect(valid('opentron.sweepControl', { action: 'abandon' })).toBe(false);
		expect(valid('opentron.sweepControl', { action: 'pause', filter: {} })).toBe(false);
	});
});
