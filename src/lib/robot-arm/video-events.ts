/**
 * Arm camera video and Pi heat in the Movement Log (2026-12-03) — pure: no DB.
 *
 * Two sources write device 'video' rows to robot_arm_moves:
 *  - the arm Pi (services/robot-arm video_log.py): every encoder start / end,
 *    refusals, and Pi heat samples while streaming, for 5 min after, and every
 *    10 min otherwise. BIMS reads them from GET /cameras/video/events.
 *  - the browser (RobotArmCameraPanel): who opened the video, on which page,
 *    over which route, how many frames it drew, and when it fell back to JPEG.
 *    Posted to /api/robot-arm/video-log.
 * The Pi's rows carry the browser's `view` (one panel visit) and `client` (one
 * stream attempt) ids, so the two halves of a stream can be matched.
 *
 * Why: Alejandro tunes resolution / fps / bitrate against the fanless Pi's
 * heat, and needs a history, not the live status alone.
 */

export interface PiState {
	temp_c?: number | null;
	clock_mhz?: number | null;
	load_1m?: number | null;
	throttled_now?: string[];
	throttled_since_boot?: string[];
	service_cpu_pct?: number | null;
	encoder_cpu_pct?: number | null;
	wifi?: { ssid?: string; signal_pct?: number; freq_mhz?: number } | null;
	context?: {
		video_streams?: number;
		arm_session?: boolean | null;
		loop_running?: boolean | null;
		depth_running?: boolean | null;
		apriltag_detecting?: boolean | null;
	};
}

export interface PiStreamSnapshot {
	sid: string;
	res: string;
	fps_cap: number;
	kbps_setting?: number | null;
	ceiling_setting?: number | null;
	seconds?: number;
	measured_fps?: number | null;
	measured_kbps?: number | null;
	encoder_cpu_pct?: number | null;
	write_wait_s?: number;
}

/** One event as the Pi reports it. */
export interface PiVideoEvent extends PiState {
	id: string;
	at: string;
	kind: string;
	boot_id?: string;
	sid?: string;
	/** How the bytes travel: "http" (video.h264) or "ws" (video.ws). */
	transport?: string;
	view?: string;
	client?: string;
	route?: string;
	camera?: string;
	res?: string;
	fps_cap?: number;
	kbps_setting?: number | null;
	ceiling_setting?: number | null;
	kbps_ceiling?: number;
	out_size?: [number, number];
	camera_controls?: Record<string, number | null>;
	reason?: string;
	reason_detail?: string;
	detail?: string;
	status?: number;
	repeats_before?: number;
	seconds?: number;
	seconds_after?: number;
	frames?: number;
	bytes?: number;
	avg_fps?: number;
	avg_kbps?: number;
	frames_short?: number;
	write_wait_s?: number;
	temp_start?: number | null;
	temp_peak?: number | null;
	temp_end?: number | null;
	temp_rise_c_per_min?: number | null;
	stderr?: string[];
	streams?: PiStreamSnapshot[];
}

export interface PiVideoEventsReply {
	events: PiVideoEvent[];
	boot_id?: string;
	now?: string;
}

/** Pi event kind → row kind. */
export const PI_VIDEO_KINDS: Record<string, string> = {
	stream_start: 'video_stream_start',
	stream_end: 'video_stream_end',
	sample: 'video_sample',
	cooldown: 'video_cooldown',
	baseline: 'video_baseline',
	service_start: 'video_service_start',
	stream_refused: 'video_refused',
	auth_refused: 'video_auth_refused'
};
export const PI_VIDEO_ROW_KINDS = Object.values(PI_VIDEO_KINDS);

export const VIEW_EVENTS = ['view_start', 'view_end', 'view_fallback'] as const;
export type ViewEvent = (typeof VIEW_EVENTS)[number];
export const VIEW_ROW_KINDS = VIEW_EVENTS.map((e) => `video_${e}`);

export const VIDEO_KIND_TITLES: Record<string, string> = {
	video_stream_start: 'Stream Start',
	video_stream_end: 'Stream End',
	video_sample: 'Heat Sample',
	video_cooldown: 'Cool-Down',
	video_baseline: 'Baseline',
	video_service_start: 'Service Start',
	video_refused: 'Refused',
	video_auth_refused: 'Login Refused',
	video_view_start: 'Viewer Start',
	video_view_end: 'Viewer End',
	video_view_fallback: 'No Video'
};

const ROUTE_TITLES: Record<string, string> = { tailnet: 'Tailscale', tunnel: 'Cloudflare Tunnel', public: 'Public' };
export const routeTitle = (r: string | null | undefined): string | null => (r ? (ROUTE_TITLES[r] ?? r) : null);

const PI_END_TITLES: Record<string, string> = {
	viewer_closed: 'Viewer Closed',
	viewer_gone: 'Viewer Gone',
	heat_stop: 'Heat Stop',
	camera_stopped: 'Camera Stopped',
	camera_format_changed: 'Camera Format Changed',
	encoder_exited: 'Encoder Exited'
};
const PI_END_OK = new Set(['viewer_closed', 'viewer_gone']);

const REFUSE_TITLES: Record<string, string> = {
	too_hot: 'Too Hot',
	max_streams: 'Too Many Streams',
	no_ffmpeg: 'No ffmpeg',
	no_libx264: 'No x264',
	bad_resolution: 'Bad Resolution',
	no_camera: 'No Camera',
	no_frame: 'No Frame',
	encoder_failed: 'Encoder Failed'
};

/** Why the browser stopped a video attempt. */
export const VIEW_END_TITLES: Record<string, string> = {
	settings_changed: 'Settings Changed',
	paused: 'Paused',
	tab_hidden: 'Tab In Background',
	panel_hidden: 'Panel Hidden',
	left_page: 'Left Page',
	page_closed: 'Page Closed',
	stream_ended: 'Pi Ended Stream',
	error: 'Error'
};
const VIEW_END_OK = new Set(['settings_changed', 'paused', 'tab_hidden', 'panel_hidden', 'left_page', 'page_closed']);

const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join('  ');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** "1 h 2 min", "1 min 9 s", "45 s". */
export function durationText(seconds: number | null | undefined): string | null {
	const s = num(seconds);
	if (s === null) return null;
	const t = Math.round(s);
	if (t >= 3600) return `${Math.floor(t / 3600)} h ${Math.floor((t % 3600) / 60)} min`;
	if (t >= 60) return `${Math.floor(t / 60)} min ${t % 60} s`;
	return `${t} s`;
}

export const bitrateText = (kbps: number | null | undefined): string =>
	num(kbps) ? `${Math.round((kbps as number) / 100) / 10} Mbit/s` : 'Auto Bitrate';

/** "480p 30 fps 0.5 Mbit/s", or "720p 30 fps Auto Bitrate Ceiling 3 Mbit/s" with an Auto Ceiling. */
export function settingsText(e: {
	res?: string;
	fps_cap?: number;
	kbps_setting?: number | null;
	ceiling_setting?: number | null;
}): string | null {
	if (!e.res) return null;
	const ceiling = !num(e.kbps_setting) && num(e.ceiling_setting) ? `Ceiling ${bitrateText(e.ceiling_setting)}` : null;
	return join(e.res, num(e.fps_cap) !== null ? `${e.fps_cap} fps` : null, bitrateText(e.kbps_setting), ceiling).replace(
		/ {2}/g,
		' '
	);
}

const tempText = (t: unknown) => (num(t) !== null ? `${(t as number).toFixed(1)} °C` : null);
const pct = (label: string, v: unknown) => (num(v) !== null ? `${label} ${Math.round(v as number)} %` : null);

/** "73.8 °C  2400 MHz  Service 26 %  Encoders 14 %  1 Stream  Arm Session  Wi-Fi 62 %  Throttled". */
export function stateText(e: PiState): string {
	const c = e.context ?? {};
	const n = num(c.video_streams);
	return join(
		tempText(e.temp_c),
		num(e.clock_mhz) !== null ? `${e.clock_mhz} MHz` : null,
		pct('Service', e.service_cpu_pct),
		num(e.encoder_cpu_pct) && (e.encoder_cpu_pct as number) > 0 ? pct('Encoders', e.encoder_cpu_pct) : null,
		n ? `${n} Stream${n === 1 ? '' : 's'}` : null,
		c.arm_session ? 'Arm Session' : null,
		c.loop_running ? 'Loop Running' : null,
		c.depth_running ? 'Depth Stream' : null,
		c.apriltag_detecting ? 'AprilTag Detection' : null,
		num(e.wifi?.signal_pct) !== null ? `Wi-Fi ${e.wifi?.signal_pct} %` : null,
		e.throttled_now?.length ? `Throttled: ${e.throttled_now.join(', ')}` : null
	);
}

function exposureText(c: Record<string, number | null> | undefined): string | null {
	if (!c) return null;
	return join(
		c.auto_exposure != null && c.auto_exposure !== 1 ? 'Auto Exposure' : null,
		c.exposure_time_absolute != null ? `Exposure ${c.exposure_time_absolute}` : null,
		c.gain != null ? `Gain ${c.gain}` : null
	);
}

/** The Movement Log line for one Pi event. */
export function piVideoLine(e: PiVideoEvent): string {
	switch (e.kind) {
		case 'stream_start':
			return join(
				settingsText(e),
				e.out_size ? `${e.out_size[0]}x${e.out_size[1]}` : null,
				routeTitle(e.route),
				e.transport === 'ws' ? 'WebSocket' : null,
				tempText(e.temp_c),
				exposureText(e.camera_controls)
			);
		case 'stream_end': {
			const temps =
				num(e.temp_start) !== null && num(e.temp_end) !== null
					? `${(e.temp_start as number).toFixed(1)} → ${(e.temp_end as number).toFixed(1)} °C`
					: tempText(e.temp_end);
			return join(
				PI_END_TITLES[e.reason ?? ''] ?? e.reason_detail ?? e.reason,
				settingsText(e),
				durationText(e.seconds),
				num(e.avg_fps) !== null ? `${e.avg_fps} fps` : null,
				num(e.avg_kbps) !== null ? `${((e.avg_kbps as number) / 1000).toFixed(2)} Mbit/s` : null,
				pct('Encoder', e.encoder_cpu_pct),
				temps,
				num(e.temp_peak) !== null ? `Peak ${(e.temp_peak as number).toFixed(1)} °C` : null,
				num(e.temp_rise_c_per_min) !== null ? `${(e.temp_rise_c_per_min as number) >= 0 ? '+' : ''}${e.temp_rise_c_per_min} °C/min` : null,
				num(e.frames_short) ? `${e.frames_short} Frames Short` : null,
				num(e.write_wait_s) && (e.write_wait_s as number) >= 1 ? `Network Wait ${e.write_wait_s} s` : null
			);
		}
		case 'sample': {
			const streams = (e.streams ?? []).map((s) =>
				join(
					settingsText(s),
					num(s.measured_fps) !== null ? `${s.measured_fps} fps` : null,
					num(s.measured_kbps) !== null ? `${((s.measured_kbps as number) / 1000).toFixed(2)} Mbit/s` : null,
					pct('Encoder', s.encoder_cpu_pct)
				)
			);
			return join(stateText(e), ...streams.map((s) => `[${s}]`));
		}
		case 'cooldown':
			return join(`${durationText(e.seconds_after)} After`, stateText(e));
		case 'baseline':
		case 'service_start':
			return stateText(e);
		case 'stream_refused':
			return join(
				REFUSE_TITLES[e.reason ?? ''] ?? e.reason,
				settingsText(e),
				tempText(e.temp_c),
				e.repeats_before ? `+${e.repeats_before} More Before` : null
			);
		case 'auth_refused':
			return join(e.reason ? `HTTP ${e.reason}` : null, e.repeats_before ? `+${e.repeats_before} More Before` : null);
		default:
			return e.kind;
	}
}

/** A Pi event that is a problem (shown with ⚠ and its reason). */
export function piVideoProblem(e: PiVideoEvent): string | null {
	if (e.kind === 'stream_refused') return e.detail ?? REFUSE_TITLES[e.reason ?? ''] ?? 'Refused';
	if (e.kind === 'auth_refused') return e.detail ?? 'Unauthorized';
	if (e.kind === 'stream_end' && e.reason && !PI_END_OK.has(e.reason)) {
		return [e.reason_detail ?? e.reason, ...(e.stderr ?? [])].join(' · ');
	}
	if ((e.kind === 'sample' || e.kind === 'cooldown' || e.kind === 'baseline') && e.throttled_now?.length) {
		return `Throttled: ${e.throttled_now.join(', ')}`;
	}
	return null;
}

export interface VideoRowDoc {
	_id: string;
	device: 'video';
	at: Date;
	kind: string;
	servo: null;
	goal: null;
	delta: null;
	goals: null;
	what: string;
	line: string;
	ok: boolean;
	error: string | null;
	durationMs: number | null;
	from: string;
	movedBy: { _id?: string; username?: string } | null;
	detail: Record<string, unknown>;
}

/** Who opened a stream, from the browser's Viewer Start row with the same client id. */
export interface ViewerRef {
	client: string;
	from?: string | null;
	movedBy?: { _id?: string; username?: string } | null;
}

/** The robot_arm_moves row for one Pi event. Its _id comes from the Pi's event id, so a re-read never doubles it. */
export function piVideoRow(e: PiVideoEvent, viewer: ViewerRef | null = null): VideoRowDoc | null {
	const at = new Date(e?.at);
	const kind = PI_VIDEO_KINDS[e?.kind];
	if (!e?.id || !kind || Number.isNaN(at.getTime())) return null;
	const problem = piVideoProblem(e);
	const { id, at: _at, kind: _k, ...rest } = e;
	return {
		_id: `video-${id}`,
		device: 'video',
		at,
		kind,
		servo: null,
		goal: null,
		delta: null,
		goals: null,
		what: e.camera ? `Arm Camera ${e.camera}` : 'Arm Pi',
		line: piVideoLine(e),
		ok: problem === null,
		error: problem,
		durationMs: e.kind === 'stream_end' && num(e.seconds) !== null ? Math.round((e.seconds as number) * 1000) : null,
		from: viewer?.from ?? 'Arm Pi',
		movedBy: viewer?.movedBy ?? null,
		detail: { source: 'pi', ...rest }
	};
}

// -- the browser's half ---------------------------------------------------------

/** What the panel posts to /api/robot-arm/video-log. */
export interface ViewEventBody {
	event: ViewEvent;
	view: string;
	client?: string | null;
	camera?: string | null;
	res?: string | null;
	fps?: number | null;
	kbps?: number | null;
	route?: string | null;
	page?: string | null;
	/** view_end: why it stopped (VIEW_END_TITLES key); view_fallback: the last video error. */
	reason?: string | null;
	error?: string | null;
	durationMs?: number | null;
	firstFrameMs?: number | null;
	framesDrawn?: number | null;
	keyframeWaits?: number | null;
	bytes?: number | null;
	failures?: number | null;
}

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const clip = (v: unknown, n: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const int = (v: unknown, max: number): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : null);

/** A posted body, checked and trimmed; null when it is not one. */
export function parseViewEvent(raw: unknown): ViewEventBody | null {
	const b = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
	if (!b || !VIEW_EVENTS.includes(b.event as ViewEvent)) return null;
	if (typeof b.view !== 'string' || !ID_RE.test(b.view)) return null;
	const client = typeof b.client === 'string' && ID_RE.test(b.client) ? b.client : null;
	return {
		event: b.event as ViewEvent,
		view: b.view,
		client,
		camera: clip(b.camera, 40),
		res: ['480p', '720p', '1080p'].includes(b.res as string) ? (b.res as string) : null,
		fps: int(b.fps, 60),
		kbps: int(b.kbps, 8000) || null,
		route: ['tailnet', 'tunnel', 'public'].includes(b.route as string) ? (b.route as string) : null,
		page: clip(b.page, 200),
		reason: clip(b.reason, 40),
		error: clip(b.error, 300),
		durationMs: int(b.durationMs, 7 * 24 * 3600 * 1000),
		firstFrameMs: int(b.firstFrameMs, 600_000),
		framesDrawn: int(b.framesDrawn, 1e9),
		keyframeWaits: int(b.keyframeWaits, 1e9),
		bytes: int(b.bytes, 1e13),
		failures: int(b.failures, 1000)
	};
}

/** The line for one browser event. */
export function viewLine(b: ViewEventBody): string {
	const settings = settingsText({ res: b.res ?? undefined, fps_cap: b.fps ?? undefined, kbps_setting: b.kbps });
	if (b.event === 'view_start') return join(settings, routeTitle(b.route));
	if (b.event === 'view_fallback') return join(b.failures ? `After ${b.failures} Failures` : null, settings, routeTitle(b.route));
	return join(
		VIEW_END_TITLES[b.reason ?? ''] ?? b.reason,
		settings,
		b.durationMs !== null && b.durationMs !== undefined ? durationText(b.durationMs / 1000) : null,
		b.framesDrawn !== null && b.framesDrawn !== undefined ? `${b.framesDrawn} Frames Drawn` : null,
		b.firstFrameMs !== null && b.firstFrameMs !== undefined ? `First Frame ${(b.firstFrameMs / 1000).toFixed(1)} s` : null,
		b.keyframeWaits ? `${b.keyframeWaits} Keyframe Waits` : null,
		b.bytes ? `${(b.bytes / 1e6).toFixed(1)} MB` : null
	);
}

/** The robot_arm_moves row for one browser event (the caller supplies _id and the user). */
export function viewRow(
	b: ViewEventBody,
	o: { _id: string; at: Date; user: { _id?: string; username?: string } | null }
): VideoRowDoc {
	const problem =
		b.event === 'view_fallback'
			? (b.error ?? 'Video Failed')
			: b.event === 'view_end' && b.reason && !VIEW_END_OK.has(b.reason)
				? (b.error ?? VIEW_END_TITLES[b.reason] ?? b.reason)
				: null;
	return {
		_id: o._id,
		device: 'video',
		at: o.at,
		kind: `video_${b.event}`,
		servo: null,
		goal: null,
		delta: null,
		goals: null,
		what: b.camera ? `Arm Camera ${b.camera}` : 'Arm Camera',
		line: viewLine(b),
		ok: problem === null,
		error: problem,
		durationMs: b.event === 'view_end' ? (b.durationMs ?? null) : null,
		from: b.page ?? 'Browser',
		movedBy: o.user,
		detail: { source: 'browser', ...b }
	};
}
