/**
 * The floor's local MongoDB (a one-node replica set, so transactions and change
 * streams work) and the Atlas source the mirror reads.
 *
 * Both are reached through the small collection shape below, so the mirror and
 * the outbox run the same against the real driver and the tests' in-memory fake.
 *
 * Writes to a mirrored collection are refused in code: floor code gets a
 * collection for writing only through `writable()`, which throws for a mirrored
 * name. Only the mirror's own applier holds the key that opens them for writing.
 */
import mongoose from 'mongoose';
import { FLOOR_DB_NAME } from './config';
import { MIRROR_NAMES } from './mirror-spec';

export type Doc = Record<string, any>;

export interface FindOpts {
	projection?: Doc;
	sort?: Doc;
	limit?: number;
	session?: unknown;
}

/** The slice of the driver's Collection the floor uses. */
export interface CollLike {
	find(filter: Doc, opts?: FindOpts): { toArray(): Promise<Doc[]> };
	findOne(filter: Doc, opts?: FindOpts): Promise<Doc | null>;
	countDocuments(filter: Doc, opts?: { session?: unknown }): Promise<number>;
	insertOne(doc: Doc, opts?: { session?: unknown }): Promise<unknown>;
	insertMany(docs: Doc[], opts?: { session?: unknown; ordered?: boolean }): Promise<unknown>;
	updateOne(filter: Doc, update: Doc, opts?: { upsert?: boolean; session?: unknown }): Promise<{ modifiedCount?: number; upsertedCount?: number; matchedCount?: number }>;
	findOneAndUpdate(filter: Doc, update: Doc, opts?: { upsert?: boolean; session?: unknown; returnDocument?: 'before' | 'after' }): Promise<Doc | null>;
	replaceOne(filter: Doc, doc: Doc, opts?: { upsert?: boolean; session?: unknown }): Promise<unknown>;
	deleteOne(filter: Doc, opts?: { session?: unknown }): Promise<unknown>;
	deleteMany(filter: Doc, opts?: { session?: unknown }): Promise<unknown>;
}

/** The slice of a driver ChangeStream the mirror uses. */
export interface StreamLike {
	tryNext(): Promise<Doc | null>;
	close(): Promise<void>;
	readonly resumeToken: unknown;
}

export interface WatchOpts {
	resumeAfter?: unknown;
	maxAwaitTimeMS?: number;
}

/** The Atlas side, read only: find, watch and the cluster time. */
export interface SourceDb {
	collection(name: string): Pick<CollLike, 'find' | 'findOne' | 'countDocuments'>;
	watch(name: string, pipeline: Doc[], opts: WatchOpts): StreamLike;
	close(): Promise<void>;
}

/** The local side. */
export interface FloorDb {
	collection(name: string): CollLike;
	/** Runs fn in one transaction (one-node replica set). */
	withTransaction<T>(fn: (session: unknown) => Promise<T>): Promise<T>;
	isConnected(): boolean;
	close(): Promise<void>;
}

/** Collections the floor holds as read-only copies of the cloud's. */
export const MIRRORED_NAMES: ReadonlySet<string> = new Set(MIRROR_NAMES);

export class FloorMirrorWriteError extends Error {
	constructor(name: string) {
		super(`${name} is a read-only copy of the cloud on the floor; writes are refused.`);
		this.name = 'FloorMirrorWriteError';
	}
}

/** A floor-owned collection for writing. A mirrored collection is refused. */
export function writable(db: FloorDb, name: string): CollLike {
	if (MIRRORED_NAMES.has(name)) throw new FloorMirrorWriteError(name);
	return db.collection(name);
}

const READ_METHODS = new Set(['find', 'findOne', 'countDocuments']);

/** A mirrored collection for reading: every write method throws. */
export function readOnly(db: FloorDb, name: string): Pick<CollLike, 'find' | 'findOne' | 'countDocuments'> {
	const coll = db.collection(name);
	return new Proxy(coll, {
		get(target, prop, recv) {
			const v = Reflect.get(target, prop, recv);
			if (typeof v !== 'function') return v;
			if (typeof prop === 'string' && !READ_METHODS.has(prop)) {
				return () => {
					throw new FloorMirrorWriteError(name);
				};
			}
			return v.bind(target);
		}
	});
}

const APPLIER_KEY = Symbol('floor-mirror-applier');
/** The mirror applier's key (mirror.ts only). */
export const mirrorApplierKey = APPLIER_KEY;

/** A mirrored collection for writing: only with the applier's key. */
export function mirrorWritable(db: FloorDb, name: string, key: symbol): CollLike {
	if (key !== APPLIER_KEY) throw new FloorMirrorWriteError(name);
	return db.collection(name);
}

// ── the real driver ─────────────────────────────────────────────────────────

const SHORT = { serverSelectionTimeoutMS: 3_000, connectTimeoutMS: 3_000, socketTimeoutMS: 45_000 };

/** Opens the local database. Resolves once connected; rejects when it cannot be reached. */
export async function openLocalDb(uri: string): Promise<FloorDb> {
	const conn = mongoose.createConnection(uri, { ...SHORT, dbName: FLOOR_DB_NAME, maxPoolSize: 10, autoIndex: false, autoCreate: false });
	await conn.asPromise();
	return {
		collection: (name) => conn.db!.collection(name) as unknown as CollLike,
		async withTransaction<T>(fn: (session: unknown) => Promise<T>): Promise<T> {
			const session = await conn.startSession();
			try {
				let out: T | undefined;
				await session.withTransaction(async () => {
					out = await fn(session);
				});
				return out as T;
			} finally {
				await session.endSession();
			}
		},
		isConnected: () => conn.readyState === 1,
		close: () => conn.close()
	};
}

/** Opens the Atlas source for the mirror. Only reads are ever sent through it. */
export async function openSourceDb(uri: string): Promise<SourceDb> {
	const conn = mongoose.createConnection(uri, { serverSelectionTimeoutMS: 15_000, connectTimeoutMS: 15_000, socketTimeoutMS: 45_000, maxPoolSize: 5, autoIndex: false, autoCreate: false });
	await conn.asPromise();
	const db = () => conn.db!;
	return {
		collection: (name) => db().collection(name) as unknown as CollLike,
		watch: (name, pipeline, opts) =>
			db()
				.collection(name)
				.watch(pipeline, { fullDocument: 'updateLookup', ...opts } as never) as unknown as StreamLike,
		close: () => conn.close()
	};
}
