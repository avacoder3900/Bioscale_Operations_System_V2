import { error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB } from '$lib/server/db';
import { rogCtx } from '$lib/server/services/rog';
import { lineVariance } from '$lib/rog/rules';
import type { PageServerLoad } from './$types';

/** The PO record a PO barcode opens: paperwork, lines, and every lot received on it. */
export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'inventory:read');
	const ctx = rogCtx(params.mode === 'test');
	await connectDB();

	const po = await ctx.Po.findById(params.poId).lean() as any;
	if (!po) throw error(404, 'Purchase order not found');

	const [lots, sessions] = await Promise.all([
		ctx.Lot.find({ purchaseOrderId: String(po._id) })
			.select('lotId lotNumber quantity status poLineNo createdAt').lean() as Promise<any[]>,
		ctx.Session.find({ _id: { $in: po.rogSessionIds ?? [] } }).select('sessionNumber status openedAt').sort({ openedAt: 1 }).lean() as Promise<any[]>
	]);
	const lotById = new Map(lots.map((l) => [String(l._id), l]));

	return {
		test: ctx.test,
		base: ctx.base,
		po: JSON.parse(JSON.stringify({
			id: String(po._id),
			poNumber: po.poNumber,
			supplierName: po.supplierName ?? '',
			poBarcode: po.poBarcode ?? '',
			status: po.status,
			documents: (po.documents ?? []).map((d: any) => ({
				id: String(d._id), kind: d.kind, lineNo: d.lineNo ?? null, fileUrl: d.fileUrl, fileName: d.fileName,
				uploadedAt: d.uploadedAt ?? null, uploadedBy: d.uploadedBy?.username ?? ''
			})),
			lines: (po.lines ?? []).map((line: any) => {
				const lot = line.lotId ? lotById.get(String(line.lotId)) : null;
				return {
					lineNo: line.lineNo,
					supplierPartNumber: line.supplierPartNumber ?? '',
					description: line.description ?? '',
					partId: line.partId ?? '',
					partNumber: line.partNumber ?? '',
					partName: line.partName ?? '',
					qtyOrdered: line.qtyOrdered ?? 0,
					qtyReceived: line.qtyReceived ?? null,
					variance: lineVariance(line),
					uom: line.uom ?? 'ea',
					status: line.status ?? 'expected',
					signoffs: [['Operator', line.signoff?.operator], ['Manager', line.signoff?.manager]]
						.filter(([, s]: any) => s?.decision)
						.map(([role, s]: any) => ({ role, by: s.by?.username ?? '', at: s.at ?? null, decision: s.decision, reason: s.reason ?? '', via: s.via ?? '' })),
					lot: lot
						? {
							id: String(lot._id), lotNumber: lot.lotNumber ?? '', lotBarcode: lot.lotId ?? '', quantity: lot.quantity ?? 0,
							status: lot.status ?? ''
						}
						: null
				};
			}),
			reads: (po.documentReads ?? []).map((r: any) => ({
				readAt: r.readAt ?? null, readBy: r.readBy?.username ?? '', seconds: Math.round((r.durationMs ?? 0) / 100) / 10,
				pages: r.pages ?? 0, lines: r.lines ?? 0, flagged: r.flagged ?? 0, guessed: r.guessed ?? 0, rotated: r.rotated ?? 0, note: r.note ?? '',
				issues: (r.issues ?? []).map((i: any) => ({
					lineNo: i.lineNo ?? null, position: i.position ?? null, fields: i.fields ?? [], reason: i.reason ?? '', outcome: i.outcome ?? ''
				}))
			})),
			sessions: sessions.map((s) => ({ id: String(s._id), sessionNumber: s.sessionNumber, status: s.status }))
		}))
	};
};
