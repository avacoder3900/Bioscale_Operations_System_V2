/**
 * In-memory stand-ins for the floor's local database and the Atlas source
 * (tests only). Filters use the step-program fake's matcher; updates support
 * $set, $inc and upsert; a transaction rolls every collection back on a throw.
 */
import { matches, getPath } from '$lib/server/step-program/__tests__/fake-db';
import type { CollLike, Doc, FindOpts, FloorDb, SourceDb, StreamLike, WatchOpts } from '../db';

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

/** $set on a dot path, as MongoDB does (objects made on the way). */
function setPath(doc: Doc, path: string, value: unknown): void {
	const keys = path.split('.');
	let cur = doc;
	for (let i = 0; i < keys.length - 1; i++) {
		if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
		cur = cur[keys[i]];
	}
	cur[keys[keys.length - 1]] = value;
}

function project(doc: Doc, projection?: Doc): Doc {
	if (!projection || !Object.keys(projection).length) return clone(doc);
	const vals = Object.entries(projection);
	if (vals.every(([k, v]) => v === 0 || k === '_id')) {
		const out = clone(doc);
		for (const [k, v] of vals) if (v === 0) delete out[k];
		return out;
	}
	const out: Doc = { _id: doc._id };
	for (const [k, v] of vals) if (v && doc[k.split('.')[0]] !== undefined) out[k.split('.')[0]] = clone(doc[k.split('.')[0]]);
	return out;
}

const cmp = (a: any, b: any) => {
	const x = a instanceof Date ? a.getTime() : a;
	const y = b instanceof Date ? b.getTime() : b;
	return x < y ? -1 : x > y ? 1 : 0;
};

export class DupKeyError extends Error {
	code = 11000;
}

export class FakeColl implements CollLike {
	docs = new Map<string, Doc>();
	writes = 0;
	finds = 0;
	constructor(public name: string) {}

	rows(): Doc[] {
		return [...this.docs.values()].map(clone);
	}
	private list(filter: Doc, opts: FindOpts = {}): Doc[] {
		let out = [...this.docs.values()].filter((d) => matches(d, filter));
		if (opts.sort) {
			const [[k, dir]] = Object.entries(opts.sort);
			out.sort((a, b) => cmp(getPath(a, k), getPath(b, k)) * (dir < 0 ? -1 : 1));
		}
		if (opts.limit) out = out.slice(0, opts.limit);
		return out.map((d) => project(d, opts.projection));
	}
	find(filter: Doc, opts?: FindOpts) {
		this.finds++;
		const rows = this.list(filter, opts);
		return { toArray: async () => rows };
	}
	async findOne(filter: Doc, opts?: FindOpts) {
		return this.list(filter, { ...opts, limit: 1 })[0] ?? null;
	}
	async countDocuments(filter: Doc) {
		return this.list(filter).length;
	}
	async insertOne(doc: Doc) {
		const id = String(doc._id);
		if (this.docs.has(id)) throw new DupKeyError(`E11000 duplicate key ${this.name} ${id}`);
		this.docs.set(id, clone(doc));
		this.writes++;
		return {};
	}
	async insertMany(docs: Doc[]) {
		for (const d of docs) await this.insertOne(d);
		return {};
	}
	private apply(doc: Doc, update: Doc) {
		for (const [op, args] of Object.entries(update)) {
			for (const [k, v] of Object.entries(args as Doc)) {
				if (op === '$set') setPath(doc, k, clone(v));
				else if (op === '$inc') setPath(doc, k, (Number(getPath(doc, k)) || 0) + Number(v));
				else throw new Error(`fake: ${op} not supported`);
			}
		}
	}
	private seed(filter: Doc): Doc {
		return Object.fromEntries(Object.entries(filter).filter(([, v]) => typeof v !== 'object' || v === null));
	}
	async updateOne(filter: Doc, update: Doc, opts: { upsert?: boolean } = {}) {
		this.writes++;
		const hit = [...this.docs.values()].find((d) => matches(d, filter));
		if (hit) {
			this.apply(hit, update);
			return { matchedCount: 1, modifiedCount: 1 };
		}
		if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
		const d = this.seed(filter);
		this.apply(d, update);
		this.docs.set(String(d._id), d);
		return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
	}
	async findOneAndUpdate(filter: Doc, update: Doc, opts: { upsert?: boolean; returnDocument?: 'before' | 'after' } = {}) {
		await this.updateOne(filter, update, opts);
		return this.findOne(filter);
	}
	async replaceOne(filter: Doc, doc: Doc, opts: { upsert?: boolean } = {}) {
		this.writes++;
		const hit = [...this.docs.values()].find((d) => matches(d, filter));
		if (!hit && !opts.upsert) return {};
		const id = hit ? String(hit._id) : String(doc._id ?? filter._id);
		this.docs.set(id, clone({ ...doc, _id: doc._id ?? filter._id }));
		return {};
	}
	async deleteOne(filter: Doc) {
		this.writes++;
		const hit = [...this.docs.values()].find((d) => matches(d, filter));
		if (hit) this.docs.delete(String(hit._id));
		return {};
	}
	async deleteMany(filter: Doc) {
		this.writes++;
		for (const d of [...this.docs.values()]) if (matches(d, filter)) this.docs.delete(String(d._id));
		return {};
	}
}

export class FakeFloorDb implements FloorDb {
	colls = new Map<string, FakeColl>();
	connected = true;
	transactions = 0;
	collection(name: string): FakeColl {
		let c = this.colls.get(name);
		if (!c) {
			c = new FakeColl(name);
			this.colls.set(name, c);
		}
		return c;
	}
	async withTransaction<T>(fn: (session: unknown) => Promise<T>): Promise<T> {
		this.transactions++;
		const snap = new Map([...this.colls].map(([k, c]) => [k, new Map([...c.docs].map(([id, d]) => [id, clone(d)]))]));
		try {
			return await fn({ fake: true });
		} catch (e) {
			for (const [k, c] of this.colls) c.docs = snap.get(k) ?? new Map();
			throw e;
		}
	}
	isConnected() {
		return this.connected;
	}
	async close() {
		this.connected = false;
	}
}

/** A change stream that hands out queued events, then null (an idle getMore). */
export class FakeStream implements StreamLike {
	queue: (Doc | Error)[] = [];
	closed = false;
	resumeToken: unknown = null;
	onEmpty: (() => void) | null = null;
	async tryNext(): Promise<Doc | null> {
		const ev = this.queue.shift();
		if (ev instanceof Error) throw ev;
		if (!ev) {
			this.onEmpty?.();
			return null;
		}
		this.resumeToken = ev._id;
		return ev;
	}
	async close() {
		this.closed = true;
	}
}

export class FakeSource implements SourceDb {
	db = new FakeFloorDb();
	opened: { name: string; pipeline: Doc[]; opts: WatchOpts; stream: FakeStream }[] = [];
	/** Thrown by the next watch's first tryNext (one per entry). */
	openErrors: Error[] = [];
	/** Events the next opened stream starts with. */
	nextEvents: Doc[] = [];
	/** Given to every opened stream: called on an idle read. */
	onEmpty: (() => void) | null = null;
	collection(name: string) {
		return this.db.collection(name);
	}
	watch(name: string, pipeline: Doc[], opts: WatchOpts): StreamLike {
		const stream = new FakeStream();
		stream.onEmpty = this.onEmpty;
		const err = this.openErrors.shift();
		if (err) stream.queue.push(err);
		stream.queue.push(...this.nextEvents.splice(0));
		this.opened.push({ name, pipeline, opts, stream });
		return stream;
	}
	async close() {}
}
