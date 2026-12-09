/**
 * Cart record changes of a Step Program run (STEP-PROGRAM-1 §9.2), the same
 * ones the Protocol mode makes:
 *
 *   cartScanProblem   = arm-wax-fill.ts cartScanProblem (private there; copied verbatim)
 *   attachCart        = arm-wax-fill.ts attachCart (private there; copied, the loop
 *                       argument replaced by the run's robot) + the cycleDecide
 *                       $addToSet onto the WaxFillingRun
 *   bucketRefusal     = the refusal attachCart would throw for a backed cart, read only
 *                       (Cart Check Pre-fetched, §14.22: the snapshot and the re-check)
 *   revertToBacked    = run-lifecycle-records.ts revertToBacked (private there; copied)
 *   advanceCartsToWaxFilled — exported, reused as is
 *
 * None of the originals is edited. Dry fluid and barcode-present-only runs
 * never come here (the callers check): nothing is looked up or recorded.
 */
import { connectDB, generateId, AuditLog, BucketCycle, CartridgeRecord, WaxFillingRun } from '$lib/server/db';
import { BACKED_STAGE, STAGE_LABELS, consumeCarts, cycleLabel, findBucketLabels, returnCarts, BucketError } from '$lib/server/services/bucket-service';
import { hardDeleteUnfinalizedCartridges } from '$lib/server/services/cartridge-hard-delete';
import { advanceCartsToWaxFilled } from '$lib/server/opentrons/run-lifecycle-records';
import { audit, opRef, type User } from './common';

/** Why a read barcode cannot be filled, or null. Verbatim rules of arm-wax-fill cartScanProblem. */
export async function cartScanProblem(barcode: string, testMode: boolean): Promise<string | null> {
	const cart = (await CartridgeRecord.findById(barcode).select('_id status').lean()) as { status?: string } | null;
	if (!cart) {
		const labels = await findBucketLabels([barcode]);
		if (labels.size > 0) return `${barcode} is the label on bucket ${[...labels.values()][0]}, not a cartridge.`;
		if (testMode) return null; // synthesised as a backed cart at the fill
		return `Cartridge ${barcode} is not in the system (a cart exists once it is scanned into a production bucket; test mode in Setup synthesises test carts).`;
	}
	if (cart.status !== 'backing') return `Cartridge ${barcode} is at "${cart.status ?? '(none)'}" — only backed carts (status backing) can be wax filled.`;
	return null;
}

/** consumeCarts' refusal for a pass past backing, as attachCart words it (Bucket <id> #<n>: …). */
function stageRefusal(cyc: { bucketId: string; cycleNumber: number; stage?: string }): string {
	const label = cycleLabel(cyc.bucketId, cyc.cycleNumber);
	const msg = `${label} is at ${STAGE_LABELS[cyc.stage as keyof typeof STAGE_LABELS]} — only ${STAGE_LABELS.backing} buckets feed wax filling. Advance it on the board first.`;
	return `Bucket ${cyc.bucketId} #${cyc.cycleNumber}: ${msg}`;
}

/**
 * The refusal attachCart would throw for this backed cart, or null, without
 * changing anything: an open bucket pass that lists the cart is not at the
 * backing stage (consumeCarts refuses it). Only open passes that list the cart
 * are drawn from, so that is the one refusal the bucket side can give.
 */
export async function bucketRefusal(barcode: string): Promise<string | null> {
	const cycles = (await BucketCycle.find({ status: 'open', cartridgeIds: barcode }).select('_id bucketId cycleNumber stage').lean()) as any[];
	const bad = cycles.find((c) => c.stage !== BACKED_STAGE);
	return bad ? stageRefusal(bad) : null;
}

/** Of these barcodes, the ones bucketRefusal would refuse (one query over the open passes past backing). */
export async function bucketRefusedBarcodes(barcodes: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	if (!barcodes.length) return out;
	const want = new Set(barcodes);
	const cycles = (await BucketCycle.find({ status: 'open', stage: { $ne: BACKED_STAGE } }).select('_id cartridgeIds').lean()) as any[];
	for (const c of cycles) for (const id of c.cartridgeIds ?? []) if (want.has(String(id))) out.add(String(id));
	return out;
}

export class AttachError extends Error {
	constructor(
		message: string,
		public status = 409
	) {
		super(message);
	}
}

/**
 * Put a cart on the run's WaxFillingRun the way the Protocol mode's attachCart
 * does: it must exist at `backing` (or be synthesised in test mode), it is drawn
 * out of its backed bucket pass, and goes to `wax_filling` pointing at the run.
 * A repeat for the same run is a no-op. Throws AttachError when it may not be filled.
 */
export async function attachCart(
	user: User,
	run: { _id: string; robot?: { _id?: string; name?: string } | null; cartPosition?: number | null },
	waxRunId: string,
	barcode: string,
	testMode: boolean
): Promise<void> {
	await connectDB();
	const cart = (await CartridgeRecord.findById(barcode).select('_id status waxFilling.runId backing.synthetic').lean()) as any;
	const now = new Date();
	if (!cart) {
		if (!testMode) {
			throw new AttachError(
				`Cartridge ${barcode} is not in the system. A cart exists once it is scanned into a production bucket; or turn on test mode in Setup to synthesise test carts.`
			);
		}
		const labels = await findBucketLabels([barcode]);
		if (labels.size > 0) throw new AttachError(`${barcode} is the label on bucket ${[...labels.values()][0]}, not a cartridge.`);
		await CartridgeRecord.updateOne(
			{ _id: barcode },
			{ $setOnInsert: { _id: barcode, status: 'backing', 'backing.operator': opRef(user), 'backing.recordedAt': now, 'backing.synthetic': true } },
			{ upsert: true }
		);
		await audit(user, 'step_program.synthetic_cart', 'cartridge_records', barcode, { stepProgramRunId: String(run._id), waxRunId, testMode: true });
	} else if (cart.status === 'wax_filling' && cart.waxFilling?.runId === waxRunId) {
		await WaxFillingRun.updateOne({ _id: waxRunId }, { $addToSet: { cartridgeIds: barcode } });
		return; // already on this run
	} else if (cart.status !== 'backing') {
		throw new AttachError(`Cartridge ${barcode} is at "${cart.status ?? '(none)'}" — only backed carts (status backing) can be wax filled.`);
	}
	const cycles = (await BucketCycle.find({ status: 'open', cartridgeIds: barcode }).select('_id bucketId cycleNumber').lean()) as any[];
	for (const cyc of cycles) {
		try {
			await consumeCarts({ cycleId: String(cyc._id), barcodes: [barcode], waxRunId, user: opRef(user) });
		} catch (e) {
			if (e instanceof BucketError) throw new AttachError(`Bucket ${cyc.bucketId} #${cyc.cycleNumber}: ${e.message}`, e.status);
			throw e;
		}
	}
	await CartridgeRecord.updateOne(
		{ _id: barcode },
		{
			$set: {
				status: 'wax_filling',
				'waxFilling.runId': waxRunId,
				'waxFilling.robotId': run.robot?._id ?? null,
				'waxFilling.robotName': run.robot?.name ?? null,
				'waxFilling.deckPosition': run.cartPosition ?? 1,
				'waxFilling.operator': opRef(user)
			}
		}
	);
	await WaxFillingRun.updateOne({ _id: waxRunId }, { $addToSet: { cartridgeIds: barcode } });
}

/**
 * Runner 0.5.0 late journal: a cart the runner filled, reported after BIMS had already ended
 * the run (Recover, a silent-runner Stop, a lost run) and applied its end effects. The cart was
 * physically filled, so it is recorded as the end effects would have: put on the run's wax run
 * (attachCart: a no-op when still there, drawn from its backed pass again when the end sent it
 * back) and advanced to wax_filled. The caller claims the cart first, so this runs once per cart.
 * Throws AttachError when the cart cannot be recorded any more (moved on since).
 */
export async function recordLateFill(
	user: User,
	run: { _id: string; robot?: { _id?: string; name?: string } | null; cartPosition?: number | null },
	waxRunId: string,
	barcode: string,
	testMode: boolean
): Promise<{ advanced: number }> {
	await attachCart(user, run, waxRunId, barcode, testMode);
	const wax = (await WaxFillingRun.findById(waxRunId).lean()) as any;
	if (!wax) throw new AttachError(`Wax run ${waxRunId} not found`);
	const { advanced } = await advanceCartsToWaxFilled(wax, [barcode], user, 'step-program late journal');
	return { advanced };
}

/** Carts on the run that never got wax go back to `backing` and back into their bucket pass (revertToBacked, copied). */
export async function revertToBacked(scannedIds: string[], runId: string, reason: string, user: User, verb: 'cancelled' | 'aborted'): Promise<void> {
	if (!scannedIds.length) return;
	const real = (await CartridgeRecord.find({
		_id: { $in: scannedIds },
		'waxFilling.runId': runId,
		status: 'wax_filling',
		'backing.synthetic': { $ne: true },
		$or: [
			{ 'bucket.cycleId': { $exists: true, $ne: null } },
			{ 'backing.parentLotRecordId': { $exists: true, $ne: null } },
			{ 'backing.manualBackedAt': { $exists: true, $ne: null } }
		]
	})
		.select('_id')
		.lean()) as any[];
	const realIds = real.map((c) => String(c._id));
	if (realIds.length > 0) {
		await CartridgeRecord.updateMany({ _id: { $in: realIds } }, { $set: { status: 'backing' }, $unset: { waxFilling: '' } });
		try {
			const r = await returnCarts({ barcodes: realIds, waxRunId: runId, reason, user: opRef(user) });
			if (r.loose.length > 0) console.warn(`[step-program ${verb}] ${r.loose.length} cart(s) returned loose at 'backing': ${r.loose.join(', ')}`);
		} catch (e) {
			console.error(`[step-program ${verb}] returnCarts failed:`, e instanceof Error ? e.message : e);
		}
	}
	await hardDeleteUnfinalizedCartridges(
		{ _id: { $in: scannedIds }, 'waxFilling.runId': runId, status: 'wax_filling' },
		{ reason: `Wax run ${verb} — synthetic (test-mode) cartridge removed`, user, oldData: { runId } }
	);
}

export interface FinalizeWaxInput {
	stepRunId: string;
	waxRunId: string | null;
	status: 'completed' | 'stopped' | 'failed';
	/** Wax and not barcode-present-only: carts were put on the wax run. */
	recordsCarts: boolean;
	/** Barcodes whose cartOutcome 'filled' the runner reported. */
	filledBarcodes: string[];
	reason: string | null;
}

/**
 * The run's end for its WaxFillingRun:
 *  - carts the runner reported filled → wax_filled (advanceCartsToWaxFilled),
 *    on completed AND on stopped / failed (they are physically filled, the way
 *    the Protocol mode's smart abort advances the carts the robot finished);
 *  - every other cart on the run → back to backing;
 *  - the WaxFillingRun → completed (completed) or aborted (stopped / failed),
 *    which releases the robot.
 * Returns what it did for the audit row.
 */
export async function finalizeWaxRun(user: User, f: FinalizeWaxInput): Promise<Record<string, unknown>> {
	if (!f.waxRunId) return { waxRun: null };
	await connectDB();
	const wax = (await WaxFillingRun.findById(f.waxRunId).lean()) as any;
	if (!wax) return { waxRun: null };
	const now = new Date();
	let advanced = 0;
	let reverted = 0;
	if (f.recordsCarts) {
		const onRun: string[] = (wax.cartridgeIds ?? []).map(String);
		const filled = onRun.filter((id) => f.filledBarcodes.includes(id));
		if (filled.length) advanced = (await advanceCartsToWaxFilled(wax, filled, user, `step-program run ${f.status}`)).advanced;
		const rest = onRun.filter((id) => !filled.includes(id));
		if (rest.length) {
			await revertToBacked(rest, f.waxRunId, `step program run ${f.status}: cart not filled`, user, f.status === 'completed' ? 'cancelled' : 'aborted');
			reverted = rest.length;
		}
	}
	const set: Record<string, unknown> =
		f.status === 'completed'
			? { status: 'completed', robotReleasedAt: now, runEndTime: now, opentronsRunFinalStatus: 'succeeded' }
			: { status: 'aborted', abortReason: f.reason || `Step Program run ${f.status}`, runEndTime: now, opentronsRunFinalStatus: f.status === 'failed' ? 'failed' : 'stopped' };
	await WaxFillingRun.updateOne({ _id: f.waxRunId }, { $set: set });
	await AuditLog.create({
		_id: generateId(),
		tableName: 'wax_filling_runs',
		recordId: f.waxRunId,
		action: 'step_program.wax_run_end',
		changedBy: user.username,
		changedAt: now,
		newData: { stepProgramRunId: f.stepRunId, ...set, advanced, reverted, userId: user._id }
	});
	return { waxRun: f.waxRunId, status: set.status, advanced, reverted };
}
