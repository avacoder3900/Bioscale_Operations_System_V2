/**
 * Preventive maintenance and supply — the rules, with no database in them
 * (hub PRD 12 §6.8). pm.ts and supply.ts bind these to Mongo.
 */
import { addDays, dateKey as toDateKey, expandOccurrences, isValidKey, describeFrequency, type Frequency } from '$lib/server/cleaning/recurrence';

export const PM_TARGET_TYPES = ['equipment', 'area', 'spu', 'other'] as const;
export const PM_TRIGGER_KINDS = ['calendar', 'usage', 'calibration_due'] as const;
export const PM_COUNTERS = ['equipment.usageLog', 'manual'] as const;
export const CHECKLIST_MESSAGE = 'Fill in the checklist first.';
export const DEFAULT_CALIBRATION_INTERVAL_DAYS = 365;

export type PmTargetType = (typeof PM_TARGET_TYPES)[number];
export type PmTriggerKind = (typeof PM_TRIGGER_KINDS)[number];
export type PmTrigger = {
	kind: PmTriggerKind;
	frequency?: Frequency | null;
	startDate?: string | null;
	endDate?: string | null;
	counter?: 'equipment.usageLog' | 'manual' | null;
	every?: number | null;
	lastCount?: number | null;
	currentCount?: number | null;
	leadDays?: number | null;
	intervalDays?: number | null;
};
export type ChecklistItem = { _id: string; text: string; requiresValue?: boolean; unit?: string | null };
export type ChecklistResult = { itemId: string; text?: string; done: boolean; value?: string | null; unit?: string | null };

export class PmInputError extends Error {}

/** What a PM schedule is due for on `dateKey`, or null. Pure: the caller supplies the readings. */
export type PmDue = { occurrenceDate: string; rollOver: boolean; dueDate?: string; why: string };

export function pmDue(
	schedule: { _id: string; trigger: PmTrigger },
	dateKey: string,
	readings: { counter?: number | null; nextCalibrationDue?: string | null; hasCalibration?: boolean }
): PmDue | null {
	const t = schedule.trigger;
	if (!t) return null;
	if (t.kind === 'calendar') {
		if (!t.frequency || !isValidKey(t.startDate)) return null;
		const hits = expandOccurrences(
			{ _id: schedule._id, frequency: t.frequency, startDate: t.startDate, endDate: t.endDate ?? null },
			dateKey,
			dateKey
		);
		return hits.length === 1 ? { occurrenceDate: dateKey, rollOver: true, why: `Schedule: ${describeFrequency(t.frequency)}` } : null;
	}
	if (t.kind === 'usage') {
		const every = Number(t.every ?? 0);
		const counter = readings.counter;
		if (!(every > 0) || counter == null) return null;
		const since = counter - Number(t.lastCount ?? 0);
		if (since < every) return null;
		return { occurrenceDate: dateKey, rollOver: false, why: `Usage: ${since} since the last service (every ${every})` };
	}
	if (t.kind === 'calibration_due') {
		const lead = Math.max(0, Number(t.leadDays ?? 0));
		if (!readings.hasCalibration || !isValidKey(readings.nextCalibrationDue)) {
			return { occurrenceDate: dateKey, rollOver: false, why: 'No calibration on record' };
		}
		const start = addDays(readings.nextCalibrationDue, -lead);
		if (start > dateKey) return null;
		return { occurrenceDate: start, rollOver: false, dueDate: readings.nextCalibrationDue, why: `Calibration due ${readings.nextCalibrationDue}` };
	}
	return null;
}

/** The usage counter of a piece of equipment: uses logged, not counting maintenance entries. */
export function usageCount(usageLog: { usageType?: string | null }[] | null | undefined): number {
	return (usageLog ?? []).filter((u) => u?.usageType !== 'maintenance').length;
}

/** Clean checklist results against the schedule's checklist; unknown items are dropped. */
export function normaliseResults(checklist: ChecklistItem[], raw: unknown): ChecklistResult[] {
	const byId = new Map<string, any>();
	if (Array.isArray(raw)) for (const r of raw) if (r && typeof r === 'object' && typeof (r as any).itemId === 'string') byId.set((r as any).itemId, r);
	return checklist.map((c) => {
		const r = byId.get(String(c._id));
		const value = r?.value == null ? '' : String(r.value).trim().slice(0, 200);
		return { itemId: String(c._id), text: c.text, done: !!r?.done || (!!c.requiresValue && value !== ''), value: value || null, unit: c.unit ?? null };
	});
}

/** Null when done may go ahead; otherwise the refusal. Every line ticked, required values present. */
export function checklistProblem(checklist: ChecklistItem[] | null | undefined, results: ChecklistResult[] | null | undefined): string | null {
	if (!checklist?.length) return null;
	const byId = new Map((results ?? []).map((r) => [r.itemId, r]));
	for (const c of checklist) {
		const r = byId.get(String(c._id));
		if (!r?.done) return CHECKLIST_MESSAGE;
		if (c.requiresValue && !String(r.value ?? '').trim()) return CHECKLIST_MESSAGE;
	}
	return null;
}

/** Sign-off of a calibration: when the next one is due. */
export function nextCalibrationDue(
	signedOff: Date,
	trigger: PmTrigger,
	previous?: { calibrationDate?: Date | string | null; nextCalibrationDue?: Date | string | null } | null
): Date {
	let days = Number(trigger.intervalDays ?? 0);
	if (!(days > 0) && previous?.calibrationDate && previous?.nextCalibrationDue) {
		days = Math.round((new Date(previous.nextCalibrationDue).getTime() - new Date(previous.calibrationDate).getTime()) / 86_400_000);
	}
	if (!(days > 0)) days = DEFAULT_CALIBRATION_INTERVAL_DAYS;
	return new Date(`${addDays(toDateKey(signedOff), days)}T12:00:00Z`);
}

const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const int = (v: unknown, lo: number, hi: number, fallback: number) => {
	const n = Math.round(Number(v));
	return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
};

/** Validate an editor payload into the stored shape. Throws PmInputError with the text to show. */
export function cleanPmSchedule(input: Record<string, any>, today: string) {
	const title = str(input.title, 160);
	if (!title) throw new PmInputError('A title is required.');
	const targetType = PM_TARGET_TYPES.includes(input.target?.type) ? (input.target.type as PmTargetType) : 'other';
	const target = { type: targetType, id: str(input.target?.id, 80) || undefined, name: str(input.target?.name, 160) || undefined };
	if ((targetType === 'equipment' || targetType === 'spu' || targetType === 'area') && !target.id) throw new PmInputError('Pick what this maintenance is for.');

	const kind = input.trigger?.kind as PmTriggerKind;
	if (!PM_TRIGGER_KINDS.includes(kind)) throw new PmInputError('Unknown trigger.');
	const src = input.trigger ?? {};
	let trigger: PmTrigger;
	if (kind === 'calendar') {
		const fk = src.frequency?.kind;
		if (!['daily', 'weekly', 'monthly'].includes(fk)) throw new PmInputError('Unknown frequency.');
		const daysOfWeek = (Array.isArray(src.frequency?.daysOfWeek) ? src.frequency.daysOfWeek : []).map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6);
		if (fk === 'weekly' && !daysOfWeek.length) throw new PmInputError('Pick at least one day of the week.');
		const startDate = src.startDate || today;
		if (!isValidKey(startDate)) throw new PmInputError('Start date is invalid.');
		if (src.endDate && (!isValidKey(src.endDate) || src.endDate < startDate)) throw new PmInputError('End date is invalid.');
		trigger = {
			kind,
			frequency: { kind: fk, interval: int(src.frequency?.interval, 1, 3650, 1), daysOfWeek, dayOfMonth: int(src.frequency?.dayOfMonth, 1, 31, 1) },
			startDate,
			endDate: src.endDate || undefined
		};
	} else if (kind === 'usage') {
		const counter = PM_COUNTERS.includes(src.counter) ? src.counter : 'manual';
		if (counter === 'equipment.usageLog' && targetType !== 'equipment') throw new PmInputError('The equipment usage counter needs an equipment target.');
		const every = int(src.every, 0, 1_000_000, 0);
		if (every < 1) throw new PmInputError('"Every" must be at least 1.');
		trigger = { kind, counter, every, lastCount: int(src.lastCount, 0, 1e9, 0), currentCount: counter === 'manual' ? int(src.currentCount, 0, 1e9, 0) : undefined };
	} else {
		if (targetType !== 'equipment') throw new PmInputError('A calibration trigger needs an equipment target.');
		trigger = { kind, leadDays: int(src.leadDays, 0, 365, 14), intervalDays: int(src.intervalDays, 1, 3650, DEFAULT_CALIBRATION_INTERVAL_DAYS) };
	}

	const checklist = (Array.isArray(input.checklist) ? input.checklist : [])
		.map((c: any) => ({ _id: str(c?._id, 40) || undefined, text: str(c?.text, 200), requiresValue: !!c?.requiresValue, unit: str(c?.unit, 20) || undefined }))
		.filter((c: any) => c.text)
		.slice(0, 40);

	return { title, instructions: str(input.instructions, 2000) || undefined, target, trigger, checklist };
}

export function describeTrigger(t: PmTrigger | null | undefined): string {
	if (!t) return '';
	if (t.kind === 'calendar') return describeFrequency(t.frequency ?? null);
	if (t.kind === 'usage') return `Every ${t.every} uses (${t.counter === 'manual' ? 'manual counter' : 'equipment usage log'})`;
	return `${t.leadDays ?? 0} days before calibration is due`;
}

/** Supply: a target is a signal while its actual is known and under the reorder point. */
export function supplyDue(actual: number | null | undefined, reorderPoint: number): boolean {
	return actual != null && Number.isFinite(actual) && actual < reorderPoint;
}

export function cleanSupplyTarget(input: Record<string, any>) {
	const name = str(input.name, 160);
	if (!name) throw new PmInputError('A name is required.');
	const kind = input.metric?.kind;
	if (!['manual', 'part_stock', 'cartridge_phase_count', 'reagent_stock'].includes(kind)) throw new PmInputError('Unknown metric.');
	const params = input.metric?.params && typeof input.metric.params === 'object' ? { ...input.metric.params } : {};
	if (kind === 'manual') {
		const value = Number(params.value);
		if (!Number.isFinite(value) || value < 0) throw new PmInputError('The count on hand must be a number.');
		params.value = value;
	}
	if (kind === 'part_stock' && !str(params.partId, 80)) throw new PmInputError('Pick a part.');
	const num = (v: unknown, label: string) => {
		const n = Number(v);
		if (!Number.isFinite(n) || n < 0) throw new PmInputError(`${label} must be a number.`);
		return n;
	};
	const target = num(input.target, 'Target');
	const reorderPoint = num(input.reorderPoint, 'Reorder point');
	const batchSize = num(input.batchSize ?? 1, 'Batch size');
	if (reorderPoint > target) throw new PmInputError('The reorder point is above the target.');
	return { name, metric: { kind, params }, target, reorderPoint, batchSize, notes: str(input.notes, 1000) || undefined };
}
