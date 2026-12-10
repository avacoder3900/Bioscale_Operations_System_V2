import { describe, expect, it, vi } from 'vitest';
import { readBesideSyncs } from './move-log-read';

// The Movement Log read made beside its syncs (2026-12-10): kept only when nothing was written meanwhile.

const later = <T>(value: T, ms = 5) => new Promise<T>((r) => setTimeout(() => r(value), ms));

describe('readBesideSyncs', () => {
	it('starts the read before the syncs end and keeps it when nothing was written', async () => {
		const order: string[] = [];
		const read = vi.fn(async () => {
			order.push('read');
			return 'rows';
		});
		const syncs = async () => {
			await later(null);
			order.push('syncs done');
		};
		await expect(readBesideSyncs(syncs, read, () => 7)).resolves.toBe('rows');
		expect(read).toHaveBeenCalledTimes(1);
		expect(order).toEqual(['read', 'syncs done']);
	});

	it('reads again after the syncs when a write was attempted meanwhile', async () => {
		let writes = 0;
		let n = 0;
		const read = vi.fn(async () => `read ${++n}`);
		const syncs = async () => {
			await later(null);
			writes++;
		};
		await expect(readBesideSyncs(syncs, read, () => writes)).resolves.toBe('read 2');
		expect(read).toHaveBeenCalledTimes(2);
	});

	it('reads again when the early read failed', async () => {
		const read = vi.fn().mockRejectedValueOnce(new Error('pool busy')).mockResolvedValueOnce('rows');
		await expect(readBesideSyncs(() => later(null), read, () => 0)).resolves.toBe('rows');
		expect(read).toHaveBeenCalledTimes(2);
	});

	it('throws what the syncs throw, with no unhandled early read', async () => {
		const read = vi.fn().mockRejectedValue(new Error('read failed'));
		await expect(readBesideSyncs(() => Promise.reject(new Error('robots lookup failed')), read, () => 0)).rejects.toThrow('robots lookup failed');
		expect(read).toHaveBeenCalledTimes(1);
	});
});
