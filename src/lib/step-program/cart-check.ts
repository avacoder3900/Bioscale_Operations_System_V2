/**
 * Cart Check 'Pre-fetched' (STEP-PROGRAM-1 §14.22): the rules the OT-2 runner
 * uses to decide fill or skip on the Pi, from a snapshot BIMS hands out with
 * the run's assignment, instead of the blocking POST check-cart per cart.
 *
 * They reproduce runnerCheckCart (src/lib/server/step-program/runner.ts) for
 * every case the snapshot can answer for sure, and fall back to that live call
 * for every case it cannot:
 *
 *   live rule (runnerCheckCart)                 Pi rule here
 *   ─────────────────────────────────────────   ──────────────────────────────────────
 *   empty read → skip "No Barcode Read"         same, no snapshot needed      (no-barcode)
 *   presence-only → fill any barcode            same, from the snapshot      (presence-only)
 *   cart at backing → fill (attachCart)         barcode in snapshot.eligible  (eligible)
 *     (a backed cart whose open bucket pass       left out of eligible by BIMS,
 *     is past backing: attachCart refuses →       so it asks live
 *     skip)
 *   cart already put on this run by an          barcode filled earlier in     (repeat)
 *     earlier cart → at "wax_filling" → skip      this run → same reason text
 *   anything else (other status, unknown        not in the snapshot → ask BIMS live
 *     cart, bucket label, test-mode synthetic)    (fallback 'unknown-barcode')
 *
 * A snapshot older than maxAgeS (fallback 'stale') or missing ('no-snapshot')
 * also asks BIMS live. The live call keeps the step's timeoutMs and offline
 * rule, so a Pre-fetched run is never worse off than a Live one.
 *
 * Pure, no I/O. Mirrored by hand in services/ot2-step-runner/cart_check.py;
 * both are held to __vectors__/cart-check/prefetch.json.
 */

export const CART_SNAPSHOT_SCHEMA = 'bims.cart-snapshot/1' as const;
/** Default and range of CompileOptions.cartCheckMaxAgeS, seconds. */
export const CART_CHECK_MAX_AGE_DEFAULT_S = 1800;
export const CART_CHECK_MAX_AGE_MIN_S = 60;
export const CART_CHECK_MAX_AGE_MAX_S = 14400;
/** At most this many eligible barcodes travel; past it the snapshot is marked incomplete (unknown codes ask live). */
export const CART_SNAPSHOT_CAP = 5000;

/** What BIMS hands the runner with a Pre-fetched run (RunnerAssignment.cartSnapshot). */
export interface CartSnapshot {
	schema: typeof CART_SNAPSHOT_SCHEMA;
	/** BIMS clock, ISO. The runner ages it by its own monotonic clock from receipt. */
	takenAt: string;
	/** Wax and not barcode-present-only: carts are looked up and recorded (runnerCheckCart's recordsCarts). */
	recordsCarts: boolean;
	testMode: boolean;
	/** Barcodes of every cartridge at status 'backing' that attachCart would take when it was taken, sorted. Empty when !recordsCarts. */
	eligible: string[];
	/** false = eligible was cut at CART_SNAPSHOT_CAP. */
	complete: boolean;
}

export type PrefetchRule = 'no-barcode' | 'presence-only' | 'repeat' | 'eligible';
export type PrefetchFallback = 'no-snapshot' | 'stale' | 'unknown-barcode';

export type PrefetchOutcome =
	| { decision: 'fill' | 'skip'; reason: string | null; rule: PrefetchRule }
	| { fallback: PrefetchFallback };

/**
 * What a cart event's `detail.basis` says about the decision (Pre-fetched steps only):
 * decided on the Pi from the snapshot, or asked live and why.
 */
export type CartDecisionBasis =
	| { mode: 'prefetched'; rule: PrefetchRule; snapshotTakenAt: string | null; snapshotAgeS: number | null }
	| { mode: 'live'; why: PrefetchFallback; snapshotTakenAt: string | null; snapshotAgeS: number | null };

/** runnerCheckCart's skip reason for an empty read. */
export const NO_BARCODE_REASON = 'No Barcode Read';

/** cartScanProblem's text for a cart already put on this run (status wax_filling), verbatim. */
export function repeatReason(barcode: string): string {
	return `Cartridge ${barcode} is at "wax_filling" — only backed carts (status backing) can be wax filled.`;
}

/** A snapshot the runner may use: the right schema and shape. */
export function isCartSnapshot(v: unknown): v is CartSnapshot {
	const s = v as Partial<CartSnapshot> | null;
	return (
		!!s &&
		typeof s === 'object' &&
		s.schema === CART_SNAPSHOT_SCHEMA &&
		typeof s.takenAt === 'string' &&
		typeof s.recordsCarts === 'boolean' &&
		typeof s.testMode === 'boolean' &&
		typeof s.complete === 'boolean' &&
		Array.isArray(s.eligible) &&
		s.eligible.every((b) => typeof b === 'string')
	);
}

/**
 * Decide one cart on the Pi, or say why BIMS must be asked live.
 *  barcode        what scanBarcode read ('' = nothing), trimmed as runnerCheckCart trims it
 *  ageS           seconds since the runner received the snapshot
 *  maxAgeS        the step's prefetch.maxAgeS
 *  filledThisRun  barcodes this run already decided 'fill' (on the Pi or live)
 */
export function decidePrefetched(
	snapshot: unknown,
	barcodeRaw: string,
	ctx: { ageS: number; maxAgeS: number; filledThisRun: Iterable<string> }
): PrefetchOutcome {
	const barcode = typeof barcodeRaw === 'string' ? barcodeRaw.trim().slice(0, 200) : '';
	if (!barcode) return { decision: 'skip', reason: NO_BARCODE_REASON, rule: 'no-barcode' };
	if (!isCartSnapshot(snapshot)) return { fallback: 'no-snapshot' };
	// Both follow from the run itself, never from cart data, so a stale snapshot still answers them.
	if (!snapshot.recordsCarts) return { decision: 'fill', reason: null, rule: 'presence-only' };
	for (const b of ctx.filledThisRun) if (b === barcode) return { decision: 'skip', reason: repeatReason(barcode), rule: 'repeat' };
	if (!(Number.isFinite(ctx.ageS) && ctx.ageS >= 0 && ctx.ageS <= ctx.maxAgeS)) return { fallback: 'stale' };
	if (snapshot.eligible.includes(barcode)) return { decision: 'fill', reason: null, rule: 'eligible' };
	return { fallback: 'unknown-barcode' };
}

/** The maxAgeS of a program's Pre-fetched checkCart steps, or null when every one is Live. */
export function prefetchMaxAgeOf(program: { tracks?: { ot2?: unknown[] } } | null | undefined): number | null {
	let found: number | null = null;
	const walk = (steps: unknown[] | undefined) => {
		for (const s of (steps ?? []) as Record<string, any>[]) {
			if (s?.type === 'checkCart' && s.prefetch && Number.isFinite(Number(s.prefetch.maxAgeS))) {
				const n = Number(s.prefetch.maxAgeS);
				found = found == null ? n : Math.max(found, n);
			}
			if (s?.type === 'ifDecision') {
				walk(s.fill);
				walk(s.skip);
			}
		}
	};
	walk(program?.tracks?.ot2);
	return found;
}
