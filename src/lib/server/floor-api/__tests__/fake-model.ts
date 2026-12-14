/**
 * An in-memory stand-in for a Mongoose model, the slice the floor API helpers use
 * (tests only). Every filter it is given is recorded, so tests can prove the
 * helpers only ever address one record by _id.
 */
import type { ModelLike } from '../helpers';

type Doc = Record<string, any>;
const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

function getPath(doc: Doc, path: string): any {
	return path.split('.').reduce((cur: any, k) => (cur == null ? undefined : cur[k]), doc);
}
function setPath(doc: Doc, path: string, value: unknown): void {
	const keys = path.split('.');
	let cur = doc;
	for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]] ??= {};
	cur[keys[keys.length - 1]] = value;
}
function unsetPath(doc: Doc, path: string): void {
	const keys = path.split('.');
	const parent = keys.length > 1 ? getPath(doc, keys.slice(0, -1).join('.')) : doc;
	if (parent && typeof parent === 'object') delete parent[keys[keys.length - 1]];
}

export class FakeModel implements ModelLike {
	docs = new Map<string, Doc>();
	filters: Doc[] = [];
	ops: string[] = [];
	/** The options each findOneAndUpdate was called with. */
	updateOptions: Doc[] = [];
	collection: { collectionName: string };
	schema: { path(p: string): unknown; pathType(p: string): string };

	constructor(name: string, paths: string[] = []) {
		this.collection = { collectionName: name };
		const known = new Set(paths);
		this.schema = { path: (p) => (known.has(p) ? {} : undefined), pathType: () => 'adhoc' };
	}

	rows(): Doc[] {
		return [...this.docs.values()].map(clone);
	}

	private hit(filter: Doc): Doc | undefined {
		this.filters.push(clone(filter));
		return this.docs.get(String(filter._id));
	}

	async findOne(filter: Doc): Promise<Doc | null> {
		this.ops.push('findOne');
		const d = this.hit(filter);
		return d ? clone(d) : null;
	}

	async findOneAndUpdate(filter: Doc, update: Doc, options: Doc = {}): Promise<Doc | null> {
		this.ops.push('findOneAndUpdate');
		this.updateOptions.push({ ...options });
		const d = this.hit(filter);
		if (!d) return null;
		for (const [op, args] of Object.entries(update)) {
			for (const [k, v] of Object.entries(args as Doc)) {
				if (op === '$set') setPath(d, k, clone(v));
				else if (op === '$inc') setPath(d, k, (Number(getPath(d, k)) || 0) + Number(v));
				else if (op === '$push') setPath(d, k, [...(getPath(d, k) ?? []), clone(v)]);
				else if (op === '$addToSet') {
					const arr = getPath(d, k) ?? [];
					if (!arr.some((x: unknown) => JSON.stringify(x) === JSON.stringify(v))) setPath(d, k, [...arr, clone(v)]);
				} else if (op === '$unset') unsetPath(d, k);
				else throw new Error(`fake: ${op} not supported`);
			}
		}
		return clone(d);
	}

	async create(docs: Doc[]): Promise<unknown> {
		this.ops.push('create');
		for (const doc of docs) {
			const id = String(doc._id);
			if (this.docs.has(id)) throw Object.assign(new Error(`E11000 duplicate key ${id}`), { code: 11000 });
			this.docs.set(id, clone(JSON.parse(JSON.stringify(doc))));
		}
		return docs;
	}

	snapshot(): Map<string, Doc> {
		return new Map([...this.docs].map(([k, v]) => [k, clone(v)]));
	}
	restore(s: Map<string, Doc>): void {
		this.docs = s;
	}
}
