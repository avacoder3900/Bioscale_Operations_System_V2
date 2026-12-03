import { describe, expect, it } from 'vitest';
import { AnnexBSplitter, codecFromSps, describe as describeUnit, findStartCode } from './h264-stream';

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
