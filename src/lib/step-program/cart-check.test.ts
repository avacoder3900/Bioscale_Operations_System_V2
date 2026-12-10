/**
 * Cart Check (STEP-PROGRAM-1 §14.22): the Pi's Pre-fetched rules against the
 * shared vectors the Python runner also replays, the compiler's option, the
 * checker's range, and the proof that a Live program is byte-identical to
 * the one compiled before Cart Check existed.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decidePrefetched, prefetchMaxAgeOf, repeatReason, CART_CHECK_MAX_AGE_DEFAULT_S, isCartSnapshot } from './cart-check';
import { buildVectorProgram, reagentVectorInputs, reagentVectorOptions, vectorInputs, vectorOptions, VECTOR_SPECS } from './__vectors__/build';
import { compileArmReagentLine, compileArmWaxLine } from './compile';
import { checkProgram } from './check';
import { simulate } from './simulate';
import type { CheckCartStep, CompileOptions, Step, StepProgram } from './types';

const here = fileURLToPath(new URL('.', import.meta.url));
const shared = JSON.parse(readFileSync(`${here}__vectors__/cart-check/prefetch.json`, 'utf8')) as {
	cases: { name: string; snapshot: unknown; barcode: string; ageS: number; maxAgeS: number; filledThisRun: string[]; expected: unknown }[];
};
/** Recording names are 'sp-<hash8 of the program content>-<stepId>', so any content change renames them. */
const sameButRecordingNames = (v: unknown) => JSON.stringify(v).replace(/sp-[0-9a-f]{8}-/g, 'sp-<hash8>-');
const CTX = { compiledAt: '2026-12-04T00:00:00.000Z', compiledBy: 'vector-builder' };

function checkCarts(p: StepProgram): CheckCartStep[] {
	const out: CheckCartStep[] = [];
	const walk = (steps: Step[]) => {
		for (const s of steps) {
			if (s.type === 'checkCart') out.push(s);
			if (s.type === 'ifDecision') {
				walk(s.fill);
				walk(s.skip);
			}
		}
	};
	walk(p.tracks.ot2);
	return out;
}

function compileWith(name: string, extra: Partial<CompileOptions>): StepProgram {
	const r = VECTOR_SPECS[name].reagent;
	if (r) return compileArmReagentLine(reagentVectorInputs(r), { ...reagentVectorOptions(r), ...extra }, { ...CTX, name: r.name });
	const spec = VECTOR_SPECS[name].options;
	return compileArmWaxLine(vectorInputs(spec), { ...vectorOptions(spec), ...extra }, { ...CTX, name: spec.name });
}

describe('decidePrefetched (shared vectors, mirrored by cart_check.py)', () => {
	it('has the cases', () => expect(shared.cases.length).toBeGreaterThanOrEqual(15));
	for (const c of shared.cases) {
		it(c.name, () => {
			expect(decidePrefetched(c.snapshot, c.barcode, { ageS: c.ageS, maxAgeS: c.maxAgeS, filledThisRun: c.filledThisRun })).toEqual(c.expected);
		});
	}
	it('a NaN age is stale, never fresh', () => {
		const snap = shared.cases[0].snapshot;
		expect(isCartSnapshot(snap)).toBe(true);
		expect(decidePrefetched(snap, 'CART-A', { ageS: NaN, maxAgeS: 1800, filledThisRun: [] })).toEqual({ fallback: 'stale' });
	});
	it('the repeat reason is the live cartScanProblem text for a cart at wax_filling', () => {
		expect(repeatReason('X1')).toBe('Cartridge X1 is at "wax_filling" — only backed carts (status backing) can be wax filled.');
	});
});

describe('Live is byte-identical to today', () => {
	for (const name of Object.keys(VECTOR_SPECS)) {
		it(`${name}: compiled program text equals the committed vector's, with or without an explicit Live`, () => {
			const committed = JSON.parse(readFileSync(`${here}__vectors__/${name}.json`, 'utf8')) as { program: StepProgram };
			const before = JSON.stringify(committed.program);
			expect(JSON.stringify(VECTOR_SPECS[name].reagent ? compileWith(name, {}) : buildVectorProgram(VECTOR_SPECS[name].options))).toBe(before);
			expect(JSON.stringify(compileWith(name, { cartCheck: 'live' }))).toBe(before);
			expect(JSON.stringify(compileWith(name, { cartCheck: 'live', cartCheckMaxAgeS: 900 }))).toBe(before);
			expect(prefetchMaxAgeOf(committed.program)).toBeNull();
			for (const s of checkCarts(committed.program)) expect('prefetch' in s).toBe(false);
		});
	}
});

describe('Pre-fetched compiles, checks and simulates', () => {
	it('adds prefetch {maxAgeS} to every checkCart and changes nothing else', () => {
		const live = compileWith('wax-3cart-fill-skip-fill', {});
		const pre = compileWith('wax-3cart-fill-skip-fill', { cartCheck: 'prefetched', cartCheckMaxAgeS: 900 });
		const checks = checkCarts(pre);
		expect(checks).toHaveLength(3);
		for (const s of checks) expect(s.prefetch).toEqual({ maxAgeS: 900 });
		expect(prefetchMaxAgeOf(pre)).toBe(900);
		// Strip the option from the Pre-fetched program: what remains is the Live program
		// (the recording names carry the content hash, so they differ by name only).
		const stripped = JSON.parse(JSON.stringify(pre)) as StepProgram;
		for (const s of checkCarts(stripped)) delete s.prefetch;
		stripped.meta.inputs.options = live.meta.inputs.options;
		expect(sameButRecordingNames(stripped)).toBe(sameButRecordingNames(live));
		expect(pre.meta.inputs.options).toMatchObject({ cartCheck: 'prefetched', cartCheckMaxAgeS: 900 });
	});

	it('the max age defaults to 1800 s and is range-checked by the compiler', () => {
		const p = compileWith('wax-1cart-fill', { cartCheck: 'prefetched' });
		expect(checkCarts(p)[0].prefetch).toEqual({ maxAgeS: CART_CHECK_MAX_AGE_DEFAULT_S });
		expect(() => compileWith('wax-1cart-fill', { cartCheck: 'prefetched', cartCheckMaxAgeS: 5 })).toThrow('Snapshot Max Age Must Be 60 To 14400 s');
		expect(() => compileWith('wax-1cart-fill', { cartCheck: 'sometimes' as never })).toThrow('Cart Check Must Be Live Or Pre-fetched');
	});

	it('passes the safety check; the checker refuses a max age out of range', () => {
		const p = compileWith('wax-3cart-fill-skip-fill', { cartCheck: 'prefetched' });
		expect(checkProgram(p, { checkedAt: CTX.compiledAt }).errors).toEqual([]);
		const bad = JSON.parse(JSON.stringify(p)) as StepProgram;
		checkCarts(bad)[1].prefetch = { maxAgeS: 0 };
		const errs = checkProgram(bad, { checkedAt: CTX.compiledAt }).errors;
		expect(errs).toEqual([expect.objectContaining({ rule: 'structure.values', stepId: 'ot2.c2.check', message: 'Snapshot max age must be 60 to 14400 s' })]);
	});

	it('sends exactly the same robot commands and arm calls as Live; only the cart check takes no time', () => {
		const spec = VECTOR_SPECS['wax-3cart-fill-skip-fill'];
		const live = simulate(compileWith('wax-3cart-fill-skip-fill', {}), spec.scenario);
		const pre = simulate(compileWith('wax-3cart-fill-skip-fill', { cartCheck: 'prefetched' }), spec.scenario);
		expect(pre.error).toBeNull();
		expect(pre.ot2).toEqual(live.ot2);
		expect(sameButRecordingNames(pre.arm)).toBe(sameButRecordingNames(live.arm));
		const t = (r: typeof live, id: string) => r.timeline.find((e) => e.stepId === id)!;
		expect(t(live, 'ot2.c1.check').endS - t(live, 'ot2.c1.check').startS).toBeCloseTo(0.5);
		expect(t(pre, 'ot2.c1.check').endS - t(pre, 'ot2.c1.check').startS).toBe(0);
	});
});
