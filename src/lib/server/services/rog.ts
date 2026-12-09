/**
 * ROG receiving sessions (ROG spec, Phase 1).
 *
 * A session holds purchase orders; each PO line becomes one lot. The lot is an
 * ordinary `receiving_lots` document, so everything that already reads lots
 * (lot history, the lot page, lot scan checks, lot-remaining) sees session lots
 * with no change. A lot is created `in_progress` when its barcode is scanned and
 * is posted to inventory when the session closes.
 */
import {
	connectDB, RogSession, PurchaseOrder, Supplier, ReceivingLot, PartDefinition, AuditLog,
	ManufacturingMaterial, ManufacturingMaterialTransaction, generateId, generateLotNumber
} from '$lib/server/db';
import { recordTransaction } from '$lib/server/services/inventory-transaction';
import {
	nextSessionNumber, normalizeCode, supplierKey, supplierPartKey, lotQuantity,
	lotIssueBlocker, poReceiptStatus, closeBlockers
} from '$lib/rog/rules';

export interface RogUser { _id: string; username: string }

/** A refusal the operator should read. Routes turn it into a 400. */
export class RogError extends Error {}

function who(user: RogUser) {
	return { _id: String(user._id), username: user.username };
}

async function audit(tableName: string, recordId: string, action: string, user: RogUser, newData: unknown, reason?: string, oldData?: unknown) {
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
 * process, the first time a session is opened: three collections only BIMS uses,
 * plus the two new lookups on receiving_lots. createIndex is a no-op when the
 * index is already there. Never syncIndexes(). A failure is logged and receiving
 * carries on: every uniqueness rule is also checked in code.
 */
let indexesReady: Promise<void> | null = null;
export function ensureRogIndexes(): Promise<void> {
	indexesReady ??= (async () => {
		try {
			await Promise.all([
				RogSession.createIndexes(),
				PurchaseOrder.createIndexes(),
				Supplier.createIndexes(),
				ReceivingLot.collection.createIndex({ rogSessionId: 1 }, { sparse: true }),
				ReceivingLot.collection.createIndex({ purchaseOrderId: 1, poLineNo: 1 }, { sparse: true })
			]);
		} catch (err) {
			indexesReady = null; // try again on the next session
			console.error('[rog] index build failed:', err);
		}
	})();
	return indexesReady;
}

// ---------------------------------------------------------------- sessions

export async function openSession(user: RogUser, notes?: string) {
	await connectDB();
	await ensureRogIndexes();
	const year = new Date().getFullYear();
	// The unique index on sessionNumber settles two people starting at once: the
	// loser's insert fails and takes the next number.
	for (let attempt = 0; attempt < 5; attempt++) {
		const latest = await RogSession.findOne({ sessionNumber: { $regex: `^ROG-${year}-` } })
			.select('sessionNumber').sort({ sessionNumber: -1 }).lean() as any;
		const sessionNumber = nextSessionNumber(year, latest?.sessionNumber);
		try {
			const session = await RogSession.create({
				_id: generateId(), sessionNumber, status: 'open',
				openedAt: new Date(), openedBy: who(user), notes: notes || undefined, updatedBy: who(user)
			});
			await audit('rog_sessions', session._id, 'INSERT', user, { sessionNumber });
			return { _id: String(session._id), sessionNumber };
		} catch (err: any) {
			if (err?.code !== 11000) throw err;
		}
	}
	throw new RogError('Could not issue a session number. Try again.');
}

async function requireOpenSession(sessionId: string) {
	await connectDB();
	const session = await RogSession.findById(sessionId).lean() as any;
	if (!session) throw new RogError('Session not found');
	if (session.status !== 'open') throw new RogError(`Session ${session.sessionNumber} is ${session.status}`);
	return session;
}

async function requirePoInSession(sessionId: string, poId: string) {
	const po = await PurchaseOrder.findOne({ _id: poId, rogSessionIds: sessionId }).lean() as any;
	if (!po) throw new RogError('Purchase order is not in this session');
	return po;
}

function findLine(po: any, lineNo: number) {
	const line = (po.lines ?? []).find((l: any) => l.lineNo === lineNo);
	if (!line) throw new RogError(`PO ${po.poNumber} has no line ${lineNo}`);
	return line;
}

export async function loadSession(sessionId: string) {
	await connectDB();
	const session = await RogSession.findById(sessionId).lean() as any;
	if (!session) return null;
	const [pos, lots] = await Promise.all([
		PurchaseOrder.find({ rogSessionIds: sessionId }).sort({ createdAt: 1 }).lean(),
		ReceivingLot.find({ rogSessionId: sessionId })
			.select('lotId lotNumber part quantity uom status storageLocation bagScans purchaseOrderId poLineNo createdAt')
			.lean()
	]);
	return { session, pos: pos as any[], lots: lots as any[] };
}

// ---------------------------------------------------------------- barcodes

/**
 * Refuse a sticker that already means something. One scan must resolve to
 * exactly one record of one type (spec §6).
 */
async function assertCodeFree(code: string, opts: { exceptPoId?: string } = {}) {
	const [po, lot, part] = await Promise.all([
		PurchaseOrder.findOne({ poBarcode: code, ...(opts.exceptPoId ? { _id: { $ne: opts.exceptPoId } } : {}) })
			.select('poNumber').lean() as any,
		ReceivingLot.findOne({ $or: [{ lotId: code }, { bagBarcode: code }] }).select('lotNumber').lean() as any,
		PartDefinition.findOne({ $or: [{ barcode: code }, { altBarcodes: code.toLowerCase() }] }).select('partNumber').lean() as any
	]);
	if (po) throw new RogError(`Barcode ${code} is already on PO ${po.poNumber}`);
	if (lot) throw new RogError(`Barcode ${code} is already lot ${lot.lotNumber ?? ''}`.trim());
	if (part) throw new RogError(`Barcode ${code} is the part label for ${part.partNumber}`);
}

/** Scan any code, get the record it belongs to (spec §11 step 1). */
export async function resolveCode(raw: unknown): Promise<{ type: 'po' | 'lot' | 'part' | 'session'; href: string; label: string } | null> {
	const code = normalizeCode(raw);
	if (!code) return null;
	await connectDB();
	const [po, lot, part, session] = await Promise.all([
		PurchaseOrder.findOne({ poBarcode: code }).select('poNumber').lean() as any,
		ReceivingLot.findOne({ $or: [{ lotId: code }, { bagBarcode: code }] }).select('lotNumber lotId').lean() as any,
		PartDefinition.findOne({ $or: [{ barcode: code }, { altBarcodes: code.toLowerCase() }] }).select('partNumber').lean() as any,
		RogSession.findOne({ sessionNumber: code.toUpperCase() }).select('sessionNumber').lean() as any
	]);
	if (po) return { type: 'po', href: `/parts/receiving/po/${po._id}`, label: `PO ${po.poNumber}` };
	if (lot) return { type: 'lot', href: `/parts/accession/${lot._id}`, label: `Lot ${lot.lotNumber ?? lot.lotId}` };
	if (part) return { type: 'part', href: `/parts/${part._id}`, label: part.partNumber };
	if (session) return { type: 'session', href: `/parts/receiving/${session._id}`, label: session.sessionNumber };
	return null;
}

// ---------------------------------------------------------------- suppliers and parts

async function findOrCreateSupplier(name: string, user: RogUser) {
	const key = supplierKey(name);
	if (!key) throw new RogError('Supplier is required');
	const existing = await Supplier.findOne({ $or: [{ nameKey: key }, { aliases: key }] }).lean() as any;
	if (existing) return existing;
	const created = await Supplier.create({
		_id: generateId(), name: name.trim().replace(/\s+/g, ' '), nameKey: key, createdBy: user.username
	});
	await audit('suppliers', created._id, 'INSERT', user, { name: created.name });
	return created.toObject() as any;
}

async function partByNumber(partNumber: string) {
	const pn = partNumber.trim();
	if (!pn) return null;
	return await PartDefinition.findOne({ partNumber: pn, isActive: { $ne: false } })
		.select('partNumber name unitOfMeasure').lean() as any;
}

/** The BIMS part a supplier part number means, when BIMS can tell on its own. */
async function matchPart(supplierId: string | undefined, supplierPartNumber: string) {
	const key = supplierPartKey(supplierPartNumber);
	if (!key) return null;
	if (supplierId) {
		const supplier = await Supplier.findById(supplierId).select('partNumberMap').lean() as any;
		const learned = (supplier?.partNumberMap ?? []).find((m: any) => supplierPartKey(m.supplierPartNumber) === key);
		if (learned?.partId) {
			const part = await PartDefinition.findById(learned.partId).select('partNumber name').lean() as any;
			if (part) return part;
		}
	}
	const pn = supplierPartNumber.trim();
	const hits = await PartDefinition.find({
		isActive: { $ne: false },
		$or: [{ supplierPartNumber: pn }, { vendorPartNumber: pn }, { partNumber: pn }]
	}).select('partNumber name').limit(2).lean() as any[];
	return hits.length === 1 ? hits[0] : null; // two candidates is a question for the receiver
}

async function learnMapping(supplierId: string | undefined, supplierPartNumber: string | undefined, part: any, user: RogUser) {
	const key = supplierPartKey(supplierPartNumber);
	if (!supplierId || !key) return;
	await Supplier.updateOne({ _id: supplierId }, { $pull: { partNumberMap: { supplierPartNumber: key } } });
	await Supplier.updateOne({ _id: supplierId }, {
		$push: {
			partNumberMap: {
				supplierPartNumber: key, partId: String(part._id), partNumber: part.partNumber,
				confirmedAt: new Date(), confirmedBy: user.username
			}
		}
	});
}

// ---------------------------------------------------------------- purchase orders

export async function addPurchaseOrder(sessionId: string, input: { poNumber: string; supplierName: string }, user: RogUser) {
	await requireOpenSession(sessionId);
	const poNumber = input.poNumber.trim();
	if (!poNumber) throw new RogError('PO number is required');
	const supplier = await findOrCreateSupplier(input.supplierName, user);

	// The same PO coming back (a later shipment) rejoins its record.
	const existing = await PurchaseOrder.findOne({ poNumber, supplierId: String(supplier._id) }).lean() as any;
	if (existing) {
		await PurchaseOrder.updateOne({ _id: existing._id }, { $addToSet: { rogSessionIds: sessionId }, $set: { updatedBy: who(user) } });
		await audit('purchase_orders', existing._id, 'UPDATE', user, { addedToSession: sessionId });
		return { _id: String(existing._id), existing: true };
	}
	const po = await PurchaseOrder.create({
		_id: generateId(), poNumber, supplierId: String(supplier._id), supplierName: supplier.name,
		rogSessionIds: [sessionId], status: 'open', createdBy: who(user), updatedBy: who(user)
	});
	await audit('purchase_orders', po._id, 'INSERT', user, { poNumber, supplier: supplier.name, sessionId });
	return { _id: String(po._id), existing: false };
}

export async function setPoBarcode(sessionId: string, poId: string, rawCode: unknown, user: RogUser) {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	const code = normalizeCode(rawCode);
	if (!code) throw new RogError('Scan one PO barcode');
	if (po.poBarcode === code) return;
	if (po.poBarcode) throw new RogError(`PO ${po.poNumber} already has barcode ${po.poBarcode}`);
	await assertCodeFree(code, { exceptPoId: poId });
	await PurchaseOrder.updateOne({ _id: poId }, { $set: { poBarcode: code, updatedBy: who(user) } });
	await audit('purchase_orders', poId, 'UPDATE', user, { poBarcode: code });
}

export async function addLine(sessionId: string, poId: string, input: {
	supplierPartNumber?: string; description?: string; partNumber?: string;
	qtyOrdered: number; uom?: string; unitsPerPack?: number;
}, user: RogUser) {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	if (!(input.qtyOrdered > 0)) throw new RogError('Quantity ordered must be above zero');
	const unitsPerPack = input.unitsPerPack && input.unitsPerPack > 0 ? input.unitsPerPack : 1;
	const spn = input.supplierPartNumber?.trim() || undefined;

	let part: any = null;
	if (input.partNumber?.trim()) {
		part = await partByNumber(input.partNumber);
		if (!part) throw new RogError(`No BIMS part ${input.partNumber.trim()}`);
		if (spn) await learnMapping(po.supplierId, spn, part, user);
	} else if (spn) {
		part = await matchPart(po.supplierId, spn);
	}
	if (!spn && !part) throw new RogError('Enter a supplier part number or a BIMS part');

	const lineNo = Math.max(0, ...(po.lines ?? []).map((l: any) => Number(l.lineNo) || 0)) + 1;
	const line = {
		lineNo, supplierPartNumber: spn, description: input.description?.trim() || undefined,
		partId: part ? String(part._id) : undefined, partNumber: part?.partNumber, partName: part?.name,
		qtyOrdered: input.qtyOrdered, uom: input.uom?.trim() || 'ea', unitsPerPack, status: 'expected'
	};
	await PurchaseOrder.updateOne({ _id: poId }, { $push: { lines: line }, $set: { updatedBy: who(user) } });
	await audit('purchase_orders', poId, 'UPDATE', user, { lineAdded: line });
	return { lineNo, matched: !!part };
}

export async function setLinePart(sessionId: string, poId: string, lineNo: number, partNumber: string, user: RogUser) {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	const part = await partByNumber(partNumber);
	if (!part) throw new RogError(`No BIMS part ${partNumber.trim()}`);
	await PurchaseOrder.updateOne({ _id: poId, 'lines.lineNo': lineNo }, {
		$set: {
			'lines.$.partId': String(part._id), 'lines.$.partNumber': part.partNumber,
			'lines.$.partName': part.name, updatedBy: who(user)
		}
	});
	await learnMapping(po.supplierId, line.supplierPartNumber, part, user);
	await audit('purchase_orders', poId, 'UPDATE', user, { lineNo, partNumber: part.partNumber }, 'Line matched to part',
		{ lineNo, partNumber: line.partNumber ?? null });
}

export async function confirmLine(sessionId: string, poId: string, lineNo: number, qtyReceived: number, user: RogUser) {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	if (!Number.isFinite(qtyReceived) || qtyReceived < 0) throw new RogError('Quantity received must be zero or more');
	await PurchaseOrder.updateOne({ _id: poId, 'lines.lineNo': lineNo }, {
		$set: {
			'lines.$.qtyReceived': qtyReceived, 'lines.$.status': 'confirmed',
			'lines.$.confirmedAt': new Date(), 'lines.$.confirmedBy': who(user), updatedBy: who(user)
		}
	});
	await audit('purchase_orders', poId, 'UPDATE', user, { lineNo, qtyReceived, qtyOrdered: line.qtyOrdered },
		'Line quantity confirmed', { lineNo, qtyReceived: line.qtyReceived ?? null });
}

export async function removeLine(sessionId: string, poId: string, lineNo: number, user: RogUser) {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	const line = findLine(po, lineNo);
	if (line.lotId) throw new RogError(`Line ${lineNo} already has a lot`);
	await PurchaseOrder.updateOne({ _id: poId }, { $pull: { lines: { lineNo } }, $set: { updatedBy: who(user) } });
	await audit('purchase_orders', poId, 'UPDATE', user, null, 'Line removed', { lineRemoved: line });
}

export async function addDocument(sessionId: string, poId: string, doc: {
	kind: 'po' | 'packing_slip' | 'coc' | 'other'; lineNo?: number; r2Key: string; fileUrl: string; fileName: string;
}, user: RogUser) {
	await requireOpenSession(sessionId);
	await requirePoInSession(sessionId, poId);
	const entry = { _id: generateId(), ...doc, uploadedAt: new Date(), uploadedBy: who(user) };
	await PurchaseOrder.updateOne({ _id: poId }, { $push: { documents: entry }, $set: { updatedBy: who(user) } });
	await audit('purchase_orders', poId, 'UPDATE', user, { documentAdded: { kind: doc.kind, fileName: doc.fileName, lineNo: doc.lineNo } });
}

// ---------------------------------------------------------------- lots

/**
 * A scan on a line. The first scan assigns that sticker to the line and issues
 * its lot; every later scan must be the same code and records one more bag.
 */
export async function scanLine(sessionId: string, poId: string, lineNo: number, rawCode: unknown, user: RogUser):
	Promise<{ issued: boolean; lotNumber: string; bags: number }> {
	await requireOpenSession(sessionId);
	const po = await requirePoInSession(sessionId, poId);
	const line = findLine(po, lineNo);
	const code = normalizeCode(rawCode);
	if (!code) throw new RogError('Scan one lot barcode');

	if (line.lotId) {
		const lot = await ReceivingLot.findById(line.lotId).select('lotId lotNumber').lean() as any;
		if (!lot) throw new RogError(`Line ${lineNo} points at a lot that no longer exists`);
		if (lot.lotId !== code) throw new RogError(`Wrong sticker: line ${lineNo} is lot barcode ${lot.lotId}`);
		const updated = await ReceivingLot.findByIdAndUpdate(lot._id,
			{ $push: { bagScans: { scannedAt: new Date(), scannedBy: who(user) } } },
			{ new: true }).select('bagScans').lean() as any;
		return { issued: false, lotNumber: lot.lotNumber, bags: updated?.bagScans?.length ?? 0 };
	}

	const blocker = lotIssueBlocker(line);
	if (blocker) throw new RogError(blocker);
	await assertCodeFree(code);

	// Claim the line first. The filter only matches while the line has no lot, so
	// two tablets scanning the same line cannot both issue one.
	const lotDocId = generateId();
	const claim = await PurchaseOrder.updateOne(
		{ _id: poId, lines: { $elemMatch: { lineNo, status: 'confirmed', lotId: { $in: [null, ''] } } } },
		{ $set: { 'lines.$.lotId': lotDocId, 'lines.$.status': 'lot_issued', updatedBy: who(user) } }
	);
	if (claim.modifiedCount !== 1) throw new RogError(`Line ${lineNo} already has a lot`);

	try {
		const lotNumber = await generateLotNumber(ReceivingLot);
		await ReceivingLot.create({
			_id: lotDocId,
			lotId: code, bagBarcode: code, lotNumber,
			part: { _id: line.partId, partNumber: line.partNumber ?? '', name: line.partName ?? '' },
			quantity: lotQuantity(line), uom: line.uom,
			operator: who(user),
			inspectionPathway: 'coc', // Phase 1: no incoming inspection, a documented gap (spec §9)
			poReference: po.poNumber, supplier: po.supplierName, supplierId: po.supplierId,
			purchaseOrderId: String(po._id), poLineNo: lineNo, rogSessionId: sessionId,
			bagScans: [{ scannedAt: new Date(), scannedBy: who(user) }],
			status: 'in_progress'
		});
		await audit('receiving_lot', lotDocId, 'INSERT', user,
			{ lotId: code, lotNumber, partNumber: line.partNumber, quantity: lotQuantity(line), poNumber: po.poNumber, poLineNo: lineNo, sessionId },
			'Lot issued in ROG session');
		return { issued: true, lotNumber, bags: 1 };
	} catch (err: any) {
		await PurchaseOrder.updateOne({ _id: poId, lines: { $elemMatch: { lineNo, lotId: lotDocId } } },
			{ $set: { 'lines.$.status': 'confirmed' }, $unset: { 'lines.$.lotId': '' } });
		if (err?.code === 11000) throw new RogError(`Barcode ${code} is already a lot`);
		throw err;
	}
}

export async function setLotLocation(sessionId: string, lotDocId: string, location: string, user: RogUser) {
	await requireOpenSession(sessionId);
	const value = location.trim();
	if (!value) throw new RogError('Storage location is required');
	const lot = await ReceivingLot.findOneAndUpdate({ _id: lotDocId, rogSessionId: sessionId },
		{ $set: { storageLocation: value } }).select('storageLocation lotNumber').lean() as any;
	if (!lot) throw new RogError('Lot is not in this session');
	await audit('receiving_lot', lotDocId, 'UPDATE', user, { storageLocation: value }, undefined, { storageLocation: lot.storageLocation ?? null });
}

/** Locations already in use, for the picker. */
export async function knownLocations(): Promise<string[]> {
	await connectDB();
	const values = await ReceivingLot.distinct('storageLocation', { storageLocation: { $nin: [null, ''] } }) as string[];
	return values.sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------- close

async function syncManufacturingMaterial(partId: string, quantity: number, lotNumber: string, user: RogUser) {
	const material = await ManufacturingMaterial.findOne({ partDefinitionId: partId }).lean() as any;
	if (!material) return;
	const before = material.currentQuantity ?? 0;
	const entry = {
		transactionType: 'receive', quantityChanged: quantity, quantityBefore: before, quantityAfter: before + quantity,
		operatorId: String(user._id), notes: `Received via ROG session lot ${lotNumber}`, createdAt: new Date()
	};
	await ManufacturingMaterialTransaction.create({ _id: generateId(), materialId: material._id, ...entry });
	await ManufacturingMaterial.findByIdAndUpdate(material._id, {
		$inc: { currentQuantity: quantity }, $set: { updatedAt: entry.createdAt },
		$push: { recentTransactions: { $each: [entry], $slice: -100 } }
	});
}

/** Post every lot of the session to inventory and lock the session. */
export async function closeSession(sessionId: string, user: RogUser) {
	const session = await requireOpenSession(sessionId);
	const loaded = await loadSession(sessionId);
	const blockers = closeBlockers(loaded!.pos, loaded!.lots);
	if (blockers.length) throw new RogError(blockers.join('. '));

	let posted = 0;
	for (const lot of loaded!.lots) {
		// Only the call that flips in_progress to accepted posts the receipt, so a
		// retried or doubled close cannot count a lot twice.
		const flipped = await ReceivingLot.findOneAndUpdate(
			{ _id: lot._id, status: 'in_progress' },
			{ $set: { status: 'accepted', dispositionType: 'accepted', disposedAt: new Date(), disposedBy: who(user), cocMeetsStandards: undefined } }
		).lean() as any;
		if (!flipped) continue;
		const partId = String(flipped.part?._id ?? '');
		await recordTransaction({
			transactionType: 'receipt', partDefinitionId: partId || undefined, lotId: flipped.lotId,
			quantity: Number(flipped.quantity ?? 0), operatorId: String(user._id), operatorUsername: user.username,
			notes: `Received lot ${flipped.lotNumber} in ${session.sessionNumber}`
		});
		if (partId) await syncManufacturingMaterial(partId, Number(flipped.quantity ?? 0), flipped.lotNumber, user);
		await audit('receiving_lot', String(flipped._id), 'UPDATE', user, { status: 'accepted' },
			`Posted to inventory on close of ${session.sessionNumber}`, { status: 'in_progress' });
		posted++;
	}

	for (const po of loaded!.pos) {
		const status = poReceiptStatus(po.lines ?? []);
		if (status !== po.status) await PurchaseOrder.updateOne({ _id: po._id }, { $set: { status, updatedBy: who(user) } });
	}
	await RogSession.updateOne({ _id: sessionId, status: 'open' },
		{ $set: { status: 'closed', closedAt: new Date(), closedBy: who(user), updatedBy: who(user) } });
	await audit('rog_sessions', sessionId, 'UPDATE', user, { status: 'closed', lotsPosted: posted }, undefined, { status: 'open' });
	return { posted };
}

/** Abandon a session that issued no lots. */
export async function voidSession(sessionId: string, reason: string, user: RogUser) {
	await requireOpenSession(sessionId);
	if (!reason.trim()) throw new RogError('A reason is required');
	const lots = await ReceivingLot.countDocuments({ rogSessionId: sessionId });
	if (lots > 0) throw new RogError('This session has lots and cannot be voided');
	await PurchaseOrder.updateMany({ rogSessionIds: sessionId }, { $pull: { rogSessionIds: sessionId } });
	await RogSession.updateOne({ _id: sessionId }, { $set: { status: 'voided', closedAt: new Date(), closedBy: who(user), notes: reason.trim(), updatedBy: who(user) } });
	await audit('rog_sessions', sessionId, 'UPDATE', user, { status: 'voided' }, reason.trim(), { status: 'open' });
}
