/**
 * An in-memory stand-in for the few Mongoose calls the goals and list services
 * make, for unit tests only. The real service code runs; only the database is
 * replaced: `vi.mock('$lib/server/db', async () => (await import('$lib/server/goals/test-db')).mockDb())`.
 */
export const mem = {
	tasks: [] as any[],
	goals: [] as any[],
	users: [] as any[],
	plans: [] as any[],
	settings: [] as any[],
	audits: [] as any[],
	n: 0,
	num: 400,
	goalNum: 0
};

export function resetMem(seed: Partial<typeof mem> = {}) {
	Object.assign(mem, { tasks: [], goals: [], users: [], plans: [], settings: [], audits: [], n: 0, num: 400, goalNum: 0 }, seed);
}

const get = (doc: any, path: string) => path.split('.').reduce((o: any, p) => (o == null ? undefined : o[p]), doc);
const cmp = (v: any) => (v instanceof Date ? v.getTime() : v);

function test(value: any, cond: any): boolean {
	if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond) && !(cond instanceof RegExp)) {
		return Object.entries(cond).every(([op, arg]: [string, any]) => {
			if (op === '$ne') return (value ?? null) !== (arg ?? null);
			if (op === '$in') return arg.some((a: any) => (a ?? null) === (value ?? null));
			if (op === '$nin') return !arg.some((a: any) => (a ?? null) === (value ?? null));
			if (op === '$exists') return (value !== undefined) === arg;
			if (op === '$gte') return value != null && cmp(value) >= cmp(arg);
			if (op === '$gt') return value != null && cmp(value) > cmp(arg);
			if (op === '$lt') return value != null && cmp(value) < cmp(arg);
			if (op === '$elemMatch') return Array.isArray(value) && value.some((v) => matches(v, arg));
			throw new Error(`operator ${op} is not in the stand-in`);
		});
	}
	return (value ?? null) === (cond ?? null);
}
export function matches(doc: any, q: any): boolean {
	return Object.entries(q ?? {}).every(([k, cond]: [string, any]) => (k === '$or' ? cond.some((c: any) => matches(doc, c)) : test(get(doc, k), cond)));
}

function chain(rows: any[], one: boolean): any {
	let out = rows;
	let cap = Infinity;
	const api: any = {
		select: () => api,
		slice: () => api,
		limit: (n: number) => {
			cap = n;
			return api;
		},
		sort: (s: Record<string, 1 | -1>) => {
			const [[k, dir]] = Object.entries(s);
			out = [...out].sort((a, b) => (cmp(get(a, k) ?? 0) < cmp(get(b, k) ?? 0) ? -dir : cmp(get(a, k) ?? 0) > cmp(get(b, k) ?? 0) ? dir : 0));
			return api;
		},
		lean: async () => structuredClone(one ? (out[0] ?? null) : out.slice(0, cap)),
		then: (res: any, rej: any) => api.lean().then(res, rej)
	};
	return api;
}

function setPath(doc: any, path: string, v: any) {
	const parts = path.split('.');
	let o = doc;
	for (const p of parts.slice(0, -1)) o = o[p] ??= {};
	if (v === undefined) delete o[parts.at(-1)!];
	else o[parts.at(-1)!] = v;
}

function apply(doc: any, u: any) {
	for (const [k, v] of Object.entries(u.$set ?? {})) setPath(doc, k, v);
	for (const k of Object.keys(u.$unset ?? {})) setPath(doc, k, undefined);
	for (const [k, v] of Object.entries(u.$push ?? {})) (doc[k] ??= []).push(v);
	for (const [k, v] of Object.entries(u.$inc ?? {})) setPath(doc, k, (get(doc, k) ?? 0) + (v as number));
	doc.updatedAt = doc.updatedAt ?? new Date();
}

function collection(rows: () => any[], defaults: (doc: any) => any = (d) => d) {
	return {
		findById: (id: string) => chain(rows().filter((t) => t._id === id), true),
		findOne: (q: any) => chain(rows().filter((t) => matches(t, q)), true),
		find: (q: any = {}) => chain(rows().filter((t) => matches(t, q)), false),
		distinct: async (field: string, q: any = {}) => [...new Set(rows().filter((t) => matches(t, q)).map((t) => get(t, field)))],
		countDocuments: async (q: any = {}) => rows().filter((t) => matches(t, q)).length,
		create: async (doc: any) => {
			const row = defaults({ createdAt: new Date(), updatedAt: new Date(), ...structuredClone(doc) });
			rows().push(row);
			return row;
		},
		updateOne: async (q: any, u: any, opts: any = {}) => {
			let t = rows().find((x) => matches(x, q));
			if (!t && opts.upsert) {
				t = { _id: q._id };
				rows().push(t);
			}
			if (t) apply(t, u);
		},
		bulkWrite: async (ops: any[]) => {
			for (const op of ops) {
				const t = rows().find((x) => matches(x, op.updateOne.filter));
				if (t) apply(t, op.updateOne.update);
			}
		}
	};
}

export function mockDb() {
	return {
		connectDB: async () => {},
		generateId: () => `id${++mem.n}`,
		nextTrackingNumber: async (seq = 'task') => (seq === 'goal' ? `GOAL-${String(++mem.goalNum).padStart(3, '0')}` : `TASK-${++mem.num}`),
		AuditLog: { create: async (row: any) => mem.audits.push(row) },
		KanbanPeopleBoard: { findById: () => chain([], true) },
		User: collection(() => mem.users),
		KanbanTask: collection(
			() => mem.tasks,
			(d) => ({ archived: false, ...d })
		),
		Goal: collection(() => mem.goals),
		PlanningDocument: collection(() => mem.plans),
		HubSetting: collection(() => mem.settings)
	};
}
