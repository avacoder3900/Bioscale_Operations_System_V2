import { describe, it, expect } from 'vitest';
import { SR, PSD_MAX_HZ, PSD_MAX_HZ_LOSSLESS } from './constants';
import { fingerprint } from './features';
import { compareFingerprints } from './compare';
import { decodeRecording, detectCodec, isLosslessCodec } from './decode';
import { computeSpectrogram, firstBands, spectroTopHz, SPECTRO_BANDS, SPECTRO_BANDS_LOSSLESS } from './spectrogram';

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Mono WAV with the given format tag (1 = PCM 16-bit, 3 = float, 0x55 = MP3 in WAV). */
function wav(samples: Float32Array, tag = 3): Uint8Array {
	const bps = tag === 1 ? 2 : 4;
	const buf = new ArrayBuffer(44 + samples.length * bps);
	const v = new DataView(buf);
	const str = (o: number, s: string) => ascii(s).forEach((c, i) => v.setUint8(o + i, c));
	str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * bps, true); str(8, 'WAVE');
	str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, tag, true); v.setUint16(22, 1, true);
	v.setUint32(24, SR, true); v.setUint32(28, SR * bps, true); v.setUint16(32, bps, true); v.setUint16(34, bps * 8, true);
	str(36, 'data'); v.setUint32(40, samples.length * bps, true);
	samples.forEach((s, i) => (tag === 1 ? v.setInt16(44 + i * 2, Math.round(s * 32767), true) : v.setFloat32(44 + i * 4, s, true)));
	return new Uint8Array(buf);
}

/** Just enough of an M4A for the codec check: ftyp, then a stsd box whose first entry is `entry`. */
function m4aHeader(entry: 'alac' | 'mp4a'): Uint8Array {
	return Uint8Array.from([
		0, 0, 0, 16, ...ascii('ftyp'), ...ascii('M4A '), 0, 0, 0, 0,
		0, 0, 0, 24, ...ascii('stsd'), 0, 0, 0, 0, 0, 0, 0, 1,
		0, 0, 0, 8, ...ascii(entry)
	]);
}

/** 6 s of quiet noise plus a 1 kHz tone and an 18 kHz tone. */
function withHighTone(): Float32Array {
	let seed = 7;
	const r = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
	return Float32Array.from({ length: SR * 6 }, (_, i) => {
		const t = i / SR;
		return 0.002 * r() + 0.05 * Math.sin(2 * Math.PI * 1000 * t) + 0.02 * Math.sin(2 * Math.PI * 18_000 * t);
	});
}

describe('codec detection', () => {
	it('tells lossless WAV and Apple Lossless from compressed audio', () => {
		const x = new Float32Array(100);
		expect(detectCodec(wav(x, 3), 'wav')).toBe('pcm');
		expect(detectCodec(wav(x, 1), 'wav')).toBe('pcm');
		expect(detectCodec(wav(x, 0x55), 'wav')).toBe('other');
		expect(detectCodec(m4aHeader('alac'), 'aac')).toBe('alac');
		expect(detectCodec(m4aHeader('mp4a'), 'aac')).toBe('aac');
		expect(detectCodec(Uint8Array.from([0xff, 0xf1, 0x50, 0x80]), 'aac')).toBe('aac'); // ADTS
		expect(isLosslessCodec('alac')).toBe(true);
		expect(isLosslessCodec('pcm')).toBe(true);
		expect(isLosslessCodec('aac')).toBe(false);
		expect(isLosslessCodec('other')).toBe(false);
	});

	it('decodeRecording reports a WAV as lossless', async () => {
		const d = await decodeRecording(wav(withHighTone(), 1), 'take.wav');
		expect(d.codec).toBe('pcm');
		expect(d.lossless).toBe(true);
	});
});

describe('fingerprint range follows the codec', () => {
	const x = withHighTone();
	const lossless = fingerprint(x, { lossless: true });
	const compressed = fingerprint(x);

	it('compressed keeps the 16 kHz spectrum and 21 bands', () => {
		expect(compressed.lossless).toBe(false);
		expect(compressed.maxHz).toBe(PSD_MAX_HZ);
		expect((compressed.psdDb.length - 1) * compressed.psdHzStep).toBeLessThanOrEqual(PSD_MAX_HZ);
		expect(compressed.bands[0].length).toBe(21);
	});

	it('lossless goes to 20 kHz with 23 bands and sees the 18 kHz tone', () => {
		expect(lossless.lossless).toBe(true);
		expect(lossless.maxHz).toBe(PSD_MAX_HZ_LOSSLESS);
		const topHz = (lossless.psdDb.length - 1) * lossless.psdHzStep;
		expect(topHz).toBeGreaterThan(19_990);
		expect(topHz).toBeLessThanOrEqual(PSD_MAX_HZ_LOSSLESS);
		expect(lossless.bands[0].length).toBe(23);
		const k18 = Math.round(18_000 / lossless.psdHzStep);
		const k17 = Math.round(17_000 / lossless.psdHzStep);
		expect(lossless.psdDb[k18] - lossless.psdDb[k17]).toBeGreaterThan(30);
	});

	it('the first 21 bands and the shared spectrum are identical either way', () => {
		expect(lossless.bands.map((b) => b.slice(0, 21))).toEqual(compressed.bands);
		expect(lossless.psdDb.slice(0, compressed.psdDb.length)).toEqual(compressed.psdDb);
		expect(lossless.summary).toEqual(compressed.summary);
	});

	it('a mixed comparison uses the 21 shared bands; an all-lossless one uses 23', () => {
		const mixed = compareFingerprints(
			[
				{ id: 'a', label: 'A', fp: lossless },
				{ id: 'b', label: 'B', fp: compressed },
				{ id: 'c', label: 'C', fp: lossless }
			],
			{ sections: '0-6' }
		);
		for (const e of mixed.envelopes) for (const row of e.spec) expect(row.length).toBe(21);
		for (const s of mixed.sim) expect(s.shapeDb.every(Number.isFinite)).toBe(true);
		const all = compareFingerprints(
			[
				{ id: 'a', label: 'A', fp: lossless },
				{ id: 'b', label: 'B', fp: lossless },
				{ id: 'c', label: 'C', fp: lossless }
			],
			{ sections: '0-6' }
		);
		for (const e of all.envelopes) for (const row of e.spec) expect(row.length).toBe(23);
	});
});

describe('spectrogram range follows the codec', () => {
	const x = withHighTone().subarray(0, SR * 2);
	const c = computeSpectrogram(x);
	const l = computeSpectrogram(x, { lossless: true });

	it('lossless adds 3 bands on top; the first 64 match the compressed ones', () => {
		expect(c.bands).toBe(SPECTRO_BANDS);
		expect(l.bands).toBe(SPECTRO_BANDS_LOSSLESS);
		expect(spectroTopHz(c.bands)).toBe(16_000);
		expect(spectroTopHz(l.bands)).toBeGreaterThan(20_000);
		expect(firstBands(l, SPECTRO_BANDS).db).toEqual(c.db);
		expect(firstBands(c, SPECTRO_BANDS)).toBe(c);
	});
});
