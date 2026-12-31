/**
 * ROG receiving sessions (ROG spec, Phase 1).
 *
 * A session holds purchase orders; each PO line becomes one lot. The lot is an
 * ordinary `receiving_lots` document, so everything that already reads lots
 * (lot history, the lot page, lot scan checks, lot-remaining) sees session lots
 * with no change. A lot is created `in_progress` when its barcode is scanned and
 * is posted to inventory when the session closes.
 *
 * Every function takes a context. The live context works on the real
 * collections. The test context (`rogCtx(true)`) runs the same code on four
 * throwaway collections and never writes anywhere else: no receiving_lots, no
 * inventory, no audit log. It only reads the parts list, to match lines.
 */
import { error } from '@sveltejs/kit';
import type { Model } from 'mongoose';
import {
	connectDB, RogSession, PurchaseOrder, Supplier, ReceivingLot, PartDefinition, AuditLog,
	RogTestSession, RogTestPurchaseOrder, RogTestSupplier, RogTestLot, RogTestPartSpec, PartSpec, OperatorBadge, User,
	ManufacturingMaterial, ManufacturingMaterialTransaction, InventoryTransaction, generateId, generateLotNumber
} from '$lib/server/db';
import { recordTransaction } from '$lib/server/services/inventory-transaction';
import { RogError } from '$lib/server/services/rog-error';
import type { ExtractedPo, PartHint } from '$lib/server/services/rog-extract';
import {
	nextSessionNumber, normalizeCode, supplierKey, supplierPartKey, lotQuantity,
	lotIssueBlocker, poReceiptStatus, closeBlockers, rogBase, unclearFlag, FLAG_UNCLEAR, FLAG_PART, FLAG_GUESS,
	isCriticalCategory, signoffState, inventoryWriteRows
} from '$lib/rog/rules';

export { RogError };
export interface RogUser { _id: string; username: string }

export interface RogCtx {
	test: boolean;
	base: string;
	sessionPrefix: string;
	Session: Model<any>;
	Po: Model<any>;
	Supplier: Model<any>;
	Lot: Model<any>;
	Spec: Model<any>;
}

const LIVE: RogCtx = {
	test: false, base: rogBase(false), sessionPrefix: 'ROG',
	Session: RogSession, Po: PurchaseOrder, Supplier, Lot: ReceivingLot, Spec: PartSpec
};
const TEST: RogCtx = {
	test: true, base: rogBase(true), sessionPrefix: 'TEST-ROG',
	Session: RogTestSession, Po: RogTestPurchaseOrder, Supplier: RogTestSupplier, Lot: RogTestLot, Spec: RogTestPartSpec
};
/**
 * Receiving sessions are live (turned on 2026-12-31 on Alejandro's word): closing
 * a session writes its lots to receiving_lots, inventory and the audit log. ROG
 * Test at /parts/accession/sessions/test stays as the sandbox. Set this false to
 * send every session page back to test only.
 */
export const ROG_LIVE_ENABLED = true;

export function rogCtx(test: boolean): RogCtx {
	if (!test && !ROG_LIVE_ENABLED) throw error(403, 'ROG receiving sessions are in test only. Use ROG Test at /parts/accession/sessions/test');
	return test ? TEST : LIVE;
}

function who(user: RogUser) {
	return { _id: String(user._id), username: user.username };
}

/** Test mode leaves no trace in the audit log: it is not a quality record. */
async function audit(ctx: RogCtx, tableName: string, recordId: string, action: string, user: RogUser, newData: unknown, reason?: string, oldData?: unknown) {
	if (ctx.test) return;
	await AuditLog.create({
		_id: generateId(), tableName, recordId, action,
		oldData: oldData ?? null, newData,
		changedAt: new Date(), changedBy: user.username, reason
	});
}

// ---------------------------------------------------------------- indexes

/**
 * BIMS does not build indexes on boot (PERF-01 BM-05), and normally someone runs
 * scripts/ensure-indexes.ts by hand. ROG builds its own instead, once per server
 * process, the first time a session is opened: collections only ROG uses, plus
 * the two new lookups on receiving_lots. createIndex is a no-op when the index
 * is already there. Never syncIndexes(). A failure is logged and receiving
 * carries on: every uniqueness rule is also checked in code.
 */
const indexesReady = new Map<boolean, Promise<void>>();
export function ensureRogIndexes(ctx: RogCtx): Promise<void> {
	let ready = indexesReady.get(ctx.test);
	if (!ready) {
		ready = (async () => {
			try {
				await Promise.all([
					ctx.Session.createIndexes(),
					ctx.Po.createIndexes(),
					ctx.Supplier.createIndexes(),
					ctx.test
						? ctx.Lot.createIndexes()
						: Promise.all([
							ctx.Lot.collection.createIndex({ rogSessionId: 1 }, { sparse: true }),
							ctx.Lot.collection.createIndex({ purchaseOrderId: 1, poLineNo: 1 }, { sparse: true })
						])
				]);
			} catch (err) {
				indexesReady.delete(ctx.test); // try again on the next session
				console.error('[rog] index build failed:', err);
			}
		})();
		indexesReady.set(ctx.test, ready);
	}
	return ready;
}

// ---------------------------------------------------------------- sessions

export async function openSession(ctx: RogCtx, user: RogUser, notes?: string) {
	await connectDB();
	await ensureRogIndexes(ctx);
	const year = new Date().getFullYear();
	// The unique index on sessionNumber settles two people starting at once: the
	// loser's insert fails and takes the next number.
	for (let attempt = 0; attempt < 5; attempt++) {
		const latest = await ctx.Session.findOne({ sessionNumber: { $regex: `^${ctx.sessionPrefix}-${year}-` } })
			.select('sessionNumber').sort({ sessionNumber: -1 }).lean() as any;
		const sessionNumber = nextSessionNumber(year, latest?.sessionNumber, ctx.sessionPrefix);
		try {
			const session = await ctx.Session.create({
				_id: generateId(), sessionNumber, status: 'open',
				openedAt: new Date(), openedBy: who(user), notes: notes || undefined, updatedBy: who(user)
			});
			await audit(ctx, 'rog_sessions', session._id, 'INSERT', user, { sessionNumber });
			return { _id: String(session._id), sessionNumber };
		} catch (err: any) {
			if (err?.code !== 11000) throw err;
		}
	}
	throw new RogError('Could not issue a session number. Try again.');
}

async function requireOpenSession(ctx: RogCtx, sessionId: string) {
	await connectDB();
	const session = await ctx.Session.findById(sessionId).lean() as any;
	if (!session) throw new RogError('Session not found');
	if (session.status !== 'open') throw new RogError(`Session ${session.sessionNumber} is ${session.status}`);
	return session;
}

async function requirePoInSession(ctx: RogCtx, sessionId: string, poId: string) {
	const po = await ctx.Po.findOne({ _id: poId, rogSessionIds: sessionId }).lean() as any;
	if (!po) throw new RogError('Purchase order is not in this session');
	return po;
}

function findLine(po: any, lineNo: number) {
	const line = (po.lines ?? []).find((l: any) => l.lineNo === lineNo);
	if (!line) throw new RogError(`PO ${po.poNumber} has no line ${lineNo}`);
	return line;
}

export async function loadSession(ctx: RogCtx, sessionId: string) {
	await connectDB();
	const session = await ctx.Session.findById(sessionId).lean() as any;
	if (!session) return null;
	const [pos, lots] = await Promise.all([
		ctx.Po.find({ rogSessionIds: sessionId }).sort({ createdAt: 1 }).lean(),
		ctx.Lot.find({ rogSessionId: sessionId })
			.select('lotId lotNumber part quantity uom status purchaseOrderId poLineNo createdAt')
			.lean()
	]);
	return { session, pos: pos as any[], lots: lots as any[] };
}

// ---------------------------------------------------------------- barcodes

/**
 * Refuse a sticker that already means something. One scan must resolve to
 * exactly one record of one type (spec §6). Test mode only checks test records,
 * so a real sticker can be reused for a test without touching the real one.
 */
async function assertCodeFree(ctx: RogCtx, code: string, opts: { exceptPoId?: string } = {}) {
	const [po, lot, part] = await Promise.all([
		ctx.Po.findOne({ poBarcode: code, ...(opts.exceptPoId ? { _id: { $ne: opts.exceptPoId } } : {}) })
			.select('poNumber').lean() as Promise<any>,
		ctx.Lot.findOne({ $or: [{ lotId: code }, { bagBarcode: code }] }).select('lotNumber').lean() as Promise<any>,
		ctx.test
			? Promise.resolve(null)
			: PartDefinition.findOne({ $or: [{ barcode: code }, { altBarcodes: code.toLowerCase() }] }).select('partNumber').lean() as Promise<any>
	]);
	if (po) throw new RogError(`Barcode ${code} is already on PO ${po.poNumber}`);
	if (lot) throw new RogError(`Barcode ${code} is already lot ${lot.lotNumber ?? ''}`.trim());
	if (part) throw new RogError(`Barcode ${code} is the part label for ${part.partNumber}`);
}

/** Scan any code, get the record it belongs to (spec §11 step 1). */
export async function resolveCode(ctx: RogCtx, raw: unknown): Promise<{ type: 'po' | 'lot' | 'part' | 'session'; href: string; label: string } | null> {
	const code = normalizeCode(raw);
	if (!code) return null;
	await connectDB();
	const [po, lot, part, session] = await Promise.all([
		ctx.Po.findOne({ poBarcode: code }).select('poNumber').lean() as Promise<any>,
		ctx.Lot.findOne({ $or: [{ lotId: code }, { bagBarcode: code }] }).select('lotNumber lotId purchaseOrderId').lean() as Promise<any>,
		ctx.test
			? Promise.resolve(null)
			: PartDefinition.findOne({ $or: [{ barcode: code }, { altBarcodes: code.toLowerCase() }] }).select('partNumber').lean() as Promise<any>,
		ctx.Session.findOne({ sessionNumber: code.toUpperCase() }).select('sessionNumber').lean() as Promise<any>
	]);
	if (po) return { type: 'po', href: `${ctx.base}/po/${po._id}`, label: `PO ${po.poNumber}` };
	if (lot) {
		// A test lot has no lot page of its own; its PO page shows it.
		const href = ctx.test ? `${ctx.base}/po/${lot.purchaseOrderId}` : `/parts/accession/${lot._id}`;
		return { type: 'lot', href, label: `Lot ${lot.lotNumber ?? lot.lotId}` };
	}
	if (part) return { type: 'part', href: `/parts/${part._id}`, label: part.partNumber };
	if (session) return { type: 'session', href: `${ctx.base}/session/${session._id}`, label: session.sessionNumber };
	return null;
}

// ---------------------------------------------------------------- suppliers and parts

async function findOrCreateSupplier(ctx: RogCtx, name: string, user: RogUser) {
	const key = supplierKey(name);
	if (!key) throw new RogError('Supplier is required');
	const existing = await ctx.Supplier.findOne({ nameKey: key }).lean() as any;
	if (existing) return existing;
	let created;
	try {
		created = await ctx.Supplier.create({
			_id: generateId(), name: name.trim().replace(/\s+/g, ' '), nameKey: key, createdBy: user.username
		});
	} catch (err) {
		// Two reads running side by side can both meet a new supplier: the second one uses the first one's record.
		const other = (err as any)?.code === 11000 ? await ctx.Supplier.findOne({ nameKey: key }).lean() as any : null;
		if (other) return other;
		throw err;
	}
	await audit(ctx, 'suppliers', created._id, 'INSERT', user, { name: created.name });
	return created.toObject() as any;
}

/** The parts list the paperwork reader is given, so it can resolve half-legible lines. Read-only. */
export async function partHints(): Promise<PartHint[]> {
	await connectDB();
	const parts = await PartDefinition.find({ isActive: { $ne: false }, partNumber: { $nin: [null, ''] } })
		.select('partNumber name supplierPartNumber vendorPartNumber').sort({ partNumber: 1 }).lean() as any[];
	return parts.map((p) => ({
		partNumber: String(p.partNumber), name: String(p.name ?? ''),
		supplierPartNumber: p.supplierPartNumber || undefined, vendorPartNumber: p.vendorPartNumber || undefined
	}));
}

/** Read-only lookup in the real parts list, in both modes. */
async function partByNumber(partNumber: string) {
	const pn = partNumber.trim();
	if (!pn) return null;
	return await PartDefinition.findOne({ partNumber: pn, isActive: { $ne: false } })
		.select('partNumber name unitOfMeasure').lean() as any;
}

/**
 * The BIMS part a supplier part number means, when BIMS can tell on its own.
 * `candidates` lists the part numbers when more than one part carries it.
 */
async function matchPartDetail(ctx: RogCtx, supplierId: string | undefined, supplierPartNumber: string): Promise<{ part: any; candidates: string[] }> {
	const key = supplierPartKey(supplierPartNumber);
	if (!key) return { part: null, candidates: [] };
	if (supplierId) {
		const supplier = await ctx.Supplier.findById(supplierId).select('partNumberMap').lean() as any;
		const learned = (supplier?.partNumberMap ?? []).find((m: any) => supplierPartKey(m.supplierPartNumber) === key);
		if (learned?.partId) {
			const part = await PartDefinition.findById(learned.partId).select('partNumber name').lean() as any;
			if (part) return { part, candidates: [] };
		}
	}
	const pn = supplierPartNumber.trim();
	const hits = await PartDefinition.find({
		isActive: { $ne: false },
		$or: [{ supplierPartNumber: pn }, { vendorPartNumber: pn }, { partNumber: pn }]
	}).select('partNumber name').limit(5).lean() as any[];
	// More than one candidate is a question for the receiver, not a guess for BIMS.
	return hits.length === 1 ? { part: hits[0], candidates: [] } : { part: null, candidates: hits.map((h) => h.partNumber) };
}

async function matchPart(ctx: RogCtx, supplierId: string | undefined, supplierPartNumber: string) {
	return (await matchPartDetail(ctx, supplierId, supplierPartNumber)).part;
}

async function learnMapping(ctx: RogCtx, supplierId: string | undefined, supplierPartNumber: string | undefined, part: any, user: RogUser) {
	const key = supplierPartKey(supplierPartNumber);
	if (!supplierId || !key) return;
	await ctx.Supplier.updateOne({ _id: supplierId }, { $pull: { partNumberMap: { supplierPartNumber: key } } });
	await ctx.Supplier.updateOne({ _id: supplierId }, {
		$push: {
			partNumberMap: {
				supplierPartNumber: key, partId: String(part._id), partNumber: part.partNumber,
				confirmedAt: new Date(), confirmedBy: user.username
			}
		}
	});
}

// ---------------------------------------------------------------- purchase orders

export async function addPurchaseOrder(ctx: RogCtx, sessionId: string, input: { poNumber: string; supplierName: string; extractedRaw?: unknown }, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const poNumber = input.poNumber.trim();
	if (!poNumber) throw new RogError('PO number is required');
	const supplier = await findOrCreateSupplier(ctx, input.supplierName, user);

	// The same PO coming back (a later shipment) rejoins its record.
	const existing = await ctx.Po.findOne({ poNumber, supplierId: String(supplier._id) }).lean() as any;
	if (existing) {
		await ctx.Po.updateOne({ _id: existing._id }, { $addToSet: { rogSessionIds: sessionId }, $set: { updatedBy: who(user) } });
		await audit(ctx, 'purchase_orders', existing._id, 'UPDATE', user, { addedToSession: sessionId });
		return { _id: String(existing._id), existing: true };
	}
	const po = await ctx.Po.create({
		_id: generateId(), poNumber, supplierId: String(supplier._id), supplierName: supplier.name,
		rogSessionIds: [sessionId], status: 'open', extractedRaw: input.extractedRaw,
		createdBy: who(user), updatedBy: who(user)
	});
	await audit(ctx, 'purchase_orders', po._id, 'INSERT', user, { poNumber, supplier: supplier.name, sessionId });
	return { _id: String(po._id), existing: false };
}

/** Correct a PO number or supplier, for example after a misread photo. */
export async function updatePurchaseOrder(ctx: RogCtx, sessionId: string, poId: string, input: { poNumber: string; supplierName: string }, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const poNumber = input.poNumber.trim();
	if (!poNumber) throw new RogError('PO number is required');
	const supplier = await findOrCreateSupplier(ctx, input.supplierName, user);
	const clash = await ctx.Po.findOne({ poNumber, supplierId: String(supplier._id), _id: { $ne: poId } }).select('_id').lean();
	if (clash) throw new RogError(`PO ${poNumber} from ${supplier.name} already exists`);
	await ctx.Po.updateOne({ _id: poId }, { $set: { poNumber, supplierId: String(supplier._id), supplierName: supplier.name, updatedBy: who(user) } });
	// Lots already issued carry the PO number and supplier as text; keep them in step.
	await ctx.Lot.updateMany({ purchaseOrderId: poId }, { $set: { poReference: poNumber, supplier: supplier.name, supplierId: String(supplier._id) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { poNumber, supplier: supplier.name }, 'PO corrected',
		{ poNumber: po.poNumber, supplier: po.supplierName });
}

export async function setPoBarcode(ctx: RogCtx, sessionId: string, poId: string, rawCode: unknown, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const code = normalizeCode(rawCode);
	if (!code) throw new RogError('Scan one PO barcode');
	if (po.poBarcode === code) return;
	if (po.poBarcode) throw new RogError(`PO ${po.poNumber} already has barcode ${po.poBarcode}`);
	await assertCodeFree(ctx, code, { exceptPoId: poId });
	await ctx.Po.updateOne({ _id: poId }, { $set: { poBarcode: code, updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { poBarcode: code });
}

export interface LineInput {
	supplierPartNumber?: string;
	description?: string;
	partNumber?: string;
	qtyOrdered: number;
	uom?: string;
	unitsPerPack?: number;
}

export async function addLine(ctx: RogCtx, sessionId: string, poId: string, input: LineInput, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	if (!(input.qtyOrdered > 0)) throw new RogError('Quantity ordered must be above zero');
	const unitsPerPack = input.unitsPerPack && input.unitsPerPack > 0 ? input.unitsPerPack : 1;
	const spn = input.supplierPartNumber?.trim() || undefined;

	let part: any = null;
	if (input.partNumber?.trim()) {
		part = await partByNumber(input.partNumber);
		if (!part) throw new RogError(`No BIMS part ${input.partNumber.trim()}`);
		if (spn) await learnMapping(ctx, po.supplierId, spn, part, user);
	} else if (spn) {
		part = await matchPart(ctx, po.supplierId, spn);
	}
	if (!spn && !part) throw new RogError('Enter a supplier part number or a BIMS part');

	const lineNo = Math.max(0, ...(po.lines ?? []).map((l: any) => Number(l.lineNo) || 0)) + 1;
	const line = {
		lineNo, supplierPartNumber: spn, description: input.description?.trim() || undefined,
		partId: part ? String(part._id) : undefined, partNumber: part?.partNumber, partName: part?.name,
		qtyOrdered: input.qtyOrdered, uom: input.uom?.trim() || 'ea', unitsPerPack, status: 'expected'
	};
	await ctx.Po.updateOne({ _id: poId }, { $push: { lines: line }, $set: { updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { lineAdded: line });
	return { lineNo, matched: !!part };
}

/** Correct what a line says was ordered. Not allowed once the line has a lot. */
export async function updateLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, input: {
	supplierPartNumber?: string; description?: string; qtyOrdered: number; uom?: string; unitsPerPack?: number;
}, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	if (!(input.qtyOrdered > 0)) throw new RogError('Quantity ordered must be above zero');
	const spn = input.supplierPartNumber?.trim() || undefined;
	if (!spn && !line.partId) throw new RogError('Enter a supplier part number or match a BIMS part first');
	const next = {
		supplierPartNumber: spn, description: input.description?.trim() || undefined, qtyOrdered: input.qtyOrdered,
		uom: input.uom?.trim() || 'ea', unitsPerPack: input.unitsPerPack && input.unitsPerPack > 0 ? input.unitsPerPack : 1
	};
	await ctx.Po.updateOne({ _id: poId, 'lines.lineNo': lineNo }, {
		$set: {
			'lines.$.supplierPartNumber': next.supplierPartNumber, 'lines.$.description': next.description,
			'lines.$.qtyOrdered': next.qtyOrdered, 'lines.$.uom': next.uom, 'lines.$.unitsPerPack': next.unitsPerPack,
			// Saving a correction means a person has read the line against the paper.
			'lines.$.reviewFlags': (line.reviewFlags ?? []).filter((f: string) => !f.startsWith(FLAG_UNCLEAR)),
			updatedBy: who(user)
		}
	});
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { lineNo, ...next }, 'Line corrected', {
		lineNo, supplierPartNumber: line.supplierPartNumber, description: line.description,
		qtyOrdered: line.qtyOrdered, uom: line.uom, unitsPerPack: line.unitsPerPack
	});
}

export async function setLinePart(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, partNumber: string, user: RogUser,
	opts: { onlyIfChanged?: boolean } = {}) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	// Saving an edit with the part left as it was is not a fresh confirmation of
	// the part: a best-guess flag must stay until Mark Checked or a real change.
	if (opts.onlyIfChanged && line.partNumber && line.partNumber === partNumber.trim()) return;
	const part = await partByNumber(partNumber);
	if (!part) throw new RogError(`No BIMS part ${partNumber.trim()}`);
	const partChanged = !!line.partId && String(line.partId) !== String(part._id);
	await ctx.Po.updateOne({ _id: poId, 'lines.lineNo': lineNo }, {
		$set: {
			'lines.$.partId': String(part._id), 'lines.$.partNumber': part.partNumber,
			'lines.$.partName': part.name,
			'lines.$.reviewFlags': (line.reviewFlags ?? []).filter((f: string) => !f.startsWith(FLAG_PART)),
			// A different part is a different thing to confirm and, if critical, to sign for.
			...(partChanged ? { 'lines.$.status': 'expected' } : {}),
			updatedBy: who(user)
		},
		...(partChanged ? { $unset: { 'lines.$.signoff': 1 } } : {})
	});
	await learnMapping(ctx, po.supplierId, line.supplierPartNumber, part, user);
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { lineNo, partNumber: part.partNumber }, 'Line matched to part',
		{ lineNo, partNumber: line.partNumber ?? null });
}

export async function confirmLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, qtyReceived: number, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	if (!Number.isFinite(qtyReceived) || qtyReceived < 0) throw new RogError('Quantity received must be zero or more');
	if (line.status === 'rejected') throw new RogError(`Line ${lineNo} was rejected`);
	if (await isCriticalPart(line.partId)) throw new RogError(`Line ${lineNo} is a critical part. It is confirmed by the operator and manager sign-off.`);
	await ctx.Po.updateOne({ _id: poId, 'lines.lineNo': lineNo }, {
		$set: {
			'lines.$.qtyReceived': qtyReceived, 'lines.$.status': 'confirmed',
			'lines.$.confirmedAt': new Date(), 'lines.$.confirmedBy': who(user), updatedBy: who(user)
		}
	});
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { lineNo, qtyReceived, qtyOrdered: line.qtyOrdered },
		'Line quantity confirmed', { lineNo, qtyReceived: line.qtyReceived ?? null });
}

// ---------------------------------------------------------------- critical parts

/** Read-only: is this part classified Critical in the parts list right now. */
async function isCriticalPart(partId: string | null | undefined): Promise<boolean> {
	if (!partId) return false;
	const part = await PartDefinition.findById(partId).select('category').lean() as any;
	return isCriticalCategory(part?.category);
}

/** Read-only: which of these parts are Critical. New parts given the label are picked up with no other setup. */
export async function criticalPartIds(partIds: string[]): Promise<Set<string>> {
	const ids = [...new Set(partIds.filter(Boolean))];
	if (ids.length === 0) return new Set();
	await connectDB();
	const parts = await PartDefinition.find({ _id: { $in: ids } }).select('category').lean() as any[];
	return new Set(parts.filter((p) => isCriticalCategory(p.category)).map((p) => String(p._id)));
}

export interface PartSpecFile { id: string; fileUrl: string; fileName: string; uploadedAt: Date | null; uploadedBy: string }

/** The spec and drawing files held for each of these parts. */
export async function partSpecs(ctx: RogCtx, partIds: string[]): Promise<Map<string, PartSpecFile[]>> {
	const ids = [...new Set(partIds.filter(Boolean))];
	const out = new Map<string, PartSpecFile[]>();
	if (ids.length === 0) return out;
	const specs = await ctx.Spec.find({ _id: { $in: ids } }).lean() as any[];
	for (const s of specs) {
		out.set(String(s._id), (s.files ?? []).map((f: any) => ({
			id: String(f._id), fileUrl: f.fileUrl, fileName: f.fileName,
			uploadedAt: f.uploadedAt ?? null, uploadedBy: f.uploadedBy?.username ?? ''
		})));
	}
	return out;
}

/** The part a line is for, when it is critical. Refuses anything else. */
async function requireCriticalLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	if (!line.partId) throw new RogError(`Line ${lineNo} is not matched to a BIMS part. Choose one in Edit Line first.`);
	if (!(await isCriticalPart(line.partId))) throw new RogError(`Line ${lineNo} is not a critical part`);
	return { po, line };
}

/** Keep a spec or drawing with the part, so every later receipt shows it. */
export async function addPartSpec(ctx: RogCtx, sessionId: string, poId: string, lineNo: number,
	file: { r2Key: string; fileUrl: string; fileName: string }, user: RogUser) {
	const { line } = await requireCriticalLine(ctx, sessionId, poId, lineNo);
	const entry = { _id: generateId(), ...file, uploadedAt: new Date(), uploadedBy: who(user) };
	await ctx.Spec.updateOne({ _id: String(line.partId) },
		{ $push: { files: entry }, $set: { partNumber: line.partNumber } },
		{ upsert: true });
	await audit(ctx, 'part_specs', String(line.partId), 'UPDATE', user, { specAdded: { fileName: file.fileName, partNumber: line.partNumber } });
}

/** Who is signing, and whether they hold the admin role. `via` says how they identified themselves. */
export interface RogSigner extends RogUser { admin: boolean; via: 'login' | 'badge' }

/**
 * Test mode only: read who holds a badge without touching the badge record.
 * (The live path uses the badge service, which also stamps the badge's last use.)
 */
export async function readBadgeHolder(code: string): Promise<{ _id: string; username: string; roles: any[] } | null> {
	await connectDB();
	const badge = await OperatorBadge.findOne({ code: code.trim().toUpperCase(), status: 'active' }).select('userId').lean() as any;
	if (!badge) return null;
	const user = await User.findById(badge.userId).select('_id username isActive roles').lean() as any;
	if (!user || user.isActive === false) return null;
	return { _id: String(user._id), username: user.username, roles: user.roles ?? [] };
}

/**
 * Sign a critical line. The operator signs first, with the quantity received
 * and the spec on screen. A manager (an admin, and not the same person) signs
 * second, and only then is the line confirmed and able to take a lot. Either
 * may reject, with a reason, and a rejected line gets no lot.
 */
export async function signLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number,
	input: { stage: 'operator' | 'manager'; decision: 'approve' | 'reject'; reason?: string; qtyReceived?: number },
	signer: RogSigner, actor: RogUser) {
	const { po, line } = await requireCriticalLine(ctx, sessionId, poId, lineNo);
	const state = signoffState(line);
	if (line.status === 'rejected' || state === 'rejected') throw new RogError(`Line ${lineNo} was rejected`);
	const reason = input.reason?.trim() || undefined;
	if (input.decision === 'reject' && !reason) throw new RogError('A reason is required to reject');
	const decision = input.decision === 'approve' ? 'approved' : 'rejected';
	const signature = { by: who(signer), at: new Date(), decision, reason, via: signer.via };
	const where = { _id: poId, lines: { $elemMatch: { lineNo, lotId: null } } };

	if (input.stage === 'operator') {
		if (state !== 'none') throw new RogError(`Line ${lineNo} already has the operator sign-off`);
		const qty = Number(input.qtyReceived);
		if (!Number.isFinite(qty) || qty < 0) throw new RogError('Quantity received must be zero or more');
		const specs = (await partSpecs(ctx, [String(line.partId)])).get(String(line.partId)) ?? [];
		if (decision === 'approved' && specs.length === 0) {
			throw new RogError(`${line.partNumber} has no spec or drawing in BIMS. Upload one before signing.`);
		}
		await ctx.Po.updateOne(where, {
			$set: {
				'lines.$.qtyReceived': qty,
				'lines.$.status': decision === 'approved' ? 'expected' : 'rejected',
				'lines.$.signoff': { qtyReceived: qty, specFileIds: specs.map((f) => f.id), operator: signature },
				updatedBy: who(actor)
			}
		});
		await audit(ctx, 'purchase_orders', poId, 'UPDATE', actor,
			{ lineNo, partNumber: line.partNumber, qtyReceived: qty, operatorSignoff: signature },
			decision === 'approved' ? 'Critical part: operator sign-off' : `Critical part rejected by operator: ${reason}`);
		return { poNumber: po.poNumber, stage: 'operator' as const, decision };
	}

	if (state !== 'awaiting_manager') throw new RogError(`Line ${lineNo} needs the operator sign-off first`);
	if (!signer.admin) throw new RogError(`${signer.username} is not an admin. The manager sign-off needs an admin.`);
	const operatorId = String(line.signoff?.operator?.by?._id ?? '');
	// A test is usually one person walking the whole flow, so only live receiving insists on two people.
	if (!ctx.test && operatorId && operatorId === String(signer._id)) {
		throw new RogError('The manager sign-off must come from a different person than the operator sign-off');
	}
	await ctx.Po.updateOne(where, {
		$set: {
			'lines.$.signoff.manager': signature,
			...(decision === 'approved'
				? { 'lines.$.status': 'confirmed', 'lines.$.confirmedAt': new Date(), 'lines.$.confirmedBy': line.signoff?.operator?.by ?? who(actor) }
				: { 'lines.$.status': 'rejected' }),
			updatedBy: who(actor)
		}
	});
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', actor,
		{ lineNo, partNumber: line.partNumber, qtyReceived: line.qtyReceived, managerSignoff: signature },
		decision === 'approved' ? 'Critical part: manager sign-off' : `Critical part rejected by manager: ${reason}`);
	return { poNumber: po.poNumber, stage: 'manager' as const, decision };
}

/** The receiver has checked a flagged line against the paper and it is right. */
export async function clearLineFlags(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (!(line.reviewFlags ?? []).length) return;
	await ctx.Po.updateOne({ _id: poId, 'lines.lineNo': lineNo }, { $set: { 'lines.$.reviewFlags': [], updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { lineNo, reviewFlags: [] }, 'Line flags checked', { lineNo, reviewFlags: line.reviewFlags });
}

export async function removeLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	await ctx.Po.updateOne({ _id: poId }, { $pull: { lines: { lineNo } }, $set: { updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, null, 'Line removed', { lineRemoved: line });
}

export interface PoDocumentInput {
	kind: 'po' | 'packing_slip' | 'coc' | 'other';
	lineNo?: number;
	r2Key: string;
	fileUrl: string;
	fileName: string;
}

export async function addDocument(ctx: RogCtx, sessionId: string, poId: string, doc: PoDocumentInput, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	await requirePoInSession(ctx, sessionId, poId);
	const entry = { _id: generateId(), ...doc, uploadedAt: new Date(), uploadedBy: who(user) };
	await ctx.Po.updateOne({ _id: poId }, { $push: { documents: entry }, $set: { updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { documentAdded: { kind: doc.kind, fileName: doc.fileName, lineNo: doc.lineNo } });
}

// ---------------------------------------------------------------- PO from a photo

/**
 * Build a PO and its expected lines from what was read off the paperwork.
 * Lines arrive `expected`: the receiver still confirms each quantity, and a
 * line that did not match a BIMS part cannot get a lot until it is matched.
 */
// Several photos are read side by side, but what they found is written one read
// at a time, so two photos of the same PO join one record and number their
// lines in turn instead of colliding.
let poWrites: Promise<unknown> = Promise.resolve();

export function createPoFromExtraction(ctx: RogCtx, sessionId: string, extracted: ExtractedPo, docs: PoDocumentInput[], user: RogUser,
	read?: { durationMs: number; model: string; pages: number; rotated?: number }) {
	const mine = poWrites.then(() => writePoFromExtraction(ctx, sessionId, extracted, docs, user, read));
	poWrites = mine.catch(() => undefined);
	return mine;
}

async function writePoFromExtraction(ctx: RogCtx, sessionId: string, extracted: ExtractedPo, docs: PoDocumentInput[], user: RogUser,
	read?: { durationMs: number; model: string; pages: number; rotated?: number }) {
	await requireOpenSession(ctx, sessionId);
	const poNumber = extracted.poNumber?.trim();
	const supplierName = extracted.supplierName?.trim();
	if (!poNumber || !supplierName) {
		throw new RogError(`Could not read the ${!poNumber ? 'order number (purchase order, sales order or similar)' : 'supplier'} from this document. Try a clearer photo that shows the top of the page.`);
	}
	const { _id: poId, existing } = await addPurchaseOrder(ctx, sessionId, { poNumber, supplierName, extractedRaw: extracted }, user);
	for (const doc of docs) await addDocument(ctx, sessionId, poId, doc, user);

	const po = await ctx.Po.findById(poId).lean() as any;
	let lineNo = Math.max(0, ...(po.lines ?? []).map((l: any) => Number(l.lineNo) || 0));
	const known = new Set((po.lines ?? []).map((l: any) => supplierPartKey(l.supplierPartNumber)).filter(Boolean));
	const lines: any[] = [];
	// The log of what the reader could not read, and what became of each such line.
	const issues: { lineNo?: number; position: number; fields: string[]; reason: string; outcome: string }[] = [];
	let unmatched = 0;
	let flagged = 0;
	let guessed = 0;
	let position = 0;
	for (const row of extracted.lines ?? []) {
		position++;
		const spn = row.supplierPartNumber?.trim() || undefined;
		const buyerPn = row.buyerPartNumber?.trim() || undefined;
		const description = row.description?.trim() || undefined;
		let readNote = row.readNote?.trim() || undefined;
		let unsure = Array.isArray(row.uncertain) ? row.uncertain.map(String) : [];
		// The description only helps confirm which part a line is. When a part
		// number was read clearly, a doubtful description is not worth a flag.
		const clearPartNumber = (!!spn && !unsure.includes('supplierPartNumber')) || (!!buyerPn && !unsure.includes('buyerPartNumber'));
		if (clearPartNumber && unsure.includes('description')) {
			unsure = unsure.filter((f) => f !== 'description');
			if (unsure.length === 0) readNote = undefined; // the note was only about the description
		}
		if (!spn && !buyerPn && !description) {
			// Nothing to build a line from. It is not put on the PO, but it is logged
			// so the receiver knows the paper has a line BIMS does not.
			issues.push({ position, fields: unsure, reason: readNote ?? 'No part number or description could be read', outcome: 'Left Off The PO' });
			continue;
		}
		// Re-reading the same PO must not double its lines.
		if (spn && known.has(supplierPartKey(spn))) {
			if (readNote) issues.push({ position, fields: unsure, reason: readNote, outcome: 'Already On The PO' });
			continue;
		}

		// The buyer's own part number on the paper is the strongest match.
		const flags: string[] = [];
		const unclear = unclearFlag(unsure);
		if (unclear) flags.push(unclear);
		let part = buyerPn ? await partByNumber(buyerPn) : null;
		let ambiguous = false;
		if (!part && spn) {
			const found = await matchPartDetail(ctx, po.supplierId, spn);
			part = found.part;
			if (found.candidates.length > 1) {
				ambiguous = true;
				flags.push(`${FLAG_PART}: Supplier P/N ${spn} Fits Several BIMS Parts: ${found.candidates.join(', ')}`);
			}
			// The paper named one part and the supplier number points at another: say so.
			if (part && buyerPn) flags.push(`${FLAG_PART}: Brevitest P/N ${buyerPn} Matches No BIMS Record, Matched By Supplier P/N To ${part.partNumber}`);
		}
		if (!part && !ambiguous) {
			// Two different situations, and the receiver needs to know which.
			if (clearPartNumber) {
				// The number is legible and BIMS simply has no such part. No guessing:
				// the paper is clear, so the answer is a missing or mistyped record.
				const read = [
					buyerPn && !unsure.includes('buyerPartNumber') ? `Brevitest P/N ${buyerPn}` : '',
					spn && !unsure.includes('supplierPartNumber') ? `Supplier P/N ${spn}` : ''
				].filter(Boolean);
				flags.push(`${FLAG_PART}: ${read.join(' And ')} ${read.length > 1 ? 'Match' : 'Matches'} No BIMS Record`);
			} else {
				// The number could not be read. Take the reader's best guess from the
				// description and what is legible, if it named a real part, and make the
				// receiver check it before any lot.
				const likely = row.likelyPartNumber?.trim();
				const guess = likely ? await partByNumber(likely) : null;
				const reading = spn ?? buyerPn;
				const what = reading ? `Part Number Not Read Clearly (${reading})` : 'Part Number Could Not Be Read';
				if (guess) {
					part = guess;
					guessed++;
					flags.push(`${FLAG_GUESS} ${guess.partNumber} From The Description, ${what}, Double Check`);
				} else {
					flags.push(`${FLAG_PART}: ${what}, Nothing In BIMS Fits The Description`);
				}
			}
		}
		if (!part) unmatched++;
		const qty = Number(row.quantity);
		const perPack = Number(row.unitsPerPack);
		if (flags.length || !part || !(qty > 0)) flagged++;
		lines.push({
			lineNo: ++lineNo,
			// A line with no supplier number keeps the buyer's number there so it stays identifiable.
			supplierPartNumber: spn ?? buyerPn, buyerPartNumber: buyerPn, description,
			reviewFlags: flags.length ? flags : undefined, readNote,
			partId: part ? String(part._id) : undefined, partNumber: part?.partNumber, partName: part?.name,
			qtyOrdered: Number.isFinite(qty) && qty > 0 ? qty : 0,
			uom: row.unit?.trim() || 'ea', unitsPerPack: Number.isFinite(perPack) && perPack > 0 ? perPack : 1,
			status: 'expected'
		});
		if (readNote || unsure.length) {
			issues.push({ lineNo, position, fields: unsure, reason: readNote ?? 'The reader marked these fields unsure and gave no reason', outcome: 'Flagged On The Line' });
		}
		if (spn) known.add(supplierPartKey(spn));
	}
	if (lines.length) {
		await ctx.Po.updateOne({ _id: poId }, { $push: { lines: { $each: lines } }, $set: { updatedBy: who(user) } });
		await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { linesFromDocument: lines.length }, 'Lines read from PO document');
	}
	if (read) {
		await ctx.Po.updateOne({ _id: poId }, {
			$push: {
				documentReads: {
					readAt: new Date(), readBy: who(user), ...read, lines: lines.length, flagged, guessed,
					note: extracted.unreadable?.trim() || undefined, issues: issues.length ? issues : undefined
				}
			}
		});
	}
	const leftOff = issues.filter((i) => i.outcome === 'Left Off The PO').length;
	return { poId, poNumber, poNumberLabel: extracted.poNumberLabel?.trim() || '', existing, lines: lines.length, unmatched, flagged, guessed, leftOff, unreadable: extracted.unreadable?.trim() || '' };
}

// ---------------------------------------------------------------- lots

async function nextLotNumber(ctx: RogCtx): Promise<string> {
	const lotNumber = await generateLotNumber(ctx.Lot);
	return ctx.test ? `TEST-${lotNumber}-${generateId(4).toUpperCase()}` : lotNumber;
}

/**
 * The scan on a line: it assigns that sticker to the line and issues its lot.
 * One lot is one bag with one sticker (several bags that arrive are put into
 * one larger bag first), so there is nothing more to scan after this.
 */
export async function scanLine(ctx: RogCtx, sessionId: string, poId: string, lineNo: number, rawCode: unknown, user: RogUser):
	Promise<{ lotNumber: string; rejected: boolean }> {
	await requireOpenSession(ctx, sessionId);
	const po = await requirePoInSession(ctx, sessionId, poId);
	const line = findLine(po, lineNo);
	const code = normalizeCode(rawCode);
	if (!code) throw new RogError('Scan one lot barcode');

	// A rejected line still gets a lot: the record of what came in and why it was
	// turned away. It is created `rejected`, and closing a session only posts
	// lots that are `in_progress`, so it never reaches inventory.
	const rejected = line.status === 'rejected' && !line.lotId && !!line.partId;
	if (!rejected) {
		const blocker = lotIssueBlocker(line);
		if (blocker) throw new RogError(blocker);
	}
	await assertCodeFree(ctx, code);
	const from = rejected ? 'rejected' : 'confirmed';
	const rejection = [line.signoff?.manager, line.signoff?.operator].find((s: any) => s?.decision === 'rejected');

	// Claim the line first. The filter only matches while the line has no lot, so
	// two tablets scanning the same line cannot both issue one.
	const lotDocId = generateId();
	const claim = await ctx.Po.updateOne(
		{ _id: poId, lines: { $elemMatch: { lineNo, status: from, lotId: { $in: [null, ''] } } } },
		{ $set: { 'lines.$.lotId': lotDocId, 'lines.$.status': rejected ? 'rejected' : 'lot_issued', updatedBy: who(user) } }
	);
	if (claim.modifiedCount !== 1) throw new RogError(`Line ${lineNo} already has a lot`);

	try {
		const lotNumber = await nextLotNumber(ctx);
		await ctx.Lot.create({
			_id: lotDocId,
			lotId: code, bagBarcode: code, lotNumber,
			part: { _id: line.partId, partNumber: line.partNumber ?? '', name: line.partName ?? '' },
			quantity: lotQuantity(line), uom: line.uom,
			operator: who(user),
			inspectionPathway: 'coc', // Phase 1: no incoming inspection, a documented gap (spec §9)
			poReference: po.poNumber, supplier: po.supplierName, supplierId: po.supplierId,
			purchaseOrderId: String(po._id), poLineNo: lineNo, rogSessionId: sessionId,
			...(rejected
				? {
					status: 'rejected', dispositionType: 'rejected', totalRejects: lotQuantity(line),
					dispositionExplanation: rejection?.reason ?? 'Rejected at receiving',
					disposedAt: rejection?.at ?? new Date(), disposedBy: rejection?.by ?? who(user)
				}
				: { status: 'in_progress' })
		});
		await audit(ctx, 'receiving_lot', lotDocId, 'INSERT', user,
			{ lotId: code, lotNumber, partNumber: line.partNumber, quantity: lotQuantity(line), poNumber: po.poNumber, poLineNo: lineNo, sessionId },
			rejected ? `Rejected lot recorded in ROG session, not added to inventory: ${rejection?.reason ?? ''}` : 'Lot issued in ROG session');
		return { lotNumber, rejected };
	} catch (err: any) {
		await ctx.Po.updateOne({ _id: poId, lines: { $elemMatch: { lineNo, lotId: lotDocId } } },
			{ $set: { 'lines.$.status': from }, $unset: { 'lines.$.lotId': '' } });
		if (err?.code === 11000) throw new RogError(`Barcode ${code} is already a lot`);
		throw err;
	}
}

// ---------------------------------------------------------------- close

async function syncManufacturingMaterial(partId: string, quantity: number, lotNumber: string, user: RogUser, correction?: string) {
	const material = await ManufacturingMaterial.findOne({ partDefinitionId: partId }).lean() as any;
	if (!material) return;
	const before = material.currentQuantity ?? 0;
	const entry = {
		transactionType: correction ? 'adjustment' : 'receive', quantityChanged: quantity, quantityBefore: before, quantityAfter: before + quantity,
		operatorId: String(user._id), notes: correction ?? `Received via ROG session lot ${lotNumber}`, createdAt: new Date()
	};
	await ManufacturingMaterialTransaction.create({ _id: generateId(), materialId: material._id, ...entry });
	await ManufacturingMaterial.findByIdAndUpdate(material._id, {
		$inc: { currentQuantity: quantity }, $set: { updatedAt: entry.createdAt },
		$push: { recentTransactions: { $each: [entry], $slice: -100 } }
	});
}

async function inventoryWriteFor(loaded: { pos: any[]; lots: any[] }) {
	const partIds = [...new Set(loaded.lots.map((l) => String(l.part?._id ?? '')).filter(Boolean))];
	const parts = partIds.length
		? await PartDefinition.find({ _id: { $in: partIds } }).select('inventoryCount').lean() as any[]
		: [];
	return inventoryWriteRows(loaded.pos, loaded.lots, new Map(parts.map((p) => [String(p._id), Number(p.inventoryCount ?? 0)])));
}

export async function inventoryWritePreview(ctx: RogCtx, sessionId: string) {
	const loaded = await loadSession(ctx, sessionId);
	if (!loaded) throw new RogError('Session not found');
	return inventoryWriteFor(loaded);
}

/**
 * Post every lot of the session to inventory and lock the session. In test mode
 * the lots are only marked accepted: nothing is posted anywhere.
 *
 * `reviewed` is the signature of the inventory write the receiver confirmed on
 * screen. A lot added, removed or changed since then refuses the close, so what
 * is written is what was confirmed.
 */
export async function closeSession(ctx: RogCtx, sessionId: string, user: RogUser, reviewed: string) {
	const session = await requireOpenSession(ctx, sessionId);
	const loaded = await loadSession(ctx, sessionId);
	const blockers = closeBlockers(loaded!.pos);
	if (blockers.length) throw new RogError(blockers.join('. '));
	const write = await inventoryWriteFor(loaded!);
	if (!reviewed) throw new RogError('Review the inventory write and confirm it before the session closes');
	if (reviewed !== write.signature) throw new RogError('The lots changed since the inventory write was reviewed. Review it again.');
	const rowByLot = new Map(write.rows.map((r) => [r.lotDocId, r]));

	let posted = 0;
	for (const lot of loaded!.lots) {
		// Only the call that flips in_progress to accepted posts the receipt, so a
		// retried or doubled close cannot count a lot twice.
		const flipped = await ctx.Lot.findOneAndUpdate(
			{ _id: lot._id, status: 'in_progress' },
			{ $set: { status: 'accepted', dispositionType: 'accepted', disposedAt: new Date(), disposedBy: who(user) } }
		).lean() as any;
		if (!flipped) continue;
		posted++;
		if (ctx.test) continue;
		const partId = String(flipped.part?._id ?? '');
		const txId = await recordTransaction({
			transactionType: 'receipt', partDefinitionId: partId || undefined, lotId: flipped.lotId,
			quantity: Number(flipped.quantity ?? 0), operatorId: String(user._id), operatorUsername: user.username,
			notes: `Received lot ${flipped.lotNumber} in ${session.sessionNumber}`
		});
		// The record keeps the counts the write really produced, not the previewed ones.
		const row = rowByLot.get(String(flipped._id));
		const tx = await InventoryTransaction.findById(txId).select('previousQuantity newQuantity').lean() as any;
		if (row) {
			row.transactionId = txId;
			if (tx && partId) {
				row.stockBefore = Number(tx.previousQuantity ?? 0);
				row.stockAfter = Number(tx.newQuantity ?? 0);
			}
		}
		if (partId) await syncManufacturingMaterial(partId, Number(flipped.quantity ?? 0), flipped.lotNumber, user);
		await audit(ctx, 'receiving_lot', String(flipped._id), 'UPDATE', user, { status: 'accepted' },
			`Posted to inventory on close of ${session.sessionNumber}`, { status: 'in_progress' });
	}

	for (const po of loaded!.pos) {
		const status = poReceiptStatus(po.lines ?? []);
		if (status !== po.status) await ctx.Po.updateOne({ _id: po._id }, { $set: { status, updatedBy: who(user) } });
	}
	const closedAt = new Date();
	const inventoryWrite = {
		at: closedAt, by: who(user), posted: !ctx.test,
		rows: write.rows.map(({ lotDocId: _lot, partId: _part, ...row }) => row)
	};
	await ctx.Session.updateOne({ _id: sessionId, status: 'open' },
		{ $set: { status: 'closed', closedAt, closedBy: who(user), updatedBy: who(user), inventoryWrite } });
	const units = write.rows.filter((r) => r.adds).reduce((sum, r) => sum + r.quantity, 0);
	await audit(ctx, 'rog_sessions', sessionId, 'UPDATE', user, { status: 'closed', lotsPosted: posted, unitsPosted: units },
		'Inventory write confirmed by the receiver', { status: 'open' });
	return { posted, units };
}

/** Abandon a session that issued no lots. */
export async function voidSession(ctx: RogCtx, sessionId: string, reason: string, user: RogUser) {
	await requireOpenSession(ctx, sessionId);
	if (!reason.trim()) throw new RogError('A reason is required');
	const lots = await ctx.Lot.countDocuments({ rogSessionId: sessionId });
	if (lots > 0) throw new RogError('This session has lots and cannot be voided');
	await ctx.Po.updateMany({ rogSessionIds: sessionId }, { $pull: { rogSessionIds: sessionId } });
	await ctx.Session.updateOne({ _id: sessionId }, { $set: { status: 'voided', closedAt: new Date(), closedBy: who(user), notes: reason.trim(), updatedBy: who(user) } });
	await audit(ctx, 'rog_sessions', sessionId, 'UPDATE', user, { status: 'voided' }, reason.trim(), { status: 'open' });
}

// ---------------------------------------------------------------- corrections after close

/**
 * Once a PO's session is closed the PO is locked. A change from then on is a
 * correction: anyone receiving asks for it with a reason, and an admin (a
 * different person) approves or rejects it. Nothing changes until approval,
 * and every request stays on the PO with what the values were before.
 */
const HEADER_FIELDS = ['poNumber', 'supplierName'] as const;
const LINE_TEXT_FIELDS = ['supplierPartNumber', 'description', 'uom'] as const;
const LINE_NUMBER_FIELDS = ['qtyOrdered', 'unitsPerPack', 'qtyReceived'] as const;

async function requireClearedPo(ctx: RogCtx, poId: string) {
	await connectDB();
	const po = await ctx.Po.findById(poId).lean() as any;
	if (!po) throw new RogError('Purchase order not found');
	const sessions = await ctx.Session.find({ _id: { $in: po.rogSessionIds ?? [] } }).select('status sessionNumber').lean() as any[];
	const open = sessions.find((s) => s.status === 'open');
	if (open) throw new RogError(`PO ${po.poNumber} is in open session ${open.sessionNumber}. Edit it there.`);
	if (!sessions.some((s) => s.status === 'closed')) throw new RogError(`PO ${po.poNumber} has not been through a closed session`);
	return po;
}

export async function requestCorrection(ctx: RogCtx, poId: string,
	input: { lineNo?: number; fields: Record<string, string | undefined>; reason: string }, user: RogUser) {
	const po = await requireClearedPo(ctx, poId);
	const reason = input.reason.trim();
	if (!reason) throw new RogError('A reason is required for a correction');
	const target = input.lineNo ? 'line' : 'po';
	const lineNo = input.lineNo ?? undefined;
	if ((po.corrections ?? []).some((c: any) => c.status === 'pending' && c.target === target && (c.lineNo ?? undefined) === lineNo)) {
		throw new RogError(`A correction to ${target === 'po' ? 'this PO' : `line ${lineNo}`} is already waiting for an admin`);
	}

	const changes: Record<string, string | number> = {};
	const before: Record<string, string | number | null> = {};
	const change = (field: string, value: string | number, was: string | number | null) => {
		changes[field] = value;
		before[field] = was;
	};
	if (target === 'po') {
		for (const f of HEADER_FIELDS) {
			const v = input.fields[f]?.trim();
			if (v && v !== (po[f] ?? '')) change(f, v, po[f] ?? '');
		}
	} else {
		const line = findLine(po, lineNo!);
		for (const f of LINE_TEXT_FIELDS) {
			const v = input.fields[f]?.trim();
			if (v === undefined || (f === 'uom' && !v)) continue;
			if (v !== (line[f] ?? '')) change(f, v, line[f] ?? '');
		}
		for (const f of LINE_NUMBER_FIELDS) {
			const raw = input.fields[f]?.trim();
			if (raw === undefined || raw === '') continue;
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0 || (f !== 'qtyReceived' && n === 0)) throw new RogError('Quantities must be numbers above zero');
			const was = line[f] ?? (f === 'unitsPerPack' ? 1 : f === 'qtyOrdered' ? 0 : null);
			if (n === Number(was ?? NaN)) continue;
			if (f === 'qtyReceived' && line.qtyReceived == null) throw new RogError(`Line ${lineNo} was never received, so it has no received quantity to correct`);
			change(f, n, was);
		}
		const pn = input.fields.partNumber?.trim();
		if (pn && pn !== (line.partNumber ?? '')) {
			const part = await partByNumber(pn);
			if (!part) throw new RogError(`No BIMS part ${pn}`);
			change('partNumber', part.partNumber, line.partNumber ?? '');
		}
	}
	if (Object.keys(changes).length === 0) throw new RogError('Nothing was changed');

	const entry = { _id: generateId(), target, lineNo, changes, before, reason, status: 'pending', requestedAt: new Date(), requestedBy: who(user) };
	await ctx.Po.updateOne({ _id: poId }, { $push: { corrections: entry }, $set: { updatedBy: who(user) } });
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', user, { correctionRequested: { target, lineNo, changes } }, reason, { before });
	return { poNumber: po.poNumber as string };
}

export async function decideCorrection(ctx: RogCtx, poId: string, correctionId: string,
	decision: 'approve' | 'reject', reasonIn: string, signer: RogSigner, actor: RogUser) {
	const po = await requireClearedPo(ctx, poId);
	const c = (po.corrections ?? []).find((x: any) => String(x._id) === correctionId);
	if (!c || c.status !== 'pending') throw new RogError('This correction is no longer waiting');
	if (!signer.admin) throw new RogError(`${signer.username} is not an admin. A correction needs an admin to approve it.`);
	// A test is usually one person, so only live corrections insist on two people.
	if (!ctx.test && String(c.requestedBy?._id ?? '') === String(signer._id)) {
		throw new RogError('A correction must be approved by a different person than the one who asked for it');
	}
	const reason = reasonIn.trim() || undefined;
	if (decision === 'reject' && !reason) throw new RogError('A reason is required to reject');

	// Claim it first, so two admins cannot both apply the same correction.
	const mine = { _id: poId, corrections: { $elemMatch: { _id: correctionId, status: 'pending' } } };
	const claim = await ctx.Po.updateOne(mine, {
		$set: {
			'corrections.$.status': decision === 'approve' ? 'approved' : 'rejected',
			'corrections.$.decidedAt': new Date(), 'corrections.$.decidedBy': who(signer),
			'corrections.$.decidedVia': signer.via, 'corrections.$.decisionReason': reason
		}
	});
	if (claim.modifiedCount !== 1) throw new RogError('This correction is no longer waiting');
	if (decision === 'approve') {
		try {
			await applyCorrection(ctx, po, c, actor);
		} catch (err) {
			await ctx.Po.updateOne({ _id: poId, 'corrections._id': correctionId }, {
				$set: { 'corrections.$.status': 'pending' },
				$unset: { 'corrections.$.decidedAt': 1, 'corrections.$.decidedBy': 1, 'corrections.$.decidedVia': 1, 'corrections.$.decisionReason': 1 }
			});
			throw err;
		}
	}
	await audit(ctx, 'purchase_orders', poId, 'UPDATE', actor,
		{ correction: correctionId, decision, decidedBy: signer.username, via: signer.via, target: c.target, lineNo: c.lineNo, changes: c.changes },
		decision === 'approve' ? `Correction approved: ${c.reason}` : `Correction rejected: ${reason}`, { before: c.before });
	return { decision };
}

async function applyCorrection(ctx: RogCtx, po: any, c: any, user: RogUser) {
	const poId = String(po._id);
	const changes = c.changes ?? {};
	if (c.target === 'po') {
		const poNumber = String(changes.poNumber ?? po.poNumber);
		const supplier = changes.supplierName
			? await findOrCreateSupplier(ctx, String(changes.supplierName), user)
			: { _id: po.supplierId, name: po.supplierName };
		const clash = await ctx.Po.findOne({ poNumber, supplierId: String(supplier._id), _id: { $ne: poId } }).select('_id').lean();
		if (clash) throw new RogError(`PO ${poNumber} from ${supplier.name} already exists`);
		await ctx.Po.updateOne({ _id: poId }, { $set: { poNumber, supplierId: String(supplier._id), supplierName: supplier.name, updatedBy: who(user) } });
		await ctx.Lot.updateMany({ purchaseOrderId: poId }, { $set: { poReference: poNumber, supplier: supplier.name, supplierId: String(supplier._id) } });
		return;
	}

	const line = findLine(po, c.lineNo);
	const set: Record<string, unknown> = { updatedBy: who(user) };
	for (const f of [...LINE_TEXT_FIELDS, ...LINE_NUMBER_FIELDS]) {
		if (changes[f] !== undefined) set[`lines.$.${f}`] = changes[f];
	}
	let part: any = null;
	if (changes.partNumber) {
		part = await partByNumber(String(changes.partNumber));
		if (!part) throw new RogError(`No BIMS part ${changes.partNumber}`);
		set['lines.$.partId'] = String(part._id);
		set['lines.$.partNumber'] = part.partNumber;
		set['lines.$.partName'] = part.name;
	}
	const next = { ...line, ...changes };
	await ctx.Po.updateOne({ _id: poId, 'lines.lineNo': c.lineNo }, { $set: set });

	// The lot follows its line. Inventory only moves for a lot that was posted
	// to it: a rejected lot never was, and test mode has no inventory.
	const lot = line.lotId ? await ctx.Lot.findById(line.lotId).lean() as any : null;
	if (lot) {
		const oldQty = Number(lot.quantity ?? 0);
		const newQty = lotQuantity(next);
		const oldPartId = String(lot.part?._id ?? '');
		const newPartId = part ? String(part._id) : oldPartId;
		await ctx.Lot.updateOne({ _id: lot._id }, {
			$set: {
				quantity: newQty, uom: next.uom,
				...(part ? { part: { _id: String(part._id), partNumber: part.partNumber, name: part.name } } : {}),
				...(lot.status === 'rejected' ? { totalRejects: newQty } : {})
			}
		});
		if (!ctx.test && lot.status === 'accepted') {
			const note = `Correction to PO ${po.poNumber} line ${c.lineNo}, lot ${lot.lotNumber}: ${c.reason}`;
			const adjust = async (partId: string, delta: number) => {
				if (!partId || !delta) return;
				await recordTransaction({
					transactionType: 'adjustment', partDefinitionId: partId, lotId: lot.lotId, quantity: delta,
					operatorId: String(user._id), operatorUsername: user.username, notes: note
				});
				await syncManufacturingMaterial(partId, delta, lot.lotNumber, user, note);
			};
			if (newPartId !== oldPartId) {
				await adjust(oldPartId, -oldQty);
				await adjust(newPartId, newQty);
			} else {
				await adjust(oldPartId, newQty - oldQty);
			}
		}
	}
	if (part) await learnMapping(ctx, po.supplierId, next.supplierPartNumber, part, user);

	const fresh = await ctx.Po.findById(poId).select('lines status').lean() as any;
	const status = poReceiptStatus(fresh?.lines ?? []);
	if (fresh && status !== fresh.status) await ctx.Po.updateOne({ _id: poId }, { $set: { status } });
}

// ---------------------------------------------------------------- test mode only

/** The two POs printed in docs/rog/test-data, so a test needs no paper and no photo reading. */
const SAMPLE_POS: Record<string, { poNumber: string; supplierName: string; lines: LineInput[] }> = {
	'1001': {
		poNumber: 'TEST-PO-1001', supplierName: 'Test Fastener Supply Co.',
		lines: [
			{ supplierPartNumber: 'TFS-SHCS-M3X40', partNumber: 'PT-SPU-002', description: 'M3 x 40 mm SHCS', qtyOrdered: 5, uom: 'pack', unitsPerPack: 100 },
			{ supplierPartNumber: 'TFS-SLW-M3', partNumber: 'PT-SPU-006', description: 'M3 split lock washer', qtyOrdered: 2, uom: 'pack', unitsPerPack: 100 },
			{ supplierPartNumber: 'TFS-HHN-M3', partNumber: 'PT-SPU-007', description: 'M3 High Hex Nut', qtyOrdered: 200, uom: 'ea', unitsPerPack: 1 },
			{ supplierPartNumber: 'TFS-DP-3X10', description: 'Dowel Pin, 3 mm x 10 mm, hardened steel', qtyOrdered: 4, uom: 'pack', unitsPerPack: 50 }
		]
	},
	'1002': {
		poNumber: 'TEST-PO-1002', supplierName: 'Test Motion Components',
		lines: [
			{ supplierPartNumber: 'TMC-STEP-08', partNumber: 'PT-SPU-016', description: 'Stepper Motor', qtyOrdered: 40, uom: 'ea', unitsPerPack: 1 },
			{ supplierPartNumber: 'TMC-MAG-CYL', partNumber: 'PT-SPU-009', description: 'Support Magnet - Cylindrical', qtyOrdered: 250, uom: 'ea', unitsPerPack: 1 },
			{ supplierPartNumber: 'TMC-MAG-BAR', partNumber: 'PT-SPU-010', description: 'Holding Magnet - Bar', qtyOrdered: 40, uom: 'ea', unitsPerPack: 1 },
			// A critical part, so a test can walk the two sign-offs.
			{ supplierPartNumber: 'TMC-HTR-BLK', partNumber: 'PT-SPU-013', description: 'Heater Block', qtyOrdered: 20, uom: 'ea', unitsPerPack: 1 }
		]
	}
};

export async function addSamplePo(ctx: RogCtx, sessionId: string, which: string, user: RogUser) {
	if (!ctx.test) throw new RogError('Sample POs are only for test mode');
	const sample = SAMPLE_POS[which];
	if (!sample) throw new RogError('Unknown sample PO');
	// Same path a photographed PO takes, so the test exercises the real matching.
	return createPoFromExtraction(ctx, sessionId, {
		poNumber: sample.poNumber, supplierName: sample.supplierName, unreadable: null,
		lines: sample.lines.map((l) => ({
			supplierPartNumber: l.supplierPartNumber ?? null, buyerPartNumber: l.partNumber ?? null,
			description: l.description ?? null, quantity: l.qtyOrdered, unit: l.uom ?? null, unitsPerPack: l.unitsPerPack ?? null
		}))
	}, [], user);
}

/** Delete every test session, PO, supplier and lot. Refuses to run on live data. */
export async function wipeTestData(ctx: RogCtx) {
	if (!ctx.test) throw new RogError('Only test data can be deleted this way');
	await connectDB();
	const [sessions, pos, suppliers, lots] = await Promise.all([
		ctx.Session.deleteMany({}), ctx.Po.deleteMany({}), ctx.Supplier.deleteMany({}), ctx.Lot.deleteMany({})
	]);
	await ctx.Spec.deleteMany({});
	return { sessions: sessions.deletedCount, pos: pos.deletedCount, suppliers: suppliers.deletedCount, lots: lots.deletedCount };
}
