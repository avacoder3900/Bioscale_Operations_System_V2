/**
 * Up: the outbox (LOCAL-FIRST-1-C). The step runner's journal, moved into the
 * floor's MongoDB. Phase 2: the cloud is still the only writer, so every entry
 * is a call to one of the cloud's existing step runner routes, unchanged.
 *
 * Entry: {seq, at, scope, epoch, kind, payload, schemaVersion} (+ status). The
 * seq comes from a counter in floor_sync_state, taken in the same transaction
 * as the entry. `_id` is the seq, so the outbox reads in seq order on _id alone.
 *
 * Forwarding goes in seq order, one entry at a time:
 *   sent       the cloud answered 2xx; never sent again
 *   transient  no answer, 5xx, 401, 408, 429: the pass stops, the entry is retried with backoff
 *   permanent  any other 4xx: the entry is parked with its reason. A parked runner_events
 *              entry stops its scope (that run) only; every other scope keeps going.
 *
 * Sending an entry twice is safe: the cloud dedupes events on (runId, seq) and a
 * cart check's first answer stands.
 */
import { writable, type Doc, type FloorDb } from './db';
import { SYNC_STATE } from './mirror';
import { runScopeOf } from './scope';

export const OUTBOX = 'floor_outbox';
export const EVENT_IDS = 'floor_event_ids';
export const SCHEMA_VERSION = 1;
const SEQ_ID = 'outbox_seq';
const STATE_ID = 'outbox';

/**
 * Phase 2 kinds go to the cloud's step runner routes (epoch 0). Phase 3 kinds, and
 * runner_events / cart_check of a run the floor holds (epoch > 0), go to
 * POST /api/agent/floor/sync, which checks the epoch before it applies them.
 * 'api' (Floor Write API): a queued floorApi() call, scope 'api' (api-client.ts).
 */
export type OutboxKind = 'runner_events' | 'cart_check' | 'run_created' | 'run_assigned' | 'run_control' | 'run_end' | 'release' | 'request_done' | 'api';
export const FLOOR_KINDS: ReadonlySet<string> = new Set(['run_created', 'run_assigned', 'run_control', 'run_end', 'release', 'request_done']);
/** True when the entry goes through the cloud's floor sync route (Phase 3), not a step runner route. */
export const viaFloorSync = (e: { kind: string; epoch?: number }): boolean => FLOOR_KINDS.has(e.kind) || Number(e.epoch) > 0;

export interface OutboxEntry {
	_id: number;
	seq: number;
	at: Date;
	scope: string;
	/** The scope's lease epoch the change was made under (Phase 3); 0 = no lease (Phase 2, the cloud owns it). */
	epoch: number;
	kind: OutboxKind;
	payload: Doc;
	schemaVersion: number;
	status: 'pending' | 'sent' | 'parked';
	tries: number;
	nextTryAt: Date | null;
	sentAt?: Date;
	parkedAt?: Date;
	parkedReason?: string;
	/** A parked entry that stops its scope (runner_events, and every entry of a leased scope). */
	blocksScope?: boolean;
	result?: Doc;
}

/** The outbox scope of a run's entries: the same `run:<id>` the leases use. */
export const runScope = runScopeOf;

export type SendResult = { ok: true; result?: Doc } | { ok: false; permanent: boolean; error: string; detail?: Doc };
export type Sender = (entry: OutboxEntry) => Promise<SendResult>;

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const IDLE_MS = 5_000;
const PASS_LIMIT = 100;

export const retryDelay = (tries: number) => Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, tries));

/** The next seq, in the caller's transaction. */
export async function takeSeq(db: FloorDb, session: unknown): Promise<number> {
	const r = await writable(db, SYNC_STATE).findOneAndUpdate({ _id: SEQ_ID }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after', session });
	const seq = Number(r?.seq);
	if (!Number.isInteger(seq) || seq < 1) throw new Error('Outbox Counter Unreadable');
	return seq;
}

/** One entry, in the caller's transaction. */
export async function addEntry(db: FloorDb, session: unknown, e: { scope: string; kind: OutboxKind; payload: Doc; at?: Date; epoch?: number }): Promise<number> {
	const seq = await takeSeq(db, session);
	const entry: OutboxEntry = {
		_id: seq,
		seq,
		at: e.at ?? new Date(),
		scope: e.scope,
		epoch: Number(e.epoch) > 0 ? Number(e.epoch) : 0,
		kind: e.kind,
		payload: e.payload,
		schemaVersion: SCHEMA_VERSION,
		status: 'pending',
		tries: 0,
		nextTryAt: null
	};
	await writable(db, OUTBOX).insertOne(entry, { session });
	return seq;
}

/**
 * A runner's event batch: events already stored for this run (runId + seq) are
 * dropped, the rest become one entry. Returns how many were new and the entry's seq.
 */
export interface EnqueueOpts {
	/** The run's lease epoch when the floor holds it (Phase 3); 0 or left out = Phase 2. */
	epoch?: number;
	/** Runs in the same transaction after the entry is added, with the new events (Phase 3: the owned run's copy, a release). */
	after?: (session: unknown, fresh: { seq: number }[]) => Promise<void>;
}

export async function enqueueEvents(db: FloorDb, deviceId: string, runId: string, events: { seq: number }[], at = new Date(), opts: EnqueueOpts = {}): Promise<{ fresh: number; seq: number | null }> {
	return db.withTransaction(async (session) => {
		const ids = events.map((e) => `${runId}:${e.seq}`);
		const seenColl = writable(db, EVENT_IDS);
		const seen = new Set((await seenColl.find({ _id: { $in: ids } }, { projection: { _id: 1 }, session }).toArray()).map((d) => String(d._id)));
		const fresh = events.filter((e) => !seen.has(`${runId}:${e.seq}`));
		if (!fresh.length) return { fresh: 0, seq: null };
		await seenColl.insertMany(
			fresh.map((e) => ({ _id: `${runId}:${e.seq}`, at })),
			{ session }
		);
		const seq = await addEntry(db, session, { scope: runScope(runId), kind: 'runner_events', payload: { deviceId, runId, events: fresh }, at, epoch: opts.epoch });
		if (opts.after) await opts.after(session, fresh);
		return { fresh: fresh.length, seq };
	});
}

export interface OutboxStatus {
	depth: number;
	parked: number;
	oldestUnsentAt: string | null;
	oldestUnsentSeq: number | null;
	uploadedThrough: number;
	lastForwardAt: string | null;
	lastForwardError: string | null;
	lastForwardErrorAt: string | null;
	cartCheckDisagreements: number;
}

export interface OutboxDeps {
	now?: () => number;
	/** Phase 3: told of every entry the cloud took (a run_created confirms its lease, a release). */
	onSent?: (entry: OutboxEntry, result: Doc | undefined) => Promise<void> | void;
	/** Phase 3: told of every entry parked, with the cloud's detail (the lease as it stands). */
	onParked?: (entry: OutboxEntry, error: string, detail: Doc | undefined) => Promise<void> | void;
}

/** The forward loop and what the routes ask of the outbox. */
export class Outbox {
	private stopped = false;
	private wake: (() => void) | null = null;
	private running: Promise<void> | null = null;
	/** Scopes with an entry not yet sent; null until first read from the database. */
	private pending: Set<string> | null = null;
	private lastForwardAt: number | null = null;
	private lastError: string | null = null;
	private lastErrorAt: number | null = null;
	private readonly now: () => number;

	constructor(
		private readonly db: FloorDb,
		private readonly send: Sender,
		private readonly deps: OutboxDeps = {}
	) {
		this.now = deps.now ?? Date.now;
	}

	private get coll() {
		return writable(this.db, OUTBOX);
	}

	/**
	 * Whether this scope has an entry not yet sent: true / false, or null when it
	 * is not known (the local database was never read in this process).
	 */
	hasPending(scope: string): boolean | null {
		return this.pending ? this.pending.has(scope) : null;
	}

	/** Called after an entry is added: the scope is pending and the loop wakes. */
	added(scope: string): void {
		(this.pending ??= new Set()).add(scope);
		this.wake?.();
	}

	async refreshPending(): Promise<void> {
		const rows = await this.coll.find({ status: 'pending' }, { projection: { scope: 1 } }).toArray();
		this.pending = new Set(rows.map((r) => String(r.scope)));
	}

	/** Scopes stopped by a parked entry. */
	private async blockedScopes(): Promise<Set<string>> {
		const rows = await this.coll.find({ status: 'parked', blocksScope: true }, { projection: { scope: 1 } }).toArray();
		return new Set(rows.map((r) => String(r.scope)));
	}

	/**
	 * One pass in seq order. 'more': a full page was sent; 'idle': nothing left to
	 * send now; a number: wait this long (an entry is backing off).
	 */
	async pass(): Promise<'more' | 'idle' | number> {
		const blocked = await this.blockedScopes();
		const entries = (await this.coll.find({ status: 'pending' }, { sort: { _id: 1 }, limit: PASS_LIMIT }).toArray()) as OutboxEntry[];
		let waitMs: number | null = null;
		for (const e of entries) {
			if (blocked.has(e.scope)) continue;
			const due = e.nextTryAt ? new Date(e.nextTryAt).getTime() - this.now() : 0;
			if (due > 0) {
				waitMs = due;
				break;
			}
			const r = await this.send(e);
			const at = new Date(this.now());
			if (r.ok) {
				await this.coll.updateOne({ _id: e._id }, { $set: { status: 'sent', sentAt: at, ...(r.result ? { result: r.result } : {}) } });
				this.lastForwardAt = this.now();
				await this.hook(() => this.deps.onSent?.(e, r.result));
				continue;
			}
			this.lastError = `#${e.seq} ${e.kind}: ${r.error}`.slice(0, 300);
			this.lastErrorAt = this.now();
			if (r.permanent) {
				const blocks = e.kind === 'runner_events' || Number(e.epoch) > 0;
				await this.coll.updateOne({ _id: e._id }, { $set: { status: 'parked', parkedAt: at, parkedReason: r.error.slice(0, 500), blocksScope: blocks } });
				console.error(`[floor outbox] parked #${e.seq} ${e.kind} ${e.scope}: ${r.error}`);
				if (blocks) blocked.add(e.scope);
				await this.hook(() => this.deps.onParked?.(e, r.error, r.detail));
				// A lost lease re-queues the scope's runner facts (onParked): read them again next pass.
				if (this.deps.onParked) break;
				continue;
			}
			const tries = (Number(e.tries) || 0) + 1;
			waitMs = retryDelay(tries - 1);
			await this.coll.updateOne({ _id: e._id }, { $set: { nextTryAt: new Date(this.now() + waitMs) }, $inc: { tries: 1 } });
			break;
		}
		await this.saveState();
		await this.refreshPending();
		if (waitMs !== null) return waitMs;
		return entries.length === PASS_LIMIT ? 'more' : 'idle';
	}

	/** A Phase 3 hook: never stops the forward loop. */
	private async hook(fn: () => Promise<void> | void | undefined): Promise<void> {
		try {
			await fn();
		} catch (err) {
			console.warn('[floor outbox] hook failed:', err instanceof Error ? err.message : err);
		}
	}

	/** Parked entries, newest first (status route). */
	async parkedList(limit = 20): Promise<Doc[]> {
		return this.coll.find({ status: 'parked' }, { sort: { _id: -1 }, limit, projection: { payload: 0 } }).toArray();
	}

	/** The highest seq with nothing before it still to send. */
	async uploadedThrough(): Promise<number> {
		const first = await this.coll.findOne({ status: 'pending' }, { sort: { _id: 1 }, projection: { _id: 1 } });
		if (first) return Number(first._id) - 1;
		const c = await writable(this.db, SYNC_STATE).findOne({ _id: SEQ_ID });
		return Number(c?.seq) || 0;
	}

	private async saveState(): Promise<void> {
		await writable(this.db, SYNC_STATE).updateOne(
			{ _id: STATE_ID },
			{
				$set: {
					uploadedThrough: await this.uploadedThrough(),
					lastForwardAt: this.lastForwardAt ? new Date(this.lastForwardAt) : null,
					lastError: this.lastError,
					lastErrorAt: this.lastErrorAt ? new Date(this.lastErrorAt) : null
				}
			},
			{ upsert: true }
		);
	}

	async status(): Promise<OutboxStatus> {
		const first = await this.coll.findOne({ status: 'pending' }, { sort: { _id: 1 }, projection: { _id: 1, at: 1 } });
		const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
		return {
			depth: await this.coll.countDocuments({ status: 'pending' }),
			parked: await this.coll.countDocuments({ status: 'parked' }),
			oldestUnsentAt: first?.at ? new Date(first.at).toISOString() : null,
			oldestUnsentSeq: first ? Number(first._id) : null,
			uploadedThrough: await this.uploadedThrough(),
			lastForwardAt: iso(this.lastForwardAt),
			lastForwardError: this.lastError,
			lastForwardErrorAt: iso(this.lastErrorAt),
			cartCheckDisagreements: await this.coll.countDocuments({ kind: 'cart_check', 'result.agrees': false })
		};
	}

	start(): void {
		this.running ??= this.loop();
	}

	private async loop(): Promise<void> {
		await this.refreshPending().catch(() => {});
		while (!this.stopped) {
			let wait: number = IDLE_MS;
			try {
				const r = await this.pass();
				wait = r === 'more' ? 0 : r === 'idle' ? IDLE_MS : r;
			} catch (e) {
				this.lastError = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
				this.lastErrorAt = this.now();
				console.warn(`[floor outbox] ${this.lastError}`);
				wait = RETRY_MAX_MS / 4;
			}
			if (wait > 0 && !this.stopped) await this.sleep(wait);
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const t = setTimeout(() => {
				this.wake = null;
				resolve();
			}, ms);
			this.wake = () => {
				clearTimeout(t);
				this.wake = null;
				resolve();
			};
		});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.wake?.();
		await this.running?.catch(() => {});
	}
}
