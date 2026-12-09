/**
 * Runner events → Movement Log rows (STEP-PROGRAM-1 §9.2). Pure.
 */
import { describe, it, expect } from 'vitest';
import { cleanEvents, eventRowId, eventToMoveRow } from './events';
import type { RunnerEvent } from '$lib/step-program/types';

const RUN = { _id: 'run1', robot: { _id: 'robot-b14', name: 'OT-2 B14' } };
const NOW = new Date('2026-12-04T12:00:00.000Z');

describe('cleanEvents', () => {
	it('keeps well-formed events once per seq, sorted; drops the rest', () => {
		const r = cleanEvents([
			{ seq: 3, at: '2026-12-04T12:00:03Z', track: 'ot2', stepId: 'a', kind: 'step_start', ok: true },
			{ seq: 1, at: '2026-12-04T12:00:01Z', track: 'runner', stepId: null, kind: 'run_state', ok: true, detail: { state: 'running' } },
			{ seq: 3, at: 'x', track: 'ot2', stepId: 'dup', kind: 'step_end', ok: true },
			{ seq: 0, kind: 'note' },
			{ seq: 4, kind: 'bogus' },
			{ seq: 2.5, kind: 'note' },
			null
		]);
		if ('error' in r) throw new Error(r.error);
		expect(r.events.map((e) => e.seq)).toEqual([1, 3]);
		expect(r.events[1].stepId).toBe('a');
		expect(r.dropped).toBe(5);
	});
	it('refuses a non-array and a batch over 200', () => {
		expect(cleanEvents({})).toEqual({ error: 'events must be an array' });
		expect(cleanEvents(Array.from({ length: 201 }, (_, i) => ({ seq: i + 1, kind: 'note' })))).toHaveProperty('error');
	});
});

describe('eventToMoveRow', () => {
	it('robot_command → device ot2, kind = commandType, params, the robot timestamps and duration', () => {
		const e: RunnerEvent = {
			seq: 7,
			at: '2026-12-04T12:00:07.000Z',
			track: 'ot2',
			stepId: 'ot2.c1.fill.b1.h1.down',
			kind: 'robot_command',
			ok: true,
			durationMs: 420,
			detail: {
				robotCommandId: 'cmd-1',
				command: {
					id: 'cmd-1',
					commandType: 'moveToCoordinates',
					status: 'succeeded',
					intent: 'setup',
					params: { pipetteId: 'p', coordinates: { x: 1, y: 2, z: 3 }, forceDirect: true },
					startedAt: '2026-12-04T12:00:06.500Z',
					completedAt: '2026-12-04T12:00:06.920Z'
				}
			}
		};
		const row = eventToMoveRow(RUN, e, NOW);
		expect(row).toMatchObject({
			_id: 'sp-run1-7',
			device: 'ot2',
			kind: 'moveToCoordinates',
			from: 'Step Runner',
			runId: 'run1',
			seq: 7,
			robot: { _id: 'robot-b14', name: 'OT-2 B14' },
			what: 'ot2.c1.fill.b1.h1.down',
			ok: true,
			durationMs: 420,
			commandId: 'cmd-1',
			intent: 'setup',
			params: { pipetteId: 'p', coordinates: { x: 1, y: 2, z: 3 }, forceDirect: true }
		});
		expect(row.at).toEqual(new Date('2026-12-04T12:00:06.500Z'));
		expect(row.endAt).toEqual(new Date('2026-12-04T12:00:06.920Z'));
		expect(String(row.line)).toContain('Move To');
	});
	it('a failed robot command is not ok and carries the robot error', () => {
		const row = eventToMoveRow(
			RUN,
			{ seq: 8, at: '', track: 'ot2', stepId: 's', kind: 'robot_command', ok: true, detail: { command: { commandType: 'aspirateInPlace', status: 'failed', error: { detail: 'Plunger stalled' }, params: { volume: 5 } } } },
			NOW
		);
		expect(row.ok).toBe(false);
		expect(row.error).toBe('Plunger stalled');
		expect(row.at).toEqual(NOW);
	});
	it('arm_call → device arm; anything else → device link, kind step_runner_<kind>', () => {
		const arm = eventToMoveRow(RUN, { seq: 9, at: '2026-12-04T12:00:09Z', track: 'arm', stepId: 'arm.grab', kind: 'arm_call', ok: true, detail: { method: 'POST', path: '/replay/start', status: 200, ms: 31 } }, NOW);
		expect(arm).toMatchObject({ device: 'arm', kind: 'step_runner_arm_call', durationMs: 31, line: 'Step Runner  POST /replay/start  200  31 ms' });
		const cart = eventToMoveRow(RUN, { seq: 10, at: '2026-12-04T12:00:10Z', track: 'ot2', stepId: 'c', kind: 'cart', ok: true, detail: { cart: 2, barcode: 'ABC', decision: 'fill' } }, NOW);
		expect(cart).toMatchObject({ _id: eventRowId('run1', 10), device: 'link', kind: 'step_runner_cart', cart: 2, line: 'Cart 2  ABC  Fill' });
		const state = eventToMoveRow(RUN, { seq: 11, at: '2026-12-04T12:00:11Z', track: 'runner', stepId: null, kind: 'run_state', ok: false, detail: { state: 'failed', reason: 'Arm Did Not Arrive' } }, NOW);
		expect(state).toMatchObject({ device: 'link', kind: 'step_runner_run_state', ok: false, line: 'Run Failed  Arm Did Not Arrive' });
	});
	it('caps a huge event on the row', () => {
		const row = eventToMoveRow(RUN, { seq: 12, at: '', track: 'runner', stepId: null, kind: 'note', ok: true, detail: { text: 'x'.repeat(10_000) } }, NOW);
		expect(JSON.stringify(row.detail).length).toBeLessThan(5000);
	});
});
