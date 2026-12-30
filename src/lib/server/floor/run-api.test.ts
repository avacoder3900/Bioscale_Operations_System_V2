/**
 * The Run page's floor writes (Floor Write API Wave 2, 2026-12-11): on the floor
 * Start, Control, Recover, the force reset's records and Next Tip go to the cloud
 * as runs.* (a stale queued run ended first with runs.finishRun); off the floor
 * nothing is sent and the caller runs the cloud's own code.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ floor: true, stale: [] as { _id: string }[] }));
vi.mock('./config', () => ({ floorEnabled: () => h.floor }));
vi.mock('$lib/server/step-program/runs', () => ({ staleQueuedRuns: async () => h.stale }));
vi.mock('$lib/server/step-program/service', () => ({
	StepProgramError: class StepProgramError extends Error {
		constructor(
			public status: number,
			message: string
		) {
			super(message);
		}
	}
}));

import { floorApiControl, floorApiNextTip, floorApiRecover, floorApiResetRunRecords, floorApiStart } from './run-api';

type Sent = { permission: string; req: { target?: { id: string }; data: unknown } };
function sender(answers: Record<string, unknown> = {}) {
	const sent: Sent[] = [];
	const send = vi.fn(async (permission: string, req: Sent['req']) => {
		sent.push({ permission, req });
		const a = answers[permission];
		if (a instanceof Error) return { ok: false as const, status: 409, error: a.message };
		return { ok: true as const, result: a ?? {} };
	});
	return { sent, send };
}

const VIEW = { _id: 'run1', status: 'queued' };

beforeEach(() => {
	h.floor = true;
	h.stale = [];
});

describe('on the floor', () => {
	it('Start ends each stale queued run, then starts, never queued', async () => {
		h.stale = [{ _id: 'old1' }, { _id: 'old2' }];
		const { sent, send } = sender({ 'runs.startRun': { stepRun: VIEW } });
		expect(await floorApiStart({ robotId: 'robot-b14', carts: 2, tiprackRefilled: false }, send)).toEqual(VIEW);
		expect(sent).toEqual([
			{ permission: 'runs.finishRun', req: { target: { id: 'old1' }, data: {} } },
			{ permission: 'runs.finishRun', req: { target: { id: 'old2' }, data: {} } },
			{ permission: 'runs.startRun', req: { data: { robotId: 'robot-b14', carts: 2, tiprackRefilled: false } } }
		]);
	});

	it('a refusal comes back as the cloud said it', async () => {
		const { send } = sender({ 'runs.startRun': new Error('Step Program Run Active') });
		await expect(floorApiStart({ robotId: 'robot-b14', carts: 1, tiprackRefilled: false }, send)).rejects.toMatchObject({ status: 409, message: 'Step Program Run Active' });
	});

	it('Control, Recover, the reset and Next Tip each send one runs.* call', async () => {
		const { sent, send } = sender({
			'runs.controlRun': { stepRun: VIEW },
			'runs.recoverRun': { stepRun: null },
			'runs.nextTip': { well: 'B3', index: 17, robotName: 'B07' }
		});
		expect(await floorApiControl('run1', 'pause', send)).toEqual(VIEW);
		expect(await floorApiRecover('robot-b14', send)).toEqual({ stepRun: null });
		await floorApiResetRunRecords('robot-b14', send);
		expect(await floorApiNextTip('robot-b14', 'B3', send)).toMatchObject({ well: 'B3' });
		expect(sent.map((s) => [s.permission, s.req])).toEqual([
			['runs.controlRun', { target: { id: 'run1' }, data: { action: 'pause' } }],
			['runs.recoverRun', { data: { robotId: 'robot-b14', what: 'stepRuns' } }],
			['runs.recoverRun', { data: { robotId: 'robot-b14', what: 'runRecords' } }],
			['runs.nextTip', { data: { robotId: 'robot-b14', well: 'B3' } }]
		]);
	});
});

describe('off the floor (Vercel)', () => {
	it('sends nothing: the caller runs the cloud code as before', async () => {
		h.floor = false;
		h.stale = [{ _id: 'old1' }];
		const { send } = sender();
		expect(await floorApiStart({ robotId: 'robot-b14', carts: 1, tiprackRefilled: false }, send)).toBeNull();
		expect(await floorApiControl('run1', 'stop', send)).toBeNull();
		expect(await floorApiRecover('robot-b14', send)).toBeNull();
		expect(await floorApiResetRunRecords('robot-b14', send)).toBeNull();
		expect(await floorApiNextTip('robot-b14', 'B3', send)).toBeNull();
		expect(send).not.toHaveBeenCalled();
	});
});
