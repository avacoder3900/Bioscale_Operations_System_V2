/**
 * Bridge quiet (ot2-bridge 1.7.3): while a Step Program run is active the bridge
 * posts no heartbeat, so its beat goes stale. A fresh step runner on an active
 * run then reports the robot busy, never Offline. Models are mocked; no DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = {
	beats: {} as Record<string, any>,
	runners: {} as Record<string, any>,
	runnerReads: [] as string[]
};

const chain = (v: unknown) => {
	const q: any = { sort: () => q, select: () => q, lean: () => q, catch: () => Promise.resolve(v), then: (f: any, r: any) => Promise.resolve(v).then(f, r) };
	return q;
};

vi.mock('$lib/server/db', () => ({
	ScannerEvent: { findOne: (f: any) => chain(db.beats[f.deviceId] ?? null) },
	Ot2BridgeCommand: { findOne: () => chain(null) },
	StepProgramRunner: {
		findById: (id: string) => {
			db.runnerReads.push(id);
			return chain(db.runners[id] ?? null);
		}
	}
}));
vi.mock('./proxy', () => ({
	bridgeDeviceIdForRobot: (r: { name?: string }) => {
		const m = (r.name ?? '').match(/\b([A-Z]\d{2})\b/);
		return m ? `ot2-${m[1].toLowerCase()}-bridge` : 'unknown-bridge';
	}
}));

import { getRobotsHealth, stepRunHealth, stepRunnerDeviceIdFor, computeHealth, STEP_RUNNER_FRESH_MS } from './health';

const ROBOT = { _id: 'r7', name: 'OT-2 B07' };
const ago = (ms: number) => new Date(Date.now() - ms);
const okMeta = { health: { name: 'x' }, engine: { engineOk: true, protocolRun: null, maintenanceRun: null } };

beforeEach(() => {
	db.beats = {};
	db.runners = {};
	db.runnerReads = [];
});

describe('stepRunnerDeviceIdFor', () => {
	it('maps the bridge slot to the runner device', () => {
		expect(stepRunnerDeviceIdFor('ot2-b07-bridge')).toBe('ot2-b07-steprunner');
		expect(stepRunnerDeviceIdFor('unknown-bridge')).toBeNull();
	});
});

describe('stepRunHealth (pure)', () => {
	const offline = computeHealth(okMeta, 120_000);
	const now = Date.now();
	it('a fresh runner on an active run turns Offline into busy, same shape', () => {
		const h = stepRunHealth(offline, { lastSeenAt: new Date(now - 5000), state: 'running', runId: 'run1' }, now)!;
		expect(h).toMatchObject({ status: 'busy', label: 'Running Step Program', bridgeOnline: true, serverOk: true, engineOk: true, lastBeatMsAgo: 5000 });
		expect(Object.keys(h).sort()).toEqual(Object.keys(offline).sort());
	});
	it('paused / preflight / stopping count as active', () => {
		for (const state of ['paused', 'preflight', 'stopping']) {
			expect(stepRunHealth(offline, { lastSeenAt: new Date(now), state, runId: 'r' }, now)?.status).toBe('busy');
		}
	});
	it('keeps Offline when the runner is stale, idle, has no run, or is missing', () => {
		expect(stepRunHealth(offline, { lastSeenAt: new Date(now - STEP_RUNNER_FRESH_MS - 1), state: 'running', runId: 'r' }, now)).toBeNull();
		expect(stepRunHealth(offline, { lastSeenAt: new Date(now), state: 'idle', runId: null }, now)).toBeNull();
		expect(stepRunHealth(offline, { lastSeenAt: new Date(now), state: 'running', runId: null }, now)).toBeNull();
		expect(stepRunHealth(offline, null, now)).toBeNull();
	});
	it('never replaces a reading that is not Offline', () => {
		const ready = computeHealth(okMeta, 1000);
		expect(stepRunHealth(ready, { lastSeenAt: new Date(now), state: 'running', runId: 'r' }, now)).toBeNull();
	});
});

describe('getRobotsHealth with a quiet bridge', () => {
	it('stale bridge + fresh runner on a run → busy, Running Step Program', async () => {
		db.beats['ot2-b07-bridge'] = { receivedAt: ago(5 * 60_000), metadata: okMeta };
		db.runners['ot2-b07-steprunner'] = { lastSeenAt: ago(4000), state: 'running', runId: 'run1' };
		const h = (await getRobotsHealth([ROBOT])).r7;
		expect(h.status).toBe('busy');
		expect(h.label).toBe('Running Step Program');
		expect(h.bridgeOnline).toBe(true);
	});
	it('stale bridge + idle runner → still Offline', async () => {
		db.beats['ot2-b07-bridge'] = { receivedAt: ago(5 * 60_000), metadata: okMeta };
		db.runners['ot2-b07-steprunner'] = { lastSeenAt: ago(4000), state: 'idle', runId: null };
		expect((await getRobotsHealth([ROBOT])).r7.status).toBe('offline');
	});
	it('no bridge beat ever + fresh runner on a run → busy', async () => {
		db.runners['ot2-b07-steprunner'] = { lastSeenAt: ago(1000), state: 'paused', runId: 'run2' };
		expect((await getRobotsHealth([ROBOT])).r7.status).toBe('busy');
	});
	it('a fresh bridge beat is used as before and the runner row is not read', async () => {
		db.beats['ot2-b07-bridge'] = { receivedAt: ago(2000), metadata: okMeta };
		db.runners['ot2-b07-steprunner'] = { lastSeenAt: ago(1000), state: 'running', runId: 'run1' };
		expect((await getRobotsHealth([ROBOT])).r7.status).toBe('ready');
		expect(db.runnerReads).toEqual([]);
	});
});
