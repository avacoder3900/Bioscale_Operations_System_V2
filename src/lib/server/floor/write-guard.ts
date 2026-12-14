/**
 * The Atlas write guard (Read-Only Floor, 2026-12-11): proves the floor can live
 * with a read-only Atlas login before the login is changed.
 *
 *   FLOOR_ATLAS_WRITES=log     every write this process sends to Atlas is recorded
 *                              (local floor_write_log, kept 14 days, and the console);
 *                              the write goes ahead
 *   FLOOR_ATLAS_WRITES=refuse  every such write is refused with a clear error (and recorded)
 *   unset                      nothing is installed (today's behaviour)
 *
 * Floor only (floorEnabled()): on Vercel this file is never loaded. The guard sits
 * on the MongoDB driver's Collection, under Mongoose, so it sees model writes
 * (save, create, insertMany, update*, delete*, findOneAnd*, bulkWrite) and native
 * collection writes alike. Writes to the floor's own local database (bims_floor)
 * are never touched.
 */
import mongoose from 'mongoose';
import { env } from '$env/dynamic/private';
import { FLOOR_DB_NAME, floorEnabled } from './config';
import { writable, type FloorDb } from './db';
import { floorRuntimeModule, floorRuntimeRef } from './runtime-ref';

export type GuardMode = 'log' | 'refuse';

export const WRITE_LOG = 'floor_write_log';
export const WRITE_LOG_DAYS = 14;
const DAY_MS = 86_400_000;
/** Records kept in memory while the local database is down. */
const MAX_UNSAVED = 1_000;
/** The same collection, op and source is printed at most this often. */
const CONSOLE_EVERY_MS = 60_000;
const PRUNE_EVERY_MS = 3_600_000;

/** Driver Collection methods that change data, indexes or collections. */
export const WRITE_METHODS = [
	'insertOne',
	'insertMany',
	'updateOne',
	'updateMany',
	'replaceOne',
	'deleteOne',
	'deleteMany',
	'findOneAndUpdate',
	'findOneAndReplace',
	'findOneAndDelete',
	'bulkWrite',
	'createIndex',
	'createIndexes',
	'dropIndex',
	'dropIndexes',
	'drop',
	'rename'
] as const;

type Env = Record<string, string | undefined>;

/** The guard's mode: only on the floor, only for 'log' or 'refuse'. */
export function guardModeOf(e: Env = env): GuardMode | null {
	if (!floorEnabled(e)) return null;
	const v = (e.FLOOR_ATLAS_WRITES ?? '').trim().toLowerCase();
	return v === 'log' || v === 'refuse' ? v : null;
}

export interface WriteRecord {
	db: string;
	collection: string;
	op: string;
	source: string;
	at: Date;
	refused: boolean;
}

export class AtlasWriteRefused extends Error {
	constructor(r: Pick<WriteRecord, 'collection' | 'op' | 'source'>) {
		super(`Atlas Write Refused On The Floor: ${r.collection}.${r.op} (${r.source})`);
		this.name = 'AtlasWriteRefused';
	}
}

export interface GuardDeps {
	/** Where a record goes (log mode and refusals). */
	record(r: WriteRecord): void;
	/** The request path or job writing, when known. */
	source(): string | null;
}

/** The first frame of app code in the stack, for a write outside a request. */
export function stackSource(stack = new Error().stack ?? ''): string {
	for (const line of stack.split('\n').slice(1)) {
		const m = line.match(/(src[\\/][^\s)]+?):(\d+)(?::\d+)?\)?\s*$/);
		if (m && !/write-guard/.test(m[1])) return `${m[1].replace(/\\/g, '/')}:${m[2]}`;
	}
	return 'unknown';
}

const isAggregateWrite = (pipeline: unknown): boolean => Array.isArray(pipeline) && pipeline.some((s) => s && typeof s === 'object' && ('$out' in s || '$merge' in s));

const GUARD = Symbol.for('bims.floor.writeGuard');

type Proto = Record<string | symbol, any>;

/**
 * Wraps the write methods of `proto` (the driver's Collection.prototype). A
 * collection whose database is the floor's own is passed straight through.
 * Returns an uninstall function. Installing twice replaces the first.
 */
export function installWriteGuard(mode: GuardMode, deps: GuardDeps, proto: Proto = (mongoose.mongo.Collection as unknown as { prototype: Proto }).prototype): () => void {
	(proto[GUARD] as (() => void) | undefined)?.();
	const originals = new Map<string, any>();
	const check = (coll: Proto, op: string): WriteRecord | null => {
		const db = String(coll?.dbName ?? '');
		if (db === FLOOR_DB_NAME) return null;
		const r: WriteRecord = { db, collection: String(coll?.collectionName ?? '?'), op, source: deps.source() ?? stackSource(), at: new Date(), refused: mode === 'refuse' };
		try {
			deps.record(r);
		} catch {
			/* never blocks a write */
		}
		return r;
	};
	for (const op of [...WRITE_METHODS, 'aggregate']) {
		const orig = proto[op];
		if (typeof orig !== 'function') continue;
		originals.set(op, orig);
		proto[op] =
			op === 'aggregate'
				? function (this: Proto, ...args: any[]) {
						if (isAggregateWrite(args[0])) {
							const r = check(this, 'aggregate');
							if (r?.refused) throw new AtlasWriteRefused(r);
						}
						return orig.apply(this, args);
					}
				: function (this: Proto, ...args: any[]) {
						const r = check(this, op);
						if (r?.refused) return Promise.reject(new AtlasWriteRefused(r));
						return orig.apply(this, args);
					};
	}
	const uninstall = () => {
		for (const [op, fn] of originals) proto[op] = fn;
		if (proto[GUARD] === uninstall) delete proto[GUARD];
	};
	proto[GUARD] = uninstall;
	return uninstall;
}

// ── the record sink: the floor's local database and the console ─────────────

/** Saves records to the local floor_write_log; keeps them in memory while it is down. */
export class WriteLogSink {
	private unsaved: WriteRecord[] = [];
	private printed = new Map<string, number>();
	private lastPrune = 0;
	dropped = 0;

	constructor(
		private readonly localDb: () => FloorDb | null,
		private readonly now: () => number = Date.now
	) {}

	get pending(): number {
		return this.unsaved.length;
	}

	record(r: WriteRecord): void {
		const key = `${r.collection}|${r.op}|${r.source}`;
		const last = this.printed.get(key) ?? 0;
		if (this.now() - last >= CONSOLE_EVERY_MS) {
			this.printed.set(key, this.now());
			console.warn(`[floor write guard] ${r.refused ? 'refused' : 'atlas write'}: ${r.collection}.${r.op} from ${r.source}`);
		}
		this.unsaved.push(r);
		if (this.unsaved.length > MAX_UNSAVED) {
			this.unsaved.shift();
			this.dropped++;
		}
		void this.flush();
	}

	async flush(): Promise<void> {
		const db = this.localDb();
		if (!db || !this.unsaved.length) return;
		const batch = this.unsaved.splice(0, this.unsaved.length);
		try {
			await writable(db, WRITE_LOG).insertMany(batch.map((r) => ({ _id: crypto.randomUUID(), ...r })), { ordered: false });
		} catch {
			this.unsaved.unshift(...batch.slice(0, MAX_UNSAVED - this.unsaved.length));
			return;
		}
		if (this.now() - this.lastPrune >= PRUNE_EVERY_MS) {
			this.lastPrune = this.now();
			await pruneWriteLog(db, new Date(this.now())).catch(() => {});
		}
	}
}

/** Deletes records older than WRITE_LOG_DAYS (no index needed). */
export async function pruneWriteLog(db: FloorDb, now = new Date()): Promise<void> {
	await writable(db, WRITE_LOG).deleteMany({ at: { $lt: new Date(now.getTime() - WRITE_LOG_DAYS * DAY_MS) } });
}

export interface WriteSummary {
	enabled: boolean;
	mode: GuardMode | null;
	hours?: number;
	since?: string;
	total?: number;
	refused?: number;
	unsaved?: number;
	rows?: { collection: string; op: string; source: string; count: number; refused: number; lastAt: string }[];
}

/** Counts by collection, op and source for the last `hours`, most first. */
export async function summarizeWrites(db: FloorDb, hours: number, now = new Date()): Promise<Required<Pick<WriteSummary, 'since' | 'total' | 'refused' | 'rows'>>> {
	const since = new Date(now.getTime() - hours * 3_600_000);
	const rows = await writable(db, WRITE_LOG)
		.find({ at: { $gte: since } }, { projection: { collection: 1, op: 1, source: 1, at: 1, refused: 1 }, limit: 200_000 })
		.toArray();
	const groups = new Map<string, { collection: string; op: string; source: string; count: number; refused: number; lastAt: number }>();
	for (const r of rows) {
		const key = `${r.collection}|${r.op}|${r.source}`;
		const at = new Date(r.at).getTime();
		const g = groups.get(key) ?? { collection: String(r.collection), op: String(r.op), source: String(r.source), count: 0, refused: 0, lastAt: 0 };
		g.count++;
		if (r.refused) g.refused++;
		if (at > g.lastAt) g.lastAt = at;
		groups.set(key, g);
	}
	const out = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 500);
	return {
		since: since.toISOString(),
		total: rows.length,
		refused: out.reduce((n, g) => n + g.refused, 0),
		rows: out.map((g) => ({ ...g, lastAt: new Date(g.lastAt).toISOString() }))
	};
}

// ── the floor's one guard ───────────────────────────────────────────────────

const SINK = Symbol.for('bims.floor.writeLogSink');
type Holder = { [SINK]?: WriteLogSink };

/** hooks.server.ts init on the floor: installs the guard when FLOOR_ATLAS_WRITES asks for it. */
export async function installWriteGuardFromEnv(e: Env = env): Promise<GuardMode | null> {
	const mode = guardModeOf(e);
	if (!mode) return null;
	const [{ floorRuntime }, { currentArmActor }] = await Promise.all([floorRuntimeModule(e), import('$lib/server/robot-arm-move-log')]);
	const g = globalThis as Holder;
	const sink = (g[SINK] ??= new WriteLogSink(() => floorRuntime(e)?.local() ?? null));
	installWriteGuard(mode, { record: (r) => sink.record(r), source: () => currentArmActor()?.from ?? null });
	console.log(`[floor] Atlas write guard on: ${mode}`);
	return mode;
}

/** GET /api/agent/floor/writes. */
export async function writeSummary(hoursRaw: unknown, e: Env = env): Promise<WriteSummary> {
	const mode = guardModeOf(e);
	if (!floorEnabled(e)) return { enabled: false, mode: null };
	const n = Number(hoursRaw);
	const hours = Number.isFinite(n) && n > 0 ? Math.min(n, WRITE_LOG_DAYS * 24) : 24;
	const sink = (globalThis as Holder)[SINK];
	await sink?.flush();
	const db = (await floorRuntimeRef(e))?.local() ?? null;
	if (!db) return { enabled: true, mode, hours, unsaved: sink?.pending ?? 0 };
	return { enabled: true, mode, hours, ...(await summarizeWrites(db, hours)), unsaved: sink?.pending ?? 0 };
}
