/**
 * Cart Check 'Pre-fetched' on the BIMS side (STEP-PROGRAM-1 §14.22):
 *
 *   buildCartSnapshot   what the runner decides from, taken when a Pre-fetched
 *                       run's assignment is handed out;
 *   liveCartVerdict     what runnerCheckCart would answer for a cart right now;
 *   recheckOf / flag    every decision the Pi made from the snapshot is checked
 *                       against live data when its event arrives. A disagreement
 *                       is flagged (the cart row, the run's count, an AuditLog row
 *                       and a BimsAnomaly row); no cart is changed because of it.
 *
 * A Live program never comes here: its assignment carries no snapshot and its
 * events carry no basis.
 */
import { BimsAnomaly, CartridgeRecord, StepProgramRun, connectDB, generateId } from '$lib/server/db';
import {
	CART_SNAPSHOT_CAP,
	CART_SNAPSHOT_SCHEMA,
	NO_BARCODE_REASON,
	repeatReason,
	type CartDecisionBasis,
	type CartSnapshot
} from '$lib/step-program/cart-check';
import { STEP_RUNNER_USER, auditQuiet, isActive } from './common';
import { bucketRefusal, bucketRefusedBarcodes, cartScanProblem } from './cart-effects';
import { REAGENT_ELIGIBLE_STATUSES, onReagentRun, reagentCartProblem, reagentRepeatReason } from './reagent-effects';

/** What a Pi decision is re-checked as when its event arrives after the run ended in BIMS (Live gets a 409 and holds). */
export const RUN_ENDED_REASON = 'Run Ended In BIMS';

type RunDoc = Record<string, any>;

const recordsCartsOf = (run: RunDoc): boolean => (run.fluid === 'wax' || run.fluid === 'reagent') && !run.scanPresenceOnly;

/**
 * Every cartridge at 'backing' now that attachCart would take, by barcode
 * (sorted, capped). A backed cart whose open bucket pass is past backing is left
 * out: attachCart refuses it, so the Pi must ask live (and gets the skip).
 * Presence-only runs need none.
 */
export async function buildCartSnapshot(run: RunDoc, now = new Date()): Promise<CartSnapshot> {
	const recordsCarts = recordsCartsOf(run);
	let eligible: string[] = [];
	let complete = true;
	if (recordsCarts && run.fluid === 'reagent') {
		// A reagent run (2026-12-10): every cart at the wax stage, the carts reagentCartProblem passes.
		await connectDB();
		const rows = (await CartridgeRecord.find({ status: { $in: [...REAGENT_ELIGIBLE_STATUSES] } })
			.select('_id')
			.sort({ _id: 1 })
			.limit(CART_SNAPSHOT_CAP + 1)
			.lean()) as { _id: unknown }[];
		complete = rows.length <= CART_SNAPSHOT_CAP;
		eligible = rows.map((r) => String(r._id)).filter((b) => b && b.length <= 200).slice(0, CART_SNAPSHOT_CAP);
		eligible.sort();
	} else if (recordsCarts) {
		await connectDB();
		const rows = (await CartridgeRecord.find({ status: 'backing' })
			.select('_id')
			.sort({ _id: 1 })
			.limit(CART_SNAPSHOT_CAP + 1)
			.lean()) as { _id: unknown }[];
		complete = rows.length <= CART_SNAPSHOT_CAP;
		const backed = rows.map((r) => String(r._id)).filter((b) => b && b.length <= 200);
		const refused = await bucketRefusedBarcodes(backed);
		eligible = backed.filter((b) => !refused.has(b)).slice(0, CART_SNAPSHOT_CAP);
		eligible.sort();
	}
	// Test Mode is gone (2026-12-10); testMode stays on the wire as false, the runner's shape check needs it.
	return { schema: CART_SNAPSHOT_SCHEMA, takenAt: now.toISOString(), recordsCarts, testMode: false, eligible, complete };
}

/**
 * What runnerCheckCart would answer for cart index i (0-based) with this barcode
 * right now, without changing anything. A cart already on this run's wax run is
 * a fill for the cart that put it there (a retried batch) and the repeat skip
 * for any later cart with the same barcode. A run that has ended in BIMS answers
 * no cart (Live gets a 409 and holds): any Pi fill then disagrees. A backed cart
 * attachCart would refuse is the skip runnerCheckCart turns that refusal into.
 */
export async function liveCartVerdict(run: RunDoc, i: number, barcodeRaw: string): Promise<{ decision: 'fill' | 'skip'; reason: string | null }> {
	if (!isActive(run.status)) return { decision: 'skip', reason: RUN_ENDED_REASON };
	const barcode = typeof barcodeRaw === 'string' ? barcodeRaw.trim().slice(0, 200) : '';
	if (!barcode) return { decision: 'skip', reason: NO_BARCODE_REASON };
	if (!recordsCartsOf(run)) return { decision: 'fill', reason: null };
	if (run.fluid === 'reagent') {
		// Already on this run: the cart that put it there (a retried batch) fills, a later cart is the repeat skip.
		if (run.reagentRunId && (await onReagentRun(String(run.reagentRunId), barcode))) {
			const earlier = (run.cartOutcomes ?? []).some((c: RunDoc, j: number) => j < i && (c?.barcode ?? '') === barcode && c?.decision === 'fill');
			return earlier ? { decision: 'skip', reason: reagentRepeatReason(barcode) } : { decision: 'fill', reason: null };
		}
		const problem = await reagentCartProblem(barcode);
		return problem ? { decision: 'skip', reason: problem } : { decision: 'fill', reason: null };
	}
	const rec = (await CartridgeRecord.findById(barcode).select('_id status waxFilling.runId').lean()) as RunDoc | null;
	if (rec && rec.status === 'wax_filling' && run.waxRunId && String(rec.waxFilling?.runId ?? '') === String(run.waxRunId)) {
		const earlier = (run.cartOutcomes ?? []).some((c: RunDoc, j: number) => j < i && (c?.barcode ?? '') === barcode && c?.decision === 'fill');
		return earlier ? { decision: 'skip', reason: repeatReason(barcode) } : { decision: 'fill', reason: null };
	}
	const problem = await cartScanProblem(barcode);
	if (problem) return { decision: 'skip', reason: problem };
	const refusal = rec ? await bucketRefusal(barcode) : null;
	return refusal ? { decision: 'skip', reason: refusal } : { decision: 'fill', reason: null };
}

const RULES = new Set(['no-barcode', 'presence-only', 'repeat', 'eligible']);
const FALLBACKS = new Set(['no-snapshot', 'stale', 'unknown-barcode']);

/** A cart event's detail.basis, cleaned; null when absent or malformed (a Live step sends none). */
export function cleanBasis(raw: unknown): CartDecisionBasis | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const b = raw as Record<string, unknown>;
	const takenAt = typeof b.snapshotTakenAt === 'string' ? b.snapshotTakenAt.slice(0, 40) : null;
	const age = typeof b.snapshotAgeS === 'number' && Number.isFinite(b.snapshotAgeS) ? Math.round(b.snapshotAgeS * 10) / 10 : null;
	if (b.mode === 'prefetched' && typeof b.rule === 'string' && RULES.has(b.rule)) {
		return { mode: 'prefetched', rule: b.rule as Extract<CartDecisionBasis, { mode: 'prefetched' }>['rule'], snapshotTakenAt: takenAt, snapshotAgeS: age };
	}
	if (b.mode === 'live' && typeof b.why === 'string' && FALLBACKS.has(b.why)) {
		return { mode: 'live', why: b.why as Extract<CartDecisionBasis, { mode: 'live' }>['why'], snapshotTakenAt: takenAt, snapshotAgeS: age };
	}
	return null;
}

export interface CartRecheck {
	/** What BIMS would have answered from live data when the event arrived. */
	decision: 'fill' | 'skip';
	reason: string | null;
	/** The Pi's decision matched it (and, for a fill, the cart could be recorded). */
	agrees: boolean;
	at: Date;
}

export function recheckOf(piDecision: 'fill' | 'skip', live: { decision: 'fill' | 'skip'; reason: string | null }, at: Date): CartRecheck {
	return { decision: live.decision, reason: live.reason, agrees: live.decision === piDecision, at };
}

/**
 * A Pi decision BIMS disagrees with: an AuditLog row and an open BimsAnomaly
 * (one per run and cart), plus the run's count. Never throws into event ingestion;
 * never touches the cart.
 */
export async function flagDisagreement(
	run: RunDoc,
	cart: number,
	barcode: string | null,
	piDecision: 'fill' | 'skip',
	recheck: CartRecheck,
	basis: CartDecisionBasis | null,
	disagreements: number
): Promise<void> {
	const runId = String(run._id);
	const details = {
		stepProgramRunId: runId,
		waxRunId: run.waxRunId ?? null,
		robot: run.robot?.name ?? null,
		cart,
		barcode,
		piDecision,
		liveDecision: recheck.decision,
		liveReason: recheck.reason,
		basis
	};
	try {
		await StepProgramRun.updateOne({ _id: runId }, { $set: { checkDisagreements: disagreements } });
	} catch (e) {
		console.error('[step-program] disagreement count failed:', runId, e instanceof Error ? e.message : e);
	}
	await auditQuiet(STEP_RUNNER_USER, 'step_program.cart_check_disagrees', 'step_program_runs', runId, details);
	try {
		await BimsAnomaly.updateOne(
			{ kind: 'other', targetType: 'StepProgramRunCart', targetId: `${runId}:${cart}` },
			{
				$set: { severity: 'warning', details: { check: 'step_program.cart_check_prefetched', ...details }, lastSeenAt: recheck.at },
				$setOnInsert: { _id: generateId(), firstSeenAt: recheck.at, occurrenceCount: 1 }
			},
			{ upsert: true }
		);
	} catch (e) {
		console.error('[step-program] anomaly row failed:', runId, e instanceof Error ? e.message : e);
	}
}
