import { describe, expect, it } from 'vitest';
import {
	AnnexBSplitter,
	FramePacer,
	autoCeilingKbps,
	codecFromSps,
	describe as describeUnit,
	findStartCode
} from './h264-stream';

const SC4 = [0, 0, 0, 1];
const SC3 = [0, 0, 1];
const AUD = [0x09, 0xf0];
const SPS = [0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01];
const PPS = [0x68, 0xce, 0x3c, 0x80];
const IDR = [0x65, 0x88, 0x84, 0x00, 0x21];
const P = [0x41, 0x9a, 0x22];

function keyUnit(): number[] {
	return [...SC4, ...AUD, ...SC4, ...SPS, ...SC4, ...PPS, ...SC3, ...IDR];
}
function deltaUnit(): number[] {
	return [...SC4, ...AUD, ...SC3, ...P];
}

describe('findStartCode', () => {
	it('finds 3- and 4-byte start codes', () => {
		expect(findStartCode(new Uint8Array([5, 0, 0, 1, 7]), 0)).toBe(1);
		expect(findStartCode(new Uint8Array([5, 0, 0, 0, 1, 7]), 0)).toBe(1);
		expect(findStartCode(new Uint8Array([5, 0, 0, 2, 0, 0]), 0)).toBe(-1);
	});
});

describe('AnnexBSplitter', () => {
	it('emits each unit when the next delimiter arrives', () => {
		const s = new AnnexBSplitter();
		const bytes = new Uint8Array([...keyUnit(), ...deltaUnit(), ...deltaUnit()]);
		const units = s.push(bytes);
		expect(units).toHaveLength(2);
		expect(units[0].key).toBe(true);
		expect(Array.from(units[0].sps ?? [])).toEqual(SPS);
		expect(Array.from(units[0].data)).toEqual(keyUnit());
		expect(units[1].key).toBe(false);
		expect(Array.from(units[1].data)).toEqual(deltaUnit());
		// The third unit comes out once a fourth begins.
		const more = s.push(new Uint8Array(deltaUnit()));
		expect(more).toHaveLength(1);
		expect(Array.from(more[0].data)).toEqual(deltaUnit());
	});

	it('handles a stream cut at every possible byte', () => {
		const stream = [...keyUnit(), ...deltaUnit(), ...keyUnit(), ...deltaUnit(), ...SC4, ...AUD];
		for (let cut = 1; cut < stream.length; cut++) {
			const s = new AnnexBSplitter();
			const units = [
				...s.push(new Uint8Array(stream.slice(0, cut))),
				...s.push(new Uint8Array(stream.slice(cut)))
			];
			expect(units.map((u) => u.key)).toEqual([true, false, true, false]);
			expect(Array.from(units[2].data)).toEqual(keyUnit());
		}
	});

	it('handles one byte at a time', () => {
		const stream = [...keyUnit(), ...deltaUnit(), ...SC4, ...AUD];
		const s = new AnnexBSplitter();
		const units = stream.flatMap((b) => s.push(new Uint8Array([b])));
		expect(units.map((u) => Array.from(u.data))).toEqual([keyUnit(), deltaUnit()]);
	});
});

describe('describe / codecFromSps', () => {
	it('reads keyframe and SPS from a unit', () => {
		const u = describeUnit(new Uint8Array(keyUnit()));
		expect(u.key).toBe(true);
		expect(codecFromSps(u.sps!)).toBe('avc1.42C01F');
	});
});

describe('FramePacer', () => {
	type U = { key: boolean; n: number };
	const unit = (n: number): U => ({ key: n % 60 === 0, n });

	/** Runs the pacer on a 5 ms tick; `arrive(t)` says which frames land at time t. */
	function run(pacer: FramePacer<U>, ms: number, arrive: (t: number) => number, from = 0, next = { n: 0 }) {
		const shown: { t: number; n: number }[] = [];
		for (let t = from; t < from + ms; t += 5) {
			for (let k = arrive(t); k > 0; k--) pacer.push(unit(next.n++));
			for (const u of pacer.take(t)) shown.push({ t, n: u.n });
		}
		return shown;
	}

	it('plays 64 KB lumps (30 frames once a second) out evenly at 30 fps', () => {
		const p = new FramePacer<U>(30);
		const shown = run(p, 10_000, (t) => (t % 1000 === 0 ? 30 : 0));
		expect(shown.length).toBeGreaterThanOrEqual(295);
		const gaps = shown.slice(1).map((s, i) => s.t - shown[i].t);
		expect(Math.max(...gaps)).toBeLessThanOrEqual(40);
		expect(shown.map((s) => s.n)).toEqual([...Array(shown.length).keys()]);
		expect(p.skips).toBe(0);
	});

	it('drains the leftover delay once delivery turns smooth', () => {
		const p = new FramePacer<U>(30);
		const next = { n: 0 };
		run(p, 30_000, (t) => (t % 1000 === 0 ? 30 : 0), 0, next);
		// Delivery turns smooth just after a lump: up to a second is queued.
		p.push(unit(next.n++));
		for (let i = 0; i < 25; i++) p.push(unit(next.n++));
		expect(p.delayMs).toBeGreaterThan(500);
		run(p, 15_000, (t) => (Math.floor((t + 5) / (1000 / 30)) - Math.floor(t / (1000 / 30))), 30_000, next);
		expect(p.delayMs).toBeLessThanOrEqual(100);
		expect(p.skips).toBe(0);
	});

	it('jumps to the newest keyframe past 3 s of backlog', () => {
		const p = new FramePacer<U>(30);
		for (let n = 0; n <= 91; n++) p.push(unit(n));
		expect(p.skips).toBe(1);
		expect(p.length).toBe(32); // frames 60..91
		expect(p.take(0)[0].n).toBe(60);
	});

	it('a stall is not paid back with a burst', () => {
		const p = new FramePacer<U>(30);
		p.take(0);
		expect(p.take(2000)).toEqual([]);
		for (let n = 0; n < 10; n++) p.push(unit(n));
		expect(p.take(2005).length).toBe(1);
	});
});

describe('socket source', () => {
	it('closing before any video is VideoSocketUnavailable; a text error is the Pi message', async () => {
		const { playH264Stream, VideoSocketUnavailable } = await import('./h264-stream');
		class FakeSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static script: (s: FakeSocket) => void = () => {};
			readyState = 0;
			binaryType = '';
			onmessage: ((m: { data: unknown }) => void) | null = null;
			onclose: ((e: { code: number }) => void) | null = null;
			constructor(public url: string) {
				setTimeout(() => FakeSocket.script(this), 0);
			}
			close() {
				this.readyState = 3;
			}
		}
		const g = globalThis as unknown as { WebSocket: unknown };
		const saved = g.WebSocket;
		g.WebSocket = FakeSocket;
		try {
			const opts = { url: 'wss://pi/cameras/external/video.ws', fps: 30, signal: new AbortController().signal, canvas: () => null, onFrame: () => {} };
			FakeSocket.script = (s) => s.onclose?.({ code: 1006 });
			await expect(playH264Stream(opts)).rejects.toBeInstanceOf(VideoSocketUnavailable);
			FakeSocket.script = (s) => {
				s.onmessage?.({ data: JSON.stringify({ error: 'Pi at 83 C', status: 503 }) });
				s.onclose?.({ code: 4503 });
			};
			const err = await playH264Stream(opts).catch((e) => e);
			expect(err).not.toBeInstanceOf(VideoSocketUnavailable);
			expect(err.message).toBe('Pi at 83 C');
		} finally {
			g.WebSocket = saved;
		}
	});
});

describe('autoCeilingKbps', () => {
	it('picks the ceiling from resolution and fps', () => {
		expect(autoCeilingKbps('480p', 30)).toBe(2000);
		expect(autoCeilingKbps('720p', 30)).toBe(3000);
		expect(autoCeilingKbps('1080p', 30)).toBe(4000);
		expect(autoCeilingKbps('480p', 20)).toBe(1300);
		expect(autoCeilingKbps('720p', 20)).toBe(2000);
		expect(autoCeilingKbps('1080p', 20)).toBe(2700);
	});
	it('stays inside the range the Pi accepts (500..8000)', () => {
		expect(autoCeilingKbps('480p', 1)).toBe(700);
		expect(autoCeilingKbps('1080p', 60)).toBe(4000);
	});
});
