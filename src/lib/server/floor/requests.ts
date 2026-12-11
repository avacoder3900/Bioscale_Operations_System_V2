/**
 * What the office sends down to the floor (LOCAL-FIRST-1-C Phase 3): the answer of
 * GET /api/agent/floor/requests, applied to the floor's own runs.
 *
 *   requests[]  Stop on a run the floor holds: applied as the floor's own Stop (by the
 *               office user who pressed it); its result goes up as a request_done entry
 *   reclaimed[] scopes an admin took back (Reclaim From Floor): the floor drops them
 *
 * A request is applied once (floor_requests_done keeps the ids).
 */
import { writable, type Doc } from './db';
import { addEntry } from './outbox';
import { controlOwned, getOwned, leaseLost, ours, type OwnedCtx } from './owned';
import { runIdOfScope } from './scope';
import { runnerSeenAt } from './start';

export const REQUESTS_DONE = 'floor_requests_done';

export async function applyRequests(ctx: OwnedCtx, body: { requests?: Doc[]; reclaimed?: string[] }): Promise<void> {
	for (const scope of body.reclaimed ?? []) {
		const runId = runIdOfScope(scope);
		const doc = runId ? await getOwned(ctx.db, runId) : null;
		if (doc && ours(doc)) await leaseLost(ctx, runId!, 'Reclaimed From Floor');
	}
	for (const r of body.requests ?? []) {
		await applyRequest(ctx, r).catch((err) => console.warn('[floor] request failed:', err instanceof Error ? err.message : err));
	}
}

export async function applyRequest(ctx: OwnedCtx, r: Doc): Promise<string | null> {
	const id = String(r?._id ?? '');
	if (!id) return null;
	const done = writable(ctx.db, REQUESTS_DONE);
	if (await done.findOne({ _id: id })) return null;
	const runId = String(r.runId ?? '');
	const doc = await getOwned(ctx.db, runId);
	const by = r.by && typeof r.by === 'object' ? { _id: String(r.by._id ?? 'office'), username: String(r.by.username ?? 'Office') } : { _id: 'office', username: 'Office' };
	let result = 'Sent';
	if (!ours(doc)) result = 'Run Not On The Floor';
	else if (r.action === 'stop') {
		try {
			await controlOwned(ctx, by, runId, 'stop', await runnerSeenAt(ctx.db, doc.deviceId), { requestId: id });
		} catch (err) {
			result = err instanceof Error ? err.message.slice(0, 200) : 'Refused';
		}
	} else result = 'Unknown Request';
	await ctx.db.withTransaction(async (session) => {
		await done.insertOne({ _id: id, runId, result, at: new Date() }, { session });
		await addEntry(ctx.db, session, { scope: `request:${id}`, kind: 'request_done', payload: { requestId: id, result } });
	});
	ctx.outbox?.added(`request:${id}`);
	return result;
}
