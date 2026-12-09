import { error, fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, PartDefinition, Supplier } from '$lib/server/db';
import { uploadToR2 } from '$lib/server/services/r2';
import {
	loadSession, addPurchaseOrder, setPoBarcode, addLine, setLinePart, confirmLine, removeLine,
	addDocument, scanLine, setLotLocation, knownLocations, closeSession, voidSession, RogError
} from '$lib/server/services/rog';
import { lineVariance, closeBlockers } from '$lib/rog/rules';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'inventory:read');
	const loaded = await loadSession(params.sessionId);
	if (!loaded) throw error(404, 'Session not found');
	const { session, pos, lots } = loaded;
	const isOpen = session.status === 'open';

	// The pickers are only needed while the session can still be edited.
	const [parts, suppliers, locations] = isOpen
		? await Promise.all([
			PartDefinition.find({ isActive: { $ne: false } }).select('partNumber name').sort({ partNumber: 1 }).lean() as Promise<any[]>,
			Supplier.find({}).select('name').sort({ name: 1 }).lean() as Promise<any[]>,
			knownLocations()
		])
		: [[], [], []];

	const lotById = new Map(lots.map((l) => [String(l._id), l]));
	const view = pos.map((po) => ({
		id: String(po._id),
		poNumber: po.poNumber,
		supplierName: po.supplierName ?? '',
		poBarcode: po.poBarcode ?? '',
		status: po.status,
		documents: (po.documents ?? []).map((d: any) => ({
			id: String(d._id), kind: d.kind, lineNo: d.lineNo ?? null, fileUrl: d.fileUrl, fileName: d.fileName
		})),
		lines: (po.lines ?? []).map((line: any) => {
			const lot = line.lotId ? lotById.get(String(line.lotId)) : null;
			return {
				lineNo: line.lineNo,
				supplierPartNumber: line.supplierPartNumber ?? '',
				description: line.description ?? '',
				partNumber: line.partNumber ?? '',
				partName: line.partName ?? '',
				matched: !!line.partId,
				qtyOrdered: line.qtyOrdered ?? 0,
				qtyReceived: line.qtyReceived ?? null,
				variance: lineVariance(line),
				uom: line.uom ?? 'ea',
				unitsPerPack: line.unitsPerPack ?? 1,
				status: line.status ?? 'expected',
				lot: lot
					? {
						id: String(lot._id), lotNumber: lot.lotNumber ?? '', lotBarcode: lot.lotId ?? '',
						quantity: lot.quantity ?? 0, bags: lot.bagScans?.length ?? 0,
						storageLocation: lot.storageLocation ?? '', status: lot.status,
						// A PO rejoining a later session still shows its earlier lots, read-only.
						inThisSession: true
					}
					: line.lotId ? { id: String(line.lotId), lotNumber: '', lotBarcode: '', quantity: 0, bags: 0, storageLocation: '', status: '', inThisSession: false } : null
			};
		})
	}));

	return {
		session: JSON.parse(JSON.stringify({
			id: String(session._id), sessionNumber: session.sessionNumber, status: session.status,
			openedAt: session.openedAt ?? null, openedBy: session.openedBy?.username ?? '',
			closedAt: session.closedAt ?? null, closedBy: session.closedBy?.username ?? '', notes: session.notes ?? ''
		})),
		pos: JSON.parse(JSON.stringify(view)),
		closeBlockers: isOpen ? closeBlockers(pos, lots) : [],
		parts: parts.map((p) => ({ partNumber: p.partNumber ?? '', name: p.name ?? '' })),
		suppliers: suppliers.map((s) => s.name as string),
		locations
	};
};

/** Run a service call; an operator-facing refusal becomes a 400 with its message. */
async function run<T>(fn: () => Promise<T>) {
	try {
		return { ok: true as const, value: await fn() };
	} catch (err) {
		if (err instanceof RogError) return { ok: false as const, failure: fail(400, { error: err.message }) };
		throw err;
	}
}

const text = (form: FormData, key: string) => form.get(key)?.toString().trim() ?? '';

export const actions: Actions = {
	addPo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => addPurchaseOrder(params.sessionId,
			{ poNumber: text(form, 'poNumber'), supplierName: text(form, 'supplierName') }, locals.user as any));
		return r.ok ? { message: r.value.existing ? 'PO Rejoined' : 'PO Added' } : r.failure;
	},

	poBarcode: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => setPoBarcode(params.sessionId, text(form, 'poId'), text(form, 'code'), locals.user as any));
		return r.ok ? { message: 'PO Barcode Linked' } : r.failure;
	},

	addLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => addLine(params.sessionId, text(form, 'poId'), {
			supplierPartNumber: text(form, 'supplierPartNumber'),
			description: text(form, 'description'),
			partNumber: text(form, 'partNumber'),
			qtyOrdered: Number(text(form, 'qtyOrdered')),
			uom: text(form, 'uom'),
			unitsPerPack: Number(text(form, 'unitsPerPack') || 1)
		}, locals.user as any));
		if (!r.ok) return r.failure;
		return { message: r.value.matched ? `Line ${r.value.lineNo} Added` : `Line ${r.value.lineNo} Added, Part Not Matched` };
	},

	linePart: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => setLinePart(params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), text(form, 'partNumber'), locals.user as any));
		return r.ok ? { message: 'Part Matched' } : r.failure;
	},

	confirmLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const qty = text(form, 'qtyReceived');
		if (qty === '') return fail(400, { error: 'Quantity received is required' });
		const r = await run(() => confirmLine(params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), Number(qty), locals.user as any));
		return r.ok ? { message: 'Quantity Confirmed' } : r.failure;
	},

	removeLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => removeLine(params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), locals.user as any));
		return r.ok ? { message: 'Line Removed' } : r.failure;
	},

	scanLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => scanLine(params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), text(form, 'code'), locals.user as any));
		if (!r.ok) return r.failure;
		return { message: r.value.issued ? `Lot ${r.value.lotNumber} Issued` : `Lot ${r.value.lotNumber} Bag ${r.value.bags} Scanned` };
	},

	lotLocation: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => setLotLocation(params.sessionId, text(form, 'lotId'), text(form, 'location'), locals.user as any));
		return r.ok ? { message: 'Location Saved' } : r.failure;
	},

	upload: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const poId = text(form, 'poId');
		const kind = text(form, 'kind') as 'po' | 'packing_slip' | 'coc' | 'other';
		if (!['po', 'packing_slip', 'coc', 'other'].includes(kind)) return fail(400, { error: 'Unknown document type' });
		const lineNo = text(form, 'lineNo') ? Number(text(form, 'lineNo')) : undefined;
		const files = (form.getAll('file') as File[]).filter((f) => f && f.size > 0);
		if (!poId || files.length === 0) return fail(400, { error: 'Choose a file' });

		for (const file of files) {
			const ext = (file.name.split('.').pop() ?? 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
			const r2Key = `rog/po/${poId}/${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
			try {
				await uploadToR2(Buffer.from(await file.arrayBuffer()), r2Key, file.type || 'application/octet-stream');
			} catch (err) {
				console.error('[rog] upload failed:', err);
				return fail(500, { error: `Upload failed: ${err instanceof Error ? err.message : 'unknown error'}` });
			}
			const r = await run(() => addDocument(params.sessionId, poId,
				{ kind, lineNo, r2Key, fileUrl: `/api/r2/files/${r2Key}`, fileName: file.name }, locals.user as any));
			if (!r.ok) return r.failure;
		}
		return { message: files.length === 1 ? 'Document Saved' : `${files.length} Documents Saved` };
	},

	close: async ({ locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const r = await run(() => closeSession(params.sessionId, locals.user as any));
		return r.ok ? { message: `Session Closed, ${r.value.posted} Lots Posted To Inventory` } : r.failure;
	},

	void: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => voidSession(params.sessionId, text(form, 'reason'), locals.user as any));
		return r.ok ? { message: 'Session Voided' } : r.failure;
	}
};

export const config = { maxDuration: 60 };
