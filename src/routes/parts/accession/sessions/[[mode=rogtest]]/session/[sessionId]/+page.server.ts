import { error, fail } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { resolveSigner } from '$lib/server/services/rog-signer';
import { PartDefinition } from '$lib/server/db';
import { uploadToR2 } from '$lib/server/services/r2';
import {
	loadSession, addPurchaseOrder, updatePurchaseOrder, removePurchaseOrder, setPoBarcode, addLine, updateLine, setLinePart, confirmLine,
	clearLineFlags, removeLine, addDocument, createPoFromExtraction, addSamplePo, scanLine,
	closeSession, voidSession, partHints, rogCtx, RogError, criticalPartIds, partSpecs, addPartSpec, signLine,
	type RogCtx, type PoDocumentInput
} from '$lib/server/services/rog';
import { extractPurchaseOrder, PO_READ_MODEL, type PoFile } from '$lib/server/services/rog-extract';
import { lineVariance, lineFlags, closeBlockers, signoffState, unusedReadLines } from '$lib/rog/rules';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'inventory:read');
	const ctx = rogCtx(params.mode === 'test');
	const loaded = await loadSession(ctx, params.sessionId);
	if (!loaded) throw error(404, 'Session not found');
	const { session, pos, lots } = loaded;
	const isOpen = session.status === 'open';

	// The pickers are only needed while the session can still be edited.
	const [parts, suppliers] = isOpen
		? await Promise.all([
			PartDefinition.find({ isActive: { $ne: false } }).select('partNumber name supplierPartNumber vendorPartNumber unitOfMeasure').sort({ partNumber: 1 }).lean() as Promise<any[]>,
			ctx.Supplier.find({}).select('name').sort({ name: 1 }).lean() as Promise<any[]>
		])
		: [[], []];

	const lotById = new Map(lots.map((l) => [String(l._id), l]));
	// Critical is read from the parts list on every load, so a part given the
	// label tomorrow is treated as critical from then on with no other setup.
	const partIds = pos.flatMap((po) => (po.lines ?? []).map((l: any) => String(l.partId ?? ''))).filter(Boolean);
	const critical = await criticalPartIds(partIds);
	const specs = await partSpecs(ctx, [...critical]);
	const signature = (s: any) => s?.decision
		? { by: s.by?.username ?? '', at: s.at ?? null, decision: s.decision as string, reason: s.reason ?? '', via: s.via ?? '' }
		: null;
	const view = pos.map((po) => ({
		id: String(po._id),
		poNumber: po.poNumber,
		supplierName: po.supplierName ?? '',
		poBarcode: po.poBarcode ?? '',
		status: po.status,
		fromDocument: !!po.extractedRaw,
		// Printed lines the reader could not turn into a PO line, from the latest read.
		leftOff: (po.documentReads?.length ? po.documentReads[po.documentReads.length - 1].issues ?? [] : [])
			.filter((i: any) => i.outcome === 'Left Off The PO').map((i: any) => ({ position: i.position, reason: i.reason })),
		readSeconds: po.documentReads?.length ? Math.round((po.documentReads[po.documentReads.length - 1].durationMs ?? 0) / 1000) : null,
		unreadable: po.extractedRaw?.unreadable ?? '',
		// Lines the reader found on the paper that the PO does not carry now: they fill the add-line form.
		readNotOnPo: isOpen ? unusedReadLines(po.extractedRaw?.lines, po.lines ?? []) : [],
		// A PO with a lot issued in this session stays; its lines are corrected instead.
		canRemove: isOpen && !(po.lines ?? []).some((l: any) => l.lotId && lotById.has(String(l.lotId))),
		documents: (po.documents ?? []).map((d: any) => ({
			id: String(d._id), kind: d.kind, lineNo: d.lineNo ?? null, fileUrl: d.fileUrl, fileName: d.fileName
		})),
		lines: (po.lines ?? []).map((line: any) => {
			const lot = line.lotId ? lotById.get(String(line.lotId)) : null;
			return {
				lineNo: line.lineNo,
				supplierPartNumber: line.supplierPartNumber ?? '',
				buyerPartNumber: line.buyerPartNumber ?? '',
				description: line.description ?? '',
				partNumber: line.partNumber ?? '',
				partName: line.partName ?? '',
				matched: !!line.partId,
				// A line with its lot issued has been through the receiver's hands already.
				flags: line.lotId ? [] : lineFlags(line),
				canClearFlags: !line.lotId && (line.reviewFlags ?? []).length > 0,
				readNote: line.readNote ?? '',
				qtyOrdered: line.qtyOrdered ?? 0,
				qtyReceived: line.qtyReceived ?? null,
				variance: lineVariance(line),
				uom: line.uom ?? 'ea',
				unitsPerPack: line.unitsPerPack ?? 1,
				status: line.status ?? 'expected',
				critical: critical.has(String(line.partId ?? '')),
				signoffState: signoffState(line),
				operatorSignoff: signature(line.signoff?.operator),
				managerSignoff: signature(line.signoff?.manager),
				specs: critical.has(String(line.partId ?? '')) ? specs.get(String(line.partId)) ?? [] : [],
				// A PO rejoining a later session still shows its earlier lots, read-only.
				lot: lot
					? {
						id: String(lot._id), lotNumber: lot.lotNumber ?? '', lotBarcode: lot.lotId ?? '',
						quantity: lot.quantity ?? 0, status: lot.status, inThisSession: true
					}
					: line.lotId
						? { id: String(line.lotId), lotNumber: '', lotBarcode: '', quantity: 0, status: '', inThisSession: false }
						: null
			};
		})
	}));

	return {
		test: ctx.test,
		base: ctx.base,
		username: locals.user?.username ?? '',
		isAdmin: isAdmin(locals.user),
		session: JSON.parse(JSON.stringify({
			id: String(session._id), sessionNumber: session.sessionNumber, status: session.status,
			openedAt: session.openedAt ?? null, openedBy: session.openedBy?.username ?? '',
			closedAt: session.closedAt ?? null, closedBy: session.closedBy?.username ?? '', notes: session.notes ?? ''
		})),
		pos: JSON.parse(JSON.stringify(view)),
		closeBlockers: isOpen ? closeBlockers(pos) : [],
		parts: parts.map((p) => ({
			partNumber: p.partNumber ?? '', name: p.name ?? '',
			supplierPartNumber: p.supplierPartNumber ?? '', vendorPartNumber: p.vendorPartNumber ?? '', uom: p.unitOfMeasure ?? ''
		})),
		suppliers: suppliers.map((s) => s.name as string)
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
const files = (form: FormData, key: string) => (form.getAll(key) as File[]).filter((f) => f && typeof f !== 'string' && f.size > 0);

/** Store an uploaded file. Test uploads go under their own prefix. */
async function store(ctx: RogCtx, folder: string, kind: PoDocumentInput['kind'], file: File, data: Buffer, lineNo?: number): Promise<PoDocumentInput> {
	const ext = (file.name.split('.').pop() ?? 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
	const r2Key = `${ctx.test ? 'rog-test' : 'rog'}/${folder}/${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
	await uploadToR2(data, r2Key, file.type || 'application/octet-stream');
	return { kind, lineNo, r2Key, fileUrl: `/api/r2/files/${r2Key}`, fileName: file.name };
}

export const actions: Actions = {
	/** Photograph or upload the paperwork: read it, build the PO and its lines, keep the image. */
	readPo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const form = await request.formData();
		const kind = text(form, 'kind') === 'packing_slip' ? 'packing_slip' : 'po';
		const uploads = files(form, 'file');
		if (uploads.length === 0) return fail(400, { error: 'Choose a photo or PDF of the PO' });

		const read: { file: File; po: PoFile }[] = [];
		for (const file of uploads) {
			read.push({ file, po: { data: Buffer.from(await file.arrayBuffer()), mediaType: file.type, fileName: file.name } });
		}
		const started = Date.now();
		const extracted = await run(async () => extractPurchaseOrder(read.map((r) => r.po), await partHints()));
		const durationMs = Date.now() - started;
		if (!extracted.ok) return extracted.failure;
		const { extracted: reading, rotated, files: readFiles } = extracted.value;

		// Keep the image as it was read: upright, even when the photo was not.
		const docs: PoDocumentInput[] = [];
		try {
			for (let i = 0; i < read.length; i++) {
				const upright = readFiles[i];
				const file = new File([new Uint8Array(upright.data)], upright.fileName, { type: upright.mediaType });
				docs.push(await store(ctx, `session/${params.sessionId}`, kind, file, upright.data));
			}
		} catch (err) {
			// The lines are worth more than the picture: keep going and say so.
			console.error('[rog] PO image upload failed:', err);
		}
		const r = await run(() => createPoFromExtraction(ctx, params.sessionId, reading, docs, locals.user as any,
			{ durationMs, model: PO_READ_MODEL, pages: read.length, rotated }));
		if (!r.ok) return r.failure;
		const v = r.value;
		const parts = [`PO ${v.poNumber} ${v.existing ? 'Rejoined' : 'Read'} In ${Math.round(durationMs / 1000)} s, ${v.lines} Lines`];
		if (v.poNumberLabel) parts.push(`Number Read From "${v.poNumberLabel}"`);
		if (rotated) parts.push('Photo Turned Upright');
		if (v.flagged) parts.push(`${v.flagged} Flagged To Check`);
		if (v.guessed) parts.push(`⚠ ${v.guessed} Best Guess Parts To Double Check`);
		if (v.leftOff) parts.push(`⚠ ${v.leftOff} Printed Lines Could Not Be Read And Are Not On The PO`);
		if (docs.length < read.length) parts.push('Image Not Saved');
		if (v.unreadable) parts.push(`Check: ${v.unreadable}`);
		return { message: parts.join(' · '), poId: String(v.poId) };
	},

	samplePo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => addSamplePo(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'which'), locals.user as any));
		return r.ok ? { message: `PO ${r.value.poNumber} Loaded, ${r.value.lines} Lines` } : r.failure;
	},

	addPo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => addPurchaseOrder(rogCtx(params.mode === 'test'), params.sessionId,
			{ poNumber: text(form, 'poNumber'), supplierName: text(form, 'supplierName') }, locals.user as any));
		return r.ok ? { message: r.value.existing ? 'PO Rejoined' : 'PO Added' } : r.failure;
	},

	editPo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => updatePurchaseOrder(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'),
			{ poNumber: text(form, 'poNumber'), supplierName: text(form, 'supplierName') }, locals.user as any));
		return r.ok ? { message: 'PO Saved' } : r.failure;
	},

	removePo: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => removePurchaseOrder(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), locals.user as any));
		return r.ok ? { message: `PO ${r.value.poNumber} Removed` } : r.failure;
	},

	poBarcode: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => setPoBarcode(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), text(form, 'code'), locals.user as any));
		return r.ok ? { message: 'PO Barcode Linked' } : r.failure;
	},

	addLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => addLine(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), {
			supplierPartNumber: text(form, 'supplierPartNumber'),
			description: text(form, 'description'),
			partNumber: text(form, 'partNumber'),
			qtyOrdered: Number(text(form, 'qtyOrdered')),
			uom: text(form, 'uom'),
			unitsPerPack: Number(text(form, 'unitsPerPack') || 1)
		}, locals.user as any));
		if (!r.ok) return r.failure;
		return { message: r.value.matched ? `Line ${r.value.lineNo} Added` : `Line ${r.value.lineNo} Added, Supplier P/N Matches No BIMS Record` };
	},

	editLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const ctx = rogCtx(params.mode === 'test');
		const poId = text(form, 'poId');
		const lineNo = Number(text(form, 'lineNo'));
		// The part is chosen in the same form. Set it first, so a line with no
		// supplier number can still be saved once it has a part.
		const partNumber = text(form, 'partNumber');
		const r = await run(async () => {
			if (partNumber) await setLinePart(ctx, params.sessionId, poId, lineNo, partNumber, locals.user as any, { onlyIfChanged: true });
			await updateLine(ctx, params.sessionId, poId, lineNo, {
				supplierPartNumber: text(form, 'supplierPartNumber'),
				description: text(form, 'description'),
				qtyOrdered: Number(text(form, 'qtyOrdered')),
				uom: text(form, 'uom'),
				unitsPerPack: Number(text(form, 'unitsPerPack') || 1)
			}, locals.user as any);
		});
		return r.ok ? { message: 'Line Saved' } : r.failure;
	},

	checkLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => clearLineFlags(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), locals.user as any));
		return r.ok ? { message: 'Line Marked Checked' } : r.failure;
	},

	linePart: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => setLinePart(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), text(form, 'partNumber'), locals.user as any));
		return r.ok ? { message: 'Part Matched' } : r.failure;
	},

	confirmLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const qty = text(form, 'qtyReceived');
		if (qty === '') return fail(400, { error: 'Quantity received is required' });
		const r = await run(() => confirmLine(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), Number(qty), locals.user as any));
		return r.ok ? { message: 'Quantity Confirmed' } : r.failure;
	},

	/** Keep a spec or drawing with a critical part. */
	specUpload: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const form = await request.formData();
		const poId = text(form, 'poId');
		const lineNo = Number(text(form, 'lineNo'));
		const uploads = files(form, 'file');
		if (uploads.length === 0) return fail(400, { error: 'Choose a spec or drawing file' });
		for (const file of uploads) {
			let doc: PoDocumentInput;
			try {
				doc = await store(ctx, 'part-specs', 'other', file, Buffer.from(await file.arrayBuffer()));
			} catch (err) {
				console.error('[rog] spec upload failed:', err);
				return fail(500, { error: `Upload failed: ${err instanceof Error ? err.message : 'unknown error'}` });
			}
			const r = await run(() => addPartSpec(ctx, params.sessionId, poId, lineNo,
				{ r2Key: doc.r2Key, fileUrl: doc.fileUrl, fileName: doc.fileName }, locals.user as any));
			if (!r.ok) return r.failure;
		}
		return { message: uploads.length === 1 ? 'Spec Saved With The Part' : `${uploads.length} Spec Files Saved With The Part` };
	},

	/** One of the two signatures on a critical line. A scanned badge signs as its holder. */
	signLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const form = await request.formData();
		const stage = text(form, 'stage') === 'manager' ? 'manager' : 'operator';
		const decision = text(form, 'decision') === 'reject' ? 'reject' : 'approve';
		const badge = text(form, 'badge');
		const me = locals.user as any;
		const resolved = await run(() => resolveSigner(ctx, me, badge));
		if (!resolved.ok) return resolved.failure;
		const signer = resolved.value;
		const qty = text(form, 'qtyReceived');
		const r = await run(() => signLine(ctx, params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')),
			{ stage, decision, reason: text(form, 'reason'), qtyReceived: qty === '' ? undefined : Number(qty) }, signer, me));
		if (!r.ok) return r.failure;
		const by = signer.via === 'badge' ? ` By ${signer.username}` : '';
		if (r.value.decision === 'rejected') return { message: `⚠ Line Rejected${by}` };
		return { message: stage === 'operator' ? 'Operator Sign-Off Saved, Awaiting Manager Sign-Off' : `Manager Sign-Off Saved${by}, Quantity Confirmed` };
	},

	removeLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => removeLine(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), locals.user as any));
		return r.ok ? { message: 'Line Removed' } : r.failure;
	},

	scanLine: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => scanLine(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'poId'), Number(text(form, 'lineNo')), text(form, 'code'), locals.user as any));
		if (!r.ok) return r.failure;
		return { message: r.value.rejected ? `Rejected Lot ${r.value.lotNumber} Recorded, Not Added To Inventory` : `Lot ${r.value.lotNumber} Issued` };
	},

	upload: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const form = await request.formData();
		const poId = text(form, 'poId');
		const kind = text(form, 'kind') as PoDocumentInput['kind'];
		if (!['po', 'packing_slip', 'coc', 'other'].includes(kind)) return fail(400, { error: 'Unknown document type' });
		const lineNo = text(form, 'lineNo') ? Number(text(form, 'lineNo')) : undefined;
		const uploads = files(form, 'file');
		if (!poId || uploads.length === 0) return fail(400, { error: 'Choose a file' });

		for (const file of uploads) {
			let doc: PoDocumentInput;
			try {
				doc = await store(ctx, `po/${poId}`, kind, file, Buffer.from(await file.arrayBuffer()), lineNo);
			} catch (err) {
				console.error('[rog] upload failed:', err);
				return fail(500, { error: `Upload failed: ${err instanceof Error ? err.message : 'unknown error'}` });
			}
			const r = await run(() => addDocument(ctx, params.sessionId, poId, doc, locals.user as any));
			if (!r.ok) return r.failure;
		}
		return { message: uploads.length === 1 ? 'Document Saved' : `${uploads.length} Documents Saved` };
	},

	close: async ({ locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const r = await run(() => closeSession(ctx, params.sessionId, locals.user as any));
		if (!r.ok) return r.failure;
		return { message: ctx.test ? `Test Session Closed, ${r.value.posted} Test Lots Accepted, Nothing Posted` : `Session Closed, ${r.value.posted} Lots Posted To Inventory` };
	},

	void: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const r = await run(() => voidSession(rogCtx(params.mode === 'test'), params.sessionId, text(form, 'reason'), locals.user as any));
		return r.ok ? { message: 'Session Voided' } : r.failure;
	}
};

// Reading a PO photo is a model call of about half a minute, and a photo that
// was not upright is straightened and read a second time.
export const config = { maxDuration: 180 };
