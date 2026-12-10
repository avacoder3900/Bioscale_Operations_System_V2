/**
 * The arm Pi's cable link to the OT-2 (2026-11-06).
 *
 *   GET /api/robot-arm/ot2-link            header x-api-key = agent key (or a logged-in user)
 *     → { link: ArmLinkView, calls: [...the Pi's last robot calls, ms each] }
 *   GET /api/robot-arm/ot2-link?fresh=1    probe the Pi again instead of the 20 s cache
 *   GET /api/robot-arm/ot2-link?live=1&robot=<name>
 *     → { usable, reason, active, latencyMs, latencyFrom, at }: the Run tab's chip, every 3 s (2026-12-07).
 *       No database read. latencyMs is one GET /health through the Pi on the active path (the
 *       Pi → robot time, x-ot2-ms), or the Pi's own last probe when that read fails.
 *
 * Same read the Run tab makes for its link chip, plus the Pi's own journal
 * (GET /ot2/calls) so a slow hop can be traced. Both read the Pi of the Robot
 * Arm Set picked on the Robot Arm pages (the default Set for an agent key).
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAgentApiKey } from '$lib/server/api-auth';
import { connectDB, ArmWaxFillSettings, OpentronsRobot } from '$lib/server/db';
import { armLinkFor, armLinkStatus, judgeLink } from '$lib/server/ot2-arm-link';
import { armClientFor } from '$lib/server/robot-arm-client';
import { selectedRobotArmSet, setKeys } from '$lib/server/robot-arm-set';

export const GET: RequestHandler = async ({ request, url, locals, cookies }) => {
	if (!isAgentApiKey(request) && !locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	const set = await selectedRobotArmSet(cookies);
	const arm = armClientFor(set ?? undefined);
	if (url.searchParams.get('live') === '1') {
		const { status, error } = await armLinkStatus({ fresh: true }, set ?? undefined);
		const v = judgeLink(status, error, url.searchParams.get('robot'));
		const active = status?.active ?? null;
		// One GET /health through the Pi on the path it uses now: x-ot2-ms is the Pi → robot round trip alone.
		let latencyMs: number | null = null;
		let latencyFrom = 'last health probe';
		if (active) {
			try {
				const r = await arm.fetchRaw('/ot2/api/health?timeout_s=2', { timeoutMs: 4000 });
				const ms = Number(r.headers.get('x-ot2-ms'));
				if (r.ok && r.headers.get('x-ot2-link') === active && Number.isFinite(ms)) {
					latencyMs = ms;
					latencyFrom = 'health check just now';
				}
			} catch {
				/* fall back to the Pi's own probe */
			}
			if (latencyMs == null) latencyMs = status?.[active]?.rtt_ms ?? null;
		}
		return json({ usable: v.usable, reason: v.reason, active, latencyMs, latencyFrom, at: new Date().toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
	}
	await connectDB();
	const settings = (await ArmWaxFillSettings.findById(setKeys(set).settingsId).select('robotId').lean()) as { robotId?: string } | null;
	const robotId = settings?.robotId || set?.opentron?.robotId || null;
	const robot = robotId ? await OpentronsRobot.findById(robotId).select('_id name').lean() : null;
	const link = await armLinkFor(robot as any, { fresh: url.searchParams.get('fresh') === '1' });
	const read = async (path: string) => {
		try {
			const r = await arm.fetchRaw(path, { timeoutMs: 4000 });
			return r.ok ? JSON.parse(r.text) : { error: `robot-arm ${r.status}` };
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	};
	const calls = link.status ? await read('/ot2/calls?limit=100') : null;
	return json({ link, calls: calls?.calls ?? null, error: calls?.error ?? null }, { headers: { 'Cache-Control': 'no-store' } });
};
