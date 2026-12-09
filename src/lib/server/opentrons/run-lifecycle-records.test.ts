/**
 * The BIMS halves of the fill-page lifecycle (OT2-TAILNET-5 §7.1 / R2): the
 * confirms record robot observations, re-validate their shape, stamp the line,
 * and are idempotent — a finish is guarded by pipetteTipState.after, a repeated
 * cancel/abort confirm for a stopped run is a no-op, a repeated `played` is a
 * success. S8: the confirms move the OpentronsRunRecord to its terminal status.
 * Models are mocked; no DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Doc = Record<string, any>;
const db = {
	wax: new Map<string, Doc>(),
	reagent: new Map<string, Doc>(),
	diluent: new Map<string, Doc>(),
	writes: [] as Array<{ model: string; op: string; args: any[] }>,
	audits: [] as Doc[],
	runRecords: [] as Doc[],
	updateMatched: 1
};

function chain(v: () => unknown) {
	const c: any = {
		select: () => c,
		sort: () => c,
		lean: async () => v(),
		catch: () => c,
		then: (res: any, rej: any) => Promise.resolve(v()).then(res, rej)
	};
	return c;
}
function modelMock(name: 'wax' | 'reagent' | 'diluent') {
	const store = () => db[name];
	return {
		findById: (id: string) => chain(() => structuredClone(store().get(id) ?? null)),
		findOne: () => chain(() => null),
		updateOne: async (...args: any[]) => {
			db.writes.push({ model: name, op: 'updateOne', args });
			return { matchedCount: db.updateMatched, modifiedCount: db.updateMatched };
		},
		findByIdAndUpdate: (...args: any[]) => {
			db.writes.push({ model: name, op: 'findByIdAndUpdate', args });
			const id = args[0];
			const set = args[1]?.$set ?? {};
			const cur = store().get(id);
			if (cur) store().set(id, { ...cur, ...set });
			return chain(() => store().get(id) ?? null);
		}
	};
}

vi.mock('@sveltejs/kit', () => ({
	fail: (status: number, data: unknown) => ({ status, data, __fail: true }),
	redirect: (s: number, l: string) => {
		throw new Error(`redirect ${s} ${l}`);
	}
}));
vi.mock('$lib/server/permissions', () => ({ requirePermission: vi.fn() }));
vi.mock('$lib/server/db', () => ({
	connectDB: async () => {},
	generateId: () => 'gen',
	AuditLog: { create: async (d: Doc) => db.audits.push(d) },
	WaxFillingRun: modelMock('wax'),
	ReagentBatchRecord: modelMock('reagent'),
	DiluentFillRun: modelMock('diluent'),
	DiluentLot: { create: async (d: Doc) => { db.writes.push({ model: 'diluentLot', op: 'create', args: [d] }); return { _id: 'lot1', ...d }; } },
	nextDiluentLotNumber: async () => 'DL-20261113-001',
	ReagentLot: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
	CartridgeRecord: {
		bulkWrite: async (ops: any[]) => {
			db.writes.push({ model: 'cart', op: 'bulkWrite', args: [ops] });
			return { modifiedCount: ops.length };
		},
		updateMany: async (...args: any[]) => db.writes.push({ model: 'cart', op: 'updateMany', args }),
		// revertToBacked: every scanned cart is a real (bucket-born) cart here.
		find: (q: any) => ({ select: () => ({ lean: async () => (q?._id?.$in ?? []).map((_id: string) => ({ _id })) }) })
	},
	Equipment: { findByIdAndUpdate: () => ({ catch: () => {} }) },
	ManufacturingSettings: { findById: () => chain(() => null) },
	Ot2BridgeCommand: { create: async (d: Doc) => db.writes.push({ model: 'bridge', op: 'create', args: [d] }) },
	OpentronsRunRecord: {
		findOne: () => chain(() => null),
		create: async (d: Doc) => db.runRecords.push(d),
		updateOne: async (...args: any[]) => db.writes.push({ model: 'runRecord', op: 'updateOne', args })
	}
}));
const bridgeMock = vi.hoisted(() => ({ transport: false, heartbeatAgeMs: 0 as number | null }));
vi.mock('./proxy', () => ({
	getRobot: async (id: string) => ({ _id: id, name: 'Robot 1 B14', ip: 'x' }),
	bridgeDeviceIdForRobot: () => 'ot2-b14-bridge',
	withRequester: (_u: unknown, fn: () => Promise<unknown>) => fn(),
	isBridgeTransport: () => bridgeMock.transport,
	bridgeHeartbeatAgeMs: async () => bridgeMock.heartbeatAgeMs
}));
vi.mock('./transport', () => ({ serverTransport: () => ({}) }));
const gateMock = vi.hoisted(() => ({ ok: true }));
vi.mock('./bridge-token', () => ({
	bridgeJobGate: () => (gateMock.ok ? { ok: true, directUrl: 'https://ot2-b14.example' } : { ok: false, reason: 'no secret' })
}));
const runVerbMock = vi.hoisted(() => ({ fn: null as null | ((...a: any[]) => Promise<any>) }));
vi.mock('$lib/opentrons/ot2-protocol', async (importOriginal) => {
	const m: any = await importOriginal();
	return { ...m, runVerb: (...a: any[]) => (runVerbMock.fn ? runVerbMock.fn(...a) : m.runVerb(...a)) };
});
vi.mock('./calibration-rtps', () => ({ calibrationRtpValues: async () => ({}) }));
// CALIB-5: the per-robot rack offsets. Default = no rows (zero vectors, nothing
// applied); a test can swap `impl` to assert what reaches the RTPs.
const rackMock = vi.hoisted(() => ({
	impl: null as null | ((robotId: string, schema: any[], loadNames: Record<string, string>) => Promise<{ rtp: Record<string, number>; applied: any[] }>),
	calls: [] as Array<{ robotId: string; loadNames: Record<string, string>; line?: string }>
}));
vi.mock('$lib/server/services/deck-calibration/rack-offsets', () => ({
	rackOffsetRtpValues: async (robotId: string, schema: any[], loadNames: Record<string, string>, line?: string) => {
		rackMock.calls.push({ robotId, loadNames, line });
		return rackMock.impl ? rackMock.impl(robotId, schema, loadNames) : { rtp: {}, applied: [] };
	}
}));
// BIMS tip cursor: what nextStudioTipWell answers for this robot + profile.
const tipMock = vi.hoisted(() => ({ index: 16, source: 'studio', calls: [] as Array<{ robotId: string; profile: string }>, cleared: [] as Array<{ robotId: string; profile: string }> }));
vi.mock('./tip-cursor', () => ({
	profileForTiprack: (n: string) => (/20ul/i.test(n) ? 'wax' : 'reagent'),
	nextStudioTipWell: async (robotId: string, profile: string) => {
		tipMock.calls.push({ robotId, profile });
		return { well: 'A3', index: tipMock.index, source: tipMock.source, at: new Date() };
	},
	clearManualTip: async (robotId: string, profile: string) => {
		tipMock.cleared.push({ robotId, profile });
	}
}));
vi.mock('./protocol-freshness', () => ({}));
vi.mock('$lib/server/services/deck-calibration/run-guard', () => ({ resolveDeckBinding: async () => ({}), DeckBindingError: class {} }));
vi.mock('$lib/server/services/deck-calibration/rollout', () => ({ isHardenedRobot: () => false }));
vi.mock('$lib/server/services/inventory-transaction', () => ({ recordTransaction: vi.fn(async () => {}), resolvePartId: async () => 'part' }));
vi.mock('$lib/server/manufacturing/locked-cartridges', () => ({ protectLockedCarts: async (ids: string[]) => ({ safeIds: ids }) }));
vi.mock('$lib/server/services/cartridge-hard-delete', () => ({ hardDeleteUnfinalizedCartridges: vi.fn(async () => {}) }));
vi.mock('$lib/server/services/bucket-service', () => ({ returnCarts: vi.fn(async () => ({ returned: [], loose: [] })) }));
vi.mock('$lib/server/notifications', () => ({ notifyRunLifecycle: vi.fn(async () => {}) }));
vi.mock('$lib/manufacturing/reagent-run-estimate', () => ({ estimateReagentRunSeconds: () => ({ seconds: 600 }) }));

import { computeRunParameters, rackLoadNamesFor, rackLineForSchema } from './run-lifecycle-records';
import {
	autoResumeFallback,
	finishConfirm,
	stopConfirm,
	startConfirm,
	reconcileStartIntent,
	lifecycleActions,
	validStartObs,
	validTips,
	validFilledWells,
	validFinalStatus,
	validRunId,
	priorIntentDecision,
	sameRequestedRtp,
	startPrepare,
	isActionFail,
	START_INTENT_CLEAR_MS,
	START_INTENT_IN_FLIGHT_MS,
	START_CREATED_NOT_STARTED_BANNER
} from './run-lifecycle-records';

const USER = { _id: 'u1', username: 'alejandro' };

beforeEach(() => {
	db.wax.clear();
	db.reagent.clear();
	db.writes.length = 0;
	db.audits.length = 0;
	db.runRecords.length = 0;
	db.updateMatched = 1;
	gateMock.ok = true;
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const formOf = (fields: Record<string, string>) => {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return fd;
};
const ev = (fields: Record<string, string>) =>
	({ request: new Request('http://x/?/a', { method: 'POST', body: formOf(fields) }), locals: { user: USER } }) as any;

// ── validation of browser observations ─────────────────────────────────────

describe('observation validators', () => {
	it('run ids, statuses, tips, wells', () => {
		expect(validRunId('3f2a-11_b')).toBe(true);
		expect(validRunId('../../x')).toBe(false);
		expect(validFinalStatus('SUCCEEDED')).toBe('succeeded');
		expect(validFinalStatus('<script>')).toBeNull();
		expect(validTips({ nextTipIndex: 29, pickUpTipCount: 5 })).toEqual({ nextTipIndex: 29, pickUpTipCount: 5 });
		expect(validTips({ nextTipIndex: -1, pickUpTipCount: 5 })).toBeNull();
		expect(validTips({ nextTipIndex: null, pickUpTipCount: 1.5 })).toBeNull();
		expect(validFilledWells(['X2', 'A24'])).toEqual(['X2', 'A24']);
		expect(validFilledWells(null)).toBeNull();
		expect(validFilledWells(['X2', 'Z99'])).toBeUndefined();
		expect(validStartObs({ phase: 'played', opentronsRunId: 'r1' })).toEqual({ phase: 'played', opentronsRunId: 'r1' });
		expect(validStartObs({ phase: 'failed', stage: 'create', message: 'x', uncertain: true })).toEqual({ phase: 'failed', stage: 'create', message: 'x', uncertain: true });
		expect(validStartObs({ phase: 'failed', stage: 'nope', message: 'x' })).toBeNull();
		expect(validStartObs({ phase: 'created', opentronsRunId: 'r1' })).toBeNull();
	});
});

// ── finish ─────────────────────────────────────────────────────────────────

describe('finishConfirm', () => {
	const run = (over: Doc = {}) => ({
		_id: 'W1',
		opentronsRunId: 'ot-1',
		robot: { _id: 'rb', name: 'B14' },
		cartridgeIds: ['c1', 'c2'],
		pipetteTipState: { before: { nextTipIndex: 20, hostname: 'h' } },
		...over
	});

	it('a hand-set next tip is cleared only once the run picked a tip up (2026-12-09)', async () => {
		tipMock.cleared.length = 0;
		db.wax.set('W1', run());
		await finishConfirm('wax', run(), { finalStatus: 'stopped', tips: { nextTipIndex: 20, pickUpTipCount: 0 } }, USER, 'tailnet');
		expect(tipMock.cleared).toEqual([]);
		db.wax.set('W2', run({ _id: 'W2' }));
		await finishConfirm('wax', run({ _id: 'W2' }), { finalStatus: 'succeeded', tips: { nextTipIndex: 22, pickUpTipCount: 2 } }, USER, 'tailnet');
		expect(tipMock.cleared).toEqual([{ robotId: 'rb', profile: 'wax' }]);
	});

	it('records tips + audit (line stamped) + terminal run record; a clean wax run auto-advances', async () => {
		db.wax.set('W1', run());
		const r = await finishConfirm('wax', run(), { finalStatus: 'succeeded', tips: { nextTipIndex: 29, pickUpTipCount: 9 } }, USER, 'tailnet');
		expect(r).toEqual({ success: true, consumed: 9, nextTipIndex: 29, advanced: 2, autoCompleted: true });
		const guard = db.writes.find((w) => w.model === 'wax' && w.op === 'updateOne')!;
		expect(guard.args[0]).toEqual({ _id: 'W1', 'pipetteTipState.after.nextTipIndex': null });
		expect(db.audits[0].newData).toEqual({ opentronsRunFinalStatus: 'succeeded', pipetteTipAfter: 29, pipetteTipConsumed: 9, line: 'tailnet' });
		const rr = db.writes.find((w) => w.model === 'runRecord')!;
		expect(rr.args[0]).toMatchObject({ opentronsRunId: 'ot-1', manufacturingRunId: 'W1' });
		expect(rr.args[1].$set.status).toBe('succeeded');
	});

	it('the same math as before when the rack was refilled mid-run / no tracker comment', async () => {
		const r1 = await finishConfirm('reagent', run({ pipetteTipState: { before: { nextTipIndex: 90 }, rackRefilledDuringRun: true } }), { finalStatus: 'stopped', tips: { nextTipIndex: 4, pickUpTipCount: 10 } }, USER, 'queue');
		expect(r1).toMatchObject({ consumed: 10, nextTipIndex: 4, autoCompleted: false });
		const r2 = await finishConfirm('reagent', run(), { finalStatus: 'failed', tips: { nextTipIndex: null, pickUpTipCount: 3 } }, USER, 'queue');
		expect(r2).toMatchObject({ consumed: 3, nextTipIndex: 23 });
	});

	it('idempotent: a second confirm for a recorded run writes nothing more (R2)', async () => {
		db.updateMatched = 0;
		const r = await finishConfirm('wax', run(), { finalStatus: 'succeeded', tips: { nextTipIndex: 29, pickUpTipCount: 9 } }, USER, 'tailnet');
		expect(r).toEqual({ success: true, alreadyRecorded: true });
		expect(db.audits).toHaveLength(0);
		expect(db.writes.filter((w) => w.model === 'cart')).toHaveLength(0);
	});

	it('the action short-circuits a run whose tips are already recorded, and rejects a malformed observation', async () => {
		db.wax.set('W1', run({ pipetteTipState: { after: { nextTipIndex: 5 } } }));
		const { finishConfirm: act } = lifecycleActions('wax');
		expect(await act(ev({ runId: 'W1', finalStatus: 'succeeded', tips: '{"nextTipIndex":1,"pickUpTipCount":1}', line: 'tailnet' }))).toEqual({ success: true, alreadyRecorded: true });
		expect(await act(ev({ runId: 'W1', finalStatus: 'succeeded', tips: '{"nextTipIndex":"x"}' }))).toMatchObject({ status: 400, __fail: true });
		expect(db.writes).toHaveLength(0);
	});
});

// ── cancel / abort ─────────────────────────────────────────────────────────

describe('stop confirms', () => {
	const waxRun = { _id: 'W2', opentronsRunId: 'ot-2', robot: { _id: 'rb' }, cartridgeIds: ['c1', 'c2', 'c3'], protocolParameters: {}, status: 'Running' };
	const wellsFor = (cart: number) => {
		// cart 1 = X/W/V × cols 2,4,6,8; cart 2 = U/T/S
		const rows = cart === 1 ? 'XWV' : 'UTS';
		return [...rows].flatMap((r) => [2, 4, 6, 8].map((c) => `${r}${c}`));
	};

	it('wax smart abort: only the carts the robot proved filled advance; the rest revert', async () => {
		db.wax.set('W2', { ...waxRun });
		const r = await stopConfirm('wax', 'abort', 'W2', waxRun, { reason: 'jam' }, { stopWarning: null, filledWells: [...wellsFor(2)] }, USER, 'tailnet');
		expect(r).toEqual({ success: true, warning: undefined });
		const advance = db.writes.find((w) => w.model === 'cart' && w.op === 'bulkWrite')!;
		expect(advance.args[0].map((o: any) => o.updateOne.filter._id)).toEqual(['c2']);
		expect(db.writes.find((w) => w.model === 'cart' && w.op === 'updateMany')!.args[0]._id.$in).toEqual(['c1', 'c2', 'c3']);
		const runAudit = db.audits.find((a) => a.tableName === 'wax_filling_runs')!;
		expect(runAudit.newData).toEqual({ status: 'aborted', abortReason: 'jam', revertedToBacking: 3, line: 'tailnet' });
		expect(db.writes.find((w) => w.model === 'runRecord')!.args[1].$set.status).toBe('stopped');
	});

	it('wells unavailable (null) → every scanned cart reverts, the stop warning is passed through', async () => {
		const r = await stopConfirm('wax', 'cancel', 'W2', waxRun, {}, { stopWarning: 'check the device', filledWells: null }, USER, 'queue');
		expect(r).toEqual({ success: true, warning: 'check the device' });
		expect(db.writes.some((w) => w.model === 'cart' && w.op === 'bulkWrite')).toBe(false);
		expect(db.audits.find((a) => a.tableName === 'wax_filling_runs')!.newData.abortReason).toBe('Cancelled by operator');
	});

	it('de-duplicated by run + action: a retried confirm for an already-stopped run is a no-op (R2)', async () => {
		db.wax.set('W2', { ...waxRun, status: 'aborted' });
		const { cancelConfirm } = lifecycleActions('wax');
		const r = await cancelConfirm(ev({ runId: 'W2', reason: 'x', stopWarning: '', filledWells: 'null', line: 'tailnet' }));
		expect(r).toEqual({ success: true, alreadyRecorded: true });
		expect(db.writes).toHaveLength(0);
		expect(db.audits).toHaveLength(0);
	});

	it('reagent abort through the action: status, photo, cart cleanup, line', async () => {
		db.reagent.set('R1', { _id: 'R1', opentronsRunId: 'ot-3', robot: { _id: 'rb' }, status: 'Running' });
		const { abortConfirm } = lifecycleActions('reagent');
		const r = await abortConfirm(ev({ runId: 'R1', reason: 'spill', photoUrl: 'https://p/1.jpg', stopWarning: '', filledWells: 'null', line: 'tailnet' }));
		expect(r).toEqual({ success: true, warning: undefined });
		const set = db.writes.find((w) => w.model === 'reagent' && w.op === 'findByIdAndUpdate')!.args[1].$set;
		expect(set).toMatchObject({ status: 'Aborted', abortReason: 'spill', abortPhotoUrl: 'https://p/1.jpg' });
		expect(db.audits[0].newData).toEqual({ status: 'Aborted', abortReason: 'spill', line: 'tailnet' });
	});

	it('malformed wells are refused before anything is written', async () => {
		db.wax.set('W2', { ...waxRun });
		const { abortConfirm } = lifecycleActions('wax');
		expect(await abortConfirm(ev({ runId: 'W2', filledWells: '["Q99"]' }))).toMatchObject({ status: 400 });
		expect(db.writes).toHaveLength(0);
	});
});

// ── start ──────────────────────────────────────────────────────────────────

describe('startConfirm', () => {
	const intent = (over: Doc = {}) => ({
		token: 'tok',
		requestedAt: new Date(),
		requestedBy: USER,
		line: 'tailnet',
		createArgs: { protocolId: 'p1', runTimeParameterValues: { a: 1 }, protocolParameters: { a: 1 }, deckGeometry: null },
		...over
	});

	it('created → run record written once; played → Running, auto-resume enqueued, intent cleared, audit with line', async () => {
		db.wax.set('W3', { _id: 'W3', robot: { _id: 'rb', name: 'B14' }, startIntent: intent() });
		expect(await startConfirm('wax', 'W3', 'tok', { phase: 'created', opentronsRunId: 'ot-9', protocolId: 'p1' }, USER, 'tailnet')).toEqual({ success: true, opentronsRunId: 'ot-9' });
		expect(db.runRecords).toHaveLength(1);
		expect(db.runRecords[0]).toMatchObject({ opentronsRunId: 'ot-9', opentronsProtocolId: 'p1', runtimeParameters: { a: 1 }, status: 'created' });
		db.wax.set('W3', { ...db.wax.get('W3')!, startIntent: intent({ opentronsRunId: 'ot-9' }) });
		expect(await startConfirm('wax', 'W3', 'tok', { phase: 'played', opentronsRunId: 'ot-9' }, USER, 'tailnet')).toEqual({ success: true, opentronsRunId: 'ot-9' });
		const upd = db.writes.find((w) => w.model === 'wax' && w.op === 'findByIdAndUpdate')!;
		expect(upd.args[1].$set).toMatchObject({ status: 'Running', opentronsRunId: 'ot-9', protocolParameters: { a: 1 } });
		expect(upd.args[1].$unset).toEqual({ startIntent: '' });
		expect(db.writes.find((w) => w.model === 'bridge')!.args[0]).toMatchObject({ kind: 'auto_resume_run', payload: { runId: 'ot-9' } });
		expect(db.audits.at(-1)!.newData).toMatchObject({ status: 'Running', opentronsRunId: 'ot-9', line: 'tailnet' });
	});

	it('tailnet + a browser bridge client: played returns the auto_resume_run job and creates NO queue command', async () => {
		db.reagent.set('R3', { _id: 'R3', robot: { _id: 'rb', name: 'B14' }, startIntent: intent({ opentronsRunId: 'ot-7' }) });
		const r = (await startConfirm('reagent', 'R3', 'tok', { phase: 'played', opentronsRunId: 'ot-7' }, USER, 'tailnet', { bridgeJobs: true })) as any;
		expect(r).toMatchObject({ success: true, opentronsRunId: 'ot-7', job: { jobId: 'gen', kind: 'auto_resume_run', payload: { runId: 'ot-7' } } });
		expect(db.writes.some((w) => w.model === 'bridge')).toBe(false);
		expect(db.audits.at(-1)!.newData).toMatchObject({ status: 'Running', line: 'tailnet', autoResumeJobId: 'gen' });
	});

	it('the queue command stays whenever the browser cannot submit: queue line, no bridge client, or no daemon-job gate', async () => {
		const cases: Array<[any, any]> = [
			['queue', { bridgeJobs: true }],
			['tailnet', {}],
			['tailnet', { bridgeJobs: true, gate: false }]
		];
		for (const [line, o] of cases) {
			db.writes.length = 0;
			db.audits.length = 0;
			gateMock.ok = o.gate !== false;
			db.wax.set('W5', { _id: 'W5', robot: { _id: 'rb' }, startIntent: intent({ opentronsRunId: 'ot-5' }) });
			const r = (await startConfirm('wax', 'W5', 'tok', { phase: 'played', opentronsRunId: 'ot-5' }, USER, line, { bridgeJobs: o.bridgeJobs })) as any;
			expect(r).toEqual({ success: true, opentronsRunId: 'ot-5' });
			expect(db.writes.filter((w) => w.model === 'bridge')).toHaveLength(1);
			expect(db.audits.at(-1)!.newData).not.toHaveProperty('autoResumeJobId');
		}
	});

	it('the startConfirm action reads bridgeJobs=1 from the form', async () => {
		db.wax.set('W6', { _id: 'W6', robot: { _id: 'rb' }, startIntent: intent({ opentronsRunId: 'ot-6' }) });
		const r = (await lifecycleActions('wax').startConfirm(
			ev({ runId: 'W6', token: 'tok', obs: JSON.stringify({ phase: 'played', opentronsRunId: 'ot-6' }), line: 'tailnet', bridgeJobs: '1' })
		)) as any;
		expect(r.job).toMatchObject({ kind: 'auto_resume_run', payload: { runId: 'ot-6' } });
		expect(db.writes.some((w) => w.model === 'bridge')).toBe(false);
	});

	it('a repeated played for the run already Running is a success (the intent is gone)', async () => {
		db.wax.set('W3', { _id: 'W3', status: 'Running', opentronsRunId: 'ot-9', robot: { _id: 'rb' } });
		expect(await startConfirm('wax', 'W3', 'tok', { phase: 'played', opentronsRunId: 'ot-9' }, USER, 'tailnet')).toMatchObject({ alreadyRecorded: true });
		expect(db.writes).toHaveLength(0);
	});

	it('the robot run must be for the protocol BIMS prepared; a stale token is refused', async () => {
		db.wax.set('W3', { _id: 'W3', robot: { _id: 'rb' }, startIntent: intent() });
		expect(await startConfirm('wax', 'W3', 'tok', { phase: 'created', opentronsRunId: 'ot-9', protocolId: 'p-other' }, USER, 'tailnet')).toMatchObject({ fail: { status: 409 } });
		expect(await startConfirm('wax', 'W3', 'old', { phase: 'created', opentronsRunId: 'ot-9', protocolId: 'p1' }, USER, 'tailnet')).toMatchObject({ fail: { status: 409 } });
		expect(db.runRecords).toHaveLength(0);
	});

	it('a create whose answer was lost keeps the intent (uncertain) instead of clearing it', async () => {
		db.wax.set('W3', { _id: 'W3', robot: { _id: 'rb' }, startIntent: intent() });
		await startConfirm('wax', 'W3', 'tok', { phase: 'failed', stage: 'create', message: 'lost', uncertain: true }, USER, 'tailnet');
		const w = db.writes.find((x) => x.model === 'wax')!;
		expect(Object.keys(w.args[1].$set)).toEqual(['startIntent.uncertainAt']);
	});
});

describe('reconcileStartIntent (load)', () => {
	const runWith = (intent: Doc) => ({ _id: 'W4', robot: { _id: 'rb' }, startIntent: { token: 'tok', line: 'tailnet', createArgs: { protocolId: 'p1' }, ...intent } });

	it('never fails a young start whose robot run is created but not yet played', async () => {
		runVerbMock.fn = async () => ({
			status: 200,
			body: { runs: [{ id: 'ot-5', status: 'idle', protocolId: 'p1', createdAt: new Date().toISOString() }], current: { id: 'ot-5', status: 'idle', protocolId: 'p1', createdAt: new Date().toISOString() } }
		});
		const run = runWith({ requestedAt: new Date(), opentronsRunId: 'ot-5' });
		db.wax.set('W4', run);
		const r = await reconcileStartIntent('wax', run, USER);
		expect(r.banner).toBeNull();
		expect(db.audits).toHaveLength(0);
		expect(db.writes.some((w) => w.args?.[1]?.$unset)).toBe(false);
		runVerbMock.fn = null;
	});

	it('bridge transport with a stale daemon heartbeat → "bridge offline" banner, no run.list, nothing written (R04 2026-11-17)', async () => {
		let calls = 0;
		runVerbMock.fn = async () => {
			calls++;
			return { status: 502, body: { message: 'should not be called' } };
		};
		bridgeMock.transport = true;
		bridgeMock.heartbeatAgeMs = 7 * 60_000;
		const run = runWith({ requestedAt: new Date() });
		db.wax.set('W4', run);
		const r = await reconcileStartIntent('wax', run, USER);
		expect(r).toEqual({ changed: false, banner: 'robot bridge offline — last heartbeat 7 min ago; start not checked' });
		expect(calls).toBe(0);
		expect(db.audits).toHaveLength(0);
		expect(db.writes.some((w) => w.args?.[1]?.$unset)).toBe(false);
		// A fresh heartbeat lets the reconcile proceed to the robot as before.
		bridgeMock.heartbeatAgeMs = 5_000;
		await reconcileStartIntent('wax', run, USER);
		expect(calls).toBe(1);
		bridgeMock.transport = false;
		bridgeMock.heartbeatAgeMs = 0;
		runVerbMock.fn = null;
	});

	it('an OLD created-but-never-played run is kept for the next Start to resume, with a banner (never failed on load)', async () => {
		const createdAt = new Date(Date.now() - START_INTENT_IN_FLIGHT_MS - 1000).toISOString();
		runVerbMock.fn = async () => ({
			status: 200,
			body: { runs: [{ id: 'ot-5', status: 'idle', protocolId: 'p1', createdAt }], current: { id: 'ot-5', status: 'idle', protocolId: 'p1', createdAt } }
		});
		const run = runWith({ requestedAt: new Date(createdAt), opentronsRunId: 'ot-5' });
		db.wax.set('W4', run);
		const r = await reconcileStartIntent('wax', run, USER);
		expect(r).toEqual({ changed: false, banner: START_CREATED_NOT_STARTED_BANNER });
		expect(db.audits).toHaveLength(0);
		expect(db.writes.some((w) => w.args?.[1]?.$unset)).toBe(false);
		runVerbMock.fn = null;
	});

	it('an old intent with no robot run is cleared with an audit row', async () => {
		runVerbMock.fn = async () => ({ status: 200, body: { runs: [], current: null } });
		const run = runWith({ requestedAt: new Date(Date.now() - START_INTENT_CLEAR_MS - 1000) });
		const r = await reconcileStartIntent('wax', run, USER);
		expect(r).toEqual({ changed: true, banner: null });
		expect(db.audits[0]).toMatchObject({ action: 'start_intent_cleared', tableName: 'wax_filling_runs' });
		runVerbMock.fn = null;
	});
});

describe('priorIntentDecision (a new Start vs the previous start intent)', () => {
	const now = Date.now();
	const cur = { opentronsProtocolId: 'p1', runTimeParameterValues: { a: 1, b: 'x' } };
	const old = new Date(now - START_INTENT_IN_FLIGHT_MS - 1000);
	const young = new Date(now - 10_000);
	const withRun = (requestedAt: Date, extra: Doc = {}) => ({
		token: 't',
		requestedAt,
		requestedBy: { username: 'sam' },
		opentronsRunId: 'ot-9',
		createArgs: { protocolId: 'p1', runTimeParameterValues: { a: 1, b: 'x' } },
		...extra
	});

	it('no intent → fresh', () => {
		expect(priorIntentDecision(undefined, now, cur)).toEqual({ kind: 'fresh' });
	});
	it('created-but-not-played and young → refused: that start may still be between create and play', () => {
		const d = priorIntentDecision(withRun(young), now, cur);
		expect(d).toMatchObject({ kind: 'refuse', status: 409 });
		expect((d as any).message).toMatch(/robot run ot-9 created 10 s ago by sam/);
	});
	it('created-but-not-played, old, same protocol + parameters → RESUME that run (no second POST /runs)', () => {
		expect(priorIntentDecision(withRun(old), now, cur)).toEqual({ kind: 'resume', opentronsRunId: 'ot-9' });
	});
	it('created-but-not-played, old, but the protocol or the parameters changed → fresh (that run is stale)', () => {
		expect(priorIntentDecision(withRun(old), now, { ...cur, opentronsProtocolId: 'p2' })).toEqual({ kind: 'fresh' });
		expect(priorIntentDecision(withRun(old), now, { ...cur, runTimeParameterValues: { a: 2, b: 'x' } })).toEqual({ kind: 'fresh' });
		expect(priorIntentDecision(withRun(old), now, null)).toEqual({ kind: 'fresh' });
	});
	it('a lost create answer not yet ruled in or out → refused with "try again in a few seconds"', () => {
		const d = priorIntentDecision({ token: 't', requestedAt: old, uncertainAt: new Date() }, now, cur);
		expect(d).toMatchObject({ kind: 'refuse', status: 409 });
		expect((d as any).message).toMatch(/try again in a few seconds/);
	});
	it('no run id: young → refused (in flight); old → fresh', () => {
		expect(priorIntentDecision({ token: 't', requestedAt: young }, now, cur)).toMatchObject({ kind: 'refuse' });
		expect(priorIntentDecision({ token: 't', requestedAt: old }, now, cur)).toEqual({ kind: 'fresh' });
	});
	it('sameRequestedRtp compares every key by value, both ways', () => {
		expect(sameRequestedRtp({ a: 1, b: 'x' }, { b: 'x', a: '1' })).toBe(true);
		expect(sameRequestedRtp({ a: 1 }, { a: 1, b: true })).toBe(false);
		expect(sameRequestedRtp(undefined, {})).toBe(true);
	});
});

// ── auto-resume fallback (run integrity) ────────────────────────────────────

describe('autoResumeFallback', () => {
	const RID = '1f0c6d2e-7a4b-4c1d-9e8f-0a1b2c3d4e5f';

	it('queues auto_resume_run for the robot run BIMS has on file, and audits it', async () => {
		db.wax.set('W9', { _id: 'W9', status: 'Running', opentronsRunId: RID, robot: { _id: 'rb' } });
		const r = await autoResumeFallback('wax', 'W9', USER);
		expect(r).toEqual({ success: true, queued: true });
		const cmd = db.writes.find((w) => w.model === 'bridge' && w.op === 'create')!.args[0];
		expect(cmd).toMatchObject({ robotId: 'rb', kind: 'auto_resume_run', payload: { runId: RID } });
		expect(db.audits.at(-1)!.newData).toMatchObject({ autoResumeFallback: true, opentronsRunId: RID, queued: true });
	});

	it('refuses a run with no robot run on file (nothing to resume)', async () => {
		db.wax.set('W8', { _id: 'W8', status: 'Loading', robot: { _id: 'rb' } });
		const r: any = await autoResumeFallback('wax', 'W8', USER);
		expect(r.fail.status).toBe(409);
		expect(db.writes.some((w) => w.model === 'bridge')).toBe(false);
	});
});

// ── CALIB-5: per-robot rack offsets ride the RTPs ─────────────────────────────
describe('computeRunParameters — rack offsets (CALIB-5)', () => {
	const schemaWith = (names: string[]) =>
		names.map((variableName) => ({ variableName, type: 'float', default: 0, min: -10, max: 10 }));

	it('bims_next_tip_index: sends the BIMS tip cursor for the slot-11 rack, -1 on a refilled rack, nothing when undeclared', async () => {
		const schema = [...schemaWith(['arm_cart_x']), { variableName: 'bims_next_tip_index', type: 'int', default: -1, min: -1, max: 95 }, { variableName: 'tiprack_refilled', type: 'bool', default: false }];
		tipMock.calls.length = 0;
		const r = await computeRunParameters('wax', new FormData(), schema as any, '2vIu0fzsbqzkZ7_Zjj3h2', null);
		expect(r.runTimeParameterValues.bims_next_tip_index).toBe(16);
		expect(tipMock.calls).toEqual([{ robotId: '2vIu0fzsbqzkZ7_Zjj3h2', profile: 'wax' }]);

		const f = new FormData();
		f.set('param_tiprack_refilled', 'true');
		const refilled = await computeRunParameters('wax', f, schema as any, '2vIu0fzsbqzkZ7_Zjj3h2', null);
		expect(refilled.runTimeParameterValues.bims_next_tip_index).toBe(-1);

		const none = await computeRunParameters('wax', new FormData(), schemaWith(['arm_cart_x']) as any, '2vIu0fzsbqzkZ7_Zjj3h2', null);
		expect(none.runTimeParameterValues).not.toHaveProperty('bims_next_tip_index');
	});

	it('bims_tip_exact: always true when BIMS has a next tip (the tip BIMS shows is the tip the run takes)', async () => {
		const schema = [
			...schemaWith(['arm_cart_x']),
			{ variableName: 'bims_next_tip_index', type: 'int', default: -1, min: -1, max: 95 },
			{ variableName: 'bims_tip_exact', type: 'bool', default: false }
		];
		try {
			tipMock.source = 'manual';
			tipMock.index = 3;
			const r = await computeRunParameters('wax', new FormData(), schema as any, '2vIu0fzsbqzkZ7_Zjj3h2', null);
			expect(r.runTimeParameterValues).toMatchObject({ bims_next_tip_index: 3, bims_tip_exact: true });
			tipMock.source = 'run';
			const auto = await computeRunParameters('wax', new FormData(), schema as any, '2vIu0fzsbqzkZ7_Zjj3h2', null);
			expect(auto.runTimeParameterValues).toMatchObject({ bims_next_tip_index: 3, bims_tip_exact: true });
		} finally {
			tipMock.source = 'studio';
			tipMock.index = 16;
		}
	});

	it('rackLineForSchema: only the robot-arm stage protocol (arm_cart_x) reads the arm line', () => {
		expect(rackLineForSchema(new Set(['arm_cart_x', 'tuberack_offset_x']))).toBe('arm');
		expect(rackLineForSchema(new Set(['tuberack_offset_x', 'bims_native']))).toBe('standard');
	});

	it('rackLoadNamesFor mirrors the .py load_labware calls, including the reagent tube-rack choice', () => {
		expect(rackLoadNamesFor('wax', {})).toEqual({ '10': 'cosmas_and_damian_drybath_tuberack', '11': 'cosmasanddamian_96_tiprack_20ul' });
		expect(rackLoadNamesFor('reagent', {})).toEqual({ '10': 'custom_2ml_24_tube_rack', '11': 'cosmas_and_damian_biotix_96_200ul_tiprack' });
		expect(rackLoadNamesFor('reagent', { tube_rack: 'incubator' })['10']).toBe('cosmas_and_damian_drybath_tuberack');
	});

	it('asks for THIS robot and the racks this run loads; injected RTPs land in both maps and the applied list is returned', async () => {
		rackMock.calls.length = 0;
		rackMock.impl = async (robotId, _schema, loadNames) => ({
			rtp: { tiprack_offset_x: 2, tiprack_offset_y: 4, tiprack_offset_z: 0 },
			applied: [{ loadName: loadNames['11'], definitionUri: 'custom_beta/cosmasanddamian_96_tiprack_20ul/1', slotName: '11', vector: { x: 2, y: 4, z: 0 } }]
		});
		try {
			const form = new FormData();
			const r = await computeRunParameters('wax', form, schemaWith(['tiprack_offset_x', 'tiprack_offset_y', 'tiprack_offset_z']), 'CCyX8FjTRGvYOd9vISGvi', null);
			expect(rackMock.calls).toEqual([{ robotId: 'CCyX8FjTRGvYOd9vISGvi', loadNames: { '10': 'cosmas_and_damian_drybath_tuberack', '11': 'cosmasanddamian_96_tiprack_20ul' }, line: 'standard' }]);
			expect(r.runTimeParameterValues).toMatchObject({ tiprack_offset_x: 2, tiprack_offset_y: 4, tiprack_offset_z: 0 });
			expect(r.protocolParameters).toMatchObject({ tiprack_offset_x: 2, tiprack_offset_y: 4, tiprack_offset_z: 0 });
			expect(r.labwareOffsets).toHaveLength(1);
			expect(r.labwareOffsets[0].slotName).toBe('11');
		} finally {
			rackMock.impl = null;
		}
	});

	it('a protocol without the RTPs gets nothing injected and an empty applied list', async () => {
		const r = await computeRunParameters('reagent', new FormData(), schemaWith(['cartridges']), '2vIu0fzsbqzkZ7_Zjj3h2', null);
		expect(Object.keys(r.runTimeParameterValues).filter((k) => k.includes('_offset_'))).toEqual([]);
		expect(r.labwareOffsets).toEqual([]);
	});
});

describe('reagent `cartridges` comes from the record (B07 2026-11-03: the page posted 0)', () => {
	const schema = [{ variableName: 'cartridges', type: 'int', default: 24, min: 1, max: 24 }];
	const scanned = (n: number) => Array.from({ length: n }, (_, i) => ({ cartridgeId: `c${i + 1}`, deckPosition: i + 1 }));

	it('the scanned count on the record replaces whatever the form posted, in both maps', async () => {
		const run = { _id: 'R1', cartridgesFilled: scanned(24) };
		const r = await computeRunParameters('reagent', formOf({ param_cartridges: '0' }), schema, 'rb', null, run);
		expect(r.runTimeParameterValues.cartridges).toBe(24);
		expect(r.protocolParameters.cartridges).toBe(24);
		const partial = { _id: 'R2', cartridgesFilled: scanned(9) };
		const p = await computeRunParameters('reagent', formOf({ param_cartridges: '24' }), schema, 'rb', null, partial);
		expect(p.runTimeParameterValues.cartridges).toBe(9);
	});

	it('no record, or a wax run → the posted value as before', async () => {
		const none = await computeRunParameters('reagent', formOf({ param_cartridges: '0' }), schema, 'rb', null);
		expect(none.runTimeParameterValues.cartridges).toBe(0);
		const wax = await computeRunParameters('wax', formOf({ param_cartridges: '3' }), schema, 'rb', null, { _id: 'W1', cartridgeIds: ['c1'] });
		expect(wax.runTimeParameterValues.cartridges).toBe(3);
	});

	it('a reagent run with nothing scanned is refused before the robot is touched', async () => {
		db.reagent.set('R0', { _id: 'R0', robot: { _id: 'rb', name: 'B07' }, cartridgesFilled: [] });
		const r = await startPrepare('reagent', formOf({ runId: 'R0', opentronsProtocolId: 'p1' }), USER, 'queue');
		expect(isActionFail(r)).toBe(true);
		expect((r as any).fail.status).toBe(400);
		expect((r as any).fail.error).toMatch(/no scanned cartridges/);
		expect(db.writes.filter((w) => w.model === 'reagent')).toEqual([]);
	});
});

describe('diluent run-time parameters come from the record (DILUENT-FILL-1)', () => {
	const schema = [
		{ variableName: 'pipette', type: 'str', default: 'p1000' },
		{ variableName: 'src_1_tubes', type: 'int', default: 40 },
		{ variableName: 'src_2_tubes', type: 'int', default: 0 },
		{ variableName: 'src_3_tubes', type: 'int', default: 0 },
		{ variableName: 'src_1_ml', type: 'float', default: 0 },
		{ variableName: 'src_2_ml', type: 'float', default: 0 },
		{ variableName: 'src_3_ml', type: 'float', default: 0 },
		{ variableName: 'diluent_vol', type: 'float', default: 104.5 },
		{ variableName: 'tubes_per_trip', type: 'int', default: 8 }
	];
	const run = {
		_id: 'D1',
		robot: { _id: 'rb', name: 'B14' },
		pipette: 'p1000',
		diluentVolumeUl: 104.5,
		tubesPerTrip: 8,
		deckConfirmedAt: new Date(),
		sources: [
			{ well: 'A1', reagentLotId: 'lot1', tubesPlanned: 40, loadedMl: 6 },
			{ well: 'A2', reagentLotId: 'lot2', tubesPlanned: 13, loadedMl: 3 },
			{ well: 'A3', tubesPlanned: 0, loadedMl: 0 }
		]
	};

	it('the record decides every parameter; the posted form is ignored', async () => {
		const r = await computeRunParameters(
			'diluent',
			formOf({ param_src_1_tubes: '1', param_diluent_vol: '190', param_pipette: 'p300' }),
			schema, 'rb', null, run
		);
		expect(r.runTimeParameterValues).toMatchObject({
			pipette: 'p1000', diluent_vol: 104.5, tubes_per_trip: 8,
			src_1_tubes: 40, src_1_ml: 6, src_2_tubes: 13, src_2_ml: 3, src_3_tubes: 0, src_3_ml: 0
		});
		expect(r.protocolParameters.src_1_tubes).toBe(40);
	});

	it('a short source is refused before the robot is touched, with the minimum in the message', async () => {
		db.diluent.set('D0', { ...run, _id: 'D0', sources: [{ well: 'A1', reagentLotId: 'lot1', tubesPlanned: 40, loadedMl: 3 }] });
		const r = await startPrepare('diluent', formOf({ runId: 'D0', opentronsProtocolId: 'p1' }), USER, 'queue');
		expect(isActionFail(r)).toBe(true);
		expect((r as any).fail.error).toMatch(/A1: 3 mL loaded but 40 tubes need at least 5.51 mL/);
	});

	it('an unconfirmed deck is refused', async () => {
		db.diluent.set('D2', { ...run, _id: 'D2', deckConfirmedAt: undefined });
		const r = await startPrepare('diluent', formOf({ runId: 'D2', opentronsProtocolId: 'p1' }), USER, 'queue');
		expect(isActionFail(r)).toBe(true);
		expect((r as any).fail.error).toMatch(/Confirm the deck is loaded/);
	});
});
