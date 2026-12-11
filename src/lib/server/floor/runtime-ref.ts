/**
 * The one way to reach the floor runtime (wave 3, 2026-12-11).
 *
 * Why: on a restart several first requests used to `await import('./runtime')` at
 * once. runtime.ts imports api-client.ts, which imports runtime.ts back (lazily), and
 * the dev server's module runner can hand a second, concurrent importer the module
 * while it is still evaluating: "Cannot access 'KEY' before initialization" in
 * floorRuntime(), a 500 for that request. Here the import happens once per process
 * and everyone awaits the same promise, which settles only after runtime.ts has
 * fully evaluated. A failed import is forgotten, so the next call tries again.
 *
 * With the floor off (no FLOOR_MONGODB_URI, or not BIMS_ROLE=floor, or on Vercel)
 * runtime.ts is never imported: floorRuntimeRef() answers null first.
 *
 * Light on purpose: only config.ts is imported statically; runtime.ts only by type.
 */
import { env } from '$env/dynamic/private';
import { floorEnabled } from './config';
import type { Runtime } from './runtime';

type RuntimeModule = typeof import('./runtime');
type Env = Record<string, string | undefined>;

let pending: Promise<RuntimeModule> | null = null;

/** runtime.ts, imported once (fully evaluated). Only call this with the floor on. */
export function loadFloorRuntimeModule(): Promise<RuntimeModule> {
	if (!pending) {
		pending = import('./runtime').catch((e) => {
			pending = null;
			throw e;
		});
	}
	return pending;
}

/** What callers use of runtime.ts: floorRuntime(). */
export type FloorRuntimeModule = Pick<RuntimeModule, 'floorRuntime'>;
const OFF: FloorRuntimeModule = { floorRuntime: () => null };

/**
 * runtime.ts's floorRuntime, the drop-in for `await import('./runtime')`: the real module
 * (imported once) with the floor on; with it off a stand-in whose floorRuntime() is null,
 * and runtime.ts is not imported.
 */
export async function floorRuntimeModule(e: Env = env): Promise<FloorRuntimeModule> {
	if (!floorEnabled(e)) return OFF;
	return loadFloorRuntimeModule();
}

/** The running floor (started on first use), or null when the floor is off. Never imports runtime.ts when off. */
export async function floorRuntimeRef(e: Env = env): Promise<Runtime | null> {
	if (!floorEnabled(e)) return null;
	return (await loadFloorRuntimeModule()).floorRuntime(e);
}

/** True once runtime.ts has been asked for in this process (tests: proves the floor-off path never loads it). */
export function floorRuntimeRequested(): boolean {
	return pending !== null;
}

/** Tests only: forget the cached import. */
export function _resetFloorRuntimeRef(): void {
	pending = null;
}
