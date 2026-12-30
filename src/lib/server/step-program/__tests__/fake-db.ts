/**
 * A tiny in-memory stand-in for the Mongoose models the Step Program server
 * uses, for unit tests (no database). Supports the query and update shapes
 * this folder sends: equality / $in / $nin / $ne / $lt / $lte / $gt / $gte /
 * $exists / $regex / $or / $and filters on dot paths; $set (incl. numeric indexes and
 * one `$[name]` array filter), $inc, $max, $push, $addToSet, $pull (by match),
 * $unset, $setOnInsert; upsert; find / findOne / findById chains with select, sort,
 * limit, lean; findByIdAndUpdate; deleteOne; insertMany with duplicate-key errors like the driver's.
 * Not a Mongo: just enough to exercise the real code paths.
 */
type Doc = Record<string, any>;

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

export function getPath(doc: any, path: string): any {
	let cur = doc;
	for (const k of path.split('.')) {
		if (cur == null) return undefined;
		cur = cur[k];
	}
	return cur;
}

function setPath(doc: any, path: string, value: any): void {
	const keys = path.split('.');
	let cur = doc;
	for (let i = 0; i < keys.length - 1; i++) {
		const k = keys[i];
		if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = /^\d+$/.test(keys[i + 1]) ? [] : {};
		cur = cur[k];
	}
	cur[keys[keys.length - 1]] = value;
}

function unsetPath(doc: any, path: string): void {
	const keys = path.split('.');
	const parent = getPath(doc, keys.slice(0, -1).join('.')) ?? (keys.length === 1 ? doc : undefined);
	if (parent && typeof parent === 'object') delete parent[keys[keys.length - 1]];
}

const isOps = (v: any) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && Object.keys(v).some((k) => k.startsWith('$'));
const cmp = (a: any, b: any) => (a instanceof Date ? a.getTime() : a) - (b instanceof Date ? b.getTime() : b);
const eq = (a: any, b: any) => {
	if (a instanceof Date || b instanceof Date) return a != null && b != null && new Date(a).getTime() === new Date(b).getTime();
	return a === b;
};

function matchValue(v: any, cond: any): boolean {
	if (isOps(cond)) {
		for (const [op, arg] of Object.entries(cond)) {
			if (op === '$in' && !(arg as any[]).some((x) => (Array.isArray(v) ? v.some((y) => eq(y, x)) : eq(v ?? null, x)))) return false;
			if (op === '$nin' && (arg as any[]).some((x) => eq(v ?? null, x))) return false;
			if (op === '$ne' && (Array.isArray(v) ? v.some((y) => eq(y, arg)) : eq(v ?? null, arg))) return false;
			if (op === '$lt' && !(v != null && cmp(v, arg) < 0)) return false;
			if (op === '$lte' && !(v != null && cmp(v, arg) <= 0)) return false;
			if (op === '$gt' && !(v != null && cmp(v, arg) > 0)) return false;
			if (op === '$gte' && !(v != null && cmp(v, arg) >= 0)) return false;
			if (op === '$exists' && (v !== undefined) !== !!arg) return false;
			if (op === '$regex' && !(typeof v === 'string' && new RegExp(arg as string).test(v))) return false;
		}
		return true;
	}
	if (cond === null) return v == null;
	if (Array.isArray(v) && !Array.isArray(cond)) return v.some((y) => eq(y, cond));
	return eq(v, cond);
}

export function matches(doc: Doc, filter: Doc = {}): boolean {
	for (const [k, cond] of Object.entries(filter)) {
		if (k === '$or') {
			if (!(cond as Doc[]).some((f) => matches(doc, f))) return false;
		} else if (k === '$and') {
			if (!(cond as Doc[]).every((f) => matches(doc, f))) return false;
		} else if (!matchValue(getPath(doc, k), cond)) return false;
	}
	return true;
}

function project(doc: Doc, select?: string): Doc {
	if (!select) return clone(doc);
	const fields = select.split(/\s+/).filter(Boolean);
	if (fields.every((f) => f.startsWith('-'))) {
		const out = clone(doc);
		for (const f of fields) unsetPath(out, f.slice(1));
		return out;
	}
	const out: Doc = { _id: doc._id };
	for (const f of fields) {
		const v = getPath(doc, f);
		if (v !== undefined) setPath(out, f, clone(v));
	}
	return out;
}

class Query<T> implements PromiseLike<T> {
	private _select?: string;
	private _sort?: Record<string, number>;
	private _limit?: number;
	constructor(
		private run: (o: { select?: string; sort?: Record<string, number>; limit?: number }) => T,
		private single: boolean
	) {}
	select(s: string) {
		this._select = s;
		return this;
	}
	sort(s: Record<string, number>) {
		this._sort = s;
		return this;
	}
	limit(n: number) {
		this._limit = n;
		return this;
	}
	lean() {
		return Promise.resolve(this.run({ select: this._select, sort: this._sort, limit: this._limit }));
	}
	then<A, B>(ok?: ((v: T) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
		return this.lean().then(ok, bad);
	}
	get isSingle() {
		return this.single;
	}
}

export class FakeModel {
	docs = new Map<string, Doc>();
	calls: { op: string; args: unknown[] }[] = [];
	failNext: Partial<Record<string, Error>> = {};
	constructor(public name: string) {}

	reset(rows: Doc[] = []) {
		this.docs.clear();
		this.calls = [];
		this.failNext = {};
		for (const r of rows) this.docs.set(String(r._id), clone(r));
	}
	all(): Doc[] {
		return [...this.docs.values()].map(clone);
	}
	get(id: string): Doc | undefined {
		return clone(this.docs.get(id));
	}
	private maybeFail(op: string) {
		const e = this.failNext[op];
		if (e) {
			delete this.failNext[op];
			throw e;
		}
	}
	private list(filter: Doc, o: { sort?: Record<string, number>; limit?: number }): Doc[] {
		let rows = [...this.docs.values()].filter((d) => matches(d, filter));
		if (o.sort) {
			const keys = Object.entries(o.sort);
			rows = rows.sort((a, b) => {
				for (const [k, dir] of keys) {
					const x = getPath(a, k);
					const y = getPath(b, k);
					if (x == null && y == null) continue;
					if (x == null) return -dir;
					if (y == null) return dir;
					const c = typeof x === 'string' ? x.localeCompare(y) : cmp(x, y);
					if (c) return c * dir;
				}
				return 0;
			});
		}
		return o.limit ? rows.slice(0, o.limit) : rows;
	}
	find(filter: Doc = {}) {
		this.calls.push({ op: 'find', args: [filter] });
		return new Query((o) => this.list(filter, o).map((d) => project(d, o.select)), false);
	}
	findOne(filter: Doc = {}) {
		this.calls.push({ op: 'findOne', args: [filter] });
		return new Query((o) => {
			const d = this.list(filter, o)[0];
			return d ? project(d, o.select) : null;
		}, true);
	}
	findById(id: unknown) {
		this.calls.push({ op: 'findById', args: [id] });
		return new Query((o) => {
			const d = this.docs.get(String(id));
			return d ? project(d, o.select) : null;
		}, true);
	}
	async exists(filter: Doc) {
		const d = this.list(filter, {})[0];
		return d ? { _id: d._id } : null;
	}
	async countDocuments(filter: Doc) {
		return this.list(filter, {}).length;
	}
	async create(input: Doc | Doc[]) {
		this.maybeFail('create');
		this.calls.push({ op: 'create', args: [input] });
		const arr = Array.isArray(input) ? input : [input];
		for (const d of arr) {
			const id = String(d._id);
			if (this.docs.has(id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
			this.docs.set(id, { createdAt: new Date(), updatedAt: new Date(), ...clone(d) });
		}
		return Array.isArray(input) ? input : input;
	}
	async insertMany(input: Doc[], _opts?: unknown) {
		this.maybeFail('insertMany');
		this.calls.push({ op: 'insertMany', args: [input] });
		const writeErrors: { index: number; code: number }[] = [];
		input.forEach((d, index) => {
			const id = String(d._id);
			if (this.docs.has(id)) writeErrors.push({ index, code: 11000 });
			else this.docs.set(id, clone(d));
		});
		if (writeErrors.length) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000, writeErrors });
		return input;
	}
	private apply(doc: Doc, update: Doc, opts: { arrayFilters?: Doc[] } = {}, inserting = false): boolean {
		const before = JSON.stringify(doc);
		const hasOps = Object.keys(update).some((k) => k.startsWith('$'));
		const set = hasOps ? update.$set ?? {} : update;
		for (const [k, v] of Object.entries(set as Doc)) {
			const m = /^(.*)\.\$\[(\w+)\]\.(.*)$/.exec(k);
			if (m) {
				const arr = getPath(doc, m[1]) ?? [];
				const cond = Object.fromEntries(
					Object.entries((opts.arrayFilters ?? []).find((f) => Object.keys(f).some((x) => x.startsWith(`${m[2]}.`))) ?? {}).map(([x, c]) => [x.slice(m[2].length + 1), c])
				);
				for (const el of arr) if (matches(el, cond)) setPath(el, m[3], clone(v));
			} else setPath(doc, k, clone(v));
		}
		if (inserting) for (const [k, v] of Object.entries((update.$setOnInsert ?? {}) as Doc)) setPath(doc, k, clone(v));
		for (const [k, v] of Object.entries((update.$inc ?? {}) as Doc)) setPath(doc, k, (Number(getPath(doc, k)) || 0) + Number(v));
		for (const [k, v] of Object.entries((update.$max ?? {}) as Doc)) {
			const cur = getPath(doc, k);
			if (cur == null || cmp(v, cur) > 0) setPath(doc, k, v);
		}
		for (const [k, v] of Object.entries((update.$push ?? {}) as Doc)) {
			const arr = getPath(doc, k) ?? [];
			arr.push(clone(v));
			setPath(doc, k, arr);
		}
		for (const [k, v] of Object.entries((update.$addToSet ?? {}) as Doc)) {
			const arr = getPath(doc, k) ?? [];
			if (!arr.some((x: any) => eq(x, v))) arr.push(clone(v));
			setPath(doc, k, arr);
		}
		for (const [k, v] of Object.entries((update.$pull ?? {}) as Doc)) {
			const arr = getPath(doc, k);
			if (Array.isArray(arr)) setPath(doc, k, arr.filter((x: any) => !(isOps(v) || (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) ? matches(x, v) : eq(x, v))));
		}
		for (const k of Object.keys((update.$unset ?? {}) as Doc)) unsetPath(doc, k);
		return JSON.stringify(doc) !== before;
	}
	async updateOne(filter: Doc, update: Doc, opts: { upsert?: boolean; arrayFilters?: Doc[]; strict?: boolean } = {}) {
		this.maybeFail('updateOne');
		this.calls.push({ op: 'updateOne', args: [filter, update, opts] });
		const d = this.list(filter, {})[0];
		if (!d) {
			if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
			const seed: Doc = {};
			for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !isOps(v)) setPath(seed, k, v);
			this.apply(seed, update, opts, true);
			this.docs.set(String(seed._id), seed);
			return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
		}
		const changed = this.apply(d, update, opts);
		return { matchedCount: 1, modifiedCount: changed ? 1 : 0 };
	}
	async updateMany(filter: Doc, update: Doc) {
		this.calls.push({ op: 'updateMany', args: [filter, update] });
		let n = 0;
		for (const d of this.list(filter, {})) if (this.apply(d, update)) n++;
		return { matchedCount: n, modifiedCount: n };
	}
	findOneAndUpdate(filter: Doc, update: Doc, opts: { new?: boolean } = {}) {
		this.calls.push({ op: 'findOneAndUpdate', args: [filter, update] });
		return new Query(() => {
			const d = this.list(filter, {})[0];
			if (!d) return null;
			const before = clone(d);
			this.apply(d, update);
			return opts.new ? clone(d) : before;
		}, true);
	}
	findByIdAndUpdate(id: unknown, update: Doc, opts: { new?: boolean } = {}) {
		return this.findOneAndUpdate({ _id: String(id) }, update, opts);
	}
	async deleteOne(filter: Doc) {
		this.calls.push({ op: 'deleteOne', args: [filter] });
		const d = this.list(filter, {})[0];
		if (!d) return { deletedCount: 0 };
		this.docs.delete(String(d._id));
		return { deletedCount: 1 };
	}
	async bulkWrite() {
		return { modifiedCount: 0 };
	}
}

/** Fresh models by name, for vi.mock('$lib/server/db'). */
export function fakeModels(names: string[]): Record<string, FakeModel> {
	return Object.fromEntries(names.map((n) => [n, new FakeModel(n)]));
}
