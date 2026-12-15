/**
 * POST /api/cv/stations/[id]/tailscale — Tailscale state from the Pi's
 * cv-tailscale-watchdog (services/bims-capture-agent/tailscale-watchdog).
 *
 * Body: { state: "Running" | "NeedsLogin" | ..., online: boolean, keyExpiry: ISO string | null }
 *
 * The Pi calls this over plain internet, so it still reports while logged out
 * of Tailscale. Authenticated with STATION_AGENT_KEY like the heartbeat.
 * Reports arrive every few minutes, so like the heartbeat this writes no audit
 * entry per call: only when the state or online flag changes.
 */
import { error } from '@sveltejs/kit';
import { connectDB } from '$lib/server/db/connection.js';
import { CaptureStation } from '$lib/server/db/models/capture-station.js';
import { AuditLog } from '$lib/server/db/models/audit-log.js';
import { generateId } from '$lib/server/db/utils.js';
import { requireStationAgentKey } from '$lib/server/auth/station-agent-key';
import type { RequestHandler } from './$types';

const WATCHDOG = '<cv-tailscale-watchdog>';

export const POST: RequestHandler = async ({ params, request }) => {
	requireStationAgentKey(request);

	const stationId = params.id;
	if (!stationId) throw error(400, 'station id required');

	let body: { state?: unknown; online?: unknown; keyExpiry?: unknown };
	try {
		body = await request.json();
	} catch {
		throw error(400, 'Invalid JSON body');
	}

	const state = typeof body.state === 'string' ? body.state : '';
	if (!/^[A-Za-z]{1,40}$/.test(state)) throw error(400, 'state required');
	const online = body.online === true;
	let keyExpiry: Date | null = null;
	if (typeof body.keyExpiry === 'string' && body.keyExpiry) {
		keyExpiry = new Date(body.keyExpiry);
		if (Number.isNaN(keyExpiry.getTime())) throw error(400, 'keyExpiry must be an ISO date');
	}

	await connectDB();

	const now = new Date();
	const previous = (await CaptureStation.findOneAndUpdate(
		{ _id: stationId },
		{ $set: { tailscale: { state, online, keyExpiry, reportedAt: now } } },
		{ projection: { tailscale: 1 } }
	).lean()) as { tailscale?: { state?: string; online?: boolean } } | null;

	if (!previous) throw error(404, 'station not found');

	const before = previous.tailscale ?? {};
	if (before.state !== state || before.online !== online) {
		await AuditLog.create({
			_id: generateId(),
			tableName: 'capture_stations',
			recordId: stationId,
			action: 'UPDATE',
			oldData: { tailscaleState: before.state ?? null, tailscaleOnline: before.online ?? null },
			newData: { tailscaleState: state, tailscaleOnline: online },
			changedFields: ['tailscale'],
			changedAt: now,
			changedBy: WATCHDOG,
			reason: 'tailscale-watchdog'
		});
	}

	return new Response(null, { status: 204 });
};
