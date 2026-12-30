/**
 * Strict zod schemas read off a Mongoose schema (Floor Write API wave 2, 2026-12-11).
 *
 * A record permission's `data` must name only the model's own fields, with the
 * model's own types, at every depth: unknown keys are refused, nested objects and
 * subdocuments are strict too. Reading the schemas off the model keeps the two in
 * step when a field is added (a new field is simply accepted; a removed one refused).
 *
 *   docSchemaOf(schema)   the record as a nested object (inserts)
 *   setSchemaOf(schema)   every field by its dotted path ($set of a field or a sub-object)
 *   pushSchemaOf(schema)  every array by its dotted path: { each: [...], position?: 0, slice? } ($push)
 *
 * Every field is optional and may be null: whether one is required is the
 * model's own validation (create and runValidators run it). Dates travel as ISO
 * strings and become Dates. Never included: _id, archivedAt/archivedBy (only
 * archiveById / restoreById write them), restoredAt/restoredBy (restoreById only),
 * purgedAt (the cloud's purge cron only), __v, and the timestamps when the schema keeps them.
 */
import { z } from 'zod';

/* eslint-disable @typescript-eslint/no-explicit-any */
type SchemaLike = { paths: Record<string, any>; options?: { timestamps?: unknown } };
type Node = { leaf: any } | { kids: Map<string, Node> };

export const MAX_STRING = 60_000;
export const MAX_ARRAY = 20_000;
export const MAX_PUSH = 500;
const MAP_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALWAYS_OMIT = new Set(['_id', '__v', 'archivedAt', 'archivedBy', 'restoredAt', 'restoredBy', 'purgedAt']);

const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

function topOmit(schema: SchemaLike, omit: readonly string[]): Set<string> {
	const out = new Set([...ALWAYS_OMIT, ...omit]);
	if (schema.options?.timestamps) for (const f of ['createdAt', 'updatedAt']) out.add(f);
	return out;
}

/** The schema's paths as a tree. `omit` names top-level fields (or whole dotted paths) left out. */
function treeOf(schema: SchemaLike, omit: Set<string>): Map<string, Node> {
	const root = new Map<string, Node>();
	for (const [p, t] of Object.entries(schema.paths)) {
		if (p.includes('$*')) continue;
		const parts = p.split('.');
		if (omit.has(parts[0]) || omit.has(p)) continue;
		if (parts[parts.length - 1] === '_id' && t.instance === 'ObjectId') continue;
		let cur = root;
		for (let i = 0; i < parts.length - 1; i++) {
			let n = cur.get(parts[i]);
			if (!n || !('kids' in n)) cur.set(parts[i], (n = { kids: new Map() }));
			cur = n.kids;
		}
		cur.set(parts[parts.length - 1], { leaf: t });
	}
	return root;
}

function subdocSchema(schema: SchemaLike): z.ZodObject {
	return objectOf(treeOf(schema, new Set(['__v'])));
}

/** One schema type's value, not null. */
function valueOf(t: any): z.ZodType {
	switch (t.instance) {
		case 'String': {
			const vals = (t.enumValues ?? []).filter((v: unknown) => typeof v === 'string');
			return vals.length ? z.enum(vals as [string, ...string[]]) : z.string().max(MAX_STRING);
		}
		case 'Number':
			return z.number().finite();
		case 'Boolean':
			return z.boolean();
		case 'Date':
			return isoDate;
		case 'Mixed':
			return z.unknown();
		case 'Map':
			return z.record(z.string().regex(MAP_KEY_RE), nullable(valueOf(t.$__schemaType)));
		case 'Embedded':
			return subdocSchema(t.schema);
		case 'Array':
			return z.array(elementOf(t)).max(MAX_ARRAY);
		default:
			throw new Error(`floor-api: field type ${t.instance} at ${t.path} has no zod form`);
	}
}

/** An array's element. */
function elementOf(t: any): z.ZodType {
	if (t.$isMongooseDocumentArray) return subdocSchema(t.schema);
	return nullable(valueOf(t.embeddedSchemaType));
}

const nullable = (s: z.ZodType) => s.nullable();
const field = (s: z.ZodType) => s.nullable().optional();

function nodeOf(n: Node): z.ZodType {
	return 'leaf' in n ? valueOf(n.leaf) : objectOf(n.kids);
}

function objectOf(tree: Map<string, Node>): z.ZodObject {
	return z.strictObject(Object.fromEntries([...tree].map(([k, n]) => [k, field(nodeOf(n))])));
}

/** Every path in the tree, nested objects included: [dotted path, node]. */
function flatten(tree: Map<string, Node>, prefix = ''): [string, Node][] {
	return [...tree].flatMap(([k, n]) => {
		const p = prefix ? `${prefix}.${k}` : k;
		return 'kids' in n ? [[p, n] as [string, Node], ...flatten(n.kids, p)] : [[p, n] as [string, Node]];
	});
}

/** The record as a nested object: what an insert may carry. */
export function docSchemaOf(schema: SchemaLike, omit: readonly string[] = []): z.ZodObject {
	return objectOf(treeOf(schema, topOmit(schema, omit)));
}

/** Every field and sub-object by dotted path. A path and one inside it together are refused (Mongo would). */
export function setSchemaOf(schema: SchemaLike, omit: readonly string[] = []) {
	const paths = flatten(treeOf(schema, topOmit(schema, omit)));
	return z
		.strictObject(Object.fromEntries(paths.map(([p, n]) => [p, field(nodeOf(n))])))
		.refine((o) => {
			const keys = Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined);
			return !keys.some((a) => keys.some((b) => b.startsWith(`${a}.`)));
		}, 'Overlapping Fields');
}

/** Every array field by dotted path, with the elements to append and an optional cap ($slice). */
export function pushSchemaOf(schema: SchemaLike, omit: readonly string[] = []) {
	const arrays = flatten(treeOf(schema, topOmit(schema, omit))).filter(([, n]) => 'leaf' in n && n.leaf.instance === 'Array');
	return z.strictObject(
		Object.fromEntries(
			arrays.map(([p, n]) => [
				p,
				z
					.strictObject({
						each: z.array(elementOf((n as { leaf: any }).leaf)).min(1).max(MAX_PUSH),
						/** 0: in front (newest first). */
						position: z.literal(0).optional(),
						slice: z.number().int().min(-10_000).max(10_000).optional()
					})
					.optional()
			])
		)
	);
}

/** The field paths setSchemaOf accepts (tests and docs). */
export function settablePaths(schema: SchemaLike, omit: readonly string[] = []): string[] {
	return flatten(treeOf(schema, topOmit(schema, omit))).map(([p]) => p);
}
