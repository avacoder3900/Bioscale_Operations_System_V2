/**
 * The floor mirror (LOCAL-FIRST-1-C, "Down: The Mirror"): change events onto
 * filtered copies, the full compare, the saved resume token, and the refusal of
 * writes to mirrored collections.
 */
import { describe, it, expect, vi } from 'vitest';
import { applyChange, fullCompare, isLostResume, Mirror, MirrorWorker, mirrorStateId, streamPipeline, SYNC_STATE } from './mirror';
import { MIRROR_NAMES, MIRROR_SPECS, type MirrorSpec } from './mirror-spec';
import { FloorMirrorWriteError, MIRRORED_NAMES, mirrorWritable, readOnly, writable } from './db';
import { matches } from '$lib/server/step-program/__tests__/fake-db';
import { FakeFloorDb, FakeSource } from './__tests__/fake-floor-db';

const spec = (name: string): MirrorSpec => MIRROR_SPECS.find((s) => s.name === name)!;
const CARTS = spec('cartridge_records');
const RUNS = spec('step_program_runs');
const CYCLES = spec('bucket_cycles');
const T1 = new Date('2026-12-11T10:00:00Z');
const T2 = new Date('2026-12-11T10:05:00Z');

const ev = (op: string, id: string, doc?: Record<string, unknown> | null, token = `tok-${id}-${op}`) => ({
	_id: token,
	operationType: op,
	documentKey: { _id: id },
	...(doc !== undefined ? { fullDocument: doc } : {})
});

describe('the mirrored collections', () => {
	it('are the ones the floor answers read, under their model collection names', () => {
		expect(MIRROR_NAMES).toEqual(['step_program_runs', 'cartridge_records', 'bucket_cycles']);
	});

	it('each code filter agrees with its query', () => {
		const docs = [
			{ status: 'backing' },
			{ status: 'wax_filling' },
			{ status: 'open' },
			{ status: 'closed' },
			{ status: 'queued' },
			{ status: 'running' },
			{ status: 'paused' },
			{ status: 'completed' },
			{ status: 'failed' },
			{}
		];
		for (const s of MIRROR_SPECS) for (const d of docs) expect(s.matches(d), `${s.name} ${JSON.stringify(d)}`).toBe(matches(d, s.query));
	});

	it('the run copy leaves out the program text, in the stream and the compare', () => {
		expect(streamPipeline(RUNS)).toEqual([{ $unset: ['fullDocument.programJson'] }]);
	});
});

describe('applyChange', () => {
	it('stores an insert in the filter and leaves out excluded fields', async () => {
		const db = new FakeFloorDb();
		const local = db.collection('step_program_runs');
		expect(await applyChange(RUNS, local, ev('insert', 'r1', { _id: 'r1', status: 'queued', programJson: 'x'.repeat(10) }))).toBe('upsert');
		expect(local.rows()).toEqual([{ _id: 'r1', status: 'queued' }]);
	});

	it('does not store an insert outside the filter', async () => {
		const local = new FakeFloorDb().collection('cartridge_records');
		expect(await applyChange(CARTS, local, ev('insert', 'c1', { _id: 'c1', status: 'wax_filled' }))).toBe('delete');
		expect(local.rows()).toEqual([]);
	});

	it('replaces on an update that stays in the filter', async () => {
		const local = new FakeFloorDb().collection('cartridge_records');
		await applyChange(CARTS, local, ev('insert', 'c1', { _id: 'c1', status: 'backing', n: 1 }));
		await applyChange(CARTS, local, ev('update', 'c1', { _id: 'c1', status: 'backing', n: 2 }));
		expect(local.rows()).toEqual([{ _id: 'c1', status: 'backing', n: 2 }]);
	});

	it('deletes a cart that leaves backing (a filtered copy)', async () => {
		const local = new FakeFloorDb().collection('cartridge_records');
		await applyChange(CARTS, local, ev('insert', 'c1', { _id: 'c1', status: 'backing' }));
		expect(await applyChange(CARTS, local, ev('update', 'c1', { _id: 'c1', status: 'wax_filling' }))).toBe('delete');
		expect(local.rows()).toEqual([]);
	});

	it('deletes a run that ends, and a bucket pass that closes', async () => {
		const db = new FakeFloorDb();
		await applyChange(RUNS, db.collection('step_program_runs'), ev('insert', 'r1', { _id: 'r1', status: 'running' }));
		await applyChange(RUNS, db.collection('step_program_runs'), ev('update', 'r1', { _id: 'r1', status: 'completed' }));
		await applyChange(CYCLES, db.collection('bucket_cycles'), ev('insert', 'b1', { _id: 'b1', status: 'open' }));
		await applyChange(CYCLES, db.collection('bucket_cycles'), ev('replace', 'b1', { _id: 'b1', status: 'closed' }));
		expect(db.collection('step_program_runs').rows()).toEqual([]);
		expect(db.collection('bucket_cycles').rows()).toEqual([]);
	});

	it('deletes on a delete event, and on an update whose document is gone', async () => {
		const local = new FakeFloorDb().collection('cartridge_records');
		await applyChange(CARTS, local, ev('insert', 'c1', { _id: 'c1', status: 'backing' }));
		await applyChange(CARTS, local, ev('insert', 'c2', { _id: 'c2', status: 'backing' }));
		expect(await applyChange(CARTS, local, ev('delete', 'c1'))).toBe('delete');
		expect(await applyChange(CARTS, local, ev('update', 'c2', null))).toBe('delete');
		expect(local.rows()).toEqual([]);
	});

	it('asks for a resync on drop, rename and invalidate', async () => {
		const local = new FakeFloorDb().collection('cartridge_records');
		for (const op of ['drop', 'rename', 'invalidate', 'dropDatabase']) expect(await applyChange(CARTS, local, { _id: 't', operationType: op })).toBe('resync');
	});
});

describe('fullCompare', () => {
	it('copies new and changed documents, keeps unchanged ones, deletes what left the filter', async () => {
		const source = new FakeFloorDb();
		const local = new FakeFloorDb();
		const src = source.collection('cartridge_records');
		const dst = local.collection('cartridge_records');
		await src.insertMany([
			{ _id: 'same', status: 'backing', updatedAt: T1 },
			{ _id: 'changed', status: 'backing', updatedAt: T2, v: 2 },
			{ _id: 'new', status: 'backing', updatedAt: T1 },
			{ _id: 'left', status: 'wax_filling', updatedAt: T2 }
		]);
		await dst.insertMany([
			{ _id: 'same', status: 'backing', updatedAt: T1, local: true },
			{ _id: 'changed', status: 'backing', updatedAt: T1, v: 1 },
			{ _id: 'left', status: 'backing', updatedAt: T1 },
			{ _id: 'deleted', status: 'backing', updatedAt: T1 }
		]);
		const r = await fullCompare(CARTS, src, dst);
		expect(r).toEqual({ fetched: 2, deleted: 2, total: 3 });
		const byId = Object.fromEntries(dst.rows().map((d) => [d._id, d]));
		expect(Object.keys(byId).sort()).toEqual(['changed', 'new', 'same']);
		expect(byId.same.local).toBe(true); // not fetched again
		expect(byId.changed.v).toBe(2);
	});

	it('leaves the excluded fields out of fetched documents', async () => {
		const source = new FakeFloorDb();
		const local = new FakeFloorDb();
		await source.collection('step_program_runs').insertOne({ _id: 'r1', status: 'running', programJson: '{}', updatedAt: T1 });
		await fullCompare(RUNS, source.collection('step_program_runs'), local.collection('step_program_runs'));
		expect(local.collection('step_program_runs').rows()).toEqual([{ _id: 'r1', status: 'running', updatedAt: T1 }]);
	});
});

describe('MirrorWorker', () => {
	function setup() {
		const source = new FakeSource();
		const local = new FakeFloorDb();
		return { source, local };
	}

	it('saves the resume token after each event and resumes from it next time', async () => {
		const { source, local } = setup();
		await source.collection('cartridge_records').insertOne({ _id: 'c0', status: 'backing', updatedAt: T1 });
		source.nextEvents = [ev('insert', 'c1', { _id: 'c1', status: 'backing', updatedAt: T2 }, 'tok1')];
		const w1 = new MirrorWorker(CARTS, source, local);
		source.onEmpty = () => void w1.stop();
		await w1.session();
		expect(local.collection('cartridge_records').rows().map((d) => d._id).sort()).toEqual(['c0', 'c1']);
		expect((await local.collection(SYNC_STATE).findOne({ _id: mirrorStateId('cartridge_records') }))?.resumeToken).toBe('tok1');
		expect(source.opened[0].opts.resumeAfter).toBeUndefined();

		// A new process: resumes after tok1.
		source.nextEvents = [ev('update', 'c1', { _id: 'c1', status: 'wax_filling', updatedAt: T2 }, 'tok2')];
		const w2 = new MirrorWorker(CARTS, source, local);
		source.onEmpty = () => void w2.stop();
		await w2.session();
		expect(source.opened[1].opts.resumeAfter).toBe('tok1');
		expect(local.collection('cartridge_records').rows().map((d) => d._id)).toEqual(['c0']);
		expect((await local.collection(SYNC_STATE).findOne({ _id: mirrorStateId('cartridge_records') }))?.resumeToken).toBe('tok2');
	});

	it('a token too old to resume from is dropped, a fresh stream opened and the copy rebuilt', async () => {
		const { source, local } = setup();
		await local.collection(SYNC_STATE).insertOne({ _id: mirrorStateId('cartridge_records'), resumeToken: 'ancient' });
		await local.collection('cartridge_records').insertOne({ _id: 'stale', status: 'backing', updatedAt: T1 });
		await source.collection('cartridge_records').insertOne({ _id: 'c9', status: 'backing', updatedAt: T1 });
		source.openErrors = [Object.assign(new Error('Resume of change stream was not possible'), { code: 286 })];
		const w = new MirrorWorker(CARTS, source, local);
		source.onEmpty = () => void w.stop();
		await w.session();
		expect(source.opened.map((o) => o.opts.resumeAfter)).toEqual(['ancient', undefined]);
		expect(local.collection('cartridge_records').rows().map((d) => d._id)).toEqual(['c9']);
	});

	it('is ready only after its compare and a live stream; a stream error is not ready', async () => {
		const { source, local } = setup();
		let now = 1_000_000;
		const w = new MirrorWorker(CARTS, source, local, { now: () => now });
		expect(w.ready()).toBe(false);
		source.onEmpty = () => void w.stop();
		await w.session();
		expect(w.ready()).toBe(true);
		now += 31_000;
		expect(w.ready()).toBe(false);
	});

	it('a drop rebuilds the copy from a fresh stream', async () => {
		const { source, local } = setup();
		await source.collection('cartridge_records').insertOne({ _id: 'c1', status: 'backing', updatedAt: T1 });
		source.nextEvents = [{ _id: 'tokd', operationType: 'drop' }];
		const w = new MirrorWorker(CARTS, source, local);
		await w.session();
		expect(w.ready()).toBe(false);
		expect((await local.collection(SYNC_STATE).findOne({ _id: mirrorStateId('cartridge_records') }))?.resumeToken).toBeNull();
	});

	it('tells the bus about each applied change', async () => {
		const { source, local } = setup();
		source.nextEvents = [ev('insert', 'r1', { _id: 'r1', status: 'queued' })];
		const m = new Mirror([RUNS], source, local);
		const seen = vi.fn();
		m.events.on('change', seen);
		source.onEmpty = () => void m.workers[0].stop();
		await m.workers[0].session();
		expect(seen).toHaveBeenCalledWith('step_program_runs');
	});

	it('isLostResume knows the history-lost and bad-token errors only', () => {
		expect(isLostResume({ code: 286 })).toBe(true);
		expect(isLostResume({ code: 260 })).toBe(true);
		expect(isLostResume({ codeName: 'ChangeStreamHistoryLost' })).toBe(true);
		expect(isLostResume(new Error('connection reset'))).toBe(false);
	});
});

describe('writes to mirrored collections are refused', () => {
	it('every mirrored name is refused by writable(); floor-owned ones are not', () => {
		const db = new FakeFloorDb();
		for (const name of MIRROR_NAMES) {
			expect(MIRRORED_NAMES.has(name)).toBe(true);
			expect(() => writable(db, name)).toThrow(FloorMirrorWriteError);
		}
		for (const name of ['floor_outbox', 'floor_sync_state', 'floor_event_ids', 'floor_cart_checks', 'floor_runner_heartbeats']) expect(() => writable(db, name)).not.toThrow();
	});

	it('a read-only handle reads and refuses every write method', async () => {
		const db = new FakeFloorDb();
		await db.collection('cartridge_records').insertOne({ _id: 'c1', status: 'backing' });
		const ro = readOnly(db, 'cartridge_records') as any;
		expect(await ro.findOne({ _id: 'c1' })).toEqual({ _id: 'c1', status: 'backing' });
		for (const m of ['insertOne', 'insertMany', 'updateOne', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndUpdate']) expect(() => ro[m]({})).toThrow(FloorMirrorWriteError);
		expect(db.collection('cartridge_records').rows()).toEqual([{ _id: 'c1', status: 'backing' }]);
	});

	it('only the applier key opens a mirrored collection for writing', () => {
		const db = new FakeFloorDb();
		expect(() => mirrorWritable(db, 'cartridge_records', Symbol('floor-mirror-applier'))).toThrow(FloorMirrorWriteError);
	});
});
