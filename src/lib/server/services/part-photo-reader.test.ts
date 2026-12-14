import { describe, expect, it } from 'vitest';
import { normalizePartPhotoRead } from './part-photo-reader';

describe('normalizePartPhotoRead', () => {
	it('keeps a clean read', () => {
		const r = normalizePartPhotoRead({
			readable: true,
			serialNumber: '  SM-2291 0047 ',
			serialConfidence: 'medium',
			numbers: [{ label: 'P/N', value: '17HS4401' }, { label: '', value: '1.7A' }],
			notes: 'Check the 0 after SM-2291.'
		});
		expect(r).toEqual({
			readable: true,
			serialNumber: 'SM-2291 0047',
			serialConfidence: 'medium',
			numbers: [{ label: 'P/N', value: '17HS4401' }, { label: 'Unlabeled', value: '1.7A' }],
			notes: 'Check the 0 after SM-2291.'
		});
	});

	it('drops duplicates, blanks and the serial repeated in the list', () => {
		const r = normalizePartPhotoRead({
			readable: true,
			serialNumber: 'A1',
			serialConfidence: 'high',
			numbers: [{ label: 'S/N', value: 'A1' }, { label: 'Lot', value: '77' }, { label: 'Lot', value: '77' }, { label: 'Lot', value: ' ' }],
			notes: ''
		});
		expect(r.numbers).toEqual([{ label: 'Lot', value: '77' }]);
	});

	it('does not offer a serial too long to record', () => {
		const long = 'X'.repeat(80);
		const r = normalizePartPhotoRead({ readable: true, serialNumber: long, serialConfidence: 'high', numbers: [], notes: '' });
		expect(r.serialNumber).toBeNull();
		expect(r.serialConfidence).toBeNull();
		expect(r.numbers[0].label).toBe('Serial Number');
	});

	it('treats junk as an unreadable photo', () => {
		expect(normalizePartPhotoRead(null)).toEqual({ readable: false, serialNumber: null, serialConfidence: null, numbers: [], notes: '' });
		expect(normalizePartPhotoRead({ serialNumber: 'Z9', serialConfidence: 'certain' }).serialConfidence).toBe('low');
	});
});
