import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { R2_WORKER_URL: 'https://worker.test' } }));
vi.mock('./fetch', () => ({ fetchRecording: vi.fn() }));

import { CHUNK_BYTES, pickRange, readRecordingRange, sliceStream } from './r2-range';

const MB = 1024 * 1024;
const TOTAL = 27 * MB;

function streamOf(bytes: Uint8Array, piece = 65536): ReadableStream<Uint8Array> {
	let i = 0;
	return new ReadableStream({
		pull(c) {
			if (i >= bytes.byteLength) return c.close();
			c.enqueue(bytes.slice(i, i + piece));
			i += piece;
		}
	});
}

async function readAll(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(s).arrayBuffer());
}

function file(n: number): Uint8Array {
	const b = new Uint8Array(n);
	for (let i = 0; i < n; i++) b[i] = (i * 7 + 3) % 251;
	return b;
}

describe('pickRange', () => {
	it('starts at 0 and caps at one chunk when there is no Range header', () => {
		expect(pickRange(null, TOTAL)).toEqual({ start: 0, end: CHUNK_BYTES - 1 });
	});
	it('caps an open range (bytes=0-) at one chunk, under the 4.5 MB response limit', () => {
		const r = pickRange('bytes=0-', TOTAL)!;
		expect(r.end - r.start + 1).toBe(CHUNK_BYTES);
		expect(CHUNK_BYTES).toBeLessThan(4.5 * 1000 * 1000);
	});
	it('serves a seek into the middle', () => {
		expect(pickRange('bytes=20000000-', TOTAL)).toEqual({ start: 20000000, end: 20000000 + CHUNK_BYTES - 1 });
	});
	it('stops at the end of the file', () => {
		expect(pickRange(`bytes=${TOTAL - 100}-`, TOTAL)).toEqual({ start: TOTAL - 100, end: TOTAL - 1 });
	});
	it('keeps a small closed range as asked', () => {
		expect(pickRange('bytes=0-1', TOTAL)).toEqual({ start: 0, end: 1 });
	});
	it('serves a suffix range (the last N bytes)', () => {
		expect(pickRange('bytes=-500', TOTAL)).toEqual({ start: TOTAL - 500, end: TOTAL - 1 });
	});
	it('refuses a range past the end (416)', () => {
		expect(pickRange(`bytes=${TOTAL}-`, TOTAL)).toBeNull();
		expect(pickRange('bytes=5-2', TOTAL)).toBeNull();
	});
	it('serves a whole small file in one piece', () => {
		expect(pickRange('bytes=0-', 2 * MB)).toEqual({ start: 0, end: 2 * MB - 1 });
	});
});

describe('sliceStream', () => {
	it('skips to the start and passes exactly the asked bytes, across piece boundaries', async () => {
		const src = file(300000);
		const out = await readAll(sliceStream(streamOf(src, 4096), 10000, 123457));
		expect(out).toEqual(src.slice(10000, 133457));
	});
	it('stops reading the source once the slice is sent', async () => {
		let pulls = 0;
		const src = new ReadableStream<Uint8Array>({
			pull(c) {
				pulls++;
				c.enqueue(new Uint8Array(1000));
			}
		});
		const out = await readAll(sliceStream(src, 0, 2500));
		expect(out.byteLength).toBe(2500);
		expect(pulls).toBeLessThan(6);
	});
	it('errors when the recording is shorter than the slice', async () => {
		await expect(readAll(sliceStream(streamOf(file(1000)), 500, 1000))).rejects.toThrow(/early/);
	});
});

describe('readRecordingRange', () => {
	const src = file(200000);
	const fetchMock = vi.fn();
	beforeEach(() => {
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => vi.unstubAllGlobals());

	it('cuts the slice from a whole-file 200 (the deployed Worker ignores Range)', async () => {
		fetchMock.mockResolvedValue(new Response(streamOf(src), { status: 200 }));
		const r = await readRecordingRange('sonic/X/a.wav', { start: 50000, end: 99999 });
		expect(r.end).toBe(99999);
		expect(await readAll(r.body)).toEqual(src.slice(50000, 100000));
		expect(fetchMock.mock.calls[0][0]).toBe('https://worker.test/file/sonic%2FX%2Fa.wav');
		expect(fetchMock.mock.calls[0][1].headers.Range).toBe('bytes=50000-99999');
	});

	it('passes a matching 206 straight through (a Worker with Range support)', async () => {
		fetchMock.mockResolvedValue(
			new Response(streamOf(src.slice(50000, 100000)), { status: 206, headers: { 'Content-Range': 'bytes 50000-99999/200000' } })
		);
		const r = await readRecordingRange('k', { start: 50000, end: 99999 });
		expect(r.end).toBe(99999);
		expect(await readAll(r.body)).toEqual(src.slice(50000, 100000));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('reports a shorter 206 so the response headers stay true', async () => {
		fetchMock.mockResolvedValue(
			new Response(streamOf(src.slice(50000, 60000)), { status: 206, headers: { 'Content-Range': 'bytes 50000-59999/200000' } })
		);
		const r = await readRecordingRange('k', { start: 50000, end: 99999 });
		expect(r.end).toBe(59999);
		expect((await readAll(r.body)).byteLength).toBe(10000);
	});

	it('throws when R2 does not have the recording', async () => {
		fetchMock.mockResolvedValue(new Response('Not found', { status: 404 }));
		await expect(readRecordingRange('k', { start: 0, end: 9 })).rejects.toThrow(/404/);
	});
});
