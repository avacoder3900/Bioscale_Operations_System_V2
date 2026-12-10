import { error, fail } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { connectDB, PartDefinition } from '$lib/server/db';
import { rogCtx, requestCorrection, decideCorrection, RogError } from '$lib/server/services/rog';
import { resolveSigner } from '$lib/server/services/rog-signer';
import { lineVariance } from '$lib/rog/rules';
import type { Actions, PageServerLoad } from './$types';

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
	// Locked once its session is closed; from then on changes go through corrections.
	const cleared = sessions.some((s) => s.status === 'closed') && !sessions.some((s) => s.status === 'open');
	const parts = cleared
		? await PartDefinition.find({ isActive: { $ne: false } }).select('partNumber name').sort({ partNumber: 1 }).lean() as any[]
		: [];

	return {
		test: ctx.test,
		base: ctx.base,
		cleared,
		username: locals.user?.username ?? '',
		isAdmin: isAdmin(locals.user),
		parts: parts.map((p) => ({ partNumber: p.partNumber ?? '', name: p.name ?? '' })),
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
					unitsPerPack: line.unitsPerPack ?? 1,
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
			corrections: (po.corrections ?? []).map((c: any) => ({
				id: String(c._id), target: c.target, lineNo: c.lineNo ?? null, reason: c.reason ?? '', status: c.status,
				changes: Object.keys(c.changes ?? {}).map((f) => ({ field: f, from: c.before?.[f] ?? '', to: c.changes[f] })),
				requestedBy: c.requestedBy?.username ?? '', requestedAt: c.requestedAt ?? null,
				decidedBy: c.decidedBy?.username ?? '', decidedAt: c.decidedAt ?? null, decidedVia: c.decidedVia ?? '',
				decisionReason: c.decisionReason ?? ''
			})).reverse(),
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

const text = (form: FormData, key: string) => form.get(key)?.toString().trim() ?? '';
const fails = (err: unknown) => {
	if (err instanceof RogError) return fail(400, { error: err.message });
	throw err;
};

export const actions: Actions = {
	/** Ask for a change to a PO whose session is closed. Anyone receiving may ask. */
	requestCorrection: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const form = await request.formData();
		const lineNo = text(form, 'lineNo') ? Number(text(form, 'lineNo')) : undefined;
		const fields: Record<string, string | undefined> = {};
		for (const f of ['poNumber', 'supplierName', 'supplierPartNumber', 'description', 'uom', 'qtyOrdered', 'unitsPerPack', 'qtyReceived', 'partNumber']) {
			if (form.has(f)) fields[f] = text(form, f);
		}
		try {
			await requestCorrection(rogCtx(params.mode === 'test'), params.poId, { lineNo, fields, reason: text(form, 'reason') }, locals.user as any);
		} catch (err) {
			return fails(err);
		}
		return { message: 'Correction Sent For Admin Approval' };
	},

	/** The second sign-off: an admin approves or rejects, from their login or by badge. */
	decideCorrection: async ({ request, locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		const form = await request.formData();
		const decision = text(form, 'decision') === 'reject' ? 'reject' : 'approve';
		try {
			const signer = await resolveSigner(ctx, locals.user, text(form, 'badge'));
			await decideCorrection(ctx, params.poId, text(form, 'correctionId'), decision, text(form, 'reason'), signer, locals.user as any);
			const by = signer.via === 'badge' ? ` By ${signer.username}` : '';
			return { message: decision === 'approve' ? `Correction Approved${by} And Applied` : `Correction Rejected${by}` };
		} catch (err) {
			return fails(err);
		}
	}
};
