import { describe, it, expect } from 'vitest';
import {
	nextSessionNumber, normalizeCode, supplierKey, supplierPartKey, lineVariance,
	lotQuantity, lotIssueBlocker, poReceiptStatus, closeBlockers, unclearFlag, lineFlags
} from './rules';
import { isCriticalCategory, signoffState } from './rules';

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

describe('inventory write review', () => {
	const pos = [{ _id: 'po1', poNumber: 'PO-7' }];
	const lot = (over: Record<string, unknown>) => ({
		_id: 'a', lotId: 'BAG-A', lotNumber: 'LOT-1', status: 'in_progress', quantity: 100, uom: 'ea',
		part: { _id: 'p1', partNumber: 'PT-1', name: 'Screw' }, purchaseOrderId: 'po1', poLineNo: 1, ...over
	});

	it('adds each lot to the stock count, running across lots of one part', async () => {
		const { inventoryWriteRows } = await import('./rules');
		const { rows } = inventoryWriteRows(pos, [lot({}), lot({ _id: 'b', lotId: 'BAG-B', lotNumber: 'LOT-2', quantity: 50 })], new Map([['p1', 10]]));
		expect(rows.map((r) => [r.stockBefore, r.stockAfter])).toEqual([[10, 110], [110, 160]]);
		expect(rows[0].poNumber).toBe('PO-7');
	});

	it('lists a rejected lot but adds nothing for it', async () => {
		const { inventoryWriteRows } = await import('./rules');
		const { rows } = inventoryWriteRows(pos, [lot({ status: 'rejected' })], new Map([['p1', 10]]));
		expect(rows[0].adds).toBe(false);
		expect(rows[0].stockAfter).toBe(10);
	});

	it('leaves out lots already written', async () => {
		const { inventoryWriteRows } = await import('./rules');
		expect(inventoryWriteRows(pos, [lot({ status: 'accepted' })], new Map()).rows).toEqual([]);
	});

	it('changes its signature when a quantity or a lot changes', async () => {
		const { inventoryWriteRows } = await import('./rules');
		const stock = new Map([['p1', 10]]);
		const base = inventoryWriteRows(pos, [lot({})], stock).signature;
		expect(inventoryWriteRows(pos, [lot({})], new Map([['p1', 99]])).signature).toBe(base);
		expect(inventoryWriteRows(pos, [lot({ quantity: 101 })], stock).signature).not.toBe(base);
		expect(inventoryWriteRows(pos, [lot({}), lot({ _id: 'b', lotNumber: 'LOT-2' })], stock).signature).not.toBe(base);
	});
});
