import { describe, expect, it } from 'vitest';
import {
	durationText,
	parseViewEvent,
	piVideoLine,
	piVideoRow,
	settingsText,
	viewLine,
	viewRow,
	type PiVideoEvent
} from './video-events';
import { groupOfKind } from './move-types';
import { kindTitle } from './move-log';

const at = '2026-12-03T22:11:00.000Z';

describe('text', () => {
	it('formats durations and settings', () => {
		expect(durationText(69)).toBe('1 min 9 s');
		expect(durationText(45.4)).toBe('45 s');
		expect(durationText(3720)).toBe('1 h 2 min');
		expect(settingsText({ res: '480p', fps_cap: 30, kbps_setting: 500 })).toBe('480p 30 fps 0.5 Mbit/s');
		expect(settingsText({ res: '720p', fps_cap: 15, kbps_setting: null })).toBe('720p 15 fps Auto Bitrate');
		expect(settingsText({ res: '720p', fps_cap: 30, kbps_setting: null, ceiling_setting: 3000 })).toBe(
			'720p 30 fps Auto Bitrate Ceiling 3 Mbit/s'
		);
		expect(settingsText({ res: '720p', fps_cap: 30, kbps_setting: 1000, ceiling_setting: 3000 })).toBe(
			'720p 30 fps 1 Mbit/s'
		);
	});
});

describe('Pi events', () => {
	it('stream_end: reason, numbers, temperature rise; a normal close is ok', () => {
		const e: PiVideoEvent = {
			id: 'b1-7', at, kind: 'stream_end', camera: 'external', res: '480p', fps_cap: 30, kbps_setting: 500,
			reason: 'viewer_closed', seconds: 69, avg_fps: 29.8, avg_kbps: 513, encoder_cpu_pct: 14.2,
			temp_start: 68.9, temp_end: 73.2, temp_peak: 73.8, temp_rise_c_per_min: 3.74, frames_short: 0, write_wait_s: 0, client: 'c1'
		};
		const row = piVideoRow(e, { client: 'c1', from: '/manufacturing/cart-mfg/robot-arm/run', movedBy: { _id: 'u1', username: 'alejandro' } })!;
		expect(row._id).toBe('video-b1-7');
		expect(row.kind).toBe('video_stream_end');
		expect(row.ok).toBe(true);
		expect(row.durationMs).toBe(69000);
		expect(row.movedBy?.username).toBe('alejandro');
		expect(row.line).toBe(
			'Viewer Closed  480p 30 fps 0.5 Mbit/s  1 min 9 s  29.8 fps  0.51 Mbit/s  Encoder 14 %  68.9 → 73.2 °C  Peak 73.8 °C  +3.74 °C/min'
		);
	});

	it('a heat stop or encoder crash is a problem with its reason', () => {
		const row = piVideoRow({ id: 'b1-8', at, kind: 'stream_end', reason: 'encoder_exited', reason_detail: 'encoder exited', stderr: ['x264 boom'] })!;
		expect(row.ok).toBe(false);
		expect(row.error).toBe('encoder exited · x264 boom');
	});

	it('sample: Pi state, context and each stream', () => {
		const line = piVideoLine({
			id: 'b1-9', at, kind: 'sample', temp_c: 73.8, clock_mhz: 2400, service_cpu_pct: 26.3, encoder_cpu_pct: 14,
			wifi: { signal_pct: 62 }, context: { video_streams: 1, arm_session: true, loop_running: false },
			streams: [{ sid: 's', res: '480p', fps_cap: 30, kbps_setting: 500, measured_fps: 29.8, measured_kbps: 513, encoder_cpu_pct: 14 }]
		});
		expect(line).toBe(
			'73.8 °C  2400 MHz  Service 26 %  Encoders 14 %  1 Stream  Arm Session  Wi-Fi 62 %  [480p 30 fps 0.5 Mbit/s  29.8 fps  0.51 Mbit/s  Encoder 14 %]'
		);
	});

	it('refusals and throttling are problems', () => {
		const r = piVideoRow({ id: 'b1-10', at, kind: 'stream_refused', reason: 'too_hot', detail: 'Pi at 82.4 C', temp_c: 82.4, res: '720p', fps_cap: 30, repeats_before: 2 })!;
		expect(r.ok).toBe(false);
		expect(r.line).toBe('Too Hot  720p 30 fps Auto Bitrate  82.4 °C  +2 More Before');
		expect(piVideoRow({ id: 'b1-11', at, kind: 'baseline', temp_c: 80, throttled_now: ['soft_temp_limit'] })!.ok).toBe(false);
		expect(piVideoRow({ id: 'b1-12', at, kind: 'baseline', temp_c: 60 })!.ok).toBe(true);
	});

	it('skips what it cannot place', () => {
		expect(piVideoRow({ id: '', at, kind: 'sample' })).toBeNull();
		expect(piVideoRow({ id: 'x', at, kind: 'mystery' })).toBeNull();
		expect(piVideoRow({ id: 'x', at: 'nope', kind: 'sample' })).toBeNull();
	});
});

describe('browser events', () => {
	it('parses and rejects', () => {
		expect(parseViewEvent({ event: 'view_start', view: 'bad id!' })).toBeNull();
		expect(parseViewEvent({ event: 'nope', view: 'v1' })).toBeNull();
		const b = parseViewEvent({ event: 'view_start', view: 'v1', client: 'c1', res: '480p', fps: 30, kbps: 500, route: 'tailnet', page: '/x', extra: 1 })!;
		expect(b.res).toBe('480p');
		expect(b.route).toBe('tailnet');
		expect(parseViewEvent({ event: 'view_end', view: 'v1', res: '999p', route: 'evil' })!.res).toBeNull();
	});

	it('view_end line and ok-ness', () => {
		const b = parseViewEvent({
			event: 'view_end', view: 'v1', client: 'c1', res: '480p', fps: 30, kbps: 500, reason: 'tab_hidden',
			durationMs: 69000, framesDrawn: 2039, firstFrameMs: 820, keyframeWaits: 0, bytes: 4175396
		})!;
		expect(viewLine(b)).toBe('Tab In Background  480p 30 fps 0.5 Mbit/s  1 min 9 s  2039 Frames Drawn  First Frame 0.8 s  4.2 MB');
		const row = viewRow(b, { _id: 'r1', at: new Date(at), user: { _id: 'u1', username: 'alejandro' } });
		expect(row.ok).toBe(true);
		expect(row.kind).toBe('video_view_end');
		const err = viewRow(parseViewEvent({ event: 'view_end', view: 'v1', reason: 'error', error: 'HTTP 503' })!, { _id: 'r2', at: new Date(at), user: null });
		expect(err.ok).toBe(false);
		expect(err.error).toBe('HTTP 503');
	});
});

describe('Movement Log wiring', () => {
	it('every video kind has a group and a title', () => {
		for (const k of ['video_stream_start', 'video_stream_end', 'video_sample', 'video_cooldown', 'video_baseline', 'video_service_start', 'video_refused', 'video_auth_refused', 'video_view_start', 'video_view_end', 'video_view_fallback']) {
			expect(groupOfKind('video', k)?.device).toBe('video');
			expect(kindTitle(k)).not.toBe(k);
		}
	});
});

describe('transport', () => {
	it('stream_start names the WebSocket route', () => {
		expect(piVideoLine({ id: 'b1-20', at, kind: 'stream_start', res: '480p', fps_cap: 30, kbps_setting: 500, route: 'tunnel', transport: 'ws' })).toBe(
			'480p 30 fps 0.5 Mbit/s  Cloudflare Tunnel  WebSocket'
		);
	});
});
