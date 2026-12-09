/**
 * Robot software version recording (STEP-PROGRAM-1 §9.5): first sighting,
 * unchanged, a change logged once, the warning text, and that nothing ever
 * throws into a heartbeat.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/db', async () => {
	const { fakeModels } = await import('./__tests__/fake-db');
	return { connectDB: async () => {}, ...fakeModels(['RobotSoftwareVersion']) };
});
vi.mock('$lib/server/services/robot-link/resolve-robot', () => ({ robotIdForDevice: async (d: string) => (d === 'ot2-b14-bridge' ? 'robot-b14' : null) }));

import { RobotSoftwareVersion } from '$lib/server/db';
import type { FakeModel } from './__tests__/fake-db';
import {
	recordRobotSoftwareVersion,
	recordSoftwareFromBridgeHeartbeat,
	resetSoftwareVersionCache,
	versionFromHealth,
	versionLabel,
	versionWarning
} from './software-version';

const M = RobotSoftwareVersion as unknown as FakeModel;
const T0 = new Date('2026-12-04T10:00:00Z');
const later = (s: number) => new Date(T0.getTime() + s * 1000);

beforeEach(() => {
	M.reset();
	resetSoftwareVersionCache();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('versionFromHealth / label / warning', () => {
	it('reads api_version and system_version; nothing else counts', () => {
		expect(versionFromHealth({ api_version: '7.0.2', system_version: '1.4.6', name: 'x' })).toEqual({ api: '7.0.2', system: '1.4.6' });
		expect(versionFromHealth({ status: 'ok' })).toBeNull();
		expect(versionFromHealth(null)).toBeNull();
		expect(versionLabel({ api: '7.0.2', system: '1.4.6' })).toBe('7.0.2 (System 1.4.6)');
		expect(versionLabel({ api: '7.0.2', system: null })).toBe('7.0.2');
	});
	it('warns only while current differs from first', () => {
		expect(versionWarning({ first: { api: '7.0.2', system: null }, current: { api: '7.0.2', system: null } })).toBeNull();
		expect(versionWarning({ first: { api: '7.0.2', system: null }, current: { api: '7.1.0', system: null } })).toBe('Robot Software Changed: 7.0.2 → 7.1.0');
		expect(versionWarning(null)).toBeNull();
	});
});

describe('recordRobotSoftwareVersion', () => {
	it('first sighting creates the row; the same version again is a no-op; a change is pushed once', async () => {
		expect(await recordRobotSoftwareVersion('robot-b14', { api: '7.0.2', system: null }, T0, 'bridge')).toBe('first');
		expect(M.get('robot-b14')).toMatchObject({ first: { api: '7.0.2' }, current: { api: '7.0.2' }, changes: [] });
		expect(await recordRobotSoftwareVersion('robot-b14', { api: '7.0.2', system: null }, later(10), 'runner')).toBe('same');
		expect(await recordRobotSoftwareVersion('robot-b14', { api: '7.1.0', system: null }, later(20), 'runner')).toBe('changed');
		const doc = M.get('robot-b14')!;
		expect(doc.current.api).toBe('7.1.0');
		expect(doc.first.api).toBe('7.0.2');
		expect(doc.changes).toHaveLength(1);
		expect(doc.changes[0]).toMatchObject({ from: { api: '7.0.2' }, to: { api: '7.1.0' }, source: 'runner' });
		expect(versionWarning(doc)).toBe('Robot Software Changed: 7.0.2 → 7.1.0');
		// Another instance (empty cache) seeing the new version: no second change.
		resetSoftwareVersionCache();
		expect(await recordRobotSoftwareVersion('robot-b14', { api: '7.1.0', system: null }, later(30), 'bridge')).toBe('same');
		expect(M.get('robot-b14')!.changes).toHaveLength(1);
	});
	it('nothing to record without a robot or a version', async () => {
		expect(await recordRobotSoftwareVersion(null, { api: '7', system: null }, T0, 'bridge')).toBe('skipped');
		expect(await recordRobotSoftwareVersion('r', null, T0, 'bridge')).toBe('skipped');
	});
	it('a database failure is reported, never thrown', async () => {
		M.failNext.create = new Error('atlas down');
		await expect(recordRobotSoftwareVersion('robot-b14', { api: '7', system: null }, T0, 'bridge')).resolves.toBe('error');
	});
});

describe('recordSoftwareFromBridgeHeartbeat', () => {
	it('maps the bridge device to its robot and records metadata.health', async () => {
		await recordSoftwareFromBridgeHeartbeat('ot2-b14-bridge', { health: { api_version: '7.0.2', system_version: '1.4.6' } }, T0);
		expect(M.get('robot-b14')?.current).toMatchObject({ api: '7.0.2', system: '1.4.6' });
	});
	it('an unknown device or a heartbeat without health writes nothing and does not throw', async () => {
		await recordSoftwareFromBridgeHeartbeat('ot2-zz-bridge', { health: { api_version: '7' } }, T0);
		await recordSoftwareFromBridgeHeartbeat('ot2-b14-bridge', undefined, T0);
		expect(M.all()).toHaveLength(0);
	});
});
