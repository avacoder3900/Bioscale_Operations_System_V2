import { describe, expect, it } from 'vitest';
import { pickStartedBy } from './started-by';

const t = (h: number) => new Date(Date.UTC(2026, 11, 15, 0) + h * 3600e3);

describe('pickStartedBy', () => {
	it('no remote start means Cartridge', () => {
		expect(pickStartedBy(t(10), t(5), []).startedBy).toBe('Cartridge');
	});
	it('a remote start between the previous recording and this upload means BIMS', () => {
		const r = pickStartedBy(t(10), t(5), [t(9.9)]);
		expect(r.startedBy).toBe('BIMS');
		expect(r.remoteStartAt).toEqual(t(9.9));
	});
	it('a remote start before the previous recording belongs to that one', () => {
		expect(pickStartedBy(t(10), t(5), [t(4.9)]).startedBy).toBe('Cartridge');
	});
	it('a remote start more than a day before the upload is ignored', () => {
		expect(pickStartedBy(t(30), null, [t(5)]).startedBy).toBe('Cartridge');
	});
	it('a remote start after the upload is ignored', () => {
		expect(pickStartedBy(t(10), null, [t(10.1)]).startedBy).toBe('Cartridge');
	});
	it('picks the latest of several', () => {
		expect(pickStartedBy(t(10), null, [t(2), t(8), t(6)]).remoteStartAt).toEqual(t(8));
	});
});
