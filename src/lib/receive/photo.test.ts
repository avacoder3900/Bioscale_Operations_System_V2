import { describe, expect, it } from 'vitest';
import { fitWithin, isPhonePhotoKey, isPhotoKind, phonePhotoKey, sniffImageType } from './photo';

describe('fitWithin', () => {
	it('leaves a small photo alone', () => {
		expect(fitWithin(1200, 900)).toEqual({ width: 1200, height: 900 });
		expect(fitWithin(2000, 1500)).toEqual({ width: 2000, height: 1500 });
	});
	it('brings the long side to the limit, either way up', () => {
		expect(fitWithin(4000, 3000)).toEqual({ width: 2000, height: 1500 });
		expect(fitWithin(3000, 4000)).toEqual({ width: 1500, height: 2000 });
	});
	it('never returns a zero side', () => {
		expect(fitWithin(10000, 1)).toEqual({ width: 2000, height: 1 });
	});
});

describe('sniffImageType', () => {
	const bytes = (...b: number[]) => new Uint8Array(b);
	it('knows JPEG, PNG and WebP by their bytes', () => {
		expect(sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('jpeg');
		expect(sniffImageType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('png');
		expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp');
	});
	it('refuses everything else', () => {
		expect(sniffImageType(new TextEncoder().encode('%PDF-1.7'))).toBeNull();
		expect(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
		expect(sniffImageType(new TextEncoder().encode('GIF89a'))).toBeNull();
		expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))).toBeNull();
		expect(sniffImageType(bytes())).toBeNull();
	});
});

describe('photo keys', () => {
	it('accepts only a key issued for the same session and mode', () => {
		const key = phonePhotoKey(true, 'sess_1-A', 1767100000000, 'ab12cd');
		expect(key).toBe('rog-test/session/sess_1-A/phone/1767100000000-ab12cd.jpg');
		expect(isPhonePhotoKey(key, true, 'sess_1-A')).toBe(true);
		expect(isPhonePhotoKey(key, false, 'sess_1-A')).toBe(false);
		expect(isPhonePhotoKey(key, true, 'other')).toBe(false);
	});
	it('refuses keys from elsewhere in storage', () => {
		for (const key of [
			'rog/session/s1/phone/1-a.jpg',
			'rog-test/session/s1/po-1-a.jpg',
			'rog-test/session/s1/phone/../../../cv/x.jpg',
			'rog-test/session/s1/phone/1-a.jpg/extra',
			'rog-test/session/s1/phone/1-a.png',
			'', null, 7
		]) expect(isPhonePhotoKey(key, true, 's1')).toBe(false);
		expect(isPhonePhotoKey('rog-test/session/../phone/1-a.jpg', true, '..')).toBe(false);
	});
	it('refuses a session id that is not an id', () => {
		expect(() => phonePhotoKey(true, 'a/b', 1, 'x')).toThrow();
	});
});

describe('isPhotoKind', () => {
	it('knows the ROG document kinds only', () => {
		expect(isPhotoKind('packing_slip')).toBe(true);
		expect(isPhotoKind('coc')).toBe(true);
		expect(isPhotoKind('label')).toBe(false);
		expect(isPhotoKind(undefined)).toBe(false);
	});
});
