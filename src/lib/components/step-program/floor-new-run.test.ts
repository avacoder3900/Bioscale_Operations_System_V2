import { describe, expect, it } from 'vitest';
import { floorNewRunId } from './floor-path';

const now = 1_000_000;
const health = (runner: Record<string, unknown> | null, ok = true) => ({ ok, runner });

describe('floorNewRunId: the Mac page picks up a run started elsewhere', () => {
	it('returns a fresh, running run the page is not showing', () => {
		expect(floorNewRunId(health({ runId: 'r2', state: 'running', ageMs: 2_000, lastSeenAt: now - 2_000 }), 'r1', now)).toBe('r2');
		expect(floorNewRunId(health({ runId: 'r2', state: 'preflight', ageMs: 500 }), null, now)).toBe('r2');
	});
	it('ignores the run already shown', () => {
		expect(floorNewRunId(health({ runId: 'r1', state: 'running', ageMs: 1_000 }), 'r1', now)).toBeNull();
	});
	it('ignores an ended run', () => {
		for (const state of ['completed', 'stopped', 'failed']) expect(floorNewRunId(health({ runId: 'r2', state, ageMs: 1_000 }), null, now)).toBeNull();
	});
	it('ignores a runner that has gone quiet', () => {
		expect(floorNewRunId(health({ runId: 'r2', state: 'running', ageMs: 60_000 }), null, now)).toBeNull();
		expect(floorNewRunId(health({ runId: 'r2', state: 'running', lastSeenAt: now - 60_000 }), null, now)).toBeNull();
	});
	it('ignores no helper, no runner, or no run', () => {
		expect(floorNewRunId(null, null, now)).toBeNull();
		expect(floorNewRunId(health({ runId: 'r2', state: 'running', ageMs: 1 }, false), null, now)).toBeNull();
		expect(floorNewRunId(health(null), null, now)).toBeNull();
		expect(floorNewRunId(health({ runId: null, state: null, ageMs: 1 }), null, now)).toBeNull();
	});
});
