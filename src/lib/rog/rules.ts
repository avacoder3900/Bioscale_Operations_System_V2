/**
 * ROG session rules with no database in them, so they can be unit tested and
 * shared by the server and the page.
 */

export type PoLineStatus = 'expected' | 'confirmed' | 'lot_issued' | 'rejected';

export interface PoLineLike {
	lineNo: number;
	partId?: string | null;
	supplierPartNumber?: string | null;
	reviewFlags?: string[] | null;
	qtyOrdered?: number | null;
	qtyReceived?: number | null;
	unitsPerPack?: number | null;
	lotId?: string | null;
	status?: PoLineStatus | null;
	signoff?: {
		operator?: { decision?: string | null } | null;
		manager?: { decision?: string | null } | null;
	} | null;
}

/** A part is critical when its BIMS category says so, however it is capitalised. */
export function isCriticalCategory(category: unknown): boolean {
	return String(category ?? '').trim().toLowerCase() === 'critical';
}

export type SignoffState = 'none' | 'awaiting_manager' | 'approved' | 'rejected';

/** Where a critical line stands: operator signs first, then a manager. */
export function signoffState(line: PoLineLike): SignoffState {
	const op = line.signoff?.operator?.decision;
	const mgr = line.signoff?.manager?.decision;
	if (op === 'rejected' || mgr === 'rejected') return 'rejected';
	if (op === 'approved' && mgr === 'approved') return 'approved';
	if (op === 'approved') return 'awaiting_manager';
	return 'none';
}

/** ROG-2026-0001, or TEST-ROG-2026-0001 in test mode */
export function formatSessionNumber(year: number, seq: number, prefix = 'ROG'): string {
	return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
}

/** The session number after `latest` (the highest one of `year` with this prefix, or null). */
export function nextSessionNumber(year: number, latest: string | null | undefined, prefix = 'ROG'): string {
	const m = latest ? /^(.+)-(\d{4})-(\d+)$/.exec(latest) : null;
	const seq = m && m[1] === prefix && Number(m[2]) === year ? Number(m[3]) + 1 : 1;
	return formatSessionNumber(year, seq, prefix);
}

/** Where the session pages live. Test mode has its own address and its own data. */
export function rogBase(test: boolean): string {
	return test ? '/parts/accession/sessions/test' : '/parts/accession/sessions';
}

/** A scanned code as BIMS stores it: trimmed, case kept. Empty when not a usable code. */
export function normalizeCode(raw: unknown): string {
	const code = String(raw ?? '').trim();
	return /\s/.test(code) ? '' : code;
}

/** Supplier names compare lower-case with single spaces. */
export function supplierKey(name: unknown): string {
	return String(name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Supplier part numbers compare upper-case with no spaces. */
export function supplierPartKey(pn: unknown): string {
	return String(pn ?? '').replace(/\s+/g, '').toUpperCase();
}

/** Flag prefixes, so a flag can be cleared once its cause is dealt with. */
export const FLAG_UNCLEAR = 'Unclear On Paper';
export const FLAG_PART = 'Part Check';
/** The part on the line is the reader's best guess, not something it read outright. */
export const FLAG_GUESS = 'Part Check: Best Guess';

const FIELD_LABELS: Record<string, string> = {
	supplierPartNumber: 'Supplier P/N', buyerPartNumber: 'Brevitest P/N', description: 'Description',
	quantity: 'Quantity', unit: 'Unit', unitsPerPack: 'Units Per Pack'
};

/** One flag naming every field the reader was unsure of, or null when it was sure of all. */
export function unclearFlag(fields: unknown): string | null {
	const names = [...new Set((Array.isArray(fields) ? fields : []).map((f) => FIELD_LABELS[String(f)]).filter(Boolean))];
	return names.length ? `${FLAG_UNCLEAR}: ${names.join(', ')}` : null;
}

/**
 * Everything on a line a person should look at before trusting it: the stored
 * flags, plus the two that are true of the line right now.
 */
export function lineFlags(line: PoLineLike): string[] {
	const flags = [...(line.reviewFlags ?? [])];
	// A line read from paperwork already carries the exact reason it has no part.
	// A typed line gets it here.
	if (!line.partId && !flags.some((f) => f.startsWith(FLAG_PART))) {
		const spn = String(line.supplierPartNumber ?? '').trim();
		flags.unshift(spn ? `Supplier P/N ${spn} Matches No BIMS Record` : 'No Part Number On This Line');
	}
	if (!(Number(line.qtyOrdered ?? 0) > 0)) flags.push('Quantity Ordered Missing');
	return flags;
}

/** Received minus ordered, in the line's unit. Null until a quantity is confirmed. */
export function lineVariance(line: PoLineLike): number | null {
	if (line.qtyReceived == null) return null;
	return Number(line.qtyReceived) - Number(line.qtyOrdered ?? 0);
}

/** What a line's lot holds, in inventory units. */
export function lotQuantity(line: PoLineLike): number {
	const perPack = Number(line.unitsPerPack ?? 1);
	return Number(line.qtyReceived ?? 0) * (perPack > 0 ? perPack : 1);
}

/** Why a lot cannot be issued for this line yet, or null when it can. */
export function lotIssueBlocker(line: PoLineLike): string | null {
	if (line.lotId || line.status === 'lot_issued') return `Line ${line.lineNo} already has a lot`;
	if (line.status === 'rejected') return `Line ${line.lineNo} was rejected`;
	if (!line.partId) return `Line ${line.lineNo} is not matched to a BIMS part. Choose one in Edit Line first.`;
	if ((line.reviewFlags ?? []).some((f) => f.startsWith(FLAG_GUESS))) {
		return `Line ${line.lineNo} part is a best guess. Check it against the part, then press Mark Checked or change it in Edit Line.`;
	}
	if (signoffState(line) === 'awaiting_manager') return `Line ${line.lineNo} is a critical part waiting for the manager sign-off.`;
	if (line.status !== 'confirmed') return `Line ${line.lineNo} quantity is not confirmed. Press Confirm Quantity first.`;
	if (!(lotQuantity(line) > 0)) return `Line ${line.lineNo} received quantity is zero`;
	return null;
}

/** PO status once a session closes: complete only when every line is fully in or rejected. */
export function poReceiptStatus(lines: PoLineLike[]): 'open' | 'received_partial' | 'received_complete' {
	if (lines.length === 0) return 'open';
	const anyIssued = lines.some((l) => l.status === 'lot_issued');
	if (!anyIssued && lines.every((l) => l.status === 'expected' || l.status === 'confirmed')) return 'open';
	const complete = lines.every((l) =>
		l.status === 'rejected'
		|| (l.status === 'lot_issued' && Number(l.qtyReceived ?? 0) >= Number(l.qtyOrdered ?? 0)));
	return complete ? 'received_complete' : 'received_partial';
}

/** Everything that stops a session from closing. Empty means it may close. */
export function closeBlockers(pos: { poNumber: string; poBarcode?: string | null; lines: PoLineLike[] }[]): string[] {
	const out: string[] = [];
	if (pos.length === 0) out.push('The session has no purchase orders');
	for (const po of pos) {
		if (!po.poBarcode) out.push(`PO ${po.poNumber} has no PO barcode`);
		for (const line of po.lines) {
			if (signoffState(line) === 'awaiting_manager' && !line.lotId) {
				out.push(`PO ${po.poNumber} line ${line.lineNo} is waiting for the manager sign-off`);
			}
			// Rejected material still gets a sticker and a lot record, so the rejection stays with it.
			if (line.status === 'rejected' && !line.lotId) {
				out.push(`PO ${po.poNumber} line ${line.lineNo} was rejected and needs its lot barcode`);
			}
			if (line.status === 'confirmed' && !line.lotId) {
				out.push(`PO ${po.poNumber} line ${line.lineNo} is confirmed but has no lot`);
			}
		}
	}
	return out;
}

export interface InventoryWriteRow {
	lotDocId: string; lotNumber: string; lotBarcode: string; poNumber: string; lineNo: number | null;
	partId: string; partNumber: string; partName: string; quantity: number; uom: string;
	/** False for a rejected lot: it is recorded but adds nothing to stock. */
	adds: boolean;
	stockBefore: number | null; stockAfter: number | null;
	transactionId?: string;
}

/**
 * Exactly what closing this session will write to inventory, lot by lot, with
 * the stock count before and after. Read-only. `signature` names this exact set
 * of lots and quantities, so the write can be refused when it no longer matches
 * what the receiver reviewed.
 */
export function inventoryWriteRows(pos: any[], lots: any[], stock: Map<string, number>): { rows: InventoryWriteRow[]; signature: string } {
	const poNumber = new Map(pos.map((po) => [String(po._id), String(po.poNumber ?? '')]));
	const running = new Map(stock);
	const rows = [...lots]
		.filter((l) => l.status === 'in_progress' || l.status === 'rejected')
		.sort((a, b) => String(a.lotNumber ?? '').localeCompare(String(b.lotNumber ?? '')))
		.map((l): InventoryWriteRow => {
			const partId = String(l.part?._id ?? '');
			const quantity = Number(l.quantity ?? 0);
			const adds = l.status === 'in_progress';
			const before = running.has(partId) ? running.get(partId)! : null;
			const after = before == null ? null : adds ? before + quantity : before;
			if (after != null) running.set(partId, after);
			return {
				lotDocId: String(l._id), lotNumber: String(l.lotNumber ?? ''), lotBarcode: String(l.lotId ?? ''),
				poNumber: poNumber.get(String(l.purchaseOrderId ?? '')) ?? '', lineNo: l.poLineNo ?? null,
				partId, partNumber: String(l.part?.partNumber ?? ''), partName: String(l.part?.name ?? ''),
				quantity, uom: String(l.uom ?? 'ea'), adds, stockBefore: before, stockAfter: after
			};
		});
	const signature = rows.map((r) => `${r.lotDocId}:${r.adds ? 'add' : 'rej'}:${r.partId}:${r.quantity}`).join('|');
	return { rows, signature };
}
