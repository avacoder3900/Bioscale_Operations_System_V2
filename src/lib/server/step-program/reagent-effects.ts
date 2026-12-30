/**
 * Cart record changes of a reagent Step Program run (STEP-PROGRAM-1 §14.24),
 * the reagent twin of cart-effects.ts. The run's carts and tips go on a
 * ReagentBatchRecord, the record the reagent wizard writes:
 *
 *   reagentCartProblem  the wizard's admission rule (isReagentEligible, the same
 *                       helper as its scan check and its startRun gate)
 *   attachReagentCart   a fill decision puts the cart on cartridgesFilled with the
 *                       Setup cart position as its deckPosition; the cart's own
 *                       record is not changed until the run ends
 *   finalizeReagentStepRun  the run's end: only the carts the runner reported
 *                       filled stay on the run and are stamped reagent_filled by
 *                       finalizeReagentRun (the wizard's own finalize, unchanged),
 *                       on completed AND on stopped / failed, as wax does
 *   recordLateReagentFill  a fill reported after the run ended in BIMS
 *
 * The run's Batch Note (its reagent_prep note, from Setup) is written on each
 * cart stamped at the end, the wizard's pull-then-push (writeBatchNote).
 *
 * There is no test mode for reagent: a cart must already exist at the wax stage.
 * Accept Any Barcode (scanPresenceOnly) runs never come here (the callers check).
 */
import { connectDB, generateId, AssayDefinition, AuditLog, CartridgeRecord, ReagentBatchRecord } from '$lib/server/db';
// The reagent wizard's Fill Lot step and Batch Note (2026-12-10).
import { armFillLotForStart, runBatchNote, writeBatchNote, type StoredFillLotChoice } from '$lib/server/manufacturing/fill-lot-choice';
import { WAX_STAGE_STATUSES, isReagentEligible } from '$lib/shared/cartridge-wax-status';
import { findBucketLabels } from '$lib/server/services/bucket-service';
import { PRE_REAGENT_STATUSES, finalizeReagentRun } from '$lib/server/opentrons/run-lifecycle-records';
import { AttachError } from './cart-effects';
import type { User } from './common';

export { WAX_STAGE_STATUSES as REAGENT_ELIGIBLE_STATUSES };

/** The skip reason for a cart already on this reagent run (a later cart with the same barcode). */
export function reagentRepeatReason(barcode: string): string {
	return `Cartridge ${barcode} is already on this reagent run.`;
}

/** Why a read barcode cannot be reagent-filled, or null (the wizard's rules, its words). */
export async function reagentCartProblem(barcode: string): Promise<string | null> {
	await connectDB();
	const cart = (await CartridgeRecord.findById(barcode).select('_id status').lean()) as { status?: string } | null;
	if (!cart) {
		const labels = await findBucketLabels([barcode]);
		if (labels.size > 0) return `${barcode} is the label on bucket ${[...labels.values()][0]}, not a cartridge.`;
		return `Cartridge ${barcode} not found. It must go through wax filling first.`;
	}
	const gate = isReagentEligible(cart.status);
	return gate.ok ? null : `Cartridge ${barcode} can't be reagent-filled — ${gate.hint}.`;
}

type RunRef = { _id: string; cartPosition?: number | null };

/** The carts on the reagent run, in the order they were put on it. */
async function cartsOn(reagentRunId: string): Promise<{ cartridgeId: string; deckPosition?: number }[]> {
	const rb = (await ReagentBatchRecord.findById(reagentRunId).select('cartridgesFilled').lean()) as { cartridgesFilled?: any[] } | null;
	if (!rb) throw new AttachError(`Reagent run ${reagentRunId} not found`);
	return (rb.cartridgesFilled ?? []).map((c) => ({ cartridgeId: String(c.cartridgeId), deckPosition: c.deckPosition }));
}

/** True when this barcode is already on the reagent run. */
export async function onReagentRun(reagentRunId: string, barcode: string): Promise<boolean> {
	return (await cartsOn(reagentRunId)).some((c) => c.cartridgeId === barcode);
}

/**
 * Put a cart on the reagent run: it must be at the wax stage (reagentCartProblem).
 * A repeat for the same run is a no-op. Throws AttachError when it may not be filled.
 */
export async function attachReagentCart(run: RunRef, reagentRunId: string, barcode: string): Promise<void> {
	await connectDB();
	if (await onReagentRun(reagentRunId, barcode)) return;
	const problem = await reagentCartProblem(barcode);
	if (problem) throw new AttachError(problem);
	await ReagentBatchRecord.updateOne({ _id: reagentRunId }, { $push: { cartridgesFilled: { cartridgeId: barcode, deckPosition: run.cartPosition ?? 1 } } });
}

export interface FinalizeReagentInput {
	stepRunId: string;
	reagentRunId: string | null;
	status: 'completed' | 'stopped' | 'failed';
	/** Not Accept Any Barcode: carts were put on the reagent run. */
	recordsCarts: boolean;
	/** Recover (§14.19): close the run, stamp no cart. */
	leaveCarts: boolean;
	/** Barcodes whose cartOutcome 'filled' the runner reported. */
	filledBarcodes: string[];
	reason: string | null;
}

/**
 * The run's end for its ReagentBatchRecord:
 *  - carts on the run the runner did not report filled come off it (their records were never changed);
 *  - completed, or stopped / failed with filled carts: finalizeReagentRun stamps the filled carts
 *    reagent_filled, records the fill lot, consumes the tubes and seals and releases the robot;
 *  - stopped / failed: the run is then Aborted with the reason, as the wax run is aborted
 *    with its filled carts advanced. Recover stamps nothing.
 */
export async function finalizeReagentStepRun(user: User, f: FinalizeReagentInput): Promise<Record<string, unknown>> {
	if (!f.reagentRunId) return { reagentRun: null };
	await connectDB();
	const rb = (await ReagentBatchRecord.findById(f.reagentRunId).lean()) as any;
	if (!rb) return { reagentRun: null };
	const now = new Date();
	const onRun: any[] = rb.cartridgesFilled ?? [];
	const keep = f.recordsCarts && !f.leaveCarts ? onRun.filter((c) => f.filledBarcodes.includes(String(c.cartridgeId))) : [];
	if (keep.length !== onRun.length) await ReagentBatchRecord.updateOne({ _id: f.reagentRunId }, { $set: { cartridgesFilled: keep } });
	const stamp = f.status === 'completed' || keep.length > 0;
	if (stamp && !rb.finalizedAt) await finalizeReagentRun(f.reagentRunId, user, `step-program run ${f.status}`);
	// The Batch Note on every cart the run recorded, as the wizard's Save Note writes it.
	const note = runBatchNote(rb);
	if (note && keep.length > 0) await writeBatchNote(f.reagentRunId, keep.map((c) => String(c.cartridgeId)), note);
	let status = stamp ? 'Completed' : null;
	if (f.status !== 'completed') {
		status = 'Aborted';
		await ReagentBatchRecord.updateOne(
			{ _id: f.reagentRunId },
			{ $set: { status, abortReason: f.reason || `Step Program run ${f.status}`, runEndTime: now, robotReleasedAt: rb.robotReleasedAt ?? now } }
		);
	}
	await AuditLog.create({
		_id: generateId(),
		tableName: 'reagent_batch_records',
		recordId: f.reagentRunId,
		action: 'step_program.reagent_run_end',
		changedBy: user.username,
		changedAt: now,
		newData: { stepProgramRunId: f.stepRunId, status, recorded: keep.length, dropped: onRun.length - keep.length, leaveCarts: f.leaveCarts, userId: user._id }
	});
	return { reagentRun: f.reagentRunId, status, recorded: keep.length, dropped: onRun.length - keep.length };
}

/**
 * A cart the runner filled, reported after BIMS had already ended the run and applied its end
 * effects. The cart was physically filled, so it is recorded as the end effects would have:
 * put back on the run and stamped reagent_filled with the run's data. The caller claims the cart
 * first, so this runs once per cart. Throws AttachError when it cannot be recorded any more.
 */
export async function recordLateReagentFill(user: User, run: RunRef, reagentRunId: string, barcode: string): Promise<{ advanced: number }> {
	await connectDB();
	const rb = (await ReagentBatchRecord.findById(reagentRunId).lean()) as any;
	if (!rb) throw new AttachError(`Reagent run ${reagentRunId} not found`);
	const problem = await reagentCartProblem(barcode);
	if (problem) throw new AttachError(problem);
	if (!(rb.cartridgesFilled ?? []).some((c: any) => String(c.cartridgeId) === barcode)) {
		await ReagentBatchRecord.updateOne({ _id: reagentRunId }, { $push: { cartridgesFilled: { cartridgeId: barcode, deckPosition: run.cartPosition ?? 1 } } });
	}
	if (!rb.finalizedAt) {
		// Ended with no cart filled (Aborted, never finalized): finalize now with this cart, keep it Aborted.
		await finalizeReagentRun(reagentRunId, user, 'step-program late journal');
		if (rb.status === 'Aborted') await ReagentBatchRecord.updateOne({ _id: reagentRunId }, { $set: { status: 'Aborted' } });
		await lateNote(rb, reagentRunId, barcode);
		return { advanced: 1 };
	}
	// Already finalized: the same stamp finalizeReagentRun gives each cart.
	const now = new Date();
	const isResearch = rb.isResearch === true;
	const fillAssay = !isResearch && rb.assayType?._id ? { assayId: String(rb.assayType._id), assayName: String(rb.assayType.name ?? '') } : {};
	const r = await CartridgeRecord.updateOne(
		{ _id: barcode, 'reagentFilling.recordedAt': { $exists: false }, status: { $in: PRE_REAGENT_STATUSES } },
		{
			$set: {
				'reagentFilling.runId': rb._id,
				'reagentFilling.wellIssues': [],
				'reagentFilling.robotId': rb.robot?._id,
				'reagentFilling.robotName': rb.robot?.name,
				'reagentFilling.assayType': isResearch ? null : rb.assayType,
				'reagentFilling.isResearch': isResearch,
				'reagentFilling.deckPosition': run.cartPosition ?? 1,
				'reagentFilling.fillLotId': rb.fillLotId ?? '',
				'reagentFilling.fillLotNumber': rb.fillLotNumber ?? '',
				'reagentFilling.deckNumber': rb.deckNumber ?? null,
				'reagentFilling.reagentLotId': rb.reagentLotId ?? '',
				'reagentFilling.reagentLotNumber': rb.reagentLotNumber ?? '',
				'reagentFilling.operator': rb.operator,
				'reagentFilling.fillDate': now,
				'reagentFilling.recordedAt': now,
				...fillAssay,
				status: 'reagent_filled'
			}
		}
	);
	const advanced = (r as { modifiedCount?: number }).modifiedCount ? 1 : 0;
	if (advanced) await lateNote(rb, reagentRunId, barcode);
	return { advanced };
}

/** A late cart gets the run's Batch Note too (pull-then-push on it and the run). */
async function lateNote(rb: any, reagentRunId: string, barcode: string): Promise<void> {
	const note = runBatchNote(rb);
	if (note) await writeBatchNote(reagentRunId, [barcode], note);
}

/**
 * The ReagentBatchRecord fields a reagent Start takes from Setup, checked as the wizard checks
 * them: an assay unless Research Run (Research Run carries none), the assay found; the Fill Lot
 * step's choice if it is today's, else today's default (the wizard's), checked as selectFillLot
 * checks it (open; reagent lot active unless non-calibrated), in the wizard's words.
 */
export async function reagentStartRecord(
	s: { assayTypeId: string | null; isResearch: boolean } & StoredFillLotChoice,
	opts: { actor: string; now?: Date; noOpen?: boolean }
): Promise<{ fields: Record<string, unknown> } | { error: string }> {
	await connectDB();
	const isResearch = s.isResearch === true;
	let assayType: { _id: string; name: string; skuCode?: string } | null = null;
	if (!isResearch) {
		if (!s.assayTypeId) return { error: 'Choose An Assay' };
		const a = (await AssayDefinition.findById(s.assayTypeId, { _id: 1, name: 1, skuCode: 1 }).lean()) as any;
		if (!a) return { error: 'Assay Not Found' };
		assayType = { _id: String(a._id), name: String(a.name ?? ''), skuCode: a.skuCode ?? undefined };
	}
	const now = opts.now ?? new Date();
	const lot = await armFillLotForStart(s, { assayId: assayType?._id ?? '', actor: opts.actor, now, noOpen: opts.noOpen });
	if ('error' in lot) return { error: lot.error };
	return { fields: { assayType, isResearch, fillLotSelectedAt: now, ...lot.fields } };
}
