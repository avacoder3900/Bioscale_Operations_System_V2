import { describe, it, expect } from 'vitest';
import { floorRecordId, positionsWith, positionsWithout } from './scanner-sets-floor';
import { RECORD_ID_RE } from '$lib/server/floor-api/helpers';

describe('scanner set positions on the floor (wave 3)', () => {
	const current = [
		{ slotIndex: 0, x: 1, y: 1, z: 1, testScanBarcode: 'A' },
		{ slotIndex: 2, x: 2, y: 2, z: 2 }
	];

	it('saving a taught slot keeps its other fields, as positions.$ did', () => {
		expect(positionsWith(current, { slotIndex: 0, x: 9, y: 9, z: 9 })).toEqual([{ slotIndex: 0, x: 9, y: 9, z: 9, testScanBarcode: 'A' }, current[1]]);
	});

	it('a new slot is appended, a cleared one dropped', () => {
		expect(positionsWith(current, { slotIndex: 1, x: 3, y: 3, z: 3 }).map((p) => p.slotIndex)).toEqual([0, 2, 1]);
		expect(positionsWithout(current, 0)).toEqual([current[1]]);
		expect(positionsWithout(undefined, 0)).toEqual([]);
	});

	it('new ids are always ones the Floor Write API accepts', () => {
		for (let i = 0; i < 500; i++) expect(RECORD_ID_RE.test(floorRecordId())).toBe(true);
	});
});
