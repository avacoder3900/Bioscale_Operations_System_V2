import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

// In-memory stand-in for the `sonic_upload_parts` collection (only what agent-upload uses).
const store = new Map<string, any>();
const collection = {
	async replaceOne(filter: { _id: string }, doc: any) {
		doc = { _id: filter._id, ...doc };
		store.set(filter._id, { ...doc });
	},
	find(q: { uploadId: string }) {
		const rows = [...store.values()].filter((d) => d.uploadId === q.uploadId);
		return { sort: () => ({ toArray: async () => rows.sort((a, b) => a.part - b.part) }) };
	},
	async deleteMany(q: any) {
		const [byId, byAge] = q.$or;
		for (const [k, d] of store) if (d.uploadId === byId.uploadId || d.at < byAge.at.$lt) store.delete(k);
	}
};
vi.mock('$lib/server/db', () => ({ mongoose: { connection: { db: { collection: () => collection } } } }));

const { putPart, joinParts, dropParts, partBytes, validUploadId, UploadError, PART_MAX_BYTES } = await import('./agent-upload');
const { describeRunScreenReturn, SONIC_RUN_ARG } = await import('./remote-run');

/** A small PCM WAV (header + silence) so the joined file sniffs as audio. */
function wavBytes(n: number): Uint8Array {
	const b = new Uint8Array(44 + n);
	const v = new DataView(b.buffer);
	const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
	s(0, 'RIFF'); v.setUint32(4, 36 + n, true); s(8, 'WAVE'); s(12, 'fmt '); v.setUint32(16, 16, true);
	v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 48000, true); v.setUint32(28, 96000, true);
	v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n, true);
	for (let i = 44; i < b.length; i++) b[i] = i % 251;
	return b;
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

beforeEach(() => store.clear());

describe('agent upload parts', () => {
	it('joins parts in order and checks size + checksum', async () => {
		const file = wavBytes(10_000);
		const cut = [file.subarray(0, 4000), file.subarray(4000, 8000), file.subarray(8000)];
		await putPart('up_test_1', 2, cut[2]);
		await putPart('up_test_1', 0, cut[0]);
		await putPart('up_test_1', 1, new Uint8Array([9, 9, 9])); // a bad first try…
		await putPart('up_test_1', 1, cut[1]); // …replaced by the retry
		const joined = await joinParts('up_test_1', 3, file.byteLength, sha(file));
		expect(sha(joined)).toBe(sha(file));
	});

	it('refuses missing parts, a wrong size, a wrong checksum and non-audio', async () => {
		const file = wavBytes(5000);
		await putPart('up_test_2', 0, file.subarray(0, 3000));
		await expect(joinParts('up_test_2', 2, file.byteLength, sha(file))).rejects.toThrow(/missing part\(s\) 1 of 2/);
		await putPart('up_test_2', 1, file.subarray(3000));
		await expect(joinParts('up_test_2', 2, file.byteLength + 1, sha(file))).rejects.toThrow(/size mismatch/);
		await expect(joinParts('up_test_2', 2, file.byteLength, 'a'.repeat(64))).rejects.toThrow(/checksum mismatch/);
		const junk = new Uint8Array(100).fill(7);
		await putPart('up_test_3', 0, junk);
		await expect(joinParts('up_test_3', 1, 100, sha(junk))).rejects.toBeInstanceOf(UploadError);
	});

	it('drops the finished upload and stale parts, keeps other live uploads', async () => {
		await putPart('up_done_1', 0, new Uint8Array([1]));
		await putPart('up_live_1', 0, new Uint8Array([2]));
		store.set('up_old_1:0', { uploadId: 'up_old_1', part: 0, data: new Uint8Array([3]), at: new Date(Date.now() - 2 * 86_400_000) });
		await dropParts('up_done_1');
		expect([...store.keys()]).toEqual(['up_live_1:0']);
	});

	it('reads BSON Binary-like values and Buffers', () => {
		expect([...partBytes(Buffer.from([1, 2]))]).toEqual([1, 2]);
		expect([...partBytes({ value: () => new Uint8Array([3, 4]) })]).toEqual([3, 4]);
		expect(() => partBytes('nope')).toThrow(/not binary/);
	});

	it('validates upload ids and keeps parts under the Vercel body cap', () => {
		expect(validUploadId('abc12345')).toBe(true);
		expect(validUploadId('short')).toBe(false);
		expect(validUploadId('has space 123')).toBe(false);
		expect(validUploadId('../../etc/passwd')).toBe(false);
		expect(PART_MAX_BYTES).toBeLessThan(4.5 * 1024 * 1024);
	});
});

describe('remote Sonic run', () => {
	it('runs level 2 once with the Sonic assay', () => {
		expect(SONIC_RUN_ARG).toBe('2,1,A78C7989');
	});

	it('explains every refusal and treats 1 as queued', () => {
		expect(describeRunScreenReturn(1)).toBeNull();
		expect(describeRunScreenReturn(-1)).toMatch(/busy/);
		expect(describeRunScreenReturn(-2)).toMatch(/cartridge/);
		expect(describeRunScreenReturn(-3)).toMatch(/A78C7989/);
		expect(describeRunScreenReturn(-5)).toMatch(/upload/);
		expect(describeRunScreenReturn(-9)).toMatch(/-9/);
	});
});
