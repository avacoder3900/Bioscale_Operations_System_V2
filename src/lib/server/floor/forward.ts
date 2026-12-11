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
 */
import { isOk, isPermanent, type CloudClient } from './cloud';
import { SCHEMA_VERSION, type Sender } from './outbox';

export function cloudSender(cloud: CloudClient): Sender {
	return async (e) => {
		if (e.schemaVersion !== SCHEMA_VERSION) return { ok: false, permanent: true, error: `Unknown Schema Version ${e.schemaVersion}` };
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
		return { ok: false, permanent: isPermanent(ans.status), error: `${ans.status ?? 'No Answer'}: ${ans.error ?? ''}` };
	};
}
