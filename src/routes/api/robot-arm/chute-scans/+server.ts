/**
 * Chute barcode scans (2026-11-16).
 *
 *   POST /api/robot-arm/chute-scans   the arm Pi ($lib/server/arm-pi-auth), or the agent key
 *        { host?, scans: [{ at, ok, code, label, error, elapsed_ms, solenoid, pin, run_id, title, id }] }  (≤ 50)
 *        → { written, duplicates, failed }
 *   GET  /api/robot-arm/chute-scans   session → { warning: ChuteScanWarning | null }
 *
 * Posted by services/robot-arm/src/server/barcode.py after a trapdoor fire step
 * with "Scan Barcode After". A failed scan raises the warning on the arm pages
 * (RobotArmConnectionPanel); it never stops a run. Close: POST ./close.
 * GET reads the warning of the Robot Arm Set picked on the arm pages (2026-12-10).
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAgentApiKey } from '$lib/server/api-auth';
import { authenticateArmPi } from '$lib/server/arm-pi-auth';
import { requirePermission } from '$lib/server/permissions';
import { parseChuteScansBody } from '$lib/robot-arm/chute-scan';
import { chuteScanWarning, recordChuteScans } from '$lib/server/robot-arm-chute-scan';
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';

export const POST: RequestHandler = async ({ request }) => {
	const caller = await authenticateArmPi(request);
	if (!caller.ok && !isAgentApiKey(request)) return json({ error: caller.error }, { status: caller.status });
	const { host, scans } = parseChuteScansBody(await request.json().catch(() => null));
	if (!scans.length) return json({ error: 'scans must be a non-empty list' }, { status: 400 });
	return json(await recordChuteScans(host, scans, { setId: caller.ok ? (caller.set?._id ?? null) : null }));
};

export const GET: RequestHandler = async ({ locals, cookies }) => {
	requirePermission(locals.user, 'manufacturing:read');
	try {
		return json({ warning: await chuteScanWarning(new Date(), await selectedRobotArmSet(cookies)) });
	} catch (err) {
		return json({ warning: null, error: err instanceof Error ? err.message : String(err) });
	}
};
