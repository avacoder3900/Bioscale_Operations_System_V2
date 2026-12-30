import { describe, expect, it } from 'vitest';
import { toRunnerArmLink, RUNNER_LINK_FRESH_MS } from './arm-link';

const NOW = Date.parse('2026-12-09T22:40:30Z');
const row = (o: Record<string, unknown> = {}) => ({
	_id: 'ot2-b07-steprunner',
	lastSeenAt: new Date(NOW - 2000),
	state: 'running',
	runId: 'run1',
	robot: { name: 'OT2CEP20200217B07' },
	armLink: { up: true, rttMs: 9 },
	...o
});

describe('toRunnerArmLink', () => {
	it('an active runner with a fresh heartbeat gives its cable link', () => {
		expect(toRunnerArmLink(row(), NOW)).toEqual({
			deviceId: 'ot2-b07-steprunner',
			robotName: 'OT2CEP20200217B07',
			runId: 'run1',
			state: 'running',
			up: true,
			rttMs: 9,
			seenAt: new Date(NOW - 2000).toISOString()
		});
	});
	it('a down link is reported as down', () => {
		expect(toRunnerArmLink(row({ armLink: { up: false, rttMs: null } }), NOW)?.up).toBe(false);
	});
	it('paused and stopping count; idle and ended do not', () => {
		expect(toRunnerArmLink(row({ state: 'paused' }), NOW)).not.toBeNull();
		expect(toRunnerArmLink(row({ state: 'stopping' }), NOW)).not.toBeNull();
		expect(toRunnerArmLink(row({ state: 'idle' }), NOW)).toBeNull();
		expect(toRunnerArmLink(row({ state: 'completed' }), NOW)).toBeNull();
		expect(toRunnerArmLink(row({ state: null }), NOW)).toBeNull();
	});
	it('a stale heartbeat does not count', () => {
		expect(toRunnerArmLink(row({ lastSeenAt: new Date(NOW - RUNNER_LINK_FRESH_MS - 1) }), NOW)).toBeNull();
	});
	it('no armLink in the heartbeat is unknown, not up', () => {
		expect(toRunnerArmLink(row({ armLink: null }), NOW)?.up).toBeNull();
	});
	it('no row is null', () => {
		expect(toRunnerArmLink(null, NOW)).toBeNull();
	});
});
