import { json, error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { requireStationAgentKey } from '$lib/server/auth/station-agent-key';
import { connectDB, MetrologyTool } from '$lib/server/db';
import { laserMm, laserMmPerMa, LASER_FAULT_BELOW_MA, type LaserReading } from '$lib/metrology';
import type { RequestHandler } from './$types';

/**
 * Metrology tool laser (the Pi reads the sensor, BIMS pairs it with the stage position).
 *   POST { mA, sdMa?, n? }   x-station-agent-key   -> { ok, intervalMs, samples }
 *        The Pi posts one averaged burst and is told how soon to post the next: fast while a
 *        test page has the laser armed, slow otherwise.
 *   GET  [?arm=1]            session               -> { reading, serverNow }
 *        The page polls this; arm=1 keeps the Pi posting fast for the next 20 s.
 * The conversion to mm happens here, from the tool's laser span, so the Pi holds no calibration.
 */
const ARMED_MS = 20000;
const FAST_MS = 400;
const SLOW_MS = 5000;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export const POST: RequestHandler = async ({ params, request }) => {
	requireStationAgentKey(request);
	await connectDB();
	const body = await request.json().catch(() => null);
	const mA = num(body?.mA);
	if (mA === null || mA < 0 || mA > 30) return json({ error: 'mA must be a number from 0 to 30' }, { status: 400 });

	const tool = (await MetrologyTool.findById(params.toolId, { laser: 1, laserArmedUntil: 1 }).lean()) as any;
	if (!tool) throw error(404, 'Metrology tool not found');

	const sdMa = num(body?.sdMa) ?? 0;
	const perMa = laserMmPerMa(tool.laser);
	const fault = mA < LASER_FAULT_BELOW_MA;
	const reading: LaserReading = {
		mA,
		sdMa,
		n: Math.max(1, Math.round(num(body?.n) ?? 1)),
		mm: fault ? null : laserMm(tool.laser, mA),
		sdMm: perMa === null ? null : sdMa * perMa,
		fault,
		at: new Date().toISOString()
	};
	// overwritten every post: a live value, not a record. Runs copy the readings they use.
	await MetrologyTool.updateOne({ _id: params.toolId }, { $set: { laserLatest: reading } });

	const armed = tool.laserArmedUntil && new Date(tool.laserArmedUntil).getTime() > Date.now();
	return json({ ok: true, intervalMs: armed ? FAST_MS : SLOW_MS, samples: Number(tool.laser?.samples) || 20 });
};

export const GET: RequestHandler = async ({ params, locals, url }) => {
	requirePermission(locals.user, 'equipment:read');
	await connectDB();
	const tool = (await MetrologyTool.findById(params.toolId, { laserLatest: 1, laserArmedUntil: 1 }).lean()) as any;
	if (!tool) throw error(404, 'Metrology tool not found');
	if (url.searchParams.get('arm') === '1') {
		// only re-arm when the window is half used, so a polling page writes once per ~10 s
		const left = tool.laserArmedUntil ? new Date(tool.laserArmedUntil).getTime() - Date.now() : 0;
		if (left < ARMED_MS / 2) {
			await MetrologyTool.updateOne({ _id: params.toolId }, { $set: { laserArmedUntil: new Date(Date.now() + ARMED_MS) } });
		}
	}
	return json({ reading: tool.laserLatest ?? null, serverNow: new Date().toISOString() });
};
