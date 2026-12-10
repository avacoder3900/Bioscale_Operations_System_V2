/**
 * The fill lot helpers of $lib/server/db/models/fill-lot.ts for tests that fake
 * '$lib/server/db': the same day rule (America/Chicago) and the same
 * find-or-open rule (the day's open lot for the reagent lot, or the
 * non-calibrated one for the assay; else a new FL-YYYYMMDD-NNN), over a FakeModel.
 */
import type { FakeModel } from './fake-db';

export function fillLotDay(date: Date): string {
	const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
	const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
	return `${get('year')}${get('month')}${get('day')}`;
}

export function fakeFindOrOpenDayFillLot(model: () => FakeModel) {
	let n = 0;
	return async (
		reagent: { reagentLotId: string; reagentLotNumber: string; assayId: string } | { nonCalibrated: true; assayId: string },
		opts: { name?: string; actor: string; now?: Date }
	) => {
		const FillLot = model();
		const now = opts.now ?? new Date();
		const day = fillLotDay(now);
		const filter = {
			fillLotNumber: { $regex: `^FL-${day}-` },
			status: 'open',
			...('reagentLotId' in reagent ? { reagentLotId: reagent.reagentLotId } : { reagentLotSource: 'non-calibrated', assayId: reagent.assayId })
		};
		const existing = await FillLot.findOne(filter).sort({ fillLotNumber: 1 }).lean();
		if (existing) return { fillLot: existing as Record<string, any>, reused: true };
		const todays = await FillLot.countDocuments({ fillLotNumber: { $regex: `^FL-${day}-` } });
		const nonCalibrated = !('reagentLotId' in reagent);
		const doc = {
			_id: `fl-new-${++n}`,
			fillLotNumber: `FL-${day}-${String(todays + 1).padStart(3, '0')}`,
			name: opts.name ?? '',
			status: 'open',
			assayId: reagent.assayId ?? '',
			runIds: [],
			reagentLotId: nonCalibrated ? '' : (reagent as { reagentLotId: string }).reagentLotId,
			reagentLotNumber: nonCalibrated ? '' : (reagent as { reagentLotNumber: string }).reagentLotNumber,
			reagentLotSource: nonCalibrated ? 'non-calibrated' : 'bims',
			createdBy: opts.actor
		};
		await FillLot.create(doc);
		return { fillLot: doc as Record<string, any>, reused: false };
	};
}
