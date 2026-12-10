/**
 * The Fill Lot step (2026-12-10), shared by the reagent wizard
 * (reagent-filling/+page.server.ts: selectFillLot, createFillLot,
 * recordBatchNote) and the Robot Arm Run page's Setup, so both behave the same:
 *
 *   openDayFillLot     the day's fill lot for a reagent lot (or non-calibrated +
 *                      the run's assay), opened on the first deck, joined after
 *   fillLotRunFields   the fill lot fields a run records, checked as the wizard
 *                      checks them (open, reagent lot active unless non-calibrated)
 *   writeBatchNote     the wizard's batch note write: one reagent_prep note per
 *                      cartridge and on the run, pull-then-push (idempotent)
 */
import {
	CartridgeRecord,
	FillLot,
	ReagentBatchRecord,
	ReagentSetLot,
	findOrOpenDayFillLot,
	NON_CALIBRATED_LOT_LABEL,
	NON_CALIBRATED_REAGENT_LOT
} from '$lib/server/db';

// ── shared with the wizard ────────────────────────────────────────────────

/** The day's fill lot for a reagent lot id (or 'non-calibrated' + the run's assay), opened on the first deck. */
export async function openDayFillLot(reagentLotId: string, assayId: string, name: string, actor: string): Promise<{ fillLot: Record<string, any>; reused: boolean } | { error: string }> {
	if (!reagentLotId) return { error: 'Pick a reagent lot, or "Non-calibrated reagent lot chemicals"' };
	if (reagentLotId === NON_CALIBRATED_REAGENT_LOT) return findOrOpenDayFillLot({ nonCalibrated: true, assayId }, { name, actor });
	const reagentLot = await ReagentSetLot.findById(reagentLotId).lean() as any;
	if (!reagentLot || reagentLot.status !== 'active') return { error: 'Reagent lot not found or retired' };
	return findOrOpenDayFillLot({ reagentLotId: String(reagentLot._id), reagentLotNumber: reagentLot.lotNumber, assayId: reagentLot.assayId ?? '' }, { name, actor });
}

export interface FillLotRunFields {
	fillLotId: string;
	fillLotNumber: string;
	reagentLotId: string;
	reagentLotNumber: string;
}

/**
 * The fill lot fields a run records for `fillLotId`: the lot must be open, and its reagent lot active
 * unless it is non-calibrated (fills before the lot exists). The wizard's selectFillLot checks, its words.
 */
export async function fillLotRunFields(fillLotId: string): Promise<{ fields: FillLotRunFields; fillLot: Record<string, any> } | { error: string }> {
	const fillLot = await FillLot.findById(fillLotId).lean() as any;
	if (!fillLot || !fillLot.fillLotNumber || fillLot.status !== 'open') return { error: 'Fill lot not found or closed' };
	// A non-calibrated fill lot has no reagent lot on purpose (fills before the lot exists). Any other
	// fill lot must point at an active research reagent lot.
	const nonCalibrated = !fillLot.reagentLotId && fillLot.reagentLotSource === 'non-calibrated';
	const reagentLot = fillLot.reagentLotId ? await ReagentSetLot.findById(fillLot.reagentLotId).lean() as any : null;
	if (!nonCalibrated && (!reagentLot || reagentLot.status !== 'active')) return { error: 'The fill lot\'s reagent lot is missing or retired' };
	return {
		fillLot,
		fields: {
			fillLotId,
			fillLotNumber: fillLot.fillLotNumber,
			reagentLotId: reagentLot ? String(reagentLot._id) : '',
			reagentLotNumber: reagentLot ? reagentLot.lotNumber : NON_CALIBRATED_LOT_LABEL
		}
	};
}

export interface BatchNoteEntry {
	_id: string;
	body: string;
	phase: string;
	author: { _id: string; username: string };
	createdAt: Date;
}

/**
 * The wizard's batch note write. Overrides any previous reagent_prep note on each cartridge
 * (pull-then-push) so there is at most one reagent_prep note per cartridge — idempotent across
 * repeated saves. Other phases' notes are untouched.
 */
export async function writeBatchNote(runId: string, cartridgeIds: string[], noteEntry: BatchNoteEntry): Promise<void> {
	// Two-step override: Mongo doesn't allow $pull + $push on the same field
	// in one update. Pull first, then push the new entry on every cartridge
	// AND on the run document — a single reagent_prep note exists in both
	// places, so run-history surfaces can read run.notes directly without
	// touching cartridges.
	await Promise.all([
		CartridgeRecord.updateMany(
			{ _id: { $in: cartridgeIds } },
			{ $pull: { notes: { phase: 'reagent_prep' } } }
		),
		ReagentBatchRecord.updateOne(
			{ _id: runId },
			{ $pull: { notes: { phase: 'reagent_prep' } } }
		)
	]);
	await Promise.all([
		CartridgeRecord.updateMany(
			{ _id: { $in: cartridgeIds } },
			{ $push: { notes: noteEntry } }
		),
		ReagentBatchRecord.updateOne(
			{ _id: runId },
			{ $push: { notes: noteEntry } }
		)
	]);
}
