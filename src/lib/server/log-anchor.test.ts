import { describe, it, expect } from 'vitest';
import { anchorLogLines } from './log-anchor';
import { toSnapshotEntries, safeDate } from './timeline-snapshot';

const T = (iso: string) => new Date(iso).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('anchorLogLines', () => {
	it('single boot: newest line sits at the upload time, the rest count back', () => {
		const r = anchorLogLines(
			[
				{ ms: 0, message: '======== UPLOAD METADATA ========' },
				{ ms: 1_000_000, message: 'Publishing validate cartridge, abc' },
				{ ms: 2_660_000, message: 'Publishing upload test, /cache/abc' },
				{ ms: 2_670_000, message: '---- END MONITOR ----' }
			],
			'2026-11-16T21:11:55Z'
		);
		expect(r.segments).toBe(1);
		expect(iso(r.lines[3].at)).toBe('2026-11-16T21:11:55.000Z');
		expect(iso(r.lines[2].at)).toBe('2026-11-16T21:11:45.000Z');
		expect(iso(r.lines[1].at)).toBe('2026-11-16T20:44:05.000Z');
		// the metadata block is written at upload time, not at boot
		expect(iso(r.lines[0].at)).toBe('2026-11-16T21:11:55.000Z');
		expect(r.lines.some((l) => l.approx)).toBe(false);
	});

	it('two boots in one upload: the old boot is NOT measured from the new boot’s upload time', () => {
		// The 0211 case of 11/12: boot #4 ran 2,711 s and died in ERROR_STATE at ~15:19; the unit was
		// power-cycled at 18:51 and this one upload carried both sessions.
		const lines = [
			{ ms: 0, message: '======== UPLOAD METADATA ========' },
			{ ms: 2_676_255, message: 'Publishing upload test, /cache/8c2e' },
			{ ms: 2_706_083, message: 'Test upload timeout - no response from cloud' },
			{ ms: 2_711_164, message: '---- END MONITOR ----' },
			{ ms: 33_015, message: '======== SESSION START ========' },
			{ ms: 33_016, message: 'Time: 2026-11-12T18:51:24Z' },
			{ ms: 45_455, message: '---- END MONITOR ----' }
		];
		// boot #4's own earlier upload fixed that boot's origin: ms 0 == 14:33:42
		const prev = { origin: T('2026-11-12T14:33:42Z'), maxMs: 104_000 };
		const r = anchorLogLines(lines, '2026-11-12T18:51:43Z', prev);
		expect(r.segments).toBe(2);
		// new boot: its own clock (18:51:24 at ms 33,016) puts the last line 6.5 s before the
		// upload was received — the upload took that long to arrive, so the clock is used
		expect(iso(r.lines[6].at)).toBe('2026-11-12T18:51:36.439Z');
		// old boot: 14:33:42 + 2,706 s = 15:18:48 — hours before the upload, where it really happened
		expect(iso(r.lines[2].at)).toBe('2026-11-12T15:18:48.083Z');
		expect(r.lines[2].approx).toBe(false);
		// the old single-origin rule would have put it at 18:51:43 - (2,711,164 - 2,706,083) ms
		expect(r.lines[2].at).toBeLessThan(T('2026-11-12T18:00:00Z'));
	});

	it('an older boot with its own "Time:" line uses the device clock', () => {
		const r = anchorLogLines(
			[
				{ ms: 11_543, message: '======== SESSION START ========' },
				{ ms: 11_604, message: 'Time: 2026-11-16T19:38:41Z' },
				{ ms: 60_000, message: 'Cloud connection restored' },
				{ ms: 16_855, message: '======== SESSION START ========' },
				{ ms: 16_893, message: 'Time: 2026-11-16T19:41:07Z' },
				{ ms: 20_000, message: '---- END MONITOR ----' }
			],
			'2026-11-16T19:41:11Z'
		);
		expect(r.segments).toBe(2);
		expect(iso(r.lines[1].at)).toBe('2026-11-16T19:38:41.000Z');
		expect(iso(r.lines[2].at)).toBe('2026-11-16T19:39:29.396Z');
		expect(r.lines[2].approx).toBe(false);
	});

	it('an older boot with nothing to anchor it is packed before the next one and flagged', () => {
		const r = anchorLogLines(
			[
				{ ms: 500_000, message: 'Heater temp: 44.9 C' },
				{ ms: 510_000, message: 'Removal detected' },
				{ ms: 30_000, message: 'I2C bus started' },
				{ ms: 40_000, message: '---- END MONITOR ----' }
			],
			'2026-11-16T20:00:40Z'
		);
		expect(r.lines[0].approx).toBe(true);
		expect(r.lines[1].approx).toBe(true);
		expect(r.lines[2].approx).toBe(false);
		// order is preserved: the old boot ends before the new one starts
		expect(r.lines[1].at).toBeLessThan(r.lines[2].at);
		expect(r.lines[0].at).toBeLessThan(r.lines[1].at);
	});

	it('a held-up upload: the device clock wins over "newest line = upload time"', () => {
		// booted offline, last line at 34 s, upload only went out at ~104 s
		const r = anchorLogLines(
			[
				{ ms: 33_015, message: '======== SESSION START ========' },
				{ ms: 33_016, message: 'Time: 2026-11-12T14:34:17Z' },
				{ ms: 34_329, message: '---- END MONITOR ----' }
			],
			'2026-11-12T14:35:27Z'
		);
		expect(iso(r.lines[1].at)).toBe('2026-11-12T14:34:17.000Z');
	});

	it('ignores an unset device clock', () => {
		const r = anchorLogLines(
			[
				{ ms: 10_000, message: 'Time: 2000-01-01T00:00:10Z' },
				{ ms: 20_000, message: 'done' }
			],
			'2026-11-16T20:00:20Z'
		);
		expect(iso(r.lines[1].at)).toBe('2026-11-16T20:00:20.000Z');
	});

	it('empty upload', () => {
		expect(anchorLogLines([], '2026-11-16T20:00:00Z').lines).toEqual([]);
		expect(anchorLogLines(null, '2026-11-16T20:00:00Z').segments).toBe(0);
	});
});

describe('toSnapshotEntries', () => {
	it('orders oldest first across all four sources and never keeps credential lines', () => {
		const snap = toSnapshotEntries([
			{ timestamp: '2026-11-16T20:15:39.000Z', source: 'event', data: { eventType: 'upload-test', eventData: { big: 'x'.repeat(5000) } } },
			{ timestamp: '2026-11-16T20:15:36.000Z', source: 'firmware', data: { ms: 100, message: 'Publishing upload test, /cache/abc', firmwareVersion: 110, bootCount: 1 } },
			{ timestamp: '2026-11-16T20:15:40.000Z', source: 'webhook', data: { eventName: 'upload-test', status: 'SUCCESS', processingTimeMs: 900 } },
			{ timestamp: '2026-11-16T20:15:37.000Z', source: 'firmware', data: { ms: 101, message: 'WiFi password: hunter2', firmwareVersion: 110 } },
			{ timestamp: '2026-11-16T20:00:00.000Z', source: 'crash', data: { bootCount: 3, lastCheckpoint: 22, lastCheckpointName: 'CP_WEBHOOK_RESPONSE_RECEIVED', crashCategory: 'CLOUD' } },
			{ timestamp: '2026-11-16T19:00:00.000Z', source: 'firmware', data: { ms: 5, message: 'old boot tail', approxTime: true, firmwareVersion: 109 } }
		]);
		expect(snap.entries.map((e) => e.src)).toEqual(['fw', 'crash', 'fw', 'ev', 'hook']);
		expect(snap.entries.some((e) => /hunter2/.test(e.text))).toBe(false);
		expect(snap.counts).toMatchObject({ fw: 2, ev: 1, hook: 1, crash: 1, approx: 1 });
		expect(snap.entries[0].approx).toBe(true);
		expect(snap.firmwareVersions).toEqual([109, 110]);
		// oversized event payloads are clipped, not stored whole
		expect(String((snap.entries[3].d as any).data).length).toBeLessThan(1600);
		expect(snap.truncated).toBe(false);
	});
});

describe('safeDate', () => {
	it('turns model nonsense into undefined instead of an Invalid Date', () => {
		expect(safeDate('11-12 15:18:16')?.getTime()).toSatisfy((v: number | undefined) => v === undefined || Number.isFinite(v));
		expect(safeDate('not a date')).toBeUndefined();
		expect(safeDate('')).toBeUndefined();
		expect(safeDate(undefined)).toBeUndefined();
		expect(safeDate('2026-11-12T15:18:16Z')?.toISOString()).toBe('2026-11-12T15:18:16.000Z');
	});
});
