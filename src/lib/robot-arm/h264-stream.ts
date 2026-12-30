/**
 * Live H.264 from the arm Pi (GET /cameras/{name}/video.h264, video.py),
 * decoded in the browser with WebCodecs and drawn onto a canvas.
 *
 * The Pi sends a raw Annex-B byte stream: start-code separated NAL units, an
 * access-unit delimiter (NAL type 9) before every frame, SPS/PPS before every
 * keyframe. Constrained Baseline, so frames decode in arrival order and each
 * one can be shown the moment it is decoded: no buffering, no player.
 *
 * Why not <video> + Media Source Extensions: MSE wants fragmented MP4 and
 * plays from a buffer, which adds seconds of delay that then has to be
 * chased. WebCodecs hands back each frame as soon as it decodes.
 */

/** One frame's worth of NAL units, start codes included (Annex B). */
export interface AccessUnit {
	data: Uint8Array;
	key: boolean;
	/** The SPS NAL (without start code) when this unit carries one. */
	sps: Uint8Array | null;
}

const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_AUD = 9;

/**
 * Splits a byte stream into access units as chunks arrive. A unit is emitted
 * when the next unit's delimiter shows up, so the newest frame waits for the
 * following frame's first bytes (one frame interval, by design of Annex B).
 */
export class AnnexBSplitter {
	private buf = new Uint8Array(0);
	/** Offsets (into buf) of the start codes of the current unit's NALs. */
	private unitStart = -1;

	push(chunk: Uint8Array): AccessUnit[] {
		const merged = new Uint8Array(this.buf.length + chunk.length);
		merged.set(this.buf, 0);
		merged.set(chunk, this.buf.length);
		this.buf = merged;

		const out: AccessUnit[] = [];
		// Scan for start codes; each AUD starts a new unit.
		let scanFrom = this.unitStart < 0 ? 0 : this.unitStart + 3;
		for (;;) {
			const sc = findStartCode(this.buf, scanFrom);
			if (sc < 0) break;
			const nalAt = sc + startCodeLength(this.buf, sc);
			if (nalAt >= this.buf.length) break; // header byte not here yet
			const type = this.buf[nalAt] & 0x1f;
			if (type === NAL_AUD) {
				if (this.unitStart >= 0) out.push(describe(this.buf.slice(this.unitStart, sc)));
				this.unitStart = sc;
			} else if (this.unitStart < 0) {
				// Bytes before the first delimiter: treat its first NAL as the start.
				this.unitStart = sc;
			}
			scanFrom = nalAt + 1;
		}
		// Drop everything before the current unit so the buffer stays one frame long.
		if (this.unitStart > 0) {
			this.buf = this.buf.slice(this.unitStart);
			this.unitStart = 0;
		} else if (this.unitStart < 0 && this.buf.length > 4) {
			// Keep a possible partial 4-byte start code.
			this.buf = this.buf.slice(this.buf.length - 4);
		}
		return out;
	}
}

/** Index of the next 00 00 01 start code at or after `from` (backed up one
 *  byte when it is the 4-byte form 00 00 00 01), or -1. */
export function findStartCode(b: Uint8Array, from: number): number {
	for (let i = Math.max(0, from); i + 2 < b.length; i++) {
		if (b[i + 2] > 1) {
			i += 2;
			continue;
		}
		if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
			return i > 0 && b[i - 1] === 0 ? i - 1 : i;
		}
	}
	return -1;
}

function startCodeLength(b: Uint8Array, at: number): number {
	return b[at + 2] === 1 ? 3 : 4;
}

/** Walks the NALs of one access unit: keyframe? SPS? */
export function describe(data: Uint8Array): AccessUnit {
	let key = false;
	let sps: Uint8Array | null = null;
	let at = findStartCode(data, 0);
	while (at >= 0) {
		const nalAt = at + startCodeLength(data, at);
		const next = findStartCode(data, nalAt);
		const type = data[nalAt] & 0x1f;
		if (type === NAL_IDR) key = true;
		if (type === NAL_SPS) sps = data.slice(nalAt, next < 0 ? data.length : next);
		at = next;
	}
	return { data, key, sps };
}

/** WebCodecs codec string from an SPS: avc1.PPCCLL (profile, constraints, level). */
export function codecFromSps(sps: Uint8Array): string {
	const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
	return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

/**
 * Hands out frames at the stream's own frame rate, however they arrive.
 *
 * Measured 2026-12-04: for the first ~30 s of every response, the Cloudflare
 * quick tunnel delivers in whole 64 KB blocks (at 0.5 Mbit/s that is one lump
 * of ~30 frames per second; at 4 Mbit/s still gaps of up to 400 ms), then it
 * streams. Feeding each lump straight to the decoder showed it as one flash
 * and a freeze. The pacer plays lumps out evenly instead, which costs as much
 * delay as the gap between lumps and no more: when the queue never empties
 * for a whole window, the spare delay is drained by playing a little faster.
 *
 * Delta frames need every frame before them, so the only safe drop is a jump
 * to a keyframe, and that happens only when the backlog passes `maxBacklogS`.
 */
export class FramePacer<T extends { key: boolean }> {
	private queue: T[] = [];
	/** Frames owed to the decoder; starts at 1 so the first frame shows at once. */
	private due = 1;
	private last: number | null = null;
	private windowStart: number | null = null;
	private windowLow = Infinity;
	private draining = false;
	/** Times the backlog grew past the cap and the pacer jumped to a keyframe. */
	skips = 0;

	constructor(
		private readonly fps: number,
		private readonly maxBacklogS = 3,
		private readonly windowMs = 2000,
		/** Frames of delay left over at the low point of a window that are drained. */
		private readonly drainAbove = 2,
		private readonly drainSpeed = 1.25
	) {}

	get length(): number {
		return this.queue.length;
	}

	/** Delay the queue adds right now, in ms. */
	get delayMs(): number {
		return (this.queue.length * 1000) / this.fps;
	}

	push(unit: T): void {
		this.queue.push(unit);
		if (this.queue.length > this.fps * this.maxBacklogS) {
			let k = this.queue.length - 1;
			while (k > 0 && !this.queue[k].key) k--;
			if (k > 0) {
				this.queue = this.queue.slice(k);
				this.skips += 1;
			}
		}
	}

	/** The frames to decode at time `now` (ms, any monotonic clock). */
	take(now: number): T[] {
		const dt = this.last === null ? 0 : Math.max(0, now - this.last);
		this.last = now;

		if (this.windowStart === null) this.windowStart = now;
		this.windowLow = Math.min(this.windowLow, this.queue.length);
		if (now - this.windowStart >= this.windowMs) {
			this.draining = this.windowLow > this.drainAbove;
			this.windowStart = now;
			this.windowLow = this.queue.length;
		}

		this.due = Math.min(3, this.due + (dt * this.fps * (this.draining ? this.drainSpeed : 1)) / 1000);
		const out: T[] = [];
		while (this.due >= 1 && this.queue.length) {
			out.push(this.queue.shift()!);
			this.due -= 1;
		}
		// Nothing waiting: a stall is not paid back with a burst later.
		if (!this.queue.length) this.due = Math.min(this.due, 1);
		return out;
	}
}

export const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p'] as const;
export type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number];

/**
 * Auto Bitrate's ceiling in kbit/s: the most the Pi's encoder may spend while
 * the arm moves. Picked automatically from resolution and fps (2026-12-09,
 * Alejandro: no Ceiling menu). Values at 30 fps:
 *   720p 3 Mbit/s  - motion-tested 2026-12-09: no tearing with one slice per frame;
 *   1080p 4 Mbit/s - under the ~4.5 Mbit/s the public route measured (a fixed
 *                    6 Mbit/s overran it and the picture fell seconds behind);
 *   480p 2 Mbit/s  - under half the pixels of 720p.
 * Scaled with fps (fewer frames need fewer bits), never under 500, the Pi's minimum.
 */
const AUTO_CEILING_KBPS_30FPS: Record<VideoResolution, number> = { '480p': 2000, '720p': 3000, '1080p': 4000 };

export function autoCeilingKbps(res: VideoResolution, fps: number): number {
	const at30 = AUTO_CEILING_KBPS_30FPS[res] ?? AUTO_CEILING_KBPS_30FPS['720p'];
	const scale = Math.min(Math.max(fps, 10), 30) / 30;
	return Math.max(500, Math.round((at30 * scale) / 100) * 100);
}

export function videoSupported(): boolean {
	return typeof window !== 'undefined' && 'VideoDecoder' in window && 'EncodedVideoChunk' in window;
}

export interface VideoStats {
	width: number;
	height: number;
	/** Bytes received since the stream opened. */
	bytes: number;
	/** Delay the play-out queue adds, in ms. */
	delayMs: number;
}

/** Counted while a stream plays, for the video log; the caller owns the object. */
export interface VideoPlayStats {
	framesDrawn: number;
	/** Times the player fell behind and dropped frames until the next keyframe. */
	keyframeWaits: number;
	bytes: number;
}

export interface VideoStreamOptions {
	url: string;
	/** The stream's frame rate (the fps cap sent to the Pi): frames are played out at this pace. */
	fps: number;
	stats?: VideoPlayStats;
	signal: AbortSignal;
	/** Where to draw. Called per frame, so the canvas may mount after the stream starts. */
	canvas: () => HTMLCanvasElement | null;
	onFrame: (stats: VideoStats) => void;
}

/**
 * Plays the stream until it ends, the signal aborts, or something fails.
 * Resolves when the stream ends cleanly or is aborted; rejects with a short
 * message the panel can show (the URL carries a credential and is never in it).
 */
export async function playH264Stream(opts: VideoStreamOptions): Promise<void> {
	const chunks = /^wss?:/.test(opts.url) ? socketChunks(opts.url, opts.signal) : await httpChunks(opts.url, opts.signal);

	const splitter = new AnnexBSplitter();
	const pacer = new FramePacer<AccessUnit>(Math.max(1, opts.fps));
	let decoder: VideoDecoder | null = null;
	let decodeError: Error | null = null;
	let timestamp = 0;
	let bytes = 0;

	// Feeds the decoder at the stream's pace; frames are drawn as they decode.
	const pump = setInterval(() => {
		if (!decoder || decoder.state !== 'configured' || decodeError) return;
		// A device that cannot keep up: let the backlog grow, the pacer's cap
		// turns it into a jump to a keyframe.
		if (decoder.decodeQueueSize > 8) return;
		for (const unit of pacer.take(performance.now())) {
			decoder.decode(
				new EncodedVideoChunk({
					type: unit.key ? 'key' : 'delta',
					timestamp: (timestamp += 33_333),
					data: unit.data
				})
			);
		}
		if (opts.stats) opts.stats.keyframeWaits = pacer.skips;
	}, 5);

	try {
		for await (const value of chunks) {
			if (decodeError) throw decodeError;
			bytes += value.length;
			if (opts.stats) opts.stats.bytes = bytes;
			for (const unit of splitter.push(value)) {
				if (!decoder) {
					if (!unit.key || !unit.sps) continue; // wait for SPS + keyframe
					const config: VideoDecoderConfig = {
						codec: codecFromSps(unit.sps),
						optimizeForLatency: true
					};
					const support = await VideoDecoder.isConfigSupported(config);
					if (!support.supported) throw new VideoUnsupported(`browser cannot decode ${config.codec}`);
					decoder = new VideoDecoder({
						output: (frame) => {
							const canvas = opts.canvas();
							const w = frame.displayWidth;
							const h = frame.displayHeight;
							if (canvas) {
								if (canvas.width !== w) canvas.width = w;
								if (canvas.height !== h) canvas.height = h;
								canvas.getContext('2d')?.drawImage(frame, 0, 0, w, h);
							}
							frame.close();
							if (opts.stats) opts.stats.framesDrawn += 1;
							opts.onFrame({ width: w, height: h, bytes, delayMs: pacer.delayMs });
						},
						error: (e) => {
							decodeError = e instanceof Error ? e : new Error(String(e));
						}
					});
					decoder.configure(config);
				}
				pacer.push(unit);
			}
		}
	} finally {
		clearInterval(pump);
		if (decoder && decoder.state !== 'closed') decoder.close();
	}
}

/** The WebSocket closed before any video: an older Pi without video.ws, or
 *  a refused handshake. The caller can try the HTTP route instead. */
export class VideoSocketUnavailable extends Error {}

/** The Pi answered and said no ({"error": ...}): too hot, paused, viewer cap,
 *  video not installed. The message is written for the operator. */
export class VideoRefused extends Error {}

/** This browser cannot decode the stream's H.264 profile. */
export class VideoUnsupported extends Error {}

async function httpChunks(url: string, signal: AbortSignal): Promise<AsyncGenerator<Uint8Array>> {
	const res = await fetch(url, { signal, cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit' });
	if (!res.ok || !res.body) {
		let refusal: string | null = null;
		try {
			const body = await res.json();
			if (body?.error) refusal = String(body.error);
		} catch {
			// not JSON; keep the status
		}
		throw refusal ? new VideoRefused(refusal) : new Error(`HTTP ${res.status}`);
	}
	const reader = res.body.getReader();
	return (async function* () {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				yield value;
			}
		} finally {
			reader.cancel().catch(() => {});
		}
	})();
}

/**
 * The same bytes over /cameras/{name}/video.ws. The Cloudflare quick tunnel
 * holds the first ~30 s of an HTTP response back in 64 KB blocks but passes
 * WebSocket messages on as they are sent (measured 2026-12-04). A refusal
 * arrives as one text message {"error"} before the close.
 */
function socketChunks(url: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
	const ws = new WebSocket(url);
	ws.binaryType = 'arraybuffer';
	const queue: Uint8Array[] = [];
	let wake: (() => void) | null = null;
	let ended = false;
	let gotVideo = false;
	let failure: Error | null = null;
	const poke = () => {
		const w = wake;
		wake = null;
		w?.();
	};
	ws.onmessage = (m) => {
		if (typeof m.data === 'string') {
			try {
				const body = JSON.parse(m.data);
				if (body?.error) failure = new VideoRefused(String(body.error));
			} catch {
				// not ours; ignore
			}
		} else {
			gotVideo = true;
			queue.push(new Uint8Array(m.data as ArrayBuffer));
		}
		poke();
	};
	ws.onclose = (e) => {
		ended = true;
		if (!gotVideo && !failure) failure = new VideoSocketUnavailable(`video socket closed (${e.code})`);
		poke();
	};
	const onAbort = () => {
		ended = true;
		poke();
	};
	signal.addEventListener('abort', onAbort, { once: true });
	return (async function* () {
		try {
			for (;;) {
				if (signal.aborted) return;
				if (failure) throw failure;
				if (queue.length) {
					yield queue.shift()!;
					continue;
				}
				if (ended) return;
				await new Promise<void>((r) => (wake = r));
			}
		} finally {
			signal.removeEventListener('abort', onAbort);
			if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
		}
	})();
}
