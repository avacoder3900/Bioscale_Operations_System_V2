/**
 * Floor Write API Wave 3, Robot Arm (2026-12-11): the Run page's two reagent
 * writes that still went to Atlas on the floor. Group 'runs'; registered in
 * permissions/index.ts beside runs.ts.
 *
 *   runs.openFillLot      Setup's reagent lot pick: today's fill lot for that reagent lot
 *                         (or non-calibrated + the assay), joined when open, else opened
 *                         (one insert, its id from the request)
 *   runs.applyBatchNote   Save Note while an arm reagent run is going (target = the reagent run):
 *                         the run's reagent_prep note replaced (history keeps the old one),
 *                         and the note added to each cart the runner reported filled
 *
 * Cart records are add-only: a cart gets the note pushed once, never pulled. A
 * re-saved note can leave the earlier one on a cart until the run's end, where
 * the cloud's writeBatchNote puts the run's note on every cart (pull-then-push).
 *
 * The acting user's BIMS permissions are checked again here, as the page checks them.
 * The note's author is the signed request's user, never `data`.
 */
import { z } from 'zod';
import { CartridgeRecord, FillLot, ReagentBatchRecord, ReagentSetLot, User as UserModel, NON_CALIBRATED_REAGENT_LOT, fillLotDay, fillLotNumber } from '../../db';
import { dayFillLotFilter } from '../../db/models/fill-lot';
import { definePermission, FloorApiError, type FloorApiCtx, type FloorPermission } from '../define';
import { RECORD_ID_RE, type ModelLike } from '../helpers';

const iso = z.iso.datetime({ offset: true });
const recordId = z.string().regex(RECORD_ID_RE);
/** At most one reagent deck of carts per note. */
export const MAX_NOTE_CARTS = 96;
export const MAX_NOTE_BODY = 5_000;

type AnyCtx = FloorApiCtx<any>;
type Doc = Record<string, any>;
const by = (ctx: AnyCtx) => ({ _id: ctx.actor.userId, username: ctx.actor.username });
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The acting user must hold every permission in `perms` now (403 otherwise). runs.ts requireActor. */
async function requireActor(ctx: AnyCtx, perms: string[]): Promise<void> {
	const { hasPermission } = await import('../../permissions');
	const u = (await UserModel.findById(ctx.actor.userId).select('roles isActive').lean()) as { roles?: any[]; isActive?: boolean } | null;
	if (!u || u.isActive === false) throw new FloorApiError(403, 'User Not Active');
	const missing = perms.find((p) => !hasPermission(u as { roles?: { roleId: string; roleName: string; permissions: string[] }[] }, p));
	if (missing) throw new FloorApiError(403, `Permission Denied: Requires ${missing}`);
}

// ── runs.openFillLot ────────────────────────────────────────────────────────

/** findOrOpenDayFillLot (db/models/fill-lot.ts) with the insert through the helpers; the day is the cloud's. */
export const openFillLot = definePermission({
	name: 'runs.openFillLot',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 20 },
	target: 'none',
	schema: z.strictObject({
		/** A reagent lot id, or 'non-calibrated' (then assayId names the run's assay). */
		reagentLotId: z.string().min(1).max(100),
		assayId: z.string().max(100),
		name: z.string().max(200)
	}),
	handler: async (ctx) => {
		await requireActor(ctx, ['manufacturing:write']);
		const { reagentLotId, assayId, name } = ctx.data;
		let reagent: { reagentLotId: string; reagentLotNumber: string; assayId: string } | { nonCalibrated: true; assayId: string };
		if (reagentLotId === NON_CALIBRATED_REAGENT_LOT) reagent = { nonCalibrated: true, assayId };
		else {
			const lot = (await ReagentSetLot.findById(reagentLotId).lean()) as Doc | null;
			if (!lot || lot.status !== 'active') throw new FloorApiError(404, 'Reagent Lot Not Found Or Retired');
			reagent = { reagentLotId: String(lot._id), reagentLotNumber: String(lot.lotNumber ?? ''), assayId: String(lot.assayId ?? '') };
		}
		const day = fillLotDay(ctx.now);
		const filter = dayFillLotFilter(day, 'reagentLotId' in reagent ? { reagentLotId: reagent.reagentLotId } : reagent);
		const existing = (await FillLot.findOne(filter).sort({ fillLotNumber: 1 }).lean()) as Doc | null;
		if (existing) return { fillLot: plain(existing), reused: true };
		const todays = await FillLot.countDocuments({ fillLotNumber: { $regex: `^FL-${day}-` } });
		const nonCalibrated = !('reagentLotId' in reagent);
		const doc = {
			// The request's id: a retry of this call inserts nothing more.
			_id: `fl-${ctx.requestId}`,
			fillLotNumber: fillLotNumber(ctx.now, todays + 1),
			name: name.trim().slice(0, 200),
			status: 'open',
			assayId: reagent.assayId ?? '',
			assayName: '',
			fillDate: ctx.now.toISOString(),
			runIds: [],
			reagentLotId: 'reagentLotId' in reagent ? reagent.reagentLotId : '',
			reagentLotNumber: 'reagentLotId' in reagent ? reagent.reagentLotNumber : '',
			reagentLotSource: nonCalibrated ? 'non-calibrated' : 'bims',
			curveSetId: '',
			curveSetSource: '',
			assignedBy: '',
			assignedAt: '',
			assignmentNote: '',
			notes: '',
			createdBy: ctx.actor.username
		};
		await ctx.helpers.insertOne(FillLot as unknown as ModelLike, doc);
		return { fillLot: plain(doc), reused: false };
	}
});

// ── runs.applyBatchNote ─────────────────────────────────────────────────────

/** applyBatchNoteToRun (manufacturing/fill-lot-choice.ts), one record per helper call. */
export const applyBatchNote = definePermission({
	name: 'runs.applyBatchNote',
	group: 'runs',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'required',
	schema: z.strictObject({
		/** The Setup note's id: the same entry id on the run and its carts. */
		noteId: recordId,
		body: z.string().trim().min(1).max(MAX_NOTE_BODY),
		savedAt: iso,
		/** Barcodes the runner reported filled so far. */
		barcodes: z.array(recordId).max(MAX_NOTE_CARTS)
	}),
	handler: async (ctx) => {
		await requireActor(ctx, ['manufacturing:write']);
		const runId = ctx.target!.id;
		const { noteId, body, savedAt, barcodes } = ctx.data;
		const run = await ctx.helpers.findById(ReagentBatchRecord as unknown as ModelLike, runId, ['cartridgesFilled', 'notes']);
		if (!run) throw new FloorApiError(404, 'Reagent Run Not Found');
		const entry = { _id: noteId, body, phase: 'reagent_prep', author: by(ctx), createdAt: new Date(savedAt) };

		// The run: its one reagent_prep note is this one (the wizard's pull-then-push, as one $set; history keeps the old).
		const notes = (Array.isArray(run.notes) ? run.notes : []) as Doc[];
		const prep = notes.filter((n) => n?.phase === 'reagent_prep');
		if (!(prep.length === 1 && String(prep[0]._id) === noteId && prep[0].body === body)) {
			await ctx.helpers.updateById(ReagentBatchRecord as unknown as ModelLike, runId, { $set: { notes: [...notes.filter((n) => n?.phase !== 'reagent_prep'), entry] } });
		}

		// The carts on the run the runner reported filled: the note added once each (add-only).
		const wanted = new Set(barcodes);
		const ids = [...new Set(((run.cartridgesFilled ?? []) as Doc[]).map((c) => String(c?.cartridgeId ?? '')).filter((id) => wanted.has(id)))];
		let added = 0;
		for (const id of ids) {
			const cart = await ctx.helpers.findById(CartridgeRecord as unknown as ModelLike, id, ['notes']);
			if (!cart) continue;
			if (((cart.notes ?? []) as Doc[]).some((n) => String(n?._id) === noteId)) continue;
			await ctx.helpers.updateById(CartridgeRecord as unknown as ModelLike, id, { $push: { notes: entry } });
			added++;
		}
		return { cartridgeCount: ids.length, added };
	}
});

export const armRuns: FloorPermission[] = [openFillLot, applyBatchNote];
