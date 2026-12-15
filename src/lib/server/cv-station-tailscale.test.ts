import { describe, expect, it } from 'vitest';
import { stationTailscaleWarnings } from './cv-station-tailscale';

const now = new Date('2026-12-15T18:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000);
const fresh = { lastSeenAt: ago(10_000), status: 'online' };

function warn(tailscale: object | null, station: object = fresh) {
	return stationTailscaleWarnings([{ name: 'CV Station 2', ...station, tailscale } as never], now);
}

describe('stationTailscaleWarnings', () => {
	it('says nothing for a station without a watchdog report', () => {
		expect(warn(null)).toEqual([]);
		expect(warn({})).toEqual([]);
	});

	it('says nothing when on Tailscale with a far expiry or none', () => {
		expect(warn({ state: 'Running', online: true, keyExpiry: inDays(100), reportedAt: ago(60_000) })).toEqual([]);
		expect(warn({ state: 'Running', online: true, keyExpiry: null, reportedAt: ago(60_000) })).toEqual([]);
	});

	it('warns 14 days ahead of expiry, counting whole days', () => {
		const base = { state: 'Running', online: true, reportedAt: ago(60_000) };
		expect(warn({ ...base, keyExpiry: inDays(14) })).toEqual(['⚠ CV Station 2 Tailscale Login Expires In 14 Days']);
		expect(warn({ ...base, keyExpiry: inDays(15) })).toEqual([]);
		expect(warn({ ...base, keyExpiry: inDays(0.5) })).toEqual(['⚠ CV Station 2 Tailscale Login Expires In 1 Day']);
		expect(warn({ ...base, keyExpiry: inDays(-1) })).toEqual(['⚠ CV Station 2 Tailscale Login Expires Today']);
	});

	it('warns when logged out or off Tailscale', () => {
		expect(warn({ state: 'NeedsLogin', online: false, reportedAt: ago(60_000) })).toEqual([
			'⚠ CV Station 2 Is Logged Out Of Tailscale'
		]);
		expect(warn({ state: 'Running', online: false, reportedAt: ago(60_000) })).toEqual(['⚠ CV Station 2 Is Off Tailscale']);
		expect(warn({ state: 'Stopped', online: false, reportedAt: ago(60_000) })).toEqual(['⚠ CV Station 2 Is Off Tailscale']);
	});

	it('flags a quiet watchdog only while the station itself is up', () => {
		const stale = { state: 'Running', online: true, reportedAt: ago(30 * 60_000) };
		expect(warn(stale)).toEqual(['⚠ CV Station 2 Tailscale Watchdog Not Reporting']);
		expect(warn(stale, { lastSeenAt: ago(60 * 60_000), status: 'online' })).toEqual([]);
	});
});
