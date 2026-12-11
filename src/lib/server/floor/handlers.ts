/**
 * The step runner routes on the floor (LOCAL-FIRST-1-C, "Phase 2 In Detail").
 *
 * Each returns the Response the route sends, or null: the route then does what
 * it does today (straight to Atlas). Null whenever the floor cannot answer the
 * same way the cloud would: the local database or the mirror is not ready, the
 * run is not in the mirror, or the request is one the cloud refuses (the cloud
 * words its own refusals).
 *
 *   assignment  waits on the mirror; only when a queued run is there is the cloud asked (it hands the run out)
 *   control     waits on the mirror; a run that left the mirror has ended (204)
 *   check-cart  answers from the mirror by the cloud's rules; the decision goes to the cloud through the outbox
 *   heartbeat   stored locally, a summary forwarded (heartbeat.ts); control from the mirror
 *   events      stored in the outbox and answered at once; forwarded in seq order
 *
 * Phase 3 (FLOOR_OWNS_RUNS=1, rt.owned set): a run the floor holds (owned.ts) is
 * answered from the floor's own copy first, with or without the mirror and the
 * internet: the hand-out, control, Check Cart, heartbeat and events. Everything
 * else goes the Phase 2 way below, unchanged.
 */
import { json } from '@sveltejs/kit';
import { isRunnerDeviceId } from '$lib/server/step-program/devices';
import { clampWait, isActive, isTerminal } from '$lib/server/step-program/common';
import { cleanEvents } from '$lib/server/step-program/events';
import { newestControlAfter, recordsCartsOf } from '$lib/server/step-program/runner';
import { StepProgramError } from '$lib/server/step-program/service';
import { BACKED_STAGE } from '$lib/server/services/bucket-service';
import { noContent } from '$lib/server/step-program/http';
import { readOnly, writable, type Doc, type FloorDb } from './db';
import { addEntry, enqueueEvents, runScope, type Outbox } from './outbox';
import { HEARTBEATS, type HeartbeatRelay } from './heartbeat';
import type { CloudClient } from './cloud';
import type { EventEmitter } from 'node:events';
import { prefetchMaxAgeOf, CART_SNAPSHOT_CAP, CART_SNAPSHOT_SCHEMA } from '$lib/step-program/cart-check';
import { getOwned, handOut, holds, ours, ownedHeartbeat, ownedQueued, reapOwned, recordOwnedEvents, type OwnedCtx } from './owned';

export const CART_CHECKS = 'floor_cart_checks';
/** A waiting long-poll re-reads the (local) mirror at least this often. */
const TICK_MS = 1_000;

/** What the handlers need of the running floor (runtime.ts). */
export interface FloorRuntime {
	/** The local database while connected, else null. */
	local(): FloorDb | null;
	mirror: { ready(): boolean; events: EventEmitter; usable?(): boolean } | null;
	outbox: Outbox | null;
	heartbeats: HeartbeatRelay;
	cloud: CloudClient;
	/** Phase 3: the floor's own runs (null or absent: Phase 2 only). */
	ownedCtx?(): OwnedCtx | null;
}

/** The owned-run context while Phase 3 is on and the local database is up. */
const ownedOf = (rt: FloorRuntime): OwnedCtx | null => (rt.ownedCtx ? rt.ownedCtx() : null);

const runsOf = (db: FloorDb) => readOnly(db, 'step_program_runs');

/** The local database when the mirror is ready to answer from, else null. */
function mirrorDb(rt: FloorRuntime): FloorDb | null {
	const db = rt.local();
	return db && rt.mirror?.ready() ? db : null;
}

/**
 * Re-reads `check` on every mirror change of step_program_runs, at least every
 * TICK_MS, until it answers, the deadline passes, the request is aborted, or the
 * mirror stops being ready (then undefined: the caller answers "nothing yet" and
 * the runner's next poll falls back).
 */
async function waitOnMirror<T>(rt: FloorRuntime, deadline: number, signal: AbortSignal | undefined, check: () => Promise<{ value: T } | null>): Promise<{ value: T } | undefined> {
	const bus = rt.mirror!.events;
	for (;;) {
		if (!rt.mirror?.ready()) return undefined;
		const r = await check();
		if (r) return r;
		const left = deadline - Date.now();
		if (left <= 0 || signal?.aborted) return undefined;
		await new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(t);
				bus.off('change', onChange);
				signal?.removeEventListener('abort', done);
				resolve();
			};
			const onChange = (name: string) => {
				if (name === 'step_program_runs') done();
			};
			const t = setTimeout(done, Math.min(TICK_MS, left));
			bus.on('change', onChange);
			signal?.addEventListener('abort', done, { once: true });
		});
	}
}

/** Waits for a change on any of the buses (or TICK_MS, the deadline, an abort). */
function waitAny(buses: EventEmitter[], deadline: number, signal: AbortSignal | undefined): Promise<void> {
	const left = deadline - Date.now();
	if (left <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(t);
			for (const b of buses) b.off('change', done);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const t = setTimeout(done, Math.min(TICK_MS, left));
		for (const b of buses) b.on('change', done);
		signal?.addEventListener('abort', done, { once: true });
	});
}

/**
 * The cart snapshot for a Pre-fetched run the floor hands out (the cloud's
 * buildCartSnapshot, from the mirror): every backed cart not on an open pass past
 * backing. Left out when the mirror was never filled in this process (the runner
 * then asks live). The cloud re-checks every decision the Pi makes from it.
 */
export async function floorCartSnapshot(rt: FloorRuntime, db: FloorDb, run: Doc, now = new Date()): Promise<Doc | undefined> {
	const text = String(run.programJson ?? '');
	if (!text.includes('"prefetch"')) return undefined;
	let maxAgeS: number | null = null;
	try {
		maxAgeS = prefetchMaxAgeOf(JSON.parse(text));
	} catch {
		return undefined;
	}
	if (maxAgeS == null) return undefined;
	const recordsCarts = run.fluid === 'wax' && !run.scanPresenceOnly;
	let eligible: string[] = [];
	let complete = true;
	if (recordsCarts) {
		if (!(rt.mirror?.usable?.() ?? rt.mirror?.ready())) return undefined;
		const rows = await readOnly(db, 'cartridge_records').find({ status: 'backing' }, { projection: { _id: 1 }, sort: { _id: 1 }, limit: CART_SNAPSHOT_CAP + 1 }).toArray();
		complete = rows.length <= CART_SNAPSHOT_CAP;
		const backed = rows.map((r) => String(r._id)).filter((b) => b && b.length <= 200);
		const passes = await readOnly(db, 'bucket_cycles').find({ status: 'open', stage: { $ne: BACKED_STAGE } }, { projection: { cartridgeIds: 1 } }).toArray();
		const refused = new Set(passes.flatMap((p) => (Array.isArray(p.cartridgeIds) ? p.cartridgeIds.map(String) : [])));
		eligible = backed.filter((b) => !refused.has(b)).slice(0, CART_SNAPSHOT_CAP).sort();
	}
	return { schema: CART_SNAPSHOT_SCHEMA, takenAt: now.toISOString(), recordsCarts, testMode: false, eligible, complete, maxAgeS };
}

/** Phase 3 assignment: a queued run the floor holds is handed out here; a run the cloud owns goes the Phase 2 way. */
async function assignmentOwned(rt: FloorRuntime, own: OwnedCtx, deviceId: string, waitMs: number, signal?: AbortSignal): Promise<Response | null> {
	if (!isRunnerDeviceId(deviceId)) return null;
	await reapOwned(own, deviceId, null).catch((e) => console.warn('[floor assignment] reaper:', e instanceof Error ? e.message : e));
	const deadline = Date.now() + clampWait(waitMs);
	const buses = [own.bus, ...(rt.mirror ? [rt.mirror.events] : [])];
	for (;;) {
		const q = await ownedQueued(own.db, deviceId);
		if (q) return json(await handOut(own, q, await floorCartSnapshot(rt, own.db, q).catch(() => undefined)));
		const db = mirrorDb(rt);
		if (db) {
			// A run the cloud owns (floorHeld null: the cloud hands out a held run to no one).
			const r = await runsOf(db).findOne({ deviceId, status: 'queued', floorHeld: null }, { sort: { createdAt: 1 }, projection: { _id: 1 } });
			if (r) {
				const ans = await rt.cloud.get('assignment', { deviceId, waitMs: 0 });
				if (ans.status === 200) return json(ans.body);
				if (ans.status !== 204) break;
			}
		}
		if (Date.now() >= deadline || signal?.aborted) break;
		await waitAny(buses, deadline, signal);
	}
	return noContent();
}

// ── assignment ──────────────────────────────────────────────────────────────

export async function assignment(rt: FloorRuntime, deviceId: string, waitMs: number, signal?: AbortSignal): Promise<Response | null> {
	const own = ownedOf(rt);
	if (own) return assignmentOwned(rt, own, deviceId, waitMs, signal);
	const db = mirrorDb(rt);
	if (!db || !isRunnerDeviceId(deviceId)) return null;
	const deadline = Date.now() + clampWait(waitMs);
	const found = await waitOnMirror(rt, deadline, signal, async () => {
		const r = await runsOf(db).findOne({ deviceId, status: 'queued' }, { sort: { createdAt: 1 }, projection: { _id: 1 } });
		return r ? { value: r } : null;
	});
	if (!found) return noContent();
	// A run is waiting: the cloud hands it out (assignedAt, the cart snapshot, its audit row).
	const ans = await rt.cloud.get('assignment', { deviceId, waitMs: 0 });
	if (ans.status === 200) return json(ans.body);
	if (ans.status === 204) return noContent();
	if (ans.status !== null && ans.status >= 400 && ans.status < 500 && ans.status !== 401) return json({ error: ans.error ?? 'Request Refused' }, { status: ans.status });
	return null;
}

// ── control ─────────────────────────────────────────────────────────────────

type Control = { seq: number; action: any };

/** Phase 3 control: from the floor's copy of a run it made (held, or ended by the floor). */
async function controlOwned(own: OwnedCtx, deviceId: string, runId: string, afterSeq: number, waitMs: number, signal?: AbortSignal): Promise<Response | null> {
	const first = await getOwned(own.db, runId);
	if (!ours(first) || first.deviceId !== deviceId) return null;
	const after = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
	const deadline = Date.now() + clampWait(waitMs);
	for (;;) {
		const run = await getOwned(own.db, runId);
		if (!ours(run)) return noContent();
		const c = newestControlAfter(run.control, after);
		if (c) return json(c);
		if (isTerminal(run.status) || Date.now() >= deadline || signal?.aborted) return noContent();
		await waitAny([own.bus], deadline, signal);
	}
}

export async function control(rt: FloorRuntime, deviceId: string, runId: string, afterSeq: number, waitMs: number, signal?: AbortSignal): Promise<Response | null> {
	const own = ownedOf(rt);
	if (own && isRunnerDeviceId(deviceId) && runId) {
		const r = await controlOwned(own, deviceId, runId, afterSeq, waitMs, signal);
		if (r) return r;
	}
	const db = mirrorDb(rt);
	if (!db || !isRunnerDeviceId(deviceId) || !runId) return null;
	const first = await runsOf(db).findOne({ _id: runId }, { projection: { deviceId: 1 } });
	if (!first || first.deviceId !== deviceId) return null;
	const after = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
	const deadline = Date.now() + clampWait(waitMs);
	const r = await waitOnMirror<Control | null>(rt, deadline, signal, async () => {
		const run = await runsOf(db).findOne({ _id: runId }, { projection: { deviceId: 1, status: 1, control: 1 } });
		// Out of the mirror: the run ended (the mirror holds active runs only).
		if (!run) return { value: null };
		const c = newestControlAfter(run.control, after);
		if (c) return { value: c };
		if (isTerminal(run.status)) return { value: null };
		return null;
	});
	return r?.value ? json(r.value) : noContent();
}

// ── check-cart ──────────────────────────────────────────────────────────────

type Decision = { decision: 'fill' | 'skip'; reason: string | null };

/** The cloud's wording for a cart that is no longer at backing (it is on this run now). */
const notBackedReason = (barcode: string, status: string) => `Cartridge ${barcode} is at "${status}" — only backed carts (status backing) can be wax filled.`;
const CHANGED = 'Barcode Changed Since The First Check';

/**
 * The floor's decision for this cart, or null when only the cloud can word it
 * (an unknown or non-backed cart, a bucket refusal, a reagent run).
 */
async function decide(db: FloorDb, run: Doc, cart: number, barcode: string): Promise<Decision | null> {
	if (!barcode) return { decision: 'skip', reason: 'No Barcode Read' };
	if (!recordsCartsOf(run)) return { decision: 'fill', reason: null };
	if (run.fluid === 'reagent' || !run.waxRunId) return null;
	// Already filled on this run (an earlier cart of it): the cloud has moved it to wax_filling.
	const earlier = await writable(db, CART_CHECKS).findOne({ runId: String(run._id), barcode, decision: 'fill', cart: { $ne: cart } });
	if (earlier) return { decision: 'skip', reason: notBackedReason(barcode, 'wax_filling') };
	const c = await readOnly(db, 'cartridge_records').findOne({ _id: barcode }, { projection: { _id: 1, status: 1 } });
	if (!c || c.status !== 'backing') return null;
	const pass = await readOnly(db, 'bucket_cycles').findOne({ status: 'open', cartridgeIds: barcode, stage: { $ne: BACKED_STAGE } }, { projection: { _id: 1 } });
	if (pass) return null;
	return { decision: 'fill', reason: null };
}

/**
 * Phase 3 Check Cart for a run the floor holds: decided here from the mirror (as
 * it stands, even offline, once filled in this process) and sent to the cloud
 * through the outbox with the lease epoch. Never sent around the floor: a cart
 * the floor cannot word exactly is skipped with a short floor reason, which the
 * cloud's own decision (applied from the entry) matches.
 */
async function checkCartOwned(rt: FloorRuntime, own: OwnedCtx, run: Doc, deviceId: string, cartRaw: number, barcodeRaw: string): Promise<Response> {
	const db = own.db;
	const runId = String(run._id);
	if (!isActive(run.status)) throw new StepProgramError(409, 'Run Not Active');
	const cart = Number(cartRaw);
	if (!Number.isInteger(cart) || cart < 1 || cart > Number(run.carts)) throw new StepProgramError(400, 'Cart Out Of Range');
	const barcode = typeof barcodeRaw === 'string' ? barcodeRaw.trim().slice(0, 200) : '';
	const checks = writable(db, CART_CHECKS);
	const id = `${runId}:${cart}`;
	const prior = await checks.findOne({ _id: id });
	if (prior) {
		if ((prior.barcode ?? '') === barcode) return json({ decision: prior.decision, reason: prior.reason ?? null });
		return json({ decision: 'skip', reason: CHANGED });
	}
	let d: Decision | null = null;
	if (!barcode) d = { decision: 'skip', reason: 'No Barcode Read' };
	else if (!recordsCartsOf(run)) d = { decision: 'fill', reason: null };
	else {
		if (!(rt.mirror?.usable?.() ?? rt.mirror?.ready())) throw new StepProgramError(503, 'Floor Cannot Check Carts Yet');
		d = await decide(db, run, cart, barcode);
		if (!d) {
			const c = await readOnly(db, 'cartridge_records').findOne({ _id: barcode }, { projection: { _id: 1 } });
			d = { decision: 'skip', reason: c ? 'Bucket Pass Past Backing' : 'Not A Backed Cart' };
		}
	}
	const scope = runScope(runId);
	try {
		await db.withTransaction(async (session) => {
			await checks.insertOne({ _id: id, runId, cart, barcode: barcode || null, decision: d!.decision, reason: d!.reason, decidedAt: new Date() }, { session });
			await addEntry(db, session, { scope, kind: 'cart_check', epoch: Number(run.lease?.epoch) || 0, payload: { deviceId, runId, cart, barcode, decision: d!.decision, reason: d!.reason } });
		});
	} catch (e) {
		const again = await checks.findOne({ _id: id });
		if (!again) throw e;
		if ((again.barcode ?? '') === barcode) return json({ decision: again.decision, reason: again.reason ?? null });
		return json({ decision: 'skip', reason: CHANGED });
	}
	rt.outbox?.added(scope);
	return json(d);
}

export async function checkCart(rt: FloorRuntime, deviceId: string, runId: string, cartRaw: number, barcodeRaw: string): Promise<Response | null> {
	const own = ownedOf(rt);
	if (own && isRunnerDeviceId(deviceId) && runId) {
		const mine = await getOwned(own.db, runId);
		if (holds(mine) && mine.deviceId === deviceId) return checkCartOwned(rt, own, mine, deviceId, cartRaw, barcodeRaw);
		if (ours(mine) && mine.deviceId === deviceId) throw new StepProgramError(409, 'Run Not Active');
	}
	const db = mirrorDb(rt);
	if (!db || !rt.outbox || !isRunnerDeviceId(deviceId) || !runId) return null;
	const run = await runsOf(db).findOne({ _id: runId }, { projection: { _id: 1, deviceId: 1, status: 1, carts: 1, cartOutcomes: 1, fluid: 1, scanPresenceOnly: 1, waxRunId: 1, reagentRunId: 1 } });
	if (!run || run.deviceId !== deviceId || !isActive(run.status)) return null;
	const cart = Number(cartRaw);
	if (!Number.isInteger(cart) || cart < 1 || cart > Number(run.carts)) return null;
	const barcode = typeof barcodeRaw === 'string' ? barcodeRaw.trim().slice(0, 200) : '';
	const checks = writable(db, CART_CHECKS);
	const id = `${runId}:${cart}`;

	// The first answer for a cart stands: the floor's own, or the cloud's in the mirror.
	const prior = (await checks.findOne({ _id: id })) ?? (run.cartOutcomes?.[cart - 1]?.decidedAt ? run.cartOutcomes[cart - 1] : null);
	if (prior) {
		if ((prior.barcode ?? '') === barcode) return json({ decision: prior.decision, reason: prior.reason ?? null });
		return json({ decision: 'skip', reason: CHANGED });
	}

	const d = await decide(db, run, cart, barcode);
	if (!d) return null;
	const scope = runScope(runId);
	try {
		await db.withTransaction(async (session) => {
			await checks.insertOne({ _id: id, runId, cart, barcode: barcode || null, decision: d.decision, reason: d.reason, decidedAt: new Date() }, { session });
			await addEntry(db, session, { scope, kind: 'cart_check', payload: { deviceId, runId, cart, barcode, decision: d.decision, reason: d.reason } });
		});
	} catch (e) {
		// A concurrent check of the same cart answered first: its answer stands.
		const again = await checks.findOne({ _id: id });
		if (!again) throw e;
		if ((again.barcode ?? '') === barcode) return json({ decision: again.decision, reason: again.reason ?? null });
		return json({ decision: 'skip', reason: CHANGED });
	}
	rt.outbox.added(scope);
	return json(d);
}

// ── heartbeat ───────────────────────────────────────────────────────────────

const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * Phase 3 heartbeat: always stored on the floor (Start reads it: Runner Offline),
 * a run the floor holds is moved on and answered from its copy, the floor's
 * reaper and lost-run rule run. A run the cloud owns, while the mirror is not
 * ready, still goes to the cloud (null), as in Phase 2.
 */
async function heartbeatOwned(rt: FloorRuntime, own: OwnedCtx, deviceId: string, body: Record<string, any>): Promise<Response | null> {
	const db = own.db;
	const now = new Date();
	await writable(db, HEARTBEATS).updateOne({ _id: deviceId }, { $set: { body, receivedAt: now } }, { upsert: true });
	const runId = str(body.runId, 64);
	const mine = runId ? await getOwned(db, runId) : null;
	const pendingRunIds = Array.isArray(body.pendingRunIds) ? body.pendingRunIds.map((v: unknown) => str(v, 64)).filter((v: string | null): v is string => !!v) : [];
	await reapOwned(own, deviceId, !runId && body.state === 'idle' ? { pendingRunIds } : null, now).catch((e) => console.warn('[floor heartbeat] reaper:', e instanceof Error ? e.message : e));
	if (runId && !ours(mine) && !mirrorDb(rt)) return null;
	rt.heartbeats.offer(deviceId, body);
	let control: (Control & { runId: string }) | undefined;
	if (holds(mine)) control = await ownedHeartbeat(own, deviceId, body, now);
	else if (runId && !ours(mine)) {
		const run = await runsOf(mirrorDb(rt)!).findOne({ _id: runId }, { projection: { deviceId: 1, status: 1, control: 1 } });
		const summary = body.run && typeof body.run === 'object' ? body.run : {};
		if (run && run.deviceId === deviceId && isActive(run.status) && str(summary.runId, 64) === runId) {
			const c = newestControlAfter(run.control, 0);
			if (c) control = { runId, ...c };
		}
	}
	const cartRefresh = rt.heartbeats.takeRefresh(deviceId, runId);
	return json({ ok: true, serverTime: now.toISOString(), ...(cartRefresh ? { cartRefresh } : {}), ...(control ? { control } : {}) });
}

export async function heartbeat(rt: FloorRuntime, deviceId: string, body: Record<string, any>): Promise<Response | null> {
	const own = ownedOf(rt);
	if (own && isRunnerDeviceId(deviceId)) return heartbeatOwned(rt, own, deviceId, body);
	const db = mirrorDb(rt);
	if (!db || !isRunnerDeviceId(deviceId)) return null;
	const now = new Date();
	await writable(db, HEARTBEATS).updateOne({ _id: deviceId }, { $set: { body, receivedAt: now } }, { upsert: true });
	rt.heartbeats.offer(deviceId, body);
	const runId = str(body.runId, 64);
	let control: (Control & { runId: string }) | undefined;
	if (runId) {
		const run = await runsOf(db).findOne({ _id: runId }, { projection: { deviceId: 1, status: 1, control: 1 } });
		const summary = body.run && typeof body.run === 'object' ? body.run : {};
		if (run && run.deviceId === deviceId && isActive(run.status) && str(summary.runId, 64) === runId) {
			const c = newestControlAfter(run.control, 0);
			if (c) control = { runId, ...c };
		}
	}
	const cartRefresh = rt.heartbeats.takeRefresh(deviceId, runId);
	return json({ ok: true, serverTime: now.toISOString(), ...(cartRefresh ? { cartRefresh } : {}), ...(control ? { control } : {}) });
}

// ── events ──────────────────────────────────────────────────────────────────

export async function events(rt: FloorRuntime, deviceId: string, runId: string, rawEvents: unknown): Promise<Response | null> {
	if (!isRunnerDeviceId(deviceId) || !runId) return null;
	const scope = runScope(runId);
	const db = rt.local();
	const outbox = rt.outbox;
	// Earlier events of this run still in the outbox: sending these straight to the cloud
	// would apply them first, and the cloud never applies a lower seq after a higher one.
	const mustQueue = () => outbox?.hasPending(scope) === true;
	if (!db || !outbox) {
		if (mustQueue()) throw new StepProgramError(503, 'Floor Outbox Unavailable');
		return null;
	}
	const cleaned = cleanEvents(rawEvents);
	if ('error' in cleaned) return null;
	// Phase 3: a run the floor holds goes into the outbox with its lease epoch and moves the floor's copy.
	const own = ownedOf(rt);
	if (own) {
		const r = await recordOwnedEvents(own, deviceId, runId, cleaned.events);
		if (r) return json(r);
	}
	const run = rt.mirror?.ready() ? await runsOf(db).findOne({ _id: runId }, { projection: { deviceId: 1, control: 1 } }).catch(() => null) : null;
	if (run && run.deviceId !== deviceId) return null;
	let fresh: number;
	try {
		const r = await enqueueEvents(db, deviceId, runId, cleaned.events);
		fresh = r.fresh;
		if (r.seq !== null) outbox.added(scope);
	} catch (e) {
		if (mustQueue()) throw new StepProgramError(503, 'Floor Outbox Unavailable');
		console.warn('[floor events] outbox write failed, sent straight to the cloud:', e instanceof Error ? e.message : e);
		return null;
	}
	return json({ accepted: fresh, control: newestControlAfter(run?.control, 0) });
}
