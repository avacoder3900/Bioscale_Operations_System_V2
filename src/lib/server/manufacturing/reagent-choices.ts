/**
 * Reagent fill choices (2026-12-10), shared by the reagent wizard and the Robot
 * Arm Run page's Setup, so both offer the same Assay and Fill Lot lists:
 *
 *   - Assay: active assay definitions, hidden ones left out (they stay in the
 *     catalog but are not offered to operators).
 *   - Fill Lot: today's open fill lots (FL-YYYYMMDD-NNN, the lab's day).
 *
 * The Run page stores the choice on ArmWaxFillSettings as fillKind,
 * assayTypeId, isResearch and fillLotId (setupReagentFields below).
 */
import { connectDB, AssayDefinition, FillLot, ReagentBatchRecord, ReagentSetLot, fillLotDay, NON_CALIBRATED_REAGENT_LOT } from '$lib/server/db';

export type FillKind = 'wax' | 'reagent';
export const FILL_KINDS: readonly FillKind[] = ['wax', 'reagent'];

/** Assays the filling screens offer. */
export const ACTIVE_ASSAY_FILTER = { isActive: true, hidden: { $ne: true } };

/** Today's open fill lots (the lab's day, America/Chicago). */
export function todayOpenFillLotFilter(now = new Date()) {
	return { status: 'open', fillLotNumber: { $regex: `^FL-${fillLotDay(now)}-` } };
}

/** The wizard's assay read: active, not hidden, with the reagent list. */
export function findActiveAssays() {
	return AssayDefinition.find(ACTIVE_ASSAY_FILTER, { _id: 1, name: 1, skuCode: 1, reagents: 1 }).lean();
}

/** The wizard's fill lot read: today's open lots in number order. */
export function findTodayOpenFillLots(now = new Date()) {
	return FillLot.find(todayOpenFillLotFilter(now))
		.select('_id fillLotNumber name reagentLotId reagentLotNumber reagentLotSource runIds fillDate updatedAt')
		.sort({ fillLotNumber: 1 })
		.lean();
}

/** The wizard's reagent lot read (DOMAIN-32): active research reagent lots, newest first. */
export function findResearchReagentLots() {
	return ReagentSetLot.find({ status: 'active' }).select('_id lotNumber name assayId components createdAt').sort({ createdAt: -1 }).lean();
}

/** The wizard's read of today's last deck on a fill lot (the default's source). */
export function findLastTodayDeckOnFillLot(now = new Date()) {
	const todayPrefix = `FL-${fillLotDay(now)}-`;
	return ReagentBatchRecord.findOne({ fillLotNumber: { $regex: `^${todayPrefix}` } }).select('fillLotId reagentLotId fillLotNumber').sort({ createdAt: -1 }).lean();
}

/**
 * The wizard's default reagent lot choice: the reagent lot of the default fill lot when it is one of
 * today's open lots ('non-calibrated' for a non-calibrated one), else '' (no fill lot).
 */
export function defaultReagentLotIdFor(defaultFillLotId: unknown, openFillLots: any[]): string {
	const defaultLot = (openFillLots as any[]).find((f) => String(f._id) === String(defaultFillLotId));
	return defaultLot ? (defaultLot.reagentLotId || (defaultLot.reagentLotSource === 'non-calibrated' ? NON_CALIBRATED_REAGENT_LOT : '')) : '';
}

export interface ReagentChoiceOption {
	id: string;
	label: string;
}

export function assayLabel(a: { name?: string | null; skuCode?: string | null; _id?: unknown }): string {
	const name = a.name || String(a._id ?? '');
	return a.skuCode ? `${name} (${a.skuCode})` : name;
}

export function fillLotLabel(f: { fillLotNumber?: string | null; name?: string | null; reagentLotNumber?: string | null; reagentLotSource?: string | null; _id?: unknown }): string {
	const reagentLot = f.reagentLotNumber || (f.reagentLotSource === 'non-calibrated' ? 'Non-Calibrated' : null);
	return [f.fillLotNumber || String(f._id ?? ''), f.name || null, reagentLot].filter(Boolean).join(' · ');
}

/** The Run page's Assay menu. */
export async function listReagentAssays(): Promise<ReagentChoiceOption[]> {
	await connectDB();
	const rows = (await findActiveAssays()) as any[];
	return rows.map((a) => ({ id: String(a._id), label: assayLabel(a) })).sort((x, y) => x.label.localeCompare(y.label));
}

/** The Run page's Fill Lot menu. */
export async function listOpenFillLots(now = new Date()): Promise<ReagentChoiceOption[]> {
	await connectDB();
	const rows = (await findTodayOpenFillLots(now)) as any[];
	return rows.map((f) => ({ id: String(f._id), label: fillLotLabel(f) }));
}

/**
 * The menus with the saved choice kept on them when it is no longer listed (an
 * assay hidden since, yesterday's fill lot), so another Setup change does not
 * clear it. Same rule as the saved Wax Lot.
 */
export async function reagentMenus(saved: { assayTypeId: string | null; fillLotId: string | null }): Promise<{ assays: ReagentChoiceOption[]; fillLots: ReagentChoiceOption[] }> {
	const [assays, fillLots] = await Promise.all([listReagentAssays(), listOpenFillLots()]);
	const missing = async (id: string | null, list: ReagentChoiceOption[], read: (id: string) => Promise<string | null>) => {
		if (!id || list.some((o) => o.id === id)) return list;
		return [...list, { id, label: (await read(id).catch(() => null)) ?? id }];
	};
	return {
		assays: await missing(saved.assayTypeId, assays, async (id) => {
			const a = (await AssayDefinition.findById(id, { _id: 1, name: 1, skuCode: 1 }).lean()) as any;
			return a ? assayLabel(a) : null;
		}),
		fillLots: await missing(saved.fillLotId, fillLots, async (id) => {
			const f = (await FillLot.findById(id).select('_id fillLotNumber name reagentLotNumber reagentLotSource').lean()) as any;
			return f ? fillLotLabel(f) : null;
		})
	};
}

export interface ReagentSetup {
	fillKind: FillKind;
	assayTypeId: string | null;
	isResearch: boolean;
	fillLotId: string | null;
}

/** Each field left out (undefined) keeps its saved value. */
export interface ReagentSetupInput {
	fillKind?: unknown;
	assayTypeId?: unknown;
	isResearch?: boolean;
	fillLotId?: unknown;
}

const idOrNull = (v: unknown) => String(v ?? '').trim().slice(0, 100) || null;

/**
 * Setup's reagent fields: the values to save, or why not. Pure: the menus are
 * passed in. A field left out keeps the saved value; blank clears the Assay or
 * the Fill Lot; the saved choice is kept as is even when no longer listed; a new
 * choice must be on its menu. A Research Run needs no assay and carries none
 * (the wizard wipes the assay when a run turns research).
 */
export function resolveReagentSetup(
	input: ReagentSetupInput,
	saved: ReagentSetup,
	menus: { assays: { id: string }[]; fillLots: { id: string }[] }
): { setup: ReagentSetup } | { error: string; status: number } {
	let fillKind = saved.fillKind;
	if (input.fillKind !== undefined) {
		const k = String(input.fillKind ?? '').trim();
		if (!FILL_KINDS.includes(k as FillKind)) return { error: 'Unknown Fill', status: 400 };
		fillKind = k as FillKind;
	}
	const isResearch = input.isResearch === undefined ? saved.isResearch : input.isResearch === true;
	let assayTypeId = saved.assayTypeId;
	if (input.assayTypeId !== undefined) {
		const id = idOrNull(input.assayTypeId);
		if (id && id !== saved.assayTypeId && !menus.assays.some((a) => a.id === id)) return { error: 'Assay Not Found', status: 404 };
		assayTypeId = id;
	}
	if (isResearch) assayTypeId = null;
	let fillLotId = saved.fillLotId;
	if (input.fillLotId !== undefined) {
		const id = idOrNull(input.fillLotId);
		if (id && id !== saved.fillLotId && !menus.fillLots.some((f) => f.id === id)) return { error: 'Fill Lot Not Found', status: 404 };
		fillLotId = id;
	}
	return { setup: { fillKind, assayTypeId, isResearch, fillLotId } };
}

/** True when the input picks an Assay or Fill Lot other than the saved one (the menus must be read). */
export function reagentSetupNeedsMenus(input: ReagentSetupInput, saved: ReagentSetup): boolean {
	const changed = (raw: unknown, was: string | null) => raw !== undefined && idOrNull(raw) !== null && idOrNull(raw) !== was;
	return changed(input.assayTypeId, saved.assayTypeId) || changed(input.fillLotId, saved.fillLotId);
}

/**
 * The Run page's Start with Fill = Reagent, refused before anything is claimed
 * when no assay is chosen (Research Run needs none). Null = go on: a wax Start,
 * or a reagent Start (the step program service checks the assay and the fill lot
 * again at the start, 2026-12-10).
 */
export function reagentStartProblem(s: Pick<ReagentSetup, 'fillKind' | 'assayTypeId' | 'isResearch'>): string | null {
	if (s.fillKind !== 'reagent') return null;
	if (!s.isResearch && !s.assayTypeId) return 'Choose An Assay';
	return null;
}
