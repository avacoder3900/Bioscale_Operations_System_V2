/**
 * Wave 3: the restart 500s. runtime.ts is imported once per process through
 * runtime-ref.ts (concurrent first requests share one fully evaluated import), never
 * with the floor off, and step-program/http.ts no longer loads service.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const envBox = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => envBox);

const loads = vi.hoisted(() => ({ n: 0, fail: 0 }));
vi.mock('./runtime', async () => {
	loads.n++;
	// Slow to evaluate, like the real one on a cold start.
	await new Promise((r) => setTimeout(r, 20));
	if (loads.fail > 0) {
		loads.fail--;
		throw new Error('import failed');
	}
	const rt = { cfg: { cloudUrl: 'https://cloud.test' }, local: () => null };
	return { floorRuntime: (e: Record<string, string | undefined>) => (e?.FLOOR_MONGODB_URI ? rt : null) };
});

const ON = { BIMS_ROLE: 'floor', FLOOR_MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=floor' };
const ref = await import('./runtime-ref');

function setEnv(e: Record<string, string | undefined>) {
	for (const k of Object.keys(envBox.env)) delete envBox.env[k];
	Object.assign(envBox.env, e);
}

beforeEach(() => {
	setEnv({});
});

describe('runtime-ref', () => {
	// First, before anything loads runtime.ts in this file.
	it('with the floor off, runtime.ts is never imported', async () => {
		for (const e of [{}, { BIMS_ROLE: 'floor' }, { FLOOR_MONGODB_URI: ON.FLOOR_MONGODB_URI }, { ...ON, VERCEL: '1' }]) {
			setEnv(e);
			expect(await ref.floorRuntimeRef()).toBeNull();
			expect((await ref.floorRuntimeModule()).floorRuntime()).toBeNull();
		}
		// The floor modules that ask for the runtime, called with the floor off.
		const { floorValidateSession } = await import('./sessions');
		expect(await floorValidateSession('token')).toMatchObject({ session: null, user: null });
		const { floorAuthCtx } = await import('./login-relay');
		expect(await floorAuthCtx()).toBeNull();
		const { floorApi } = await import('./api-client');
		expect(await floorApi('logs.appendAudit', { data: {} }, { actor: { sessionId: 'a'.repeat(64), userId: 'u1', username: 'alice' } })).toMatchObject({ ok: false, error: 'Floor Not Running' });
		const { floorStatus } = await import('./route-gate');
		expect(await floorStatus()).toEqual({ enabled: false });
		expect(loads.n).toBe(0);
		expect(ref.floorRuntimeRequested()).toBe(false);
	}, 60_000);

	it('concurrent first calls share one import, settled only after runtime.ts evaluated', async () => {
		setEnv(ON);
		const all = await Promise.all(Array.from({ length: 8 }, () => ref.floorRuntimeRef()));
		expect(loads.n).toBe(1);
		expect(new Set(all).size).toBe(1);
		expect(all[0]).not.toBeNull();
		expect(await ref.floorRuntimeModule()).toBe(await ref.loadFloorRuntimeModule());
		expect(loads.n).toBe(1);
	});

	it('a failed import is forgotten, so the next call tries again', async () => {
		setEnv(ON);
		let tries = 0;
		vi.doMock('./runtime', () => {
			tries++;
			if (tries === 1) throw new Error('import failed');
			return { floorRuntime: () => ({ ok: true }) };
		});
		vi.resetModules();
		const fresh = await import('./runtime-ref');
		await expect(fresh.floorRuntimeRef()).rejects.toThrow();
		expect(fresh.floorRuntimeRequested()).toBe(false);
		expect(await fresh.floorRuntimeRef()).toEqual({ ok: true });
		expect(tries).toBe(2);
	});
});

// ── source checks ──────────────────────────────────────────────────────────

const ROOT = join(__dirname, '../../../..');
const SRC = join(ROOT, 'src');

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (/\.(ts|svelte)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p);
	}
	return out;
}

describe('source', () => {
	it('nothing but runtime-ref.ts imports the floor runtime at run time', { timeout: 30_000 }, () => {
		const direct = walk(SRC)
			.filter((f) => !f.endsWith(join('floor', 'runtime-ref.ts')))
			.filter((f) => /import\(\s*['"](?:\.{1,2}\/)*(?:[\w$/-]*\/)?(?:floor\/)?runtime['"]\s*\)/.test(readFileSync(f, 'utf8').replace(/typeof import\([^)]*\)/g, '')))
			.filter((f) => /floor/.test(readFileSync(f, 'utf8')))
			.map((f) => relative(ROOT, f));
		expect(direct).toEqual([]);
		// A static value import of runtime.ts would load it with the floor off.
		const statics = walk(SRC)
			.filter((f) => /^import\s+(?!type\b)[^;]*from\s+['"](?:\.\/runtime|\$lib\/server\/floor\/runtime|\.\/floor\/runtime)['"]/m.test(readFileSync(f, 'utf8')))
			.map((f) => relative(ROOT, f));
		expect(statics).toEqual([]);
	});

	it('step-program/http.ts does not import service.ts; StepProgramError lives in errors.ts and service.ts re-exports it', async () => {
		const http = readFileSync(join(SRC, 'lib/server/step-program/http.ts'), 'utf8');
		expect(http).not.toMatch(/from ['"]\.\/service['"]/);
		expect(http).toMatch(/from ['"]\.\/errors['"]/);
		const route = readFileSync(join(SRC, 'lib/server/floor/route-gate.ts'), 'utf8');
		expect(route).not.toMatch(/^import\s+(?!type\b)[^;]*step-program\/service['"]/m);
		const errors = await import('$lib/server/step-program/errors');
		const e = new errors.StepProgramError(409, 'Program Archived');
		expect(e).toMatchObject({ name: 'StepProgramError', status: 409, message: 'Program Archived' });
		expect(errors.isStepProgramError(e)).toBe(true);
		// Another copy of the class (a hot reload, a test stand-in) still counts; a plain error does not.
		class StepProgramError extends Error {
			constructor(
				public status: number,
				m: string
			) {
				super(m);
			}
		}
		expect(errors.isStepProgramError(new StepProgramError(400, 'x'))).toBe(true);
		expect(errors.isStepProgramError(new Error('x'))).toBe(false);
		expect(errors.isStepProgramError(Object.assign(new Error('x'), { status: 400 }))).toBe(false);
		expect(errors.isStepProgramError({ name: 'StepProgramError', status: 400 })).toBe(false);
	});

	it('stepRunnerError answers a StepProgramError with its status, anything else with a 500', async () => {
		const { stepRunnerError } = await import('$lib/server/step-program/http');
		const { StepProgramError } = await import('$lib/server/step-program/errors');
		const r = stepRunnerError(new StepProgramError(409, 'Run Not Active'), 'test');
		expect(r.status).toBe(409);
		expect(await r.json()).toEqual({ error: 'Run Not Active' });
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(stepRunnerError(new Error('boom'), 'test').status).toBe(500);
		err.mockRestore();
	});
});
