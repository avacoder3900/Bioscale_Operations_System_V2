/**
 * The runner long-poll waits (run-watch.ts) through runnerControl and
 * runnerAssignment: a change wakes the wait at once, the deadline answers
 * null, the stream is closed on every exit, a missing or failing stream falls
 * back to the slow re-read, and a waiting call costs only a few reads.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
	/** What StepProgramRun.collection.watch does in this test. */
	watch: null as null | ((pipeline: object[], opts: object) => unknown),
	pipelines: [] as object[][]
}));

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	const m = fakeModels(['StepProgramRun', 'StepProgramRunner', 'WaxFillingRun', 'RobotArmMove', 'AuditLog', 'CartridgeRecord', 'BimsAnomaly']);
	(m.StepProgramRun as any).collection = {
		watch: (pipeline: object[], opts: object) => {
			h.pipelines.push(pipeline);
			if (!h.watch) throw new Error('not a replica set');
			return h.watch(pipeline, opts);
		}
	};
	return { connectDB: async () => {}, generateId: () => `id${Math.random()}`, ...m };
});

import * as db from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import { runnerAssignment, runnerControl } from './runner';
import { FALLBACK_READ_MS, SAFETY_READ_MS, STREAM_OPEN_MS, controlPipeline } from './run-watch';

const M = db as unknown as Record<string, FakeModel>;
const DEVICE = 'ot2-b14-steprunner';

/** A change stream in iterator mode: next() waits for change(); close() ends a waiting next(). */
class FakeStream {
	closed = 0;
	failOpen = false;
	silentOpen = false;
	private ready: (() => void) | null = null;
	private started = false;
	private buffered = 0;
	private waiter: { res: (v: unknown) => void; rej: (e: unknown) => void } | null = null;
	once(ev: string, fn: () => void) {
		if (ev === 'resumeTokenChanged') this.ready = fn;
	}
	next(): Promise<unknown> {
		if (!this.started) {
			this.started = true;
			if (this.failOpen) return Promise.reject(new Error('$changeStream stage is only supported on replica sets'));
			if (!this.silentOpen) this.ready?.();
		}
		if (this.closed) return Promise.reject(new Error('ChangeStream is closed'));
		if (this.buffered) {
			this.buffered--;
			return Promise.resolve({ operationType: 'update' });
		}
		return new Promise((res, rej) => (this.waiter = { res, rej }));
	}
	change() {
		if (this.waiter) {
			const w = this.waiter;
			this.waiter = null;
			w.res({ operationType: 'update' });
		} else this.buffered++;
	}
	fail() {
		const w = this.waiter;
		this.waiter = null;
		w?.rej(new Error('stream died'));
	}
	async close() {
		this.closed++;
		const w = this.waiter;
		this.waiter = null;
		w?.rej(new Error('ChangeStream is closed'));
	}
}

let stream: FakeStream;
const reads = (op: string) => M.StepProgramRun.calls.filter((c) => c.op === op).length;
const pushControl = (seq: number, action = 'pause') => {
	const d = M.StepProgramRun.docs.get('r1')!;
	d.control = [...(d.control ?? []), { seq, action, ackedAt: null }];
	d.controlSeq = seq;
};

/** Settles a pending call's promise state without letting time pass. */
async function state<T>(p: Promise<T>): Promise<'pending' | { v: T }> {
	let out: 'pending' | { v: T } = 'pending';
	p.then((v) => (out = { v }));
	await vi.advanceTimersByTimeAsync(0);
	return out;
}

beforeEach(() => {
	vi.useFakeTimers();
	stream = new FakeStream();
	h.watch = () => stream;
	h.pipelines = [];
	M.StepProgramRun.reset([{ _id: 'r1', deviceId: DEVICE, status: 'running', control: [], controlSeq: 0 }]);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('runnerControl on a change stream', () => {
	it('answers promptly when a control arrives during the wait, with two reads', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(await state(p)).toBe('pending');
		pushControl(1);
		stream.change();
		expect(await state(p)).toEqual({ v: { seq: 1, action: 'pause' } });
		expect(reads('findById')).toBe(2);
		expect(stream.closed).toBe(1);
		expect(h.pipelines[0]).toEqual(controlPipeline('r1'));
	});

	it('times out with null after the wait; only the start read and the 5 s safety reads', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(19_900);
		expect(await state(p)).toBe('pending');
		await vi.advanceTimersByTimeAsync(200);
		expect(await p).toBeNull();
		// The old loop re-read every 300 ms: ~67 reads.
		expect(reads('findById')).toBe(20_000 / SAFETY_READ_MS);
		expect(stream.closed).toBe(1);
	});

	it('reads after the stream is open, so a control saved meanwhile is answered at once', async () => {
		h.watch = () => {
			pushControl(1, 'stop');
			return stream;
		};
		expect(await state(runnerControl(DEVICE, 'r1', 0, 20_000))).toEqual({ v: { seq: 1, action: 'stop' } });
		expect(reads('findById')).toBe(1);
		expect(stream.closed).toBe(1);
	});

	it('a safety read finds a control whose change was missed', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(1_000);
		pushControl(1);
		await vi.advanceTimersByTimeAsync(SAFETY_READ_MS - 1_000);
		expect(await state(p)).toEqual({ v: { seq: 1, action: 'pause' } });
		expect(stream.closed).toBe(1);
	});

	it('a run that ends while waiting answers null at once', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(500);
		M.StepProgramRun.docs.get('r1')!.status = 'stopped';
		stream.change();
		expect(await state(p)).toEqual({ v: null });
		expect(stream.closed).toBe(1);
	});

	it('an aborted request ends the wait and closes the stream', async () => {
		const ac = new AbortController();
		const p = runnerControl(DEVICE, 'r1', 0, 20_000, ac.signal);
		await vi.advanceTimersByTimeAsync(2_000);
		ac.abort();
		expect(await state(p)).toEqual({ v: null });
		expect(stream.closed).toBe(1);
		expect(reads('findById')).toBe(1);
	});

	it('a refusal on a re-read still closes the stream', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		const caught = p.catch((e) => e);
		await vi.advanceTimersByTimeAsync(500);
		M.StepProgramRun.docs.get('r1')!.deviceId = 'ot2-r04-steprunner';
		stream.change();
		await vi.advanceTimersByTimeAsync(0);
		expect(String(await caught)).toMatch(/Run Belongs To Another Device/);
		expect(stream.closed).toBe(1);
	});

	it('refuses an unknown device before opening a stream', async () => {
		await expect(runnerControl('bogus', 'r1', 0, 20_000)).rejects.toThrow('Unknown Device');
		expect(h.pipelines).toHaveLength(0);
	});

	it('waitMs 0 reads once and opens no stream', async () => {
		pushControl(1);
		expect(await runnerControl(DEVICE, 'r1', 0, 0)).toEqual({ seq: 1, action: 'pause' });
		expect(await runnerControl(DEVICE, 'r1', 1, 0)).toBeNull();
		expect(h.pipelines).toHaveLength(0);
		expect(reads('findById')).toBe(2);
	});
});

describe('runnerControl without a change stream', () => {
	it('falls back to the slow re-read when watch throws', async () => {
		h.watch = null;
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(3_000);
		pushControl(1);
		expect(await state(p)).toBe('pending');
		await vi.advanceTimersByTimeAsync(2 * FALLBACK_READ_MS - 3_000);
		expect(await state(p)).toEqual({ v: { seq: 1, action: 'pause' } });
		expect(reads('findById')).toBe(3);
	});

	it('falls back when the stream fails to open (not a replica set), and closes it', async () => {
		stream.failOpen = true;
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(20_100);
		expect(await p).toBeNull();
		expect(stream.closed).toBe(1);
		expect(reads('findById')).toBe(20_000 / FALLBACK_READ_MS);
	});

	it('falls back when the stream never opens in time, and closes it', async () => {
		stream.silentOpen = true;
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(STREAM_OPEN_MS - 100);
		expect(reads('findById')).toBe(0);
		await vi.advanceTimersByTimeAsync(200);
		expect(stream.closed).toBe(1);
		expect(reads('findById')).toBe(1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await p).toBeNull();
	});

	it('a stream that dies mid-wait is closed and the wait goes on polling slowly', async () => {
		const p = runnerControl(DEVICE, 'r1', 0, 20_000);
		await vi.advanceTimersByTimeAsync(1_000);
		stream.fail();
		await vi.advanceTimersByTimeAsync(0);
		expect(stream.closed).toBe(1);
		const before = reads('findById');
		pushControl(1);
		await vi.advanceTimersByTimeAsync(FALLBACK_READ_MS);
		expect(await state(p)).toEqual({ v: { seq: 1, action: 'pause' } });
		expect(reads('findById')).toBe(before + 1);
		expect(stream.closed).toBe(1);
	});
});

describe('runnerAssignment on a change stream', () => {
	const queued = { _id: 'q1', deviceId: DEVICE, status: 'queued', programJson: '{}', stamp: 's', controlSeq: 0, assignedAt: null, startedAt: new Date(), createdAt: new Date() };

	it('hands out a run queued during the wait at once, with few reads', async () => {
		M.StepProgramRun.reset([]);
		const p = runnerAssignment(DEVICE, 20_000);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(await state(p)).toBe('pending');
		M.StepProgramRun.docs.set('q1', { ...queued });
		stream.change();
		const got = await state(p);
		expect(got).not.toBe('pending');
		expect((got as { v: any }).v).toMatchObject({ runId: 'q1', stamp: 's' });
		// reap's find + the start read + the woken read
		expect(reads('find') + reads('findOne')).toBe(3);
		expect(stream.closed).toBe(1);
		expect(JSON.stringify(h.pipelines[0])).toContain(DEVICE);
	});

	it('times out with null and closes the stream', async () => {
		M.StepProgramRun.reset([]);
		const p = runnerAssignment(DEVICE, 20_000);
		await vi.advanceTimersByTimeAsync(20_100);
		expect(await p).toBeNull();
		expect(reads('findOne')).toBe(20_000 / SAFETY_READ_MS);
		expect(stream.closed).toBe(1);
	});

	it('falls back to the slow re-read when watch throws', async () => {
		h.watch = null;
		M.StepProgramRun.reset([]);
		const p = runnerAssignment(DEVICE, 20_000);
		await vi.advanceTimersByTimeAsync(1_000);
		M.StepProgramRun.docs.set('q1', { ...queued });
		await vi.advanceTimersByTimeAsync(FALLBACK_READ_MS);
		expect((await p)?.runId).toBe('q1');
		expect(reads('findOne')).toBe(2);
	});
});
