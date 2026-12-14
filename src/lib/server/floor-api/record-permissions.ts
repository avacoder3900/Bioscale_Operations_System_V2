/**
 * Record permissions for one kind of record (Floor Write API wave 2, 2026-12-11).
 *
 * Each kind gets only the variants it needs, named `<group>.<variant><Noun>`:
 *
 *   create<Noun>   target none      { id, doc }            insertOne; the floor picks the id, so a retry inserts once
 *   update<Noun>   target required  { set?, push? }        updateById; history keeps the prior values
 *   save<Noun>     target required  { set, push?, insert? } a fixed-id record (a singleton, a per-robot row):
 *                                                          updateById when it is there, else insertOne
 *   archive<Noun>  target required  { status? }            archiveById (never a delete); `status` first sets the
 *                                                          record's own retired status ('superseded', 'archived')
 *                                                          so readers that filter by status stop seeing it
 *   restore<Noun>  target required  { entryIds?, status? } restoreById (wave 3): archivedAt cleared, the R2 trash
 *                                                          rows `entryIds` closed (restoredAt); `status` then puts
 *                                                          back the status the record had before it was archived
 *
 * `doc`, `set`, `insert` and `push` are strict schemas read off the model (mongoose-zod.ts).
 * Fields a kind's spec omits (another group's: lastPlay, lastCheck) can never be written here.
 * Writes go only through ctx.helpers.
 */
import { z } from 'zod';
import type { FloorApiCtx, FloorPermission, PermissionGroup } from './define';
import { definePermission, FloorApiError } from './define';
import { MAX_RESTORE_ENTRIES, RECORD_ID_RE, type ModelLike } from './helpers';
import { docSchemaOf, pushSchemaOf, setSchemaOf } from './mongoose-zod';

/* eslint-disable @typescript-eslint/no-explicit-any */
type SchemaLike = Parameters<typeof docSchemaOf>[0];

export interface RecordKind {
	group: Extract<PermissionGroup, 'settings' | 'records'>;
	/** PascalCase: 'Pose' gives settings.createPose, settings.updatePose, ... */
	noun: string;
	model: ModelLike;
	/** The model's schema (defaults to model.schema). */
	schema?: SchemaLike;
	/** Top-level fields (or dotted paths) these permissions never write. */
	omit?: readonly string[];
	/** `maxBodyBytes` (wave 3): the request body limit when the doc is large (default 64 KB, at most 1 MB). */
	create?: { perMin?: number; queueable?: boolean; maxBodyBytes?: number };
	update?: { perMin?: number; maxBodyBytes?: number };
	save?: { perMin?: number };
	/** `statuses`: the retired statuses archive may set first; `statusField` defaults to 'status'. */
	archive?: { perMin?: number; statuses?: readonly string[]; statusField?: string };
	/**
	 * Wave 3. `entries`: the trash row model (RobotArmArchiveEntry) whose rows a restore closes.
	 * `statuses`: the live statuses a restore may put back; `statusField` defaults to 'status'.
	 */
	restore?: { perMin?: number; entries?: ModelLike; statuses?: readonly string[]; statusField?: string };
}

const recordId = z.string().regex(RECORD_ID_RE);

/** { field: { each, slice } } as a $push. */
type PushArg = { each: unknown[]; position?: 0; slice?: number };

export function pushUpdate(push: Record<string, PushArg | undefined> | undefined): Record<string, unknown> | null {
	const entries = Object.entries(push ?? {}).filter(([, v]) => v) as [string, PushArg][];
	if (!entries.length) return null;
	return Object.fromEntries(
		entries.map(([k, v]) => [k, { $each: v.each, ...(v.position === 0 ? { $position: 0 } : {}), ...(v.slice !== undefined ? { $slice: v.slice } : {}) }])
	);
}

/** The array a $push of `v` leaves on a record that had none: what save<Noun> inserts. */
export function pushedOnto(v: PushArg): unknown[] {
	const each = [...v.each];
	if (v.slice === undefined) return each;
	return v.slice < 0 ? each.slice(v.slice) : each.slice(0, v.slice);
}

/** Drops undefined keys (zod keeps optional keys absent, but a hand-built object may carry them). */
const defined = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined));

function updateOf(set: Record<string, unknown> | undefined, push: Record<string, unknown> | null): Record<string, unknown> {
	const $set = defined(set);
	const u: Record<string, unknown> = {};
	if (Object.keys($set).length) u.$set = $set;
	if (push) u.$push = push;
	if (!Object.keys(u).length) throw new FloorApiError(400, 'Empty Update');
	return u;
}

export function recordPermissions(k: RecordKind): FloorPermission[] {
	const schema = k.schema ?? ((k.model as any).schema as SchemaLike);
	const omit = k.omit ?? [];
	const out: FloorPermission[] = [];
	const doc = docSchemaOf(schema, omit);
	const set = setSchemaOf(schema, omit);
	const push = pushSchemaOf(schema, omit);
	const name = (variant: string) => `${k.group}.${variant}${k.noun}`;

	if (k.create) {
		out.push(
			definePermission({
				name: name('create'),
				group: k.group,
				queueable: k.create.queueable === true,
				rateLimit: { perMin: k.create.perMin ?? 60 },
				...(k.create.maxBodyBytes ? { maxBodyBytes: k.create.maxBodyBytes } : {}),
				target: 'none',
				schema: z.strictObject({ id: recordId, doc }),
				handler: async (ctx) => ctx.helpers.insertOne(k.model, { ...defined(ctx.data.doc as Record<string, unknown>), _id: ctx.data.id })
			})
		);
	}

	if (k.update) {
		out.push(
			definePermission({
				name: name('update'),
				group: k.group,
				queueable: false,
				rateLimit: { perMin: k.update.perMin ?? 60 },
				...(k.update.maxBodyBytes ? { maxBodyBytes: k.update.maxBodyBytes } : {}),
				target: 'required',
				schema: z.strictObject({ set: set.optional(), push: push.optional() }),
				handler: async (ctx: FloorApiCtx<any>) => ctx.helpers.updateById(k.model, ctx.target!.id, updateOf(ctx.data.set, pushUpdate(ctx.data.push)))
			})
		);
	}

	if (k.save) {
		out.push(
			definePermission({
				name: name('save'),
				group: k.group,
				queueable: false,
				rateLimit: { perMin: k.save.perMin ?? 60 },
				target: 'required',
				schema: z.strictObject({ set, push: push.optional(), insert: doc.optional() }),
				handler: async (ctx: FloorApiCtx<any>) => {
					const id = ctx.target!.id;
					const p = pushUpdate(ctx.data.push);
					if (await ctx.helpers.findById(k.model, id, ['_id'])) return { ...(await ctx.helpers.updateById(k.model, id, updateOf(ctx.data.set, p))), created: false };
					// Not there yet: one insert with the fields set and the pushed elements.
					const fresh: Record<string, unknown> = { ...defined(ctx.data.insert) };
					for (const [path, v] of Object.entries(defined(ctx.data.set))) setDotted(fresh, path, v);
					for (const [path, v] of Object.entries(ctx.data.push ?? {}) as [string, PushArg | undefined][]) if (v) setDotted(fresh, path, pushedOnto(v));
					const r = await ctx.helpers.insertOne(k.model, { ...fresh, _id: id });
					return { id: r.id, changed: r.inserted, created: r.inserted };
				}
			})
		);
	}

	if (k.archive) {
		const statuses = k.archive.statuses ?? [];
		const statusField = k.archive.statusField ?? 'status';
		out.push(
			definePermission({
				name: name('archive'),
				group: k.group,
				queueable: false,
				rateLimit: { perMin: k.archive.perMin ?? 60 },
				target: 'required',
				schema: z.strictObject({ status: statuses.length ? z.enum(statuses as [string, ...string[]]).optional() : z.undefined().optional() }),
				handler: async (ctx: FloorApiCtx<any>) => {
					const id = ctx.target!.id;
					const status = ctx.data.status as string | undefined;
					if (status) {
						const cur = await ctx.helpers.findById(k.model, id, [statusField, 'archivedAt']);
						if (!cur) throw new FloorApiError(404, 'Record Not Found');
						if (!cur.archivedAt && cur[statusField] !== status) await ctx.helpers.updateById(k.model, id, { [statusField]: status });
					}
					return ctx.helpers.archiveById(k.model, id);
				}
			})
		);
	}
	if (k.restore) {
		const r = k.restore;
		const statuses = r.statuses ?? [];
		const statusField = r.statusField ?? 'status';
		out.push(
			definePermission({
				name: name('restore'),
				group: k.group,
				queueable: false,
				rateLimit: { perMin: r.perMin ?? 60 },
				target: 'required',
				schema: z.strictObject({
					entryIds: r.entries ? z.array(recordId).max(MAX_RESTORE_ENTRIES).optional() : z.undefined().optional(),
					status: statuses.length ? z.enum(statuses as [string, ...string[]]).optional() : z.undefined().optional()
				}),
				handler: async (ctx: FloorApiCtx<any>) => {
					const id = ctx.target!.id;
					const ids = (ctx.data.entryIds as string[] | undefined) ?? [];
					const res = await ctx.helpers.restoreById(k.model, id, r.entries && ids.length ? { entries: { model: r.entries, ids } } : {});
					const status = ctx.data.status as string | undefined;
					if (status) await ctx.helpers.updateById(k.model, id, { [statusField]: status });
					return res;
				}
			})
		);
	}
	return out;
}

function setDotted(o: Record<string, any>, path: string, v: unknown): void {
	const keys = path.split('.');
	let cur = o;
	for (let i = 0; i < keys.length - 1; i++) cur = cur[keys[i]] && typeof cur[keys[i]] === 'object' ? cur[keys[i]] : (cur[keys[i]] = {});
	cur[keys[keys.length - 1]] = v;
}
