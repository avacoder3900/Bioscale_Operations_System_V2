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
 *
 * The arm half: Setup stores the choice with its (lab) day. A choice saved on
 * an earlier day is not used: the page and Start fall back to today's default,
 * as a fresh wizard run does (armFillLotChoice, resolveFillLotPick,
 * armFillLotForStart).
 */
import {
	CartridgeRecord,
	FillLot,
	ReagentBatchRecord,
	ReagentSetLot,
	fillLotDay,
	findOrOpenDayFillLot,
	NON_CALIBRATED_LOT_LABEL,
	NON_CALIBRATED_REAGENT_LOT
} from '$lib/server/db';
import { defaultReagentLotIdFor, findLastTodayDeckOnFillLot, findResearchReagentLots, findTodayOpenFillLots } from './reagent-choices';
// Floor Write API Wave 3 (2026-12-11): on the floor the arm Setup's fill lot and Batch Note go to the cloud as runs.*.
import { floorWrite, onFloor } from '$lib/server/floor/api-write';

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

/** The run's reagent_prep note (the batch note), or null. */
export function runBatchNote(run: { notes?: any[] } | null | undefined): BatchNoteEntry | null {
	const n = (run?.notes ?? []).find((x: any) => x?.phase === 'reagent_prep');
	return n ? (n as BatchNoteEntry) : null;
}

// ── the Robot Arm Run page's Setup ────────────────────────────────────────

/** A stored Batch Note as the run and cart note entry (its _id shared by the run and its carts). */
export function batchNoteEntryFrom(n: { noteId: string; body: string; author: { _id: string; username: string }; savedAt: string | Date }): BatchNoteEntry {
	return { _id: n.noteId, body: n.body, phase: 'reagent_prep', author: { _id: n.author._id, username: n.author.username }, createdAt: new Date(n.savedAt) };
}

/**
 * Save Note while an arm reagent run is going: the wizard's write on the run and on the carts the runner
 * has reported filled so far (the rest get it at the run's end). Returns how many carts it was written on.
 */
export async function applyBatchNoteToRun(reagentRunId: string, filledBarcodes: string[], entry: BatchNoteEntry): Promise<number> {
	const rb = (await ReagentBatchRecord.findById(reagentRunId).select('cartridgesFilled').lean()) as any;
	if (!rb) return 0;
	if (onFloor()) {
		const r = await floorWrite<{ cartridgeCount: number }>('runs.applyBatchNote', {
			target: { id: reagentRunId },
			data: { noteId: entry._id, body: entry.body, savedAt: new Date(entry.createdAt).toISOString(), barcodes: [...new Set(filledBarcodes)] }
		});
		return r?.cartridgeCount ?? 0;
	}
	const ids: string[] = (rb.cartridgesFilled ?? []).map((c: any) => String(c.cartridgeId)).filter((id: string) => filledBarcodes.includes(id));
	await writeBatchNote(reagentRunId, ids, entry);
	return ids.length;
}

/** The Fill Lot choice stored on a Setup (ArmWaxFillSettings). fillLotDay null = never chosen. */
export interface StoredFillLotChoice {
	/** The lab day (YYYYMMDD, America/Chicago) the choice was made on. */
	fillLotDay: string | null;
	fillLotId: string | null;
	fillLotNumber: string | null;
	reagentLotId: string | null;
	reagentLotNumber: string | null;
}

/** The Setup's Batch Note: kept with the Setup, used on the day it was saved. */
export interface StoredBatchNote {
	/** The note entry's _id on the run and its carts. */
	noteId: string;
	body: string;
	author: { _id: string; username: string };
	savedAt: string;
}

export const NO_FILL_LOT: Omit<StoredFillLotChoice, 'fillLotDay'> = { fillLotId: null, fillLotNumber: null, reagentLotId: null, reagentLotNumber: null };

/** The reagent lot select's value for a stored choice: '' (no fill lot), 'non-calibrated', or a reagent lot id. */
export function choiceValue(c: Pick<StoredFillLotChoice, 'fillLotId' | 'reagentLotId'>): string {
	if (!c.fillLotId) return '';
	return c.reagentLotId || NON_CALIBRATED_REAGENT_LOT;
}

/** True when the stored choice was made today (the lab's day): only then is it used. */
export function choiceIsToday(c: Pick<StoredFillLotChoice, 'fillLotDay'>, now = new Date()): boolean {
	return !!c.fillLotDay && c.fillLotDay === fillLotDay(now);
}

/** The Batch Note when it was saved today (the lab's day), else null. */
export function todaysBatchNote(n: StoredBatchNote | null | undefined, now = new Date()): StoredBatchNote | null {
	if (!n?.body || !n.savedAt) return null;
	return fillLotDay(new Date(n.savedAt)) === fillLotDay(now) ? n : null;
}

/** The wizard's default: today's last deck's reagent lot when its fill lot is still open, else '' (no fill lot). */
export async function todaysDefaultReagentLotId(openFillLots: any[], now = new Date()): Promise<string> {
	const last = (await findLastTodayDeckOnFillLot(now)) as any;
	return defaultReagentLotIdFor(last?.fillLotId ?? '', openFillLots);
}

/** What the Run page shows for the Fill Lot step: the wizard's lists, default and the choice in effect. */
export async function armFillLotChoice(saved: StoredFillLotChoice, now = new Date()) {
	const [reagentLots, fillLots] = await Promise.all([findResearchReagentLots(), findTodayOpenFillLots(now)]);
	const defaultReagentLotId = await todaysDefaultReagentLotId(fillLots as any[], now);
	return {
		reagentLots: JSON.parse(JSON.stringify(reagentLots)) as any[],
		fillLots: JSON.parse(JSON.stringify(fillLots)) as any[],
		defaultReagentLotId,
		/** Today's stored choice, else today's default. */
		reagentLotChoice: choiceIsToday(saved, now) ? choiceValue(saved) : defaultReagentLotId
	};
}

/**
 * Setup's reagent lot select, saved: the wizard's selectFillLot at pick time. A reagent lot (or
 * non-calibrated, with the run's assay) opens or joins today's fill lot; '' is no fill lot. The pick
 * is kept as saved when it is today's and unchanged (a non-calibrated lot is per assay, so a new
 * assay re-joins). Left out (undefined): the saved choice stays.
 */
export async function resolveFillLotPick(
	input: unknown,
	saved: StoredFillLotChoice,
	ctx: { assayTypeId: string | null; isResearch: boolean; assayChanged: boolean; actor: string; now?: Date }
): Promise<{ choice: StoredFillLotChoice; changed: boolean } | { error: string }> {
	if (input === undefined) return { choice: saved, changed: false };
	const now = ctx.now ?? new Date();
	const today = fillLotDay(now);
	const pick = String(input ?? '').trim().slice(0, 100);
	const nonCalibrated = pick === NON_CALIBRATED_REAGENT_LOT;
	if (choiceIsToday(saved, now) && pick === choiceValue(saved) && !(nonCalibrated && ctx.assayChanged)) return { choice: saved, changed: false };
	if (!pick) return { choice: { fillLotDay: today, ...NO_FILL_LOT }, changed: true };
	// The wizard picks the assay before the fill lot; a non-calibrated lot is opened for the run's assay.
	if (nonCalibrated && !ctx.isResearch && !ctx.assayTypeId) return { error: 'Choose An Assay' };
	const opened = onFloor() ? await openFillLotOnFloor(pick, nonCalibrated ? (ctx.assayTypeId ?? '') : '') : await openDayFillLot(pick, nonCalibrated ? (ctx.assayTypeId ?? '') : '', '', ctx.actor);
	if ('error' in opened) return { error: opened.error };
	const r = await fillLotRunFields(String(opened.fillLot._id));
	if ('error' in r) return { error: r.error };
	return { choice: { fillLotDay: today, ...r.fields }, changed: true };
}

/** openDayFillLot on the floor: runs.openFillLot (the cloud joins or opens it, as the acting user). */
async function openFillLotOnFloor(reagentLotId: string, assayId: string): Promise<{ fillLot: Record<string, any>; reused: boolean } | { error: string }> {
	if (!reagentLotId) return { error: 'Pick a reagent lot, or "Non-calibrated reagent lot chemicals"' };
	try {
		const r = await floorWrite<{ fillLot: Record<string, any>; reused: boolean }>('runs.openFillLot', { data: { reagentLotId, assayId, name: '' } });
		if (!r?.fillLot?._id) return { error: 'Fill Lot Not Opened' };
		return r;
	} catch (err) {
		return { error: err instanceof Error ? err.message : 'Fill Lot Not Opened' };
	}
}

/**
 * The fill lot a reagent Start records: today's stored choice, else today's default (opened or joined
 * as the wizard's confirm does), checked as selectFillLot checks it. No fill lot = the empty fields.
 */
/** A Start that may not open today's fill lot itself, when none is picked yet. */
export const PICK_TODAYS_FILL_LOT = "Pick Today's Fill Lot In Setup";

export async function armFillLotForStart(
	saved: StoredFillLotChoice,
	ctx: { assayId: string; actor: string; now?: Date; noOpen?: boolean }
): Promise<{ fields: FillLotRunFields } | { error: string }> {
	const now = ctx.now ?? new Date();
	let fillLotId: string | null;
	if (choiceIsToday(saved, now)) fillLotId = saved.fillLotId || null;
	else {
		const def = await todaysDefaultReagentLotId((await findTodayOpenFillLots(now)) as any[], now);
		if (def) {
			// A Start through the Floor Write API writes no fill lot (2026-12-11): today's must be picked in Setup.
			if (ctx.noOpen) return { error: PICK_TODAYS_FILL_LOT };
			const opened = await openDayFillLot(def, ctx.assayId, '', ctx.actor);
			if ('error' in opened) return { error: opened.error };
			fillLotId = String(opened.fillLot._id);
		} else fillLotId = null;
	}
	if (!fillLotId) return { fields: { fillLotId: '', fillLotNumber: '', reagentLotId: '', reagentLotNumber: '' } };
	const r = await fillLotRunFields(fillLotId);
	return 'error' in r ? { error: r.error } : { fields: r.fields };
}
