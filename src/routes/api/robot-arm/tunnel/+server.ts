// Robot-arm tunnel registration.
//
// The Pi runs a Cloudflare quick tunnel (services/robot-arm/scripts/arm-tunnel)
// as a second route alongside the Tailscale Funnel. Quick-tunnel URLs are
// random and change on every restart, so the Pi POSTs its current URL here on
// change and every few minutes as a heartbeat. robot-arm-client.ts reads it.
//
// Which Pi is calling ($lib/server/arm-pi-auth, Step 5): a Pi signs with its own
// key and its URL goes to its Set's endpoint row (setKeys: Set 1 keeps 'tunnel',
// Set N uses 'tunnel:<setId>'). The shared ROBOT_ARM_API_KEY still works, and can
// only ever be Set 1. The URL must be a *.trycloudflare.com origin: BIMS sends
// its key to whatever URL is stored here, so nothing else may ever be accepted.

import { json } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection';
import { AuditLog, generateId } from '$lib/server/db';
import { RobotArmEndpoint } from '$lib/server/db/models';
import { invalidateTunnelCache } from '$lib/server/robot-arm-client';
import type { RequestHandler } from './$types';
import { logChangesFromAudit } from '$lib/server/robot-arm-change-log';
import { authenticateArmPi } from '$lib/server/arm-pi-auth';
import { setKeys } from '$lib/server/robot-arm-set';

const TUNNEL_URL_RE = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/;

export const POST: RequestHandler = async ({ request }) => {
	const caller = await authenticateArmPi(request);
	if (!caller.ok) return json({ error: caller.error }, { status: caller.status });
	// No Set row (before the seed) gives today's ids: 'tunnel' and 'robot-arm-pi'.
	const { endpointId, deviceEventId } = setKeys(caller.set);

	const body = (await request.json().catch(() => null)) as { url?: unknown } | null;
	const url = typeof body?.url === 'string' ? body.url.trim().replace(/\/$/, '') : '';
	if (!TUNNEL_URL_RE.test(url) || url.startsWith('https://api.')) {
		return json({ error: 'url must be an https://<name>.trycloudflare.com origin' }, { status: 400 });
	}

	await connectDB();
	const now = new Date();
	const previous = (await RobotArmEndpoint.findById(endpointId).lean()) as { url?: string } | null;
	const changed = previous?.url !== url;

	await RobotArmEndpoint.updateOne(
		{ _id: endpointId },
		{
			$set: {
				url,
				registeredAt: now,
				...(changed ? { previousUrl: previous?.url ?? null } : {})
			}
		},
		{ upsert: true }
	);

	// Heartbeats with an unchanged URL only bump registeredAt; audit the changes.
	if (changed) {
		const audit = {
			_id: generateId(),
			tableName: 'robot_arm_endpoints',
			recordId: endpointId,
			action: 'UPDATE',
			oldData: { url: previous?.url ?? null },
			newData: { url }
		};
		await AuditLog.create({ ...audit, changedBy: deviceEventId });
		// A new tunnel address is a network change on the arm Pi (Change Log, 2026-11-06).
		await logChangesFromAudit(null, audit, { setId: caller.set?._id ?? null });
	}
	invalidateTunnelCache();

	return json({ ok: true, changed });
};
