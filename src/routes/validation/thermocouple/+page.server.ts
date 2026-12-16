import { requirePermission } from '$lib/server/permissions';
import { connectDB, ValidationSession, GeneratedBarcode, User, Spu } from '$lib/server/db';
import type { PageServerLoad } from './$types';

/**
 * Thermocouple Validation — the chronological run log.
 *
 * This route used to be the uploader; that moved to /validation/thermocouple/run
 * and this page now answers "what thermo runs have we done", newest first.
 * There are no server-side filters: the run list is small enough to read whole,
 * and the page's arrow toggle reverses the order client-side.
 */
export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const sessions = (await ValidationSession.find({ type: 'thermo' })
		.sort({ createdAt: -1 })
		.lean()) as any[];

	// Resolve barcodes — the THERMO-0000xx run numbers — for sessions that carry
	// a generated-barcode reference rather than an inline barcode string.
	const barcodeIds = sessions.map((s) => s.generatedBarcodeId).filter(Boolean);
	const barcodes = barcodeIds.length
		? ((await GeneratedBarcode.find({ _id: { $in: barcodeIds } }).lean()) as any[])
		: [];
	const barcodeMap = new Map(barcodes.map((b) => [b._id, b.barcode]));

	// Resolve usernames
	const userIds = [...new Set(sessions.map((s) => s.userId).filter(Boolean))];
	const users = userIds.length
		? ((await User.find({ _id: { $in: userIds } }, { username: 1 }).lean()) as any[])
		: [];
	const userMap = new Map(users.map((u) => [u._id, u.username]));

	// `sessions` is already every thermo session, so the counts come straight from
	// it — the old second full-collection query was only needed because the list
	// itself used to be filtered.
	const total = sessions.length;

	// View Latest Test Result: the same SPU bubbles as Sonic and Screen (units BIMS can
	// reach, not retired), each pointing at that unit's newest thermocouple run by run
	// start time (upload time when the run has none). Matched by SPU id, else by UDI.
	const spus = (await Spu.find({ status: { $ne: 'retired' }, 'particleLink.particleDeviceId': { $exists: true, $nin: [null, ''] } })
		.select('_id udi status')
		.sort({ udi: 1 })
		.lean()) as any[];
	const runTime = (s: any) => new Date(s.startedAt ?? s.createdAt ?? 0).getTime();
	const latestBySpu = new Map<string, any>();
	for (const s of sessions) {
		for (const key of [s.spuId ? `id:${s.spuId}` : null, s.spuUdi ? `udi:${s.spuUdi}` : null]) {
			if (!key) continue;
			const cur = latestBySpu.get(key);
			if (!cur || runTime(s) > runTime(cur)) latestBySpu.set(key, s);
		}
	}
	const passed = sessions.filter((s) => s.status === 'completed').length;
	const failed = sessions.filter((s) => s.status === 'failed').length;

	return {
		sessions: sessions.map((s: any) => {
			// Extract temp stats from the thermocouple result
			const thermoResult = s.results?.find((r: any) => r.testType === 'thermocouple');
			const stats = thermoResult?.processedData?.stats;

			return {
				id: s._id,
				status: s.status,
				passed: thermoResult?.passed ?? null,
				startedAt: s.startedAt?.toISOString?.() ?? null,
				completedAt: s.completedAt?.toISOString?.() ?? null,
				createdAt: s.createdAt?.toISOString?.() ?? new Date().toISOString(),
				spuUdi: s.spuUdi ?? null,
				spuId: s.spuId ?? null,
				runNumber: s.barcode ?? barcodeMap.get(s.generatedBarcodeId) ?? null,
				username: userMap.get(s.userId) ?? null,
				minTemp: stats?.min ?? null,
				maxTemp: stats?.max ?? null,
				avgTemp: stats?.average ?? null
			};
		}),
		stats: { total, passed, failed },
		spus: JSON.parse(
			JSON.stringify(
				spus.map((u) => ({
					id: u._id,
					udi: u.udi,
					status: u.status,
					latestSessionId: (latestBySpu.get(`id:${u._id}`) ?? latestBySpu.get(`udi:${u.udi}`))?._id ?? null
				}))
			)
		) as Array<{ id: string; udi: string; status: string; latestSessionId: string | null }>
	};
};
