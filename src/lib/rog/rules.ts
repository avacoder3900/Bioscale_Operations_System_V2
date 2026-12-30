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

/** A line as the paperwork reader returned it. */
export interface ReadLineLike {
	supplierPartNumber?: string | null;
	buyerPartNumber?: string | null;
	description?: string | null;
	quantity?: number | null;
	unit?: string | null;
	unitsPerPack?: number | null;
}

/** A read line that is not on the PO, ready to go into the add-line form. */
export interface LineSuggestion {
	supplierPartNumber: string;
	buyerPartNumber: string;
	description: string;
	qtyOrdered: number;
	uom: string;
	unitsPerPack: number;
}

/**
 * The lines the reader found on the paper that the PO does not carry now, for
 * example because the line was removed. A line is on the PO when one of its
 * part numbers is; a read line with no part number cannot be told apart, so it
 * is never offered.
 */
export function unusedReadLines(read: unknown, lines: PoLineLike[]): LineSuggestion[] {
	const onPo = new Set<string>();
	for (const l of lines as { supplierPartNumber?: unknown; buyerPartNumber?: unknown }[]) {
		for (const pn of [l.supplierPartNumber, l.buyerPartNumber]) {
			const k = supplierPartKey(pn);
			if (k) onPo.add(k);
		}
	}
	const out: LineSuggestion[] = [];
	for (const row of (Array.isArray(read) ? read : []) as ReadLineLike[]) {
		const spn = String(row?.supplierPartNumber ?? '').trim();
		const buyerPn = String(row?.buyerPartNumber ?? '').trim();
		const keys = [spn, buyerPn].map(supplierPartKey).filter(Boolean);
		if (keys.length === 0 || keys.some((k) => onPo.has(k))) continue;
		for (const k of keys) onPo.add(k); // the paper listing a part twice is offered once
		const qty = Number(row.quantity);
		const perPack = Number(row.unitsPerPack);
		out.push({
			supplierPartNumber: spn, buyerPartNumber: buyerPn, description: String(row.description ?? '').trim(),
			qtyOrdered: Number.isFinite(qty) && qty > 0 ? qty : 0,
			uom: String(row.unit ?? '').trim() || 'ea',
			unitsPerPack: Number.isFinite(perPack) && perPack > 0 ? perPack : 1
		});
	}
	return out;
}
