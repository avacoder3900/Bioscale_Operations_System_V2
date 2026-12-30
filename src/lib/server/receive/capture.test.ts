import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { RogError } from '$lib/server/services/rog-error';
import { MAX_UPLOAD_BYTES, phonePhotoKey } from '$lib/receive/photo';
import { cleanPhoto, parseCapture, savePhoneCapture, storePhonePhoto, type CaptureDeps, type CaptureDocument } from './capture';

const user = { _id: 'u1', username: 'alejandro' };
const SID = 'sess1';
const key = (n: number) => phonePhotoKey(true, SID, 1000 + n, 'abc');

async function jpeg(width = 40, height = 30, gps = false): Promise<Buffer> {
	let img = sharp({ create: { width, height, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg();
	if (gps) img = img.withExif({ IFD0: { Make: 'PhoneCo' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '29/1 45/1 0/1' } });
	return img.toBuffer();
}

function fake(over: Partial<CaptureDeps> = {}) {
	const stored = new Map<string, Buffer>();
	const pos = new Map<string, { poNumber: string; docs: CaptureDocument[] }>();
	const calls = { read: 0, created: 0 };
	const deps: CaptureDeps = {
		test: true,
		sessionStatus: async (id) => (id === SID ? { status: 'open', sessionNumber: 'TEST-ROG-2026-0001' } : id === 'closed' ? { status: 'closed', sessionNumber: 'TEST-ROG-2026-0002' } : null),
		upload: async (data, k) => void stored.set(k, data),
		download: async (k) => {
			const data = stored.get(k);
			if (!data) throw new Error('missing');
			return data;
		},
		read: async (files) => {
			calls.read++;
			return { extracted: { poNumber: 'PO-77', supplierName: 'Acme', lines: [{}, {}], unreadable: null }, rotated: 0, files };
		},
		readModel: 'mock-model',
		addPurchaseOrder: async (_s, input) => {
			const existing = [...pos].find(([, p]) => p.poNumber === input.poNumber);
			if (existing) return { _id: existing[0], existing: true };
			const id = `po${pos.size + 1}`;
			pos.set(id, { poNumber: input.poNumber, docs: [] });
			return { _id: id, existing: false };
		},
		createPoFromExtraction: async (_s, extracted) => {
			calls.created++;
			if (!extracted.poNumber) throw new RogError('Could not read the PO number from this document. Add the PO by hand, then attach the photo.');
			const made = await deps.addPurchaseOrder(SID, { poNumber: extracted.poNumber, supplierName: extracted.supplierName ?? '' }, user);
			return { poId: made._id, poNumber: extracted.poNumber, existing: made.existing, lines: made.existing ? 0 : extracted.lines.length, flagged: 1, guessed: 0, leftOff: 0, unreadable: '' };
		},
		poInSession: async (_s, poId) => {
			const po = pos.get(poId);
			return po ? { poNumber: po.poNumber, documentKeys: po.docs.map((d) => d.r2Key) } : null;
		},
		addDocument: async (_s, poId, doc) => void pos.get(poId)!.docs.push(doc),
		...over
	};
	return { deps, stored, pos, calls };
}

describe('cleanPhoto', () => {
	it('refuses a file that is not a JPEG, PNG or WebP by its bytes', async () => {
		await expect(cleanPhoto(Buffer.from('%PDF-1.7 not a photo'))).rejects.toThrow(RogError);
		await expect(cleanPhoto(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).rejects.toThrow(/JPEG, PNG or WebP/);
	});
	it('refuses bytes that start like a JPEG and are not one', async () => {
		await expect(cleanPhoto(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]))).rejects.toThrow(/could not be opened/);
	});
	it('drops location and camera data from the stored copy', async () => {
		const original = await jpeg(40, 30, true);
		expect((await sharp(original).metadata()).exif).toBeTruthy();
		const clean = await cleanPhoto(original);
		const meta = await sharp(clean.data).metadata();
		expect(meta.format).toBe('jpeg');
		expect(meta.exif).toBeUndefined();
		expect(clean.data.includes(Buffer.from('PhoneCo'))).toBe(false);
	});
	it('stores PNG as JPEG and caps the long side', async () => {
		const png = await sharp({ create: { width: 3000, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
		const clean = await cleanPhoto(png);
		expect(clean.width).toBe(2576);
		expect((await sharp(clean.data).metadata()).format).toBe('jpeg');
	});
});

describe('storePhonePhoto', () => {
	it('stores one cleaned photo under the session', async () => {
		const { deps, stored } = fake();
		const photo = await storePhonePhoto(deps, SID, await jpeg(), () => 1234, () => 'xyz');
		expect(photo.key).toBe('rog-test/session/sess1/phone/1234-xyz.jpg');
		expect(photo.fileUrl).toBe('/api/r2/files/rog-test/session/sess1/phone/1234-xyz.jpg');
		expect(stored.has(photo.key)).toBe(true);
		expect(photo.width).toBe(40);
	});
	it('refuses an unknown or closed session, an empty file, an oversized file and a non-image, storing nothing', async () => {
		const { deps, stored } = fake();
		await expect(storePhonePhoto(deps, 'nope', await jpeg())).rejects.toThrow('Session not found');
		await expect(storePhonePhoto(deps, 'closed', await jpeg())).rejects.toThrow(/is closed/);
		await expect(storePhonePhoto(deps, SID, Buffer.alloc(0))).rejects.toThrow(/empty/);
		await expect(storePhonePhoto(deps, SID, Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0xff))).rejects.toThrow(/too large/);
		await expect(storePhonePhoto(deps, SID, Buffer.from('GIF89a........'))).rejects.toThrow(/JPEG, PNG or WebP/);
		expect(stored.size).toBe(0);
	});
});

describe('parseCapture', () => {
	const photos = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ key: key(i), kind: 'packing_slip' })));
	it('accepts each target', () => {
		expect(parseCapture(true, SID, photos(2), { mode: 'read' }).target).toEqual({ mode: 'read' });
		expect(parseCapture(true, SID, photos(1), { mode: 'po', poId: ' po1 ' }).target).toEqual({ mode: 'po', poId: 'po1' });
		expect(parseCapture(true, SID, photos(1), { mode: 'new', poNumber: ' 77 ', supplierName: 'Acme' }).target).toEqual({ mode: 'new', poNumber: '77', supplierName: 'Acme' });
	});
	it('holds the limits', () => {
		expect(parseCapture(true, SID, photos(12), { mode: 'read' }).photos).toHaveLength(12);
		expect(() => parseCapture(true, SID, photos(13), { mode: 'read' })).toThrow(/At most 12/);
		expect(() => parseCapture(true, SID, '[]', { mode: 'read' })).toThrow(/at least one/);
		expect(() => parseCapture(true, SID, 'not json', { mode: 'read' })).toThrow(/at least one/);
		expect(() => parseCapture(true, '', photos(1), { mode: 'read' })).toThrow(/session/);
	});
	it('refuses a key from another session, a repeated key, an unknown kind and a missing target', () => {
		const other = JSON.stringify([{ key: phonePhotoKey(true, 'other', 1, 'a'), kind: 'po' }]);
		expect(() => parseCapture(true, SID, other, { mode: 'read' })).toThrow(/does not belong/);
		expect(() => parseCapture(false, SID, photos(1), { mode: 'read' })).toThrow(/does not belong/);
		expect(() => parseCapture(true, SID, JSON.stringify([{ key: key(1), kind: 'po' }, { key: key(1), kind: 'po' }]), { mode: 'read' })).toThrow(/does not belong/);
		expect(() => parseCapture(true, SID, JSON.stringify([{ key: key(1), kind: 'label' }]), { mode: 'read' })).toThrow(/Unknown photo type/);
		expect(() => parseCapture(true, SID, photos(1), { mode: 'new', poNumber: '77' })).toThrow(/Supplier/);
		expect(() => parseCapture(true, SID, photos(1), { mode: 'new', supplierName: 'Acme' })).toThrow(/PO number/);
		expect(() => parseCapture(true, SID, photos(1), { mode: 'po' })).toThrow(/Choose a PO/);
		expect(() => parseCapture(true, SID, photos(1), {})).toThrow(/where the photos go/);
	});
});

describe('savePhoneCapture', () => {
	it('puts photos on a PO typed by hand without calling the reader', async () => {
		const { deps, pos, calls } = fake();
		const r = await savePhoneCapture(deps, {
			sessionId: SID, photos: [{ key: key(1), kind: 'packing_slip' }, { key: key(2), kind: 'coc' }],
			target: { mode: 'new', poNumber: 'PO-9', supplierName: 'Acme' }
		}, user);
		expect(calls.read).toBe(0);
		expect(r.attached).toBe(2);
		expect(r.message).toBe('PO PO-9 Added · 2 Photos Saved');
		expect(pos.get(r.poId)!.docs.map((d) => [d.kind, d.r2Key, d.fileUrl])).toEqual([
			['packing_slip', key(1), `/api/r2/files/${key(1)}`], ['coc', key(2), `/api/r2/files/${key(2)}`]
		]);
	});
	it('reads only the PO and packing-slip photos and attaches all of them', async () => {
		const f = fake();
		for (const n of [1, 2, 3]) f.stored.set(key(n), Buffer.from(`photo${n}`));
		let sent: string[] = [];
		f.deps.read = async (files) => {
			sent = files.map((x) => x.data.toString());
			return { extracted: { poNumber: 'PO-77', supplierName: 'Acme', lines: [{}, {}], unreadable: null }, rotated: 0, files };
		};
		const r = await savePhoneCapture(f.deps, {
			sessionId: SID, photos: [{ key: key(1), kind: 'po' }, { key: key(2), kind: 'other' }, { key: key(3), kind: 'packing_slip' }], target: { mode: 'read' }
		}, user);
		expect(sent).toEqual(['photo1', 'photo3']);
		expect(r.poNumber).toBe('PO-77');
		expect(r.attached).toBe(3);
		expect(r.message).toBe('PO PO-77 Read, 2 Lines · 1 Flagged To Check · 3 Photos Saved');
	});
	it('does not attach a photo twice when the save is asked again', async () => {
		const f = fake();
		f.stored.set(key(1), Buffer.from('x'));
		const input = { sessionId: SID, photos: [{ key: key(1), kind: 'po' as const }], target: { mode: 'read' as const } };
		const first = await savePhoneCapture(f.deps, input, user);
		const second = await savePhoneCapture(f.deps, input, user);
		expect(second.attached).toBe(0);
		expect(f.pos.get(first.poId)!.docs).toHaveLength(1);
	});
	it('keeps the upright copy when the reader had to turn the photo', async () => {
		const f = fake();
		f.stored.set(key(1), Buffer.from('sideways'));
		f.deps.read = async () => ({
			extracted: { poNumber: 'PO-1', supplierName: 'Acme', lines: [], unreadable: null }, rotated: 90,
			files: [{ data: Buffer.from('upright'), mediaType: 'image/jpeg', fileName: 'a.jpg' }]
		});
		const r = await savePhoneCapture(f.deps, { sessionId: SID, photos: [{ key: key(1), kind: 'po' }], target: { mode: 'read' } }, user);
		expect(f.stored.get(key(1))!.toString()).toBe('upright');
		expect(r.message).toContain('Photo Turned Upright');
	});
	it('refuses a read with no paperwork photo, and attaches nothing when the read fails', async () => {
		const f = fake();
		f.stored.set(key(1), Buffer.from('x'));
		await expect(savePhoneCapture(f.deps, { sessionId: SID, photos: [{ key: key(1), kind: 'other' }], target: { mode: 'read' } }, user)).rejects.toThrow(/PO or Packing Slip/);
		f.deps.read = async (files) => ({ extracted: { poNumber: null, supplierName: 'Acme', lines: [], unreadable: null }, rotated: 0, files });
		await expect(savePhoneCapture(f.deps, { sessionId: SID, photos: [{ key: key(1), kind: 'po' }], target: { mode: 'read' } }, user)).rejects.toThrow(/Could not read the PO number/);
		expect(f.pos.size).toBe(0);
	});
	it('says so when a stored photo cannot be fetched', async () => {
		const f = fake();
		await expect(savePhoneCapture(f.deps, { sessionId: SID, photos: [{ key: key(1), kind: 'po' }], target: { mode: 'read' } }, user)).rejects.toThrow(/could not be fetched/);
		expect(f.calls.read).toBe(0);
	});
	it('refuses a closed session and a PO from another session', async () => {
		const f = fake();
		await expect(savePhoneCapture(f.deps, { sessionId: 'closed', photos: [{ key: key(1), kind: 'po' }], target: { mode: 'po', poId: 'po1' } }, user)).rejects.toThrow(/is closed/);
		await expect(savePhoneCapture(f.deps, { sessionId: SID, photos: [{ key: key(1), kind: 'po' }], target: { mode: 'po', poId: 'elsewhere' } }, user)).rejects.toThrow(/not in this session/);
	});
});
