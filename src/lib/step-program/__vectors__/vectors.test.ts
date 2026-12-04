/**
 * The shared vectors (STEP-PROGRAM-1 §12). With UPDATE_VECTORS=1 this writes
 * src/lib/step-program/__vectors__/<name>.json; otherwise it fails when a file
 * is missing or out of date, so a simulator change cannot drift from the
 * vectors the runner replays.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildAllVectors } from './build';
import { checkProgram } from '../check';

const dir = fileURLToPath(new URL('.', import.meta.url));
const vectors = buildAllVectors();
const update = process.env.UPDATE_VECTORS === '1';

describe('step-program vectors', () => {
	for (const [name, v] of Object.entries(vectors)) {
		it(`${name}: the program passes the check and simulates cleanly`, () => {
			const res = checkProgram(v.program, { checkedAt: '2026-12-04T00:00:00.000Z' });
			expect(res.errors).toEqual([]);
			expect(v.expected.error).toBeNull();
		});

		it(`${name}.json is up to date`, () => {
			const file = `${dir}${name}.json`;
			const text = JSON.stringify(v, null, '\t') + '\n';
			if (update) writeFileSync(file, text);
			expect(existsSync(file), `${name}.json missing; run with UPDATE_VECTORS=1`).toBe(true);
			expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(text));
		});
	}
});
