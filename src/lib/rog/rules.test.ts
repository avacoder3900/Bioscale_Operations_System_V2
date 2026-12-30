import { describe, it, expect } from 'vitest';
import {
	nextSessionNumber, normalizeCode, supplierKey, supplierPartKey, lineVariance,
	lotQuantity, lotIssueBlocker, poReceiptStatus, closeBlockers, unclearFlag, lineFlags
} from './rules';
import { isCriticalCategory, signoffState, unusedReadLines } from './rules';

describe('session numbers', () => {
	it('starts each year at 0001', () => {
		expect(nextSessionNumber(2026, null)).toBe('ROG-2026-0001');
		expect(nextSessionNumber(2027, 'ROG-2026-0412')).toBe('ROG-2027-0001');
	});
	it('counts up within the year', () => {
		expect(nextSessionNumber(2026, 'ROG-2026-0009')).toBe('ROG-2026-0010');
	});
	it('numbers test sessions on their own', () => {
		expect(nextSessionNumber(2026, null, 'TEST-ROG')).toBe('TEST-ROG-2026-0001');
		expect(nextSessionNumber(2026, 'TEST-ROG-2026-0003', 'TEST-ROG')).toBe('TEST-ROG-2026-0004');
		expect(nextSessionNumber(2026, 'ROG-2026-0003', 'TEST-ROG')).toBe('TEST-ROG-2026-0001');
	});
});

describe('codes and keys', () => {
	it('trims a scan and keeps its case', () => {
		expect(normalizeCode('  a3F9c0  ')).toBe('a3F9c0');
	});
	it('refuses a scan with a space inside (two labels glued together)', () => {
		expect(normalizeCode('abc def')).toBe('');
		expect(normalizeCode(null)).toBe('');
	});
	it('compares suppliers and supplier part numbers loosely', () => {
		expect(supplierKey('  McMaster   Carr ')).toBe('mcmaster carr');
		expect(supplierPartKey(' 91290a115 ')).toBe('91290A115');
	});
});

describe('line flags', () => {
	it('names the fields the reader was unsure of', () => {
		expect(unclearFlag(['quantity', 'supplierPartNumber', 'quantity'])).toBe('Unclear On Paper: Quantity, Supplier P/N');
		expect(unclearFlag([])).toBeNull();
		expect(unclearFlag(['nonsense'])).toBeNull();
	});
	it('flags an unmatched line and a missing quantity without storing anything', () => {
		expect(lineFlags({ lineNo: 1, qtyOrdered: 0 })).toEqual(['No Part Number On This Line', 'Quantity Ordered Missing']);
		expect(lineFlags({ lineNo: 1, qtyOrdered: 5, supplierPartNumber: 'TFS-DP-3X10' })).toEqual(['Supplier P/N TFS-DP-3X10 Matches No BIMS Record']);
	});
	it('is empty for a clean matched line', () => {
		expect(lineFlags({ lineNo: 1, partId: 'p1', qtyOrdered: 5 })).toEqual([]);
	});
	it('keeps stored flags after the live ones', () => {
		expect(lineFlags({ lineNo: 1, qtyOrdered: 5, reviewFlags: ['Unclear On Paper: Quantity'] }))
			.toEqual(['No Part Number On This Line', 'Unclear On Paper: Quantity']);
	});
	it('does not repeat the reason when the read already gave one', () => {
		expect(lineFlags({ lineNo: 1, qtyOrdered: 5, supplierPartNumber: 'X1', reviewFlags: ['Part Check: Part Number Could Not Be Read, Nothing In BIMS Fits The Description'] }))
			.toEqual(['Part Check: Part Number Could Not Be Read, Nothing In BIMS Fits The Description']);
	});
});

describe('line quantities', () => {
	it('has no variance until a quantity is confirmed', () => {
		expect(lineVariance({ lineNo: 1, qtyOrdered: 5 })).toBeNull();
	});
	it('reports short and over receipts', () => {
		expect(lineVariance({ lineNo: 1, qtyOrdered: 5, qtyReceived: 3 })).toBe(-2);
		expect(lineVariance({ lineNo: 1, qtyOrdered: 5, qtyReceived: 6 })).toBe(1);
	});
	it('five packs of 100 is one lot of 500', () => {
		expect(lotQuantity({ lineNo: 1, qtyReceived: 5, unitsPerPack: 100 })).toBe(500);
		expect(lotQuantity({ lineNo: 1, qtyReceived: 5 })).toBe(5);
	});
});

describe('lot issue (the lot number comes last)', () => {
	const ready = { lineNo: 2, partId: 'p1', qtyOrdered: 5, qtyReceived: 5, status: 'confirmed' as const };
	it('allows a matched, confirmed line', () => {
		expect(lotIssueBlocker(ready)).toBeNull();
	});
	it('blocks an unmatched line', () => {
		expect(lotIssueBlocker({ ...ready, partId: '' })).toMatch(/not matched/);
	});
	it('blocks an unconfirmed line', () => {
		expect(lotIssueBlocker({ ...ready, status: 'expected' })).toMatch(/not confirmed/);
	});
	it('blocks a best-guess part until a person has checked it', () => {
		expect(lotIssueBlocker({ ...ready, reviewFlags: ['Part Check: Best Guess PT-SPU-016 From A Partial Reading'] })).toMatch(/best guess/);
		expect(lotIssueBlocker({ ...ready, reviewFlags: ['Unclear On Paper: Quantity'] })).toBeNull();
	});
	it('blocks a second lot on the same line', () => {
		expect(lotIssueBlocker({ ...ready, status: 'lot_issued', lotId: 'l1' })).toMatch(/already has a lot/);
	});
	it('blocks a line that received nothing', () => {
		expect(lotIssueBlocker({ ...ready, qtyReceived: 0 })).toMatch(/zero/);
	});
});

describe('PO status', () => {
	it('is complete when every line is fully received or rejected', () => {
		expect(poReceiptStatus([
			{ lineNo: 1, qtyOrdered: 5, qtyReceived: 5, status: 'lot_issued' },
			{ lineNo: 2, qtyOrdered: 1, status: 'rejected' }
		])).toBe('received_complete');
	});
	it('is partial on a short line or a line still expected', () => {
		expect(poReceiptStatus([{ lineNo: 1, qtyOrdered: 5, qtyReceived: 3, status: 'lot_issued' }])).toBe('received_partial');
		expect(poReceiptStatus([
			{ lineNo: 1, qtyOrdered: 5, qtyReceived: 5, status: 'lot_issued' },
			{ lineNo: 2, qtyOrdered: 1, status: 'expected' }
		])).toBe('received_partial');
	});
	it('stays open when nothing was received', () => {
		expect(poReceiptStatus([{ lineNo: 1, qtyOrdered: 5, status: 'expected' }])).toBe('open');
	});
});

describe('closing a session', () => {
	const po = { poNumber: '4471', poBarcode: 'aa01', lines: [{ lineNo: 1, status: 'lot_issued' as const, lotId: 'l1' }] };
	it('closes once every confirmed line has its lot', () => {
		expect(closeBlockers([po])).toEqual([]);
	});
	it('needs a PO, a PO barcode, and a lot for each confirmed line', () => {
		expect(closeBlockers([])).toHaveLength(1);
		expect(closeBlockers([{ poNumber: '4471', poBarcode: '', lines: [{ lineNo: 1, status: 'confirmed' }] }])).toHaveLength(2);
	});
});

describe('critical parts', () => {
	const approved = { decision: 'approved' };
	it('reads the Critical label however it is capitalised, and nothing else', () => {
		expect(isCriticalCategory('Critical')).toBe(true);
		expect(isCriticalCategory(' critical ')).toBe(true);
		expect(isCriticalCategory('Non-Critical')).toBe(false);
		expect(isCriticalCategory(null)).toBe(false);
	});
	it('goes operator first, then manager', () => {
		expect(signoffState({ lineNo: 1 })).toBe('none');
		expect(signoffState({ lineNo: 1, signoff: { operator: approved } })).toBe('awaiting_manager');
		expect(signoffState({ lineNo: 1, signoff: { operator: approved, manager: approved } })).toBe('approved');
		expect(signoffState({ lineNo: 1, signoff: { operator: { decision: 'rejected' } } })).toBe('rejected');
		expect(signoffState({ lineNo: 1, signoff: { operator: approved, manager: { decision: 'rejected' } } })).toBe('rejected');
	});
	it('gives no lot and no close while the manager has not signed', () => {
		const line = { lineNo: 2, partId: 'p1', qtyReceived: 20, status: 'expected' as const, signoff: { operator: approved } };
		expect(lotIssueBlocker(line)).toMatch(/manager sign-off/);
		expect(closeBlockers([{ poNumber: '4471', poBarcode: 'aa01', lines: [line] }])).toEqual(['PO 4471 line 2 is waiting for the manager sign-off']);
	});
});

describe('a rejected line', () => {
	it('keeps the session open until its lot barcode is scanned', () => {
		const line = { lineNo: 3, partId: 'p1', status: 'rejected' as const };
		expect(closeBlockers([{ poNumber: '4471', poBarcode: 'aa01', lines: [line] }])).toEqual(['PO 4471 line 3 was rejected and needs its lot barcode']);
		expect(closeBlockers([{ poNumber: '4471', poBarcode: 'aa01', lines: [{ ...line, lotId: 'l9' }] }])).toEqual([]);
	});
});

describe('read lines that are not on the PO', () => {
	const read = [
		{ supplierPartNumber: '36-8671-ND', buyerPartNumber: null, description: 'LENS CLR', quantity: 50, unit: null, unitsPerPack: null },
		{ supplierPartNumber: '486-3615-ND', buyerPartNumber: null, description: 'FUSE', quantity: 55, unit: 'pack', unitsPerPack: 10 },
		{ supplierPartNumber: null, buyerPartNumber: null, description: 'Freight', quantity: 1, unit: null, unitsPerPack: null }
	];
	it('offers every read line with a part number when the PO has none', () => {
		expect(unusedReadLines(read, [])).toEqual([
			{ supplierPartNumber: '36-8671-ND', buyerPartNumber: '', description: 'LENS CLR', qtyOrdered: 50, uom: 'ea', unitsPerPack: 1 },
			{ supplierPartNumber: '486-3615-ND', buyerPartNumber: '', description: 'FUSE', qtyOrdered: 55, uom: 'pack', unitsPerPack: 10 }
		]);
	});
	it('leaves out a line the PO already carries, however the number is spaced or cased', () => {
		const left = unusedReadLines(read, [{ lineNo: 1, supplierPartNumber: ' 36-8671-nd ' }]);
		expect(left.map((l) => l.supplierPartNumber)).toEqual(['486-3615-ND']);
	});
	it('offers a part the paper lists twice only once, and survives no read at all', () => {
		expect(unusedReadLines([read[0], read[0]], [])).toHaveLength(1);
		expect(unusedReadLines(undefined, [])).toEqual([]);
	});
});
