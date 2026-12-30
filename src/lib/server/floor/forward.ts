/**
 * How each outbox kind reaches the cloud (Phase 2): the cloud's existing step
 * runner routes, unchanged.
 *
 *   runner_events  POST /api/agent/step-runner/events     {deviceId, runId, events}
 *   cart_check     POST /api/agent/step-runner/check-cart {deviceId, runId, cart, barcode}
 *
 * A cart check the floor answered is sent so the cloud makes the same decision
 * record it makes today (a fill puts the cart on the wax run). The cloud's answer
 * is kept on the entry; one that differs from the floor's is counted and logged.
 *
 * Phase 3: a Phase 3 kind, or any entry of a run the floor holds (epoch > 0), goes
 * to POST /api/agent/floor/sync {floorId, entries:[entry]} instead. The cloud checks
 * the epoch and answers {results:[{seq, status:'applied'|'parked', reason, result, lease}]}.
 * A parked answer is a permanent refusal: the entry is parked here too, with the
 * lease as the cloud holds it (the runtime drops a lease it learns it lost).
 *
 * Floor Write API (2026-12-11): an 'api' entry {permission, bodyJson} is a queued
 * floorApi() call. It goes to POST /api/agent/floor/api/<permission>, signed now
 * with the device key, with the body exactly as queued (same requestId), through
 * the `api` sender (api-client.ts sendQueuedApi).
 */
import { isOk, isPermanent, type CloudAnswer, type CloudClient } from './cloud';
import { DEFAULT_FLOOR_ID } from './config';
import { SCHEMA_VERSION, viaFloorSync, type OutboxEntry, type SendResult, type Sender } from './outbox';

/** The entry as it travels (no local bookkeeping fields). */
export function wireEntry(e: OutboxEntry) {
	return { seq: e.seq, at: e.at, scope: e.scope, epoch: e.epoch, kind: e.kind, payload: e.payload, schemaVersion: e.schemaVersion };
}

/** A call the cloud did not take: permanent for a refusal sending again will not change. */
const notTaken = (ans: CloudAnswer): SendResult => ({ ok: false, permanent: isPermanent(ans.status), error: `${ans.status ?? 'No Answer'}: ${ans.error ?? ''}` });

async function floorSync(cloud: CloudClient, floorId: string, e: OutboxEntry): Promise<SendResult> {
	const ans = await cloud.floorPost('sync', { floorId, entries: [wireEntry(e)] });
	if (isOk(ans.status)) {
		const r = ((ans.body as { results?: unknown[] } | null)?.results ?? [])[0] as { status?: string; reason?: string; result?: Record<string, unknown>; lease?: unknown } | undefined;
		if (r?.status === 'applied') return { ok: true, result: r.result ?? undefined };
		if (r?.status === 'parked') return { ok: false, permanent: true, error: `Parked: ${String(r.reason ?? 'Refused')}`.slice(0, 300), detail: { lease: r.lease ?? null, reason: r.reason ?? null } };
		return { ok: false, permanent: false, error: 'Sync Answer Unreadable' };
	}
	return notTaken(ans);
}

export function cloudSender(cloud: CloudClient, floorId: string = DEFAULT_FLOOR_ID, api?: (payload: Record<string, unknown>) => Promise<SendResult>): Sender {
	return async (e) => {
		if (e.schemaVersion !== SCHEMA_VERSION) return { ok: false, permanent: true, error: `Unknown Schema Version ${e.schemaVersion}` };
		if (e.kind === 'api') return api ? api(e.payload ?? {}) : { ok: false, permanent: true, error: 'Api Sender Not Set' };
		if (viaFloorSync(e)) return floorSync(cloud, floorId, e);
		const p = e.payload ?? {};
		let ans;
		if (e.kind === 'runner_events') {
			ans = await cloud.post('events', { deviceId: p.deviceId, runId: p.runId, events: p.events });
			if (isOk(ans.status)) return { ok: true, result: { accepted: Number((ans.body as { accepted?: unknown })?.accepted) || 0 } };
		} else if (e.kind === 'cart_check') {
			ans = await cloud.post('check-cart', { deviceId: p.deviceId, runId: p.runId, cart: p.cart, barcode: p.barcode });
			if (isOk(ans.status)) {
				const b = (ans.body ?? {}) as { decision?: unknown; reason?: unknown };
				const agrees = b.decision === p.decision;
				if (!agrees) console.warn(`[floor outbox] cloud check-cart differs: run ${p.runId} cart ${p.cart} floor ${p.decision} cloud ${String(b.decision)} (${String(b.reason ?? '')})`);
				return { ok: true, result: { decision: b.decision ?? null, reason: b.reason ?? null, agrees } };
			}
		} else {
			return { ok: false, permanent: true, error: `Unknown Kind ${String(e.kind)}` };
		}
		return notTaken(ans);
	};
}
