/**
 * Floor Write API lint (2026-12-11): permission files write only through
 * ctx.helpers. No deletes, no multi-record writes, no direct model writes, no
 * native collection or connection access, no aggregate. Fails on the first file
 * that has one.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('./permissions', import.meta.url));

/** [what, pattern]. Comments are stripped before matching. */
export const FORBIDDEN: [string, RegExp][] = [
	['delete', /\b(deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete|findOneAndRemove|findByIdAndRemove)\s*\(/],
	['remove', /\.remove\s*\(/],
	['drop', /\b(drop|dropCollection|dropDatabase|dropIndex|dropIndexes)\s*\(/],
	['multi-record write', /\b(updateMany|bulkWrite|insertMany|replaceOne|findOneAndReplace)\s*\(/],
	// Direct single-record writes on a model: only helpers.* may write.
	['direct write', /(?<!helpers)\.(updateOne|findOneAndUpdate|findByIdAndUpdate|create|save|insertOne)\s*\(/],
	['native collection access', /\.collection\s*[.([]|\bmongoose\s*\.\s*connection\b|\bgetClient\s*\(|\.db\s*\(|\bMongoClient\b/],
	['aggregate', /\baggregate\s*\(/],
	['raw $where', /\$where/]
];

function stripComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

export function forbiddenIn(src: string): string[] {
	const code = stripComments(src);
	return FORBIDDEN.filter(([, re]) => re.test(code)).map(([what]) => what);
}

function files(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(n) ? [p] : [];
	});
}

describe('floor-api permission files', () => {
	it('the scanner catches each forbidden kind', () => {
		expect(forbiddenIn('await Run.deleteMany({})')).toContain('delete');
		expect(forbiddenIn('await Run.updateMany({}, {})')).toContain('multi-record write');
		expect(forbiddenIn('await Run.bulkWrite([])')).toContain('multi-record write');
		expect(forbiddenIn('await Run.findOneAndDelete({})')).toContain('delete');
		expect(forbiddenIn('await Run.collection.insertOne({})')).toContain('native collection access');
		expect(forbiddenIn('mongoose.connection.db')).toContain('native collection access');
		expect(forbiddenIn('await Run.updateOne({_id}, {})')).toContain('direct write');
		expect(forbiddenIn('await Run.create({})')).toContain('direct write');
		expect(forbiddenIn('await coll.drop()')).toContain('drop');
		expect(forbiddenIn('await ctx.helpers.insertOne(Run, {})')).toEqual([]);
		expect(forbiddenIn('await ctx.helpers.updateById(Run, id, {})')).toEqual([]);
		expect(forbiddenIn('// never deleteMany(\n/* or bulkWrite( */ const a = 1;')).toEqual([]);
	});

	it('every group file exists and none uses a forbidden call', () => {
		const list = files(DIR);
		for (const g of ['runs', 'motion', 'opentron', 'logs', 'sessions', 'settings', 'records', 'index']) expect(list.some((f) => f.endsWith(`${g}.ts`))).toBe(true);
		const bad = list.map((f) => [f, forbiddenIn(readFileSync(f, 'utf8'))] as const).filter(([, hits]) => hits.length);
		expect(bad.map(([f, hits]) => `${f}: ${hits.join(', ')}`)).toEqual([]);
	});
});
