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

export const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p'] as const;
export type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number];

export function videoSupported(): boolean {
	return typeof window !== 'undefined' && 'VideoDecoder' in window && 'EncodedVideoChunk' in window;
}

export interface VideoStats {
	width: number;
	height: number;
	/** Bytes received since the stream opened. */
	bytes: number;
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
	const res = await fetch(opts.url, {
		signal: opts.signal,
		cache: 'no-store',
		referrerPolicy: 'no-referrer',
		credentials: 'omit'
	});
	if (!res.ok || !res.body) {
		let reason = `HTTP ${res.status}`;
		try {
			const body = await res.json();
			if (body?.error) reason = String(body.error);
		} catch {
			// not JSON; keep the status
		}
		throw new Error(reason);
	}

	const splitter = new AnnexBSplitter();
	let decoder: VideoDecoder | null = null;
	let decodeError: Error | null = null;
	let needKey = true;
	let timestamp = 0;
	let bytes = 0;

	const reader = res.body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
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
					if (!support.supported) throw new Error(`browser cannot decode ${config.codec}`);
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
							opts.onFrame({ width: w, height: h, bytes });
						},
						error: (e) => {
							decodeError = e instanceof Error ? e : new Error(String(e));
						}
					});
					decoder.configure(config);
				}
				// Falling behind (slow device): skip to the next keyframe rather
				// than showing an ever older picture.
				if (decoder.decodeQueueSize > 4 && !needKey) {
					needKey = true;
					if (opts.stats) opts.stats.keyframeWaits += 1;
				}
				if (needKey && !unit.key) continue;
				needKey = false;
				decoder.decode(
					new EncodedVideoChunk({
						type: unit.key ? 'key' : 'delta',
						timestamp: (timestamp += 33_333),
						data: unit.data
					})
				);
			}
		}
	} finally {
		reader.cancel().catch(() => {});
		if (decoder && decoder.state !== 'closed') decoder.close();
	}
}
