/**
 * The only write paths a floor API permission has (2026-12-11). They enforce the rules:
 *
 *   - one record per call, addressed by its _id string; no helper takes a filter
 *   - never a delete: archiveById sets archivedAt/archivedBy; restoreById (wave 3) clears them
 *     again and closes the R2 trash rows (restoredAt/restoredBy); nothing ever purges
 *   - an edit keeps the prior value of each changed field in floor_api_history
 *   - updates use $set/$push/$addToSet/$inc, plus only the operators the permission declares
 *   - inserts carry a fixed _id, so a request sent twice inserts once
 *
 * Every helper runs in the request's transaction (one per call), with the
 * acting user from the signed request.
 */
import { generateId } from '../db/utils';
import { FloorApiError, type ExtraOperator, type FloorActor } from './define';

type Doc = Record<string, any>;

/** The slice of a Mongoose model the helpers use (a real model, or a test fake). */
export interface ModelLike {
	modelName?: string;
	collection: { collectionName: string };
	schema?: { path(p: string): unknown; pathType?(p: string): string };
	findOne(filter: Doc, projection?: Doc | null, options?: Doc): PromiseLike<Doc | null>;
	findOneAndUpdate(filter: Doc, update: Doc, options?: Doc): PromiseLike<Doc | null>;
	create(docs: Doc[], options?: Doc): PromiseLike<unknown>;
}

/** A record id: a short plain string (nanoid, a fixed id like 'imac', or `<prefix>:<id>`). Never an object. */
export const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const BASE_OPERATORS = ['$set', '$push', '$addToSet', '$inc'] as const;
/**
 * Fields only archiveById / restoreById write, and the id. A trash row's purgedAt is
 * written by the cloud's purge cron only: no helper writes it, so the floor never purges.
 */
const RESERVED_ROOTS = new Set(['_id', 'archivedAt', 'archivedBy', 'restoredAt', 'restoredBy', 'purgedAt']);
/** At most this many trash rows closed by one restore (a double click once left 2-3 per item). */
export const MAX_RESTORE_ENTRIES = 10;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const MAX_FIELDS = 100;

export interface FloorApiHelpers {
	/** Reads one record by id (in the request's transaction). `fields`: top-level fields to return. */
	findById(model: ModelLike, id: string, fields?: string[]): Promise<Doc | null>;
	/** Appends one record with a fixed `_id`. A record already there with that id is left as it is: `inserted: false`. */
	insertOne(model: ModelLike, doc: Doc): Promise<{ id: string; inserted: boolean }>;
	/**
	 * Changes one record by id. `update` is either plain fields (= $set) or operators
	 * ($set/$push/$addToSet/$inc, plus the permission's declared ones). The prior value
	 * of every changed field goes to floor_api_history. 404 when the record is not
	 * there, 409 when it is archived.
	 */
	/**
	 * `allowFinalized` (wave 3): the sacred opt-in (db/middleware/sacred.ts) for a write that only
	 * annotates a finalized record, such as a well issue's resolved stamp. The caller's audit row is required.
	 */
	updateById(model: ModelLike, id: string, update: Doc, opts?: { history?: true; allowFinalized?: true }): Promise<{ id: string; changed: boolean }>;
	/** Archives one record (archivedAt/archivedBy); never deletes. Already archived: `archived: false`. */
	archiveById(model: ModelLike, id: string): Promise<{ id: string; archived: boolean }>;
	/**
	 * Reverses archiveById (wave 3): archivedAt/archivedBy cleared, the prior values kept in
	 * floor_api_history (op 'restore'). 404 when the record is not there, 409 Record Not Archived
	 * when it is live. `entries`: the R2 trash rows (RobotArmArchiveEntry) of this record, each
	 * stamped restoredAt/restoredBy (with history); a row for another record, or one already
	 * purged, is a 409; one already restored is left as it is.
	 */
	restoreById(
		model: ModelLike,
		id: string,
		opts?: { entries?: { model: ModelLike; ids: string[] } }
	): Promise<{ id: string; restored: true; entriesClosed: number }>;
	/** One AuditLog row as the acting user. */
	audit(action: string, details?: { tableName?: string; recordId?: string; oldData?: unknown; newData?: unknown; reason?: string }): Promise<void>;
}

export interface HelperCtx {
	session: unknown;
	device: string;
	actor: FloorActor;
	requestId: string;
	permission: string;
	operators: readonly ExtraOperator[];
	now: Date;
	AuditLog: ModelLike;
	History: ModelLike;
}

const isPlainObject = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** The id, or a 400. A filter object, an operator or anything not a plain id string is refused. */
export function assertRecordId(id: unknown): string {
	if (typeof id !== 'string' || !RECORD_ID_RE.test(id)) throw new FloorApiError(400, 'Bad Record Id');
	return id;
}

function getPath(doc: Doc | null | undefined, path: string): unknown {
	let cur: any = doc;
	for (const k of path.split('.')) {
		if (cur == null || typeof cur !== 'object') return undefined;
		cur = cur[k];
	}
	return cur;
}

function setPath(doc: Doc, path: string, value: unknown): void {
	const keys = path.split('.');
	let cur = doc;
	for (let i = 0; i < keys.length - 1; i++) {
		if (!isPlainObject(cur[keys[i]])) cur[keys[i]] = {};
		cur = cur[keys[i]];
	}
	cur[keys[keys.length - 1]] = value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The update as operators, checked against the rules. Returns the field paths it touches. */
export function checkUpdate(update: unknown, extra: readonly ExtraOperator[]): { update: Doc; paths: string[] } {
	if (!isPlainObject(update) || !Object.keys(update).length) throw new FloorApiError(400, 'Empty Update');
	const keys = Object.keys(update);
	const ops = keys.some((k) => k.startsWith('$'));
	if (ops && !keys.every((k) => k.startsWith('$'))) throw new FloorApiError(400, 'Mixed Update');
	const normal: Doc = ops ? update : { $set: update };
	const allowed = new Set<string>([...BASE_OPERATORS, ...extra]);
	const paths: string[] = [];
	for (const [op, args] of Object.entries(normal)) {
		if (!allowed.has(op)) throw new FloorApiError(400, `Operator Not Allowed: ${op}`);
		if (!isPlainObject(args) || !Object.keys(args).length) throw new FloorApiError(400, 'Empty Update');
		for (const field of Object.keys(args)) {
			if (!FIELD_RE.test(field)) throw new FloorApiError(400, `Bad Field: ${field.slice(0, 60)}`);
			if (RESERVED_ROOTS.has(field.split('.')[0])) throw new FloorApiError(400, `Reserved Field: ${field.split('.')[0]}`);
			paths.push(field);
		}
	}
	if (paths.length > MAX_FIELDS) throw new FloorApiError(400, 'Too Many Fields');
	return { update: normal, paths };
}

const rootsOf = (paths: string[]) => [...new Set(paths.map((p) => p.split('.')[0]))];
const projectionOf = (roots: string[]) => Object.fromEntries([...roots, 'archivedAt'].map((r) => [r, 1]));

function hasPath(model: ModelLike, p: string): boolean {
	return !!model.schema?.path(p) || model.schema?.pathType?.(p) === 'nested';
}

export function createHelpers(c: HelperCtx): FloorApiHelpers {
	const opts = { session: c.session };
	const actorRef = { userId: c.actor.userId, username: c.actor.username, verified: c.actor.verified };

	async function history(model: ModelLike, id: string, op: 'update' | 'archive' | 'restore', before: Doc, after: Doc): Promise<void> {
		await c.History.create(
			[
				{
					_id: generateId(),
					collection: model.collection.collectionName,
					docId: id,
					before,
					after,
					op,
					permission: c.permission,
					requestId: c.requestId,
					device: c.device,
					actor: actorRef,
					at: c.now
				}
			],
			opts
		);
	}

	return {
		async findById(model, id, fields) {
			assertRecordId(id);
			const projection = fields?.length ? Object.fromEntries(fields.filter((f) => FIELD_RE.test(f)).map((f) => [f, 1])) : null;
			return (await model.findOne({ _id: id }, projection, { ...opts, lean: true })) ?? null;
		},

		async insertOne(model, doc) {
			if (!isPlainObject(doc)) throw new FloorApiError(400, 'Bad Record');
			const id = assertRecordId(doc._id);
			for (const k of Object.keys(doc)) {
				if (k.startsWith('$')) throw new FloorApiError(400, `Bad Field: ${k.slice(0, 60)}`);
				if (RESERVED_ROOTS.has(k) && k !== '_id') throw new FloorApiError(400, `Reserved Field: ${k}`);
			}
			// Checked first: a duplicate key inside a transaction would abort it.
			if (await model.findOne({ _id: id }, { _id: 1 }, { ...opts, lean: true })) return { id, inserted: false };
			await model.create([doc], opts);
			return { id, inserted: true };
		},

		async updateById(model, id, update, uOpts) {
			assertRecordId(id);
			const { update: normal, paths } = checkUpdate(update, c.operators);
			const projection = projectionOf(rootsOf(paths));
			const before = await model.findOne({ _id: id }, projection, { ...opts, lean: true });
			if (!before) throw new FloorApiError(404, 'Record Not Found');
			if (before.archivedAt) throw new FloorApiError(409, 'Record Archived');
			const after = await model.findOneAndUpdate({ _id: id }, normal, { ...opts, ...(uOpts?.allowFinalized === true ? { allowFinalized: true } : {}), returnDocument: 'after', lean: true, runValidators: true, strict: 'throw', projection });
			if (!after) throw new FloorApiError(404, 'Record Not Found');
			const b: Doc = {};
			const a: Doc = {};
			for (const p of paths) {
				const was = getPath(before, p);
				const now = getPath(after, p);
				if (same(was, now)) continue;
				setPath(b, p, was ?? null);
				setPath(a, p, now ?? null);
			}
			if (!Object.keys(a).length) return { id, changed: false };
			await history(model, id, 'update', b, a);
			return { id, changed: true };
		},

		async archiveById(model, id) {
			assertRecordId(id);
			if (!hasPath(model, 'archivedAt') || !hasPath(model, 'archivedBy')) throw new Error(`floor-api: ${model.collection.collectionName} has no archivedAt/archivedBy fields`);
			const before = await model.findOne({ _id: id }, { archivedAt: 1, archivedBy: 1 }, { ...opts, lean: true });
			if (!before) throw new FloorApiError(404, 'Record Not Found');
			if (before.archivedAt) return { id, archived: false };
			const archivedBy = { _id: c.actor.userId, username: c.actor.username };
			await model.findOneAndUpdate({ _id: id }, { $set: { archivedAt: c.now, archivedBy } }, { ...opts, returnDocument: 'after', lean: true, strict: 'throw' });
			await history(model, id, 'archive', { archivedAt: null, archivedBy: before.archivedBy ?? null }, { archivedAt: c.now, archivedBy });
			return { id, archived: true };
		},

		async restoreById(model, id, o = {}) {
			assertRecordId(id);
			if (!hasPath(model, 'archivedAt') || !hasPath(model, 'archivedBy')) throw new Error(`floor-api: ${model.collection.collectionName} has no archivedAt/archivedBy fields`);
			const entryIds = o.entries?.ids ?? [];
			if (entryIds.length > MAX_RESTORE_ENTRIES) throw new FloorApiError(400, 'Too Many Archive Entries');
			for (const e of entryIds) assertRecordId(e);
			const em = o.entries?.model;
			if (entryIds.length && !em) throw new Error('floor-api: restoreById entries need their model');
			if (entryIds.length && em && (!hasPath(em, 'restoredAt') || !hasPath(em, 'restoredBy') || !hasPath(em, 'itemId'))) {
				throw new Error(`floor-api: ${em.collection.collectionName} is not an archive entry model`);
			}
			const before = await model.findOne({ _id: id }, { archivedAt: 1, archivedBy: 1 }, { ...opts, lean: true });
			if (!before) throw new FloorApiError(404, 'Record Not Found');
			if (!before.archivedAt) throw new FloorApiError(409, 'Record Not Archived');
			// Every trash row is checked before anything changes.
			const open: string[] = [];
			for (const eid of [...new Set(entryIds)]) {
				const row = await em!.findOne({ _id: eid }, { itemId: 1, restoredAt: 1, purgedAt: 1 }, { ...opts, lean: true });
				if (!row) throw new FloorApiError(404, 'Archive Entry Not Found');
				if (String(row.itemId) !== id) throw new FloorApiError(409, 'Archive Entry Is Another Record');
				if (row.purgedAt) throw new FloorApiError(409, 'Archive Entry Purged');
				if (!row.restoredAt) open.push(eid);
			}
			await model.findOneAndUpdate({ _id: id }, { $set: { archivedAt: null, archivedBy: null } }, { ...opts, returnDocument: 'after', lean: true, strict: 'throw' });
			await history(model, id, 'restore', { archivedAt: before.archivedAt, archivedBy: before.archivedBy ?? null }, { archivedAt: null, archivedBy: null });
			const restoredBy = { _id: c.actor.userId, username: c.actor.username };
			for (const eid of open) {
				await em!.findOneAndUpdate({ _id: eid }, { $set: { restoredAt: c.now, restoredBy } }, { ...opts, returnDocument: 'after', lean: true, strict: 'throw' });
				await history(em!, eid, 'restore', { restoredAt: null, restoredBy: null }, { restoredAt: c.now, restoredBy });
			}
			return { id, restored: true, entriesClosed: open.length };
		},

		async audit(action, details = {}) {
			if (typeof action !== 'string' || !action || action.length > 100) throw new FloorApiError(400, 'Bad Audit Action');
			await c.AuditLog.create(
				[
					{
						_id: generateId(),
						tableName: details.tableName ?? 'floor_api',
						recordId: details.recordId ?? c.requestId,
						action,
						oldData: details.oldData,
						newData: details.newData,
						changedAt: c.now,
						changedBy: c.actor.username,
						reason: details.reason,
						// The AuditLog schema has no origin field; userAgent carries where the write came from.
						userAgent: `floor:${c.device}`
					}
				],
				opts
			);
		}
	};
}
