/**
 * Floor Write API Wave 3, Robot Arm (2026-12-11): runs.openFillLot and
 * runs.applyBatchNote. Every write is a helper call on one record by _id, an
 * edit keeps its prior value in history, cart records only get a note added,
 * and on the floor the Run page's Setup and Save Note send these calls and
 * write nothing themselves.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ floor: false, perms: ['manufacturing:write'] as string[] }));

vi.mock('$lib/server/db', async () => {
	const { FakeModel } = await import('../step-program/__tests__/fake-db');
	const { fillLotDay } = await import('../step-program/__tests__/fake-fill-lots');
	/** fake-db's model, plus the slice the floor API helpers read (collection name, schema, returnDocument). */
	class ApiFake extends FakeModel {
		collection: { collectionName: string };
		schema = { path: () => ({}), pathType: () => 'real' };
		constructor(name: string) {
			super(name);
			this.collection = { collectionName: name };
		}
		findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, opts: { new?: boolean; returnDocument?: string } = {}) {
			return super.findOneAndUpdate(filter, update, { new: opts.new ?? opts.returnDocument === 'after' });
		}
	}
	const names = ['ReagentBatchRecord', 'CartridgeRecord', 'FillLot', 'ReagentSetLot', 'AssayDefinition', 'User', 'AuditLog', 'History'];
	let n = 0;
	return {
		connectDB: async () => {},
		generateId: () => `id${++n}`,
		NON_CALIBRATED_LOT_LABEL: 'non-calibrated',
		NON_CALIBRATED_REAGENT_LOT: 'non-calibrated',
		fillLotDay,
		fillLotNumber: (d: Date, seq: number) => `FL-${fillLotDay(d)}-${String(seq).padStart(3, '0')}`,
		findOrOpenDayFillLot: async () => {
			throw new Error('the floor never opens a fill lot itself');
		},
		...Object.fromEntries(names.map((x) => [x, new ApiFake(x)]))
	};
});
vi.mock('$lib/server/floor/config', () => ({ floorEnabled: () => h.floor, floorRunsEnabled: () => false }));

import * as db from '$lib/server/db';
import type { FakeModel } from '../step-program/__tests__/fake-db';
import { createHelpers } from './helpers';
import type { FloorPermission } from './define';
import { armRuns, applyBatchNote, openFillLot } from './permissions/arm-runs';
import { getPermission } from './registry';
import { _setFloorSender, withFloorActor } from '../floor/api-write';
import { applyBatchNoteToRun, resolveFillLotPick, type StoredFillLotChoice } from '../manufacturing/fill-lot-choice';

const M = db as unknown as Record<string, FakeModel & { calls: { op: string; args: any[] }[] }>;
// 2026-12-10 in the lab's day (America/Chicago).
const NOW = new Date('2026-12-11T03:00:00Z');
const NONE: StoredFillLotChoice = { fillLotDay: null, fillLotId: null, fillLotNumber: null, reagentLotId: null, reagentLotNumber: null };

async function run(p: FloorPermission, raw: unknown, o: { target?: string; requestId?: string } = {}) {
	const parsed = p.schema.safeParse(raw);
	if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => i.path.join('.') || i.code).join(', ')}`);
	const requestId = o.requestId ?? 'req-0000000001';
	const actor = { verified: true as const, userId: 'u1', username: 'alice' };
	const helpers = createHelpers({ session: null, device: 'imac', actor, requestId, permission: p.name, operators: p.operators, now: NOW, AuditLog: M.AuditLog as any, History: M.History as any });
	return p.handler({ device: { id: 'imac', name: 'Lab iMac' }, actor, target: o.target ? { id: o.target } : null, data: parsed.data, requestId, permission: p.name, now: NOW, helpers }) as Promise<any>;
}

async function status(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return 'ok';
	} catch (e) {
		return `${(e as { status?: number }).status ?? 'error'} ${(e as Error).message}`;
	}
}

const WRITE_OPS = new Set(['create', 'insertMany', 'updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'bulkWrite']);
const writes = (...names: string[]) => names.flatMap((name) => M[name].calls.filter((c) => WRITE_OPS.has(c.op)).map((c) => ({ name, op: c.op, args: c.args })));

beforeEach(() => {
	for (const m of Object.values(M)) if (m && typeof (m as FakeModel).reset === 'function') (m as FakeModel).reset();
	h.floor = false;
	h.perms = ['manufacturing:write'];
	M.User.reset([{ _id: 'u1', username: 'alice', isActive: true, roles: [{ roleId: 'r', roleName: 'Operator', permissions: h.perms }] }]);
	M.ReagentSetLot.reset([
		{ _id: 'rl1', lotNumber: 'RL-9', status: 'active', assayId: 'a1' },
		{ _id: 'rl-old', lotNumber: 'RL-1', status: 'retired', assayId: 'a1' }
	]);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	_setFloorSender(null);
	vi.restoreAllMocks();
});

describe('registration', () => {
	it('both are in the registry, group runs, not queueable, strict', () => {
		expect(armRuns.map((p) => p.name).sort()).toEqual(['runs.applyBatchNote', 'runs.openFillLot']);
		for (const p of armRuns) {
			expect(getPermission(p.name)).toBe(p);
			expect(p.group).toBe('runs');
			expect(p.queueable).toBe(false);
			expect(p.operators).toEqual([]);
		}
		expect(openFillLot.target).toBe('none');
		expect(applyBatchNote.target).toBe('required');
		expect(openFillLot.schema.safeParse({ reagentLotId: 'rl1', assayId: '', name: '', extra: 1 }).success).toBe(false);
		expect(applyBatchNote.schema.safeParse({ noteId: 'n1', body: 'x', savedAt: NOW.toISOString(), barcodes: [], author: { _id: 'x', username: 'mallory' } }).success).toBe(false);
	});
});

describe('runs.openFillLot', () => {
	it("joins today's open fill lot for the reagent lot: nothing written", async () => {
		M.FillLot.reset([{ _id: 'fl1', fillLotNumber: 'FL-20261210-001', status: 'open', reagentLotId: 'rl1' }]);
		const r = await run(openFillLot, { reagentLotId: 'rl1', assayId: '', name: '' });
		expect(r).toMatchObject({ reused: true, fillLot: { _id: 'fl1' } });
		expect(writes('FillLot')).toEqual([]);
	});

	it("none open today: one insert, its id from the request, numbered after today's lots; a retry inserts nothing more", async () => {
		M.FillLot.reset([{ _id: 'other', fillLotNumber: 'FL-20261210-001', status: 'open', reagentLotId: 'rl2' }, { _id: 'old', fillLotNumber: 'FL-20261209-001', status: 'open', reagentLotId: 'rl1' }]);
		const r = await run(openFillLot, { reagentLotId: 'rl1', assayId: '', name: '' }, { requestId: 'req-open-0001' });
		expect(r).toMatchObject({ reused: false, fillLot: { _id: 'fl-req-open-0001', fillLotNumber: 'FL-20261210-002', reagentLotId: 'rl1', reagentLotNumber: 'RL-9', reagentLotSource: 'bims', assayId: 'a1', status: 'open', createdBy: 'alice' } });
		expect(writes('FillLot').map((w) => w.op)).toEqual(['create']);
		// Sent again (the same request): today's lot is now there, so it is joined.
		const again = await run(openFillLot, { reagentLotId: 'rl1', assayId: '', name: '' }, { requestId: 'req-open-0001' });
		expect(again).toMatchObject({ reused: true, fillLot: { _id: 'fl-req-open-0001' } });
		expect(writes('FillLot').length).toBe(1);
	});

	it("non-calibrated: the assay's non-calibrated lot", async () => {
		const r = await run(openFillLot, { reagentLotId: 'non-calibrated', assayId: 'a7', name: '' });
		expect(r.fillLot).toMatchObject({ reagentLotId: '', reagentLotNumber: '', reagentLotSource: 'non-calibrated', assayId: 'a7' });
	});

	it('a retired or unknown reagent lot, or a user without manufacturing:write, is refused and writes nothing', async () => {
		expect(await status(run(openFillLot, { reagentLotId: 'rl-old', assayId: '', name: '' }))).toBe('404 Reagent Lot Not Found Or Retired');
		expect(await status(run(openFillLot, { reagentLotId: 'nope', assayId: '', name: '' }))).toBe('404 Reagent Lot Not Found Or Retired');
		M.User.reset([{ _id: 'u1', username: 'alice', isActive: true, roles: [{ roleId: 'r', roleName: 'Viewer', permissions: ['manufacturing:read'] }] }]);
		expect(await status(run(openFillLot, { reagentLotId: 'rl1', assayId: '', name: '' }))).toBe('403 Permission Denied: Requires manufacturing:write');
		expect(writes('FillLot')).toEqual([]);
	});
});

describe('runs.applyBatchNote', () => {
	const note = { noteId: 'n2', body: 'New Note', savedAt: '2026-12-10T20:00:00.000Z' };
	const prep = (id: string, body: string) => ({ _id: id, body, phase: 'reagent_prep', author: { _id: 'u0', username: 'bob' }, createdAt: new Date('2026-12-10T10:00:00Z') });
	const other = { _id: 'q1', body: 'QC', phase: 'qc', author: { _id: 'u0', username: 'bob' }, createdAt: new Date('2026-12-10T09:00:00Z') };

	beforeEach(() => {
		M.ReagentBatchRecord.reset([{ _id: 'rb1', cartridgesFilled: [{ cartridgeId: 'C1' }, { cartridgeId: 'C2' }, { cartridgeId: 'C3' }], notes: [other, prep('n1', 'Old Note')] }]);
		M.CartridgeRecord.reset([
			{ _id: 'C1', notes: [prep('n1', 'Old Note')] },
			{ _id: 'C2', notes: [] },
			{ _id: 'C3', notes: [] }
		]);
	});

	it("the run's reagent_prep note is replaced (other phases kept, the old one in history); filled carts get it added, by id", async () => {
		const r = await run(applyBatchNote, { ...note, barcodes: ['C1', 'C2', 'C9'] }, { target: 'rb1' });
		expect(r).toEqual({ cartridgeCount: 2, added: 2 });
		const rb = (await M.ReagentBatchRecord.findById('rb1').lean()) as any;
		expect(rb.notes.map((n: any) => [n._id, n.phase])).toEqual([['q1', 'qc'], ['n2', 'reagent_prep']]);
		// The author is the signed request's user.
		expect(rb.notes[1]).toMatchObject({ body: 'New Note', author: { _id: 'u1', username: 'alice' } });
		// Add-only on carts: C1 keeps its old note until the run's end write; C3 was not reported filled.
		expect(((await M.CartridgeRecord.findById('C1').lean()) as any).notes.map((n: any) => n._id)).toEqual(['n1', 'n2']);
		expect(((await M.CartridgeRecord.findById('C2').lean()) as any).notes.map((n: any) => n._id)).toEqual(['n2']);
		expect(((await M.CartridgeRecord.findById('C3').lean()) as any).notes).toEqual([]);
		// Every write: one record by _id; carts only $push.
		const w = writes('ReagentBatchRecord', 'CartridgeRecord');
		expect(w.map((x) => [x.name, x.op, x.args[0]])).toEqual([
			['ReagentBatchRecord', 'findOneAndUpdate', { _id: 'rb1' }],
			['CartridgeRecord', 'findOneAndUpdate', { _id: 'C1' }],
			['CartridgeRecord', 'findOneAndUpdate', { _id: 'C2' }]
		]);
		for (const x of w.filter((x) => x.name === 'CartridgeRecord')) expect(Object.keys(x.args[1] as object)).toEqual(['$push']);
		const hist = (await M.History.find({}).lean()) as any[];
		expect(hist.find((x) => x.docId === 'rb1')?.before.notes.map((n: any) => n._id)).toEqual(['q1', 'n1']);
	});

	it('sent twice: the second adds nothing', async () => {
		await run(applyBatchNote, { ...note, barcodes: ['C1', 'C2'] }, { target: 'rb1' });
		const n = writes('ReagentBatchRecord', 'CartridgeRecord').length;
		const r = await run(applyBatchNote, { ...note, barcodes: ['C1', 'C2'] }, { target: 'rb1' });
		expect(r).toEqual({ cartridgeCount: 2, added: 0 });
		expect(writes('ReagentBatchRecord', 'CartridgeRecord').length).toBe(n);
	});

	it('an unknown run is refused', async () => {
		expect(await status(run(applyBatchNote, { ...note, barcodes: [] }, { target: 'rb9' }))).toBe('404 Reagent Run Not Found');
	});
});

describe('on the floor, the Run page sends these and writes nothing itself', () => {
	const sent: { permission: string; req: any }[] = [];
	const actor = { sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' };

	beforeEach(() => {
		h.floor = true;
		sent.length = 0;
		_setFloorSender(async (permission, req) => {
			sent.push({ permission, req });
			if (permission === 'runs.openFillLot') return { ok: true, result: { fillLot: { _id: 'fl-cloud' }, reused: false } };
			return { ok: true, result: { cartridgeCount: 2, added: 2 } };
		});
		M.FillLot.reset([{ _id: 'fl-cloud', fillLotNumber: 'FL-20261210-001', status: 'open', reagentLotId: 'rl1', reagentLotSource: 'bims' }]);
	});

	it("Setup's reagent lot pick: runs.openFillLot, then the lot is read back", async () => {
		const r = await withFloorActor(actor, () => resolveFillLotPick('rl1', NONE, { assayTypeId: 'a1', isResearch: false, assayChanged: false, actor: 'alice', now: NOW }));
		expect(sent).toEqual([{ permission: 'runs.openFillLot', req: { data: { reagentLotId: 'rl1', assayId: '', name: '' } } }]);
		expect(r).toMatchObject({ changed: true, choice: { fillLotId: 'fl-cloud', reagentLotId: 'rl1', reagentLotNumber: 'RL-9' } });
		expect(writes('FillLot')).toEqual([]);
	});

	it("Save Note during a run: runs.applyBatchNote on the run, with the runner's filled carts", async () => {
		M.ReagentBatchRecord.reset([{ _id: 'rb1', cartridgesFilled: [{ cartridgeId: 'C1' }, { cartridgeId: 'C2' }], notes: [] }]);
		const n = await withFloorActor(actor, () =>
			applyBatchNoteToRun('rb1', ['C1', 'C2', 'C2'], { _id: 'n2', body: 'New Note', phase: 'reagent_prep', author: { _id: 'u1', username: 'alice' }, createdAt: new Date('2026-12-10T20:00:00Z') })
		);
		expect(n).toBe(2);
		expect(sent).toEqual([
			{ permission: 'runs.applyBatchNote', req: { target: { id: 'rb1' }, data: { noteId: 'n2', body: 'New Note', savedAt: '2026-12-10T20:00:00.000Z', barcodes: ['C1', 'C2'] } } }
		]);
		expect(writes('ReagentBatchRecord', 'CartridgeRecord')).toEqual([]);
	});

	it('a refused call is the page error; nothing is written', async () => {
		_setFloorSender(async () => ({ ok: false, status: 503, error: 'Needs The Internet' }));
		const r = await withFloorActor(actor, () => resolveFillLotPick('rl1', NONE, { assayTypeId: 'a1', isResearch: false, assayChanged: false, actor: 'alice', now: NOW }));
		expect(r).toEqual({ error: 'Needs The Internet' });
		M.ReagentBatchRecord.reset([{ _id: 'rb1', cartridgesFilled: [{ cartridgeId: 'C1' }], notes: [] }]);
		await expect(
			withFloorActor(actor, () => applyBatchNoteToRun('rb1', ['C1'], { _id: 'n2', body: 'x', phase: 'reagent_prep', author: { _id: 'u1', username: 'alice' }, createdAt: NOW }))
		).rejects.toThrow('Needs The Internet');
		expect(writes('FillLot', 'ReagentBatchRecord', 'CartridgeRecord')).toEqual([]);
	});
});
