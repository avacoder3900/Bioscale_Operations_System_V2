/**
 * Serves a stored sonic recording from R2 in byte ranges, for the browser's audio player.
 *
 * Recordings are up to ~30 MB (48 kHz WAV) and Vercel caps a function response at 4.5 MB,
 * so every answer is a 206 of at most CHUNK_BYTES. Audio players always ask for ranges
 * and follow up when a 206 holds less than they asked for, so playback and seeking work
 * across the whole file.
 *
 * The Worker answers a Range request with a 206 once it supports ranges; the deployed one
 * (2026-12-10) ignores Range and sends the whole file, so the slice is cut here instead:
 * the stream skips to `start`, passes `end - start + 1` bytes and cancels the rest.
 */
import { env } from '$env/dynamic/private';
import { fetchRecording } from './fetch';

/** Under Vercel's 4.5 MB response cap, with headroom. */
export const CHUNK_BYTES = 4 * 1024 * 1024;

export type ByteRange = { start: number; end: number };

/**
 * The slice to send for a Range header (or none: from the start), capped at `chunk` bytes.
 * Returns null when the range cannot be satisfied (416).
 */
export function pickRange(header: string | null, total: number, chunk = CHUNK_BYTES): ByteRange | null {
	if (total <= 0) return null;
	let start = 0;
	let end = total - 1;
	const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
	if (m && (m[1] || m[2])) {
		if (m[1]) {
			start = Number(m[1]);
			if (m[2]) end = Number(m[2]);
		} else {
			// suffix range: the last N bytes
			start = Math.max(0, total - Number(m[2]));
		}
	}
	end = Math.min(end, total - 1);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return null;
	return { start, end: Math.min(end, start + chunk - 1) };
}

/** Pass bytes [skip, skip + take) of a stream through; cancel the source after them. */
export function sliceStream(source: ReadableStream<Uint8Array>, skip: number, take: number): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let toSkip = skip;
	let left = take;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			while (left > 0) {
				const { done, value } = await reader.read();
				if (done) {
					controller.error(new Error(`recording ended ${left} bytes early`));
					return;
				}
				let chunk = value;
				if (toSkip > 0) {
					if (chunk.byteLength <= toSkip) {
						toSkip -= chunk.byteLength;
						continue;
					}
					chunk = chunk.subarray(toSkip);
					toSkip = 0;
				}
				if (chunk.byteLength > left) chunk = chunk.subarray(0, left);
				left -= chunk.byteLength;
				controller.enqueue(chunk);
				if (left === 0) break;
				return; // one piece per pull keeps memory flat
			}
			controller.close();
			reader.cancel().catch(() => {});
		},
		cancel() {
			reader.cancel().catch(() => {});
		}
	});
}

/**
 * Bytes from range.start of the recording at `key`, as a stream, and the last byte it
 * holds (range.end, or less when the Worker sent a shorter 206).
 */
export async function readRecordingRange(key: string, range: ByteRange): Promise<{ body: ReadableStream<Uint8Array>; end: number }> {
	const length = range.end - range.start + 1;
	if (!env.R2_WORKER_URL) {
		// Local dev without the Worker: the S3 path reads the whole file.
		const bytes = await fetchRecording(key);
		return { body: new Response(bytes.slice(range.start, range.end + 1)).body!, end: range.end };
	}
	const url = `${env.R2_WORKER_URL}/file/${encodeURIComponent(key)}`;
	const res = await fetch(url, { headers: { Range: `bytes=${range.start}-${range.end}` } });
	if (!res.ok || !res.body) throw new Error(`R2 Worker answered ${res.status}`);
	if (res.status === 206) {
		const m = /^bytes (\d+)-(\d+)\//.exec(res.headers.get('content-range') ?? '');
		if (m && Number(m[1]) === range.start) {
			const end = Math.min(range.end, Number(m[2]));
			return { body: sliceStream(res.body, 0, end - range.start + 1), end };
		}
		// A 206 for some other range: cut the slice from a whole-file read instead.
		res.body.cancel().catch(() => {});
		const whole = await fetch(url);
		if (!whole.ok || !whole.body) throw new Error(`R2 Worker answered ${whole.status}`);
		return { body: sliceStream(whole.body, range.start, length), end: range.end };
	}
	// 200: the Worker sent the whole file.
	return { body: sliceStream(res.body, range.start, length), end: range.end };
}
