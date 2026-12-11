// Robot-arm webhook receiver.
//
// Robot-arm (Pi) POSTs every run event here as it fires, with body
// `{ run_id, event }` and header `x-agent-api-key` matching AGENT_API_KEY, plus
// the Pi's own signature once its identity is installed (bims_client.py,
// $lib/server/arm-pi-auth). A Set in mode "signed" takes only the signature.
// We upsert a RobotArmRun by its runId and append the event. Terminal
// events flip status and stamp finalizedAt (sacred middleware then blocks
// further mutations).
//
// Robot-arm uses status vocabulary {running, success, failed}. We map
// success -> completed for cleaner BIMS semantics. Everything else is
// passed through as-is.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { connectDB } from '$lib/server/db/connection';
import { RobotArmRun } from '$lib/server/db/models';
import { authenticateArmPi } from '$lib/server/arm-pi-auth';
import { holdAfterReplayStop } from '$lib/server/robot-arm-animation';
import { logPlayArrival } from '$lib/server/robot-arm-arrival';

/**
 * Keep `p` running after the response. On Vercel this is the runtime's
 * waitUntil (what @vercel/functions reads, without the dependency), bounded
 * by the adapter's maxDuration; elsewhere the promise simply runs on.
 */
function runAfterResponse(p: Promise<unknown>) {
	const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[
		Symbol.for('@vercel/request-context')
	]?.get?.();
	ctx?.waitUntil?.(p);
}

interface IncomingEvent {
	type: string;
	at?: string;
	[k: string]: unknown;
}

interface IncomingPayload {
	run_id?: string;
	event?: IncomingEvent;
}

const TERMINAL_TYPES = new Set([
	'task.complete',
	'task.failed',
	'task.cancelled',
	'teleop.stop',
	'record.stop',
	'replay.stop',
	'calibrate.complete',
	'calibrate.failed'
]);

function mapStatus(rawStatus: string | undefined, eventType: string): string | null {
	if (rawStatus === 'success') return 'completed';
	if (rawStatus === 'failed') return 'failed';
	if (rawStatus === 'cancelled') return 'cancelled';
	if (rawStatus === 'running') return 'running';
	if (rawStatus === 'pending') return 'pending';
	// No explicit status — infer from event type.
	if (TERMINAL_TYPES.has(eventType)) return 'completed';
	return null;
}

function inferType(eventType: string): string | undefined {
	if (eventType.startsWith('teleop.')) return 'teleop';
	if (eventType.startsWith('record.')) return 'record';
	if (eventType.startsWith('replay.')) return 'replay';
	if (eventType.startsWith('calibrate.')) return 'calibrate';
	if (eventType.startsWith('task.')) return 'task';
	return undefined;
}

export const POST: RequestHandler = async ({ request }) => {
	// The Pi's signature, or the agent key as before (never the shared arm key, which this route never took).
	const caller = await authenticateArmPi(request, { sharedKey: false, agentKey: true });
	if (!caller.ok) return json({ error: caller.error }, { status: caller.status });

	const payload = (await request.json().catch(() => null)) as IncomingPayload | null;
	if (!payload?.run_id || !payload?.event?.type) {
		return json({ error: 'run_id and event.type required' }, { status: 400 });
	}

	const { run_id: runId, event } = payload;
	const eventAt = event.at ? new Date(String(event.at)) : new Date();
	const eventType = event.type;

	await connectDB();

	let run = await RobotArmRun.findOne({ runId });

	if (!run) {
		const inferredType = inferType(eventType);
		if (!inferredType) {
			return json(
				{
					error: `cannot infer run type from event "${eventType}" — first event must be a known type prefix (teleop|record|replay|calibrate|task)`
				},
				{ status: 400 }
			);
		}
		// Stamp provenance from the first event's extras. The Pi emits these
		// on the {kind}.start event; legacy events without them simply leave
		// the fields unset.
		run = await RobotArmRun.create({
			runId,
			type: inferredType,
			status: 'running',
			startedAt: eventAt,
			triggeredBy: (event.triggered_by as { _id: string; username: string }) ?? undefined,
			lotId: (event.lot_id as string | undefined) ?? undefined,
			manufacturingStep: (event.manufacturing_step as string | undefined) ?? undefined,
			recordedDuringRunId: (event.recorded_during_run_id as string | undefined) ?? undefined,
			parameters: event.parameters ?? undefined,
			events: [{ at: eventAt, type: eventType, payload: event }]
		});
		return json({ ok: true, runId: run.runId, created: true });
	}

	if (run.finalizedAt) {
		// Sacred middleware would throw — return a clear 409 instead.
		return json({ error: 'run is finalized; cannot append events' }, { status: 409 });
	}

	const newStatus = mapStatus(event.status as string | undefined, eventType);
	const isTerminal = TERMINAL_TYPES.has(eventType);

	const update: Record<string, unknown> = {
		$push: { events: { at: eventAt, type: eventType, payload: event } }
	};
	const set: Record<string, unknown> = {};
	if (newStatus) set.status = newStatus;
	if (isTerminal) {
		set.endedAt = eventAt;
		set.finalizedAt = eventAt;
		if (event.result) set.result = event.result;
	}
	if (Object.keys(set).length > 0) update.$set = set;

	await RobotArmRun.findOneAndUpdate({ runId }, update);

	// Torque backstop for Animate plays. After the response: the Pi may be
	// waiting on this request inside the session, which still owns the bus.
	if (eventType === 'replay.stop') {
		runAfterResponse(
			holdAfterReplayStop(runId, event)
				.catch((err) => console.error(`[robot-arm webhook] torque backstop for ${runId}:`, err))
				// Then where the play left the arm (Movement Log Arrival row, 2026-11-10); afterPlay may have written it already.
				.then(() => logPlayArrival(runId, 'replay_stop'))
		);
	}

	return json({ ok: true, runId, finalized: isTerminal });
};
