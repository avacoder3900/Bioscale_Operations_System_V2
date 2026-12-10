import { fail, redirect } from '@sveltejs/kit';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import { signoffState } from '$lib/rog/rules';
import { connectDB } from '$lib/server/db';
import { openSession, wipeTestData, rogCtx, RogError } from '$lib/server/services/rog';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requirePermission(locals.user, 'inventory:read');
	const ctx = rogCtx(params.mode === 'test');
	await connectDB();

	const sessions = await ctx.Session.find({ status: { $ne: 'voided' } })
		.select('sessionNumber status openedAt openedBy closedAt closedBy')
		.sort({ openedAt: -1 }).limit(40).lean() as any[];
	const ids = sessions.map((s) => String(s._id));

	const [pos, lotCounts] = await Promise.all([
		ctx.Po.find({ rogSessionIds: { $in: ids } }).select('rogSessionIds poNumber supplierName lines.lineNo lines.partNumber lines.partName lines.qtyReceived lines.uom lines.lotId lines.status lines.signoff').lean() as Promise<any[]>,
		ctx.Lot.aggregate([
			{ $match: { rogSessionId: { $in: ids } } },
			{ $group: { _id: '$rogSessionId', n: { $sum: 1 } } }
		]) as Promise<any[]>
	]);
	const lotsBySession = new Map(lotCounts.map((r) => [String(r._id), Number(r.n)]));

	const rows = sessions.map((s) => {
		const mine = pos.filter((p) => (p.rogSessionIds ?? []).includes(String(s._id)));
		return {
			id: String(s._id),
			sessionNumber: s.sessionNumber,
			status: s.status,
			openedAt: s.openedAt ?? null,
			openedBy: s.openedBy?.username ?? '',
			closedAt: s.closedAt ?? null,
			poCount: mine.length,
			suppliers: [...new Set(mine.map((p) => p.supplierName).filter(Boolean))],
			lotCount: lotsBySession.get(String(s._id)) ?? 0
		};
	});

	// Critical lines the operator has signed and a manager has not, in open sessions.
	const openById = new Map(sessions.filter((s) => s.status === 'open').map((s) => [String(s._id), s]));
	const awaiting = pos.flatMap((po) => {
		const session = (po.rogSessionIds ?? []).map((id: string) => openById.get(String(id))).find(Boolean);
		if (!session) return [];
		return (po.lines ?? [])
			.filter((l: any) => !l.lotId && signoffState(l) === 'awaiting_manager')
			.map((l: any) => ({
				href: `${ctx.base}/session/${session._id}#line-${po._id}-${l.lineNo}`,
				sessionNumber: session.sessionNumber, poNumber: po.poNumber, supplierName: po.supplierName ?? '',
				lineNo: l.lineNo, partNumber: l.partNumber ?? '', partName: l.partName ?? '',
				qtyReceived: l.qtyReceived ?? 0, uom: l.uom ?? 'ea',
				operator: l.signoff?.operator?.by?.username ?? '', signedAt: l.signoff?.operator?.at ?? null
			}));
	}).sort((a, b) => new Date(a.signedAt ?? 0).getTime() - new Date(b.signedAt ?? 0).getTime());

	const waitingPos = await ctx.Po.find({ 'corrections.status': 'pending' }).select('poNumber supplierName corrections').lean() as any[];
	const corrections = waitingPos.flatMap((po) => (po.corrections ?? [])
		.filter((c: any) => c.status === 'pending')
		.map((c: any) => ({
			id: String(c._id), href: `${ctx.base}/po/${po._id}`, poNumber: po.poNumber, supplierName: po.supplierName ?? '',
			what: c.target === 'po' ? 'PO' : `Line ${c.lineNo}`, fields: Object.keys(c.changes ?? {}).length,
			requestedBy: c.requestedBy?.username ?? '', requestedAt: c.requestedAt ?? null, reason: c.reason ?? ''
		})));

	return {
		test: ctx.test,
		base: ctx.base,
		isAdmin: isAdmin(locals.user),
		corrections: JSON.parse(JSON.stringify(corrections)),
		awaiting: JSON.parse(JSON.stringify(awaiting)),
		open: JSON.parse(JSON.stringify(rows.filter((r) => r.status === 'open'))),
		closed: JSON.parse(JSON.stringify(rows.filter((r) => r.status === 'closed')))
	};
};

export const actions: Actions = {
	start: async ({ locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		const ctx = rogCtx(params.mode === 'test');
		let id: string;
		try {
			({ _id: id } = await openSession(ctx, locals.user as any));
		} catch (err) {
			if (err instanceof RogError) return fail(400, { error: err.message });
			throw err;
		}
		throw redirect(303, `${ctx.base}/session/${id}`);
	},

	wipe: async ({ locals, params }) => {
		requirePermission(locals.user, 'inventory:write');
		try {
			const n = await wipeTestData(rogCtx(params.mode === 'test'));
			return { message: `Deleted ${n.sessions} Test Sessions, ${n.pos} POs, ${n.lots} Lots` };
		} catch (err) {
			if (err instanceof RogError) return fail(400, { error: err.message });
			throw err;
		}
	}
};
