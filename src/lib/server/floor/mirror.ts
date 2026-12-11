/**
 * Down: the mirror (LOCAL-FIRST-1-C). Read-only copies of the cloud collections
 * the floor's answers read (mirror-spec.ts), kept by one Atlas change stream per
 * collection with its resume token saved in the local floor_sync_state.
 *
 * At start-up, and every hour, a full compare by updatedAt catches anything the
 * stream missed: new or changed documents are copied, documents that left the
 * filter (a cart past backing, a run that ended) are deleted from the copy.
 *
 * Order at start: the stream is opened (its first read sent) before the compare,
 * so a change landing during the compare is still in the stream.
 *
 * A copy is "ready" once its first compare is done and its stream has answered
 * within STREAM_STALE_MS. Until every copy is ready the floor routes fall back
 * to today's behaviour.
 */
import { EventEmitter } from 'node:events';
import { mirrorApplierKey, mirrorWritable, writable, type CollLike, type Doc, type FloorDb, type SourceDb, type StreamLike } from './db';
import type { MirrorSpec } from './mirror-spec';
import { scrub } from './config';

/** A full compare runs this often, besides start-up. */
export const COMPARE_EVERY_MS = 60 * 60_000;
/** One getMore per this long while nothing changes. */
export const STREAM_AWAIT_MS = 5_000;
/** A stream silent for longer than this is not trusted. */
export const STREAM_STALE_MS = 30_000;
/** With no event, the resume token is still saved this often (it moves with the cluster time). */
const IDLE_TOKEN_SAVE_MS = 60_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const FETCH_CHUNK = 100;

export const SYNC_STATE = 'floor_sync_state';
export const mirrorStateId = (name: string) => `mirror:${name}`;

const RESYNC_OPS = new Set(['drop', 'rename', 'dropDatabase', 'invalidate']);

function strip(doc: Doc, exclude?: string[]): Doc {
	if (!exclude?.length) return doc;
	const out = { ...doc };
	for (const f of exclude) delete out[f];
	return out;
}

const excludeProjection = (exclude?: string[]): Doc | undefined => (exclude?.length ? Object.fromEntries(exclude.map((f) => [f, 0])) : undefined);

/** The change stream pipeline for a spec: its filter, then the left-out fields dropped. */
export function streamPipeline(spec: MirrorSpec): Doc[] {
	const out: Doc[] = [...(spec.streamFilter ?? [])];
	if (spec.exclude?.length) out.push({ $unset: spec.exclude.map((f) => `fullDocument.${f}`) });
	return out;
}

export type ApplyResult = 'upsert' | 'delete' | 'ignored' | 'resync';

/**
 * One change event onto the copy. The full document (updateLookup) decides: in
 * the filter → stored; out of it, or gone → deleted. A drop / rename /
 * invalidate asks for a full resync.
 */
export async function applyChange(spec: MirrorSpec, local: CollLike, ev: Doc): Promise<ApplyResult> {
	const op = String(ev?.operationType ?? '');
	if (RESYNC_OPS.has(op)) return 'resync';
	const id = ev?.documentKey?._id ?? ev?.fullDocument?._id;
	if (id === undefined) return 'ignored';
	if (op === 'delete') {
		await local.deleteOne({ _id: id });
		return 'delete';
	}
	if (op !== 'insert' && op !== 'update' && op !== 'replace') return 'ignored';
	const doc = ev.fullDocument as Doc | null | undefined;
	if (doc && spec.matches(doc)) {
		await local.replaceOne({ _id: id }, strip(doc, spec.exclude), { upsert: true });
		return 'upsert';
	}
	await local.deleteOne({ _id: id });
	return 'delete';
}

const timeOf = (v: unknown): number | null => {
	if (v == null) return null;
	const t = new Date(v as string).getTime();
	return Number.isFinite(t) ? t : null;
};

/**
 * The copy made equal to the source: documents new or with another updatedAt are
 * fetched (all of them when a document has no updatedAt), documents no longer
 * in the filter deleted.
 */
export async function fullCompare(spec: MirrorSpec, source: Pick<CollLike, 'find'>, local: CollLike): Promise<{ fetched: number; deleted: number; total: number }> {
	const src = await source.find(spec.query, { projection: { _id: 1, updatedAt: 1 } }).toArray();
	const have = new Map<string, number | null>();
	for (const r of await local.find({}, { projection: { _id: 1, updatedAt: 1 } }).toArray()) have.set(String(r._id), timeOf(r.updatedAt));
	const want = new Set(src.map((r) => String(r._id)));
	const stale = src.filter((r) => {
		const t = timeOf(r.updatedAt);
		return t === null || !have.has(String(r._id)) || have.get(String(r._id)) !== t;
	});
	let fetched = 0;
	for (let i = 0; i < stale.length; i += FETCH_CHUNK) {
		const ids = stale.slice(i, i + FETCH_CHUNK).map((r) => r._id);
		const docs = await source.find({ _id: { $in: ids } }, { projection: excludeProjection(spec.exclude) }).toArray();
		const seen = new Set<string>();
		for (const d of docs) {
			seen.add(String(d._id));
			if (spec.matches(d)) {
				await local.replaceOne({ _id: d._id }, strip(d, spec.exclude), { upsert: true });
				fetched++;
			} else {
				await local.deleteOne({ _id: d._id });
				want.delete(String(d._id));
			}
		}
		// Gone between the two reads.
		for (const id of ids) if (!seen.has(String(id))) want.delete(String(id));
	}
	const gone = [...have.keys()].filter((id) => !want.has(id));
	if (gone.length) await local.deleteMany({ _id: { $in: gone } });
	return { fetched, deleted: gone.length, total: want.size };
}

export interface CollStatus {
	name: string;
	ready: boolean;
	docs: number | null;
	/** The first compare of this process is done. */
	comparedAt: string | null;
	streamOkAt: string | null;
	lastEventAt: string | null;
	/** How far behind Atlas the last applied change was (its cluster time to now). */
	lastEventLagMs: number | null;
	error: string | null;
}

/** Seconds of a BSON Timestamp (cluster time), or null. */
function clusterSeconds(ts: unknown): number | null {
	const t = ts as { getHighBits?: () => number; high?: number; t?: number } | null;
	if (!t) return null;
	if (typeof t.getHighBits === 'function') return t.getHighBits();
	if (typeof t.high === 'number') return t.high;
	if (typeof t.t === 'number') return t.t;
	return null;
}

/** A resume that can never work again: the token is dropped and the copy rebuilt. */
export function isLostResume(e: unknown): boolean {
	const err = e as { code?: number; codeName?: string; message?: string } | null;
	if (!err) return false;
	if (err.code === 286 || err.code === 260 || err.code === 280) return true;
	return /ChangeStreamHistoryLost|InvalidResumeToken|resume token/i.test(`${err.codeName ?? ''} ${err.message ?? ''}`);
}

export interface WorkerDeps {
	now?: () => number;
	sleep?: (ms: number, worker: MirrorWorker) => Promise<void>;
	compareEveryMs?: number;
	onChange?: (name: string) => void;
}

/** One collection's copy: stream, compare, resume token. */
export class MirrorWorker {
	private stopped = false;
	private stream: StreamLike | null = null;
	private comparedAt: number | null = null;
	/** A full compare finished at least once in this process (the copy holds data, maybe old). */
	private everCompared = false;
	private lastCompareAt = 0;
	private streamOkAt: number | null = null;
	private lastEventAt: number | null = null;
	private lastEventLagMs: number | null = null;
	private lastTokenSaveAt = 0;
	private docs: number | null = null;
	private error: string | null = null;
	private wake: (() => void) | null = null;
	private readonly now: () => number;

	constructor(
		readonly spec: MirrorSpec,
		private readonly source: SourceDb,
		private readonly local: FloorDb,
		private readonly deps: WorkerDeps = {}
	) {
		this.now = deps.now ?? Date.now;
	}

	private get copy(): CollLike {
		return mirrorWritable(this.local, this.spec.name, mirrorApplierKey);
	}
	private get state(): CollLike {
		return writable(this.local, SYNC_STATE);
	}

	ready(): boolean {
		return this.comparedAt !== null && this.streamOkAt !== null && this.now() - this.streamOkAt <= STREAM_STALE_MS && this.error === null;
	}

	/** Phase 3: the copy can be read as it stands (offline included): it was filled once in this process. */
	usable(): boolean {
		return this.everCompared;
	}

	status(): CollStatus {
		const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
		return {
			name: this.spec.name,
			ready: this.ready(),
			docs: this.docs,
			comparedAt: iso(this.comparedAt),
			streamOkAt: iso(this.streamOkAt),
			lastEventAt: iso(this.lastEventAt),
			lastEventLagMs: this.lastEventLagMs,
			error: this.error
		};
	}

	async loadToken(): Promise<unknown> {
		const row = await this.state.findOne({ _id: mirrorStateId(this.spec.name) });
		return row?.resumeToken ?? null;
	}

	async saveToken(token: unknown, extra: Doc = {}): Promise<void> {
		if (token == null) return;
		await this.state.updateOne({ _id: mirrorStateId(this.spec.name) }, { $set: { resumeToken: token, savedAt: new Date(this.now()), ...extra } }, { upsert: true });
		this.lastTokenSaveAt = this.now();
	}

	async clearToken(): Promise<void> {
		await this.state.updateOne({ _id: mirrorStateId(this.spec.name) }, { $set: { resumeToken: null, savedAt: new Date(this.now()) } }, { upsert: true });
	}

	async compare(): Promise<void> {
		const r = await fullCompare(this.spec, this.source.collection(this.spec.name), this.copy);
		this.docs = r.total;
		this.lastCompareAt = this.now();
		this.comparedAt ??= this.lastCompareAt;
		this.everCompared = true;
		await this.state.updateOne({ _id: mirrorStateId(this.spec.name) }, { $set: { lastCompareAt: new Date(this.lastCompareAt), docs: r.total } }, { upsert: true });
		this.deps.onChange?.(this.spec.name);
	}

	/** One change event: applied, the token saved after it. Returns false when the copy must be rebuilt. */
	async handle(ev: Doc, stream: StreamLike): Promise<boolean> {
		const r = await applyChange(this.spec, this.copy, ev);
		if (r === 'resync') return false;
		const now = this.now();
		this.lastEventAt = now;
		const s = clusterSeconds(ev.clusterTime);
		this.lastEventLagMs = s === null ? null : Math.max(0, now - s * 1000);
		this.docs = await this.copy.countDocuments({});
		await this.saveToken(stream.resumeToken ?? ev._id, { lastEventAt: new Date(now) });
		if (r !== 'ignored') this.deps.onChange?.(this.spec.name);
		return true;
	}

	private open(token: unknown): StreamLike {
		return this.source.watch(this.spec.name, streamPipeline(this.spec), { maxAwaitTimeMS: STREAM_AWAIT_MS, ...(token ? { resumeAfter: token } : {}) });
	}

	/** One stream's life: open, (compare), follow. Returns when the copy must be rebuilt or the worker stops; throws on a stream error. */
	async session(): Promise<void> {
		let token = await this.loadToken();
		let stream: StreamLike;
		let first: Doc | null;
		try {
			stream = this.open(token);
			this.stream = stream;
			first = await stream.tryNext();
		} catch (e) {
			await this.closeStream();
			if (!token || !isLostResume(e)) throw e;
			// The saved place is too old to resume from: start fresh, the compare below rebuilds the copy.
			await this.clearToken();
			token = null;
			stream = this.open(null);
			this.stream = stream;
			first = await stream.tryNext();
		}
		this.streamOkAt = this.now();
		this.error = null;
		if (this.comparedAt === null || !token) await this.compare();
		if (first && !(await this.handle(first, stream))) return this.rebuild();
		while (!this.stopped) {
			if (this.now() - this.lastCompareAt >= (this.deps.compareEveryMs ?? COMPARE_EVERY_MS)) await this.compare();
			const ev = await stream.tryNext();
			if (this.stopped) break;
			this.streamOkAt = this.now();
			this.error = null;
			if (ev) {
				if (!(await this.handle(ev, stream))) return this.rebuild();
			} else if (this.now() - this.lastTokenSaveAt >= IDLE_TOKEN_SAVE_MS) {
				await this.saveToken(stream.resumeToken);
			}
		}
		await this.closeStream();
	}

	private async rebuild(): Promise<void> {
		await this.closeStream();
		await this.clearToken();
		this.comparedAt = null;
	}

	private async closeStream(): Promise<void> {
		const s = this.stream;
		this.stream = null;
		if (s) await s.close().catch(() => {});
	}

	/** Runs until stop(): a failed stream is retried with backoff, resuming from the saved token. */
	async run(): Promise<void> {
		let backoff = RETRY_MIN_MS;
		while (!this.stopped) {
			try {
				await this.session();
				backoff = RETRY_MIN_MS;
			} catch (e) {
				await this.closeStream();
				if (this.stopped) break;
				this.error = scrub(e instanceof Error ? e.message : String(e)).slice(0, 300);
				console.warn(`[floor mirror] ${this.spec.name}: ${this.error}`);
				await (this.deps.sleep ?? this.pause.bind(this))(backoff, this);
				backoff = Math.min(RETRY_MAX_MS, backoff * 2);
			}
		}
	}

	private pause(ms: number): Promise<void> {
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
		await this.closeStream();
	}
}

/** Every mirrored collection, and the bus the floor's long-polls wait on. */
export class Mirror {
	readonly events = new EventEmitter();
	readonly workers: MirrorWorker[];
	private running: Promise<void>[] = [];

	constructor(specs: MirrorSpec[], source: SourceDb, local: FloorDb, deps: WorkerDeps = {}) {
		this.events.setMaxListeners(0);
		this.workers = specs.map((s) => new MirrorWorker(s, source, local, { ...deps, onChange: (name) => this.events.emit('change', name) }));
	}

	start(): void {
		this.running = this.workers.map((w) => w.run());
	}

	ready(): boolean {
		return this.workers.every((w) => w.ready());
	}

	/** Every copy was filled once in this process (Phase 3 reads it as it stands while the cloud is away). */
	usable(): boolean {
		return this.workers.every((w) => w.usable());
	}

	status(): CollStatus[] {
		return this.workers.map((w) => w.status());
	}

	async stop(): Promise<void> {
		await Promise.all(this.workers.map((w) => w.stop()));
		await Promise.allSettled(this.running);
	}
}
