import { describe, it, expect } from 'vitest';
import { runGenerate, type DueOccurrence, type GenerateStore, type NewRoutineItem } from './logic';
import {
	CHECKLIST_MESSAGE,
	PmInputError,
	checklistProblem,
	cleanPmSchedule,
	cleanSupplyTarget,
	describeTrigger,
	nextCalibrationDue,
	normaliseResults,
	pmDue,
	supplyDue,
	usageCount
} from './pm-logic';

const ACTOR = { _id: 'system', username: 'system' };
const TODAY = '2026-12-29';

describe('pmDue', () => {
	const none = { counter: null, nextCalibrationDue: null, hasCalibration: false };

	it('calendar: every 30 days from the start date, and rolls over like cleaning', () => {
		const s = { _id: 'p1', trigger: { kind: 'calendar' as const, frequency: { kind: 'daily' as const, interval: 30 }, startDate: '2026-11-29' } };
		expect(pmDue(s, '2026-12-29', none)).toMatchObject({ occurrenceDate: '2026-12-29', rollOver: true });
		expect(pmDue(s, '2026-12-28', none)).toBeNull();
		expect(pmDue(s, '2026-11-28', none)).toBeNull(); // before the start
	});

	it('calendar: weekly on a weekday', () => {
		const s = { _id: 'p1', trigger: { kind: 'calendar' as const, frequency: { kind: 'weekly' as const, interval: 1, daysOfWeek: [2] }, startDate: '2026-12-01' } };
		expect(pmDue(s, '2026-12-29', none)).not.toBeNull(); // a Tuesday
		expect(pmDue(s, '2026-12-30', none)).toBeNull();
	});

	it('usage: due once the counter has grown by `every` since the last sign-off; never rolls over', () => {
		const s = { _id: 'p2', trigger: { kind: 'usage' as const, counter: 'manual' as const, every: 50, lastCount: 100 } };
		expect(pmDue(s, TODAY, { ...none, counter: 149 })).toBeNull();
		expect(pmDue(s, TODAY, { ...none, counter: 150 })).toMatchObject({ occurrenceDate: TODAY, rollOver: false });
		expect(pmDue(s, TODAY, { ...none, counter: null })).toBeNull(); // no reading
		expect(pmDue({ _id: 'p2', trigger: { kind: 'usage', every: 0 } }, TODAY, { ...none, counter: 9 })).toBeNull();
	});

	it('calibration: due from nextCalibrationDue − leadDays, dated that day, with the real due date on the item', () => {
		const s = { _id: 'p3', trigger: { kind: 'calibration_due' as const, leadDays: 14 } };
		const cal = (d: string) => ({ counter: null, nextCalibrationDue: d, hasCalibration: true });
		expect(pmDue(s, TODAY, cal('2027-01-13'))).toBeNull(); // lead starts tomorrow
		expect(pmDue(s, TODAY, cal('2027-01-12'))).toEqual({ occurrenceDate: TODAY, rollOver: false, dueDate: '2027-01-12', why: 'Calibration due 2027-01-12' });
		expect(pmDue(s, TODAY, cal('2027-01-05'))).toMatchObject({ occurrenceDate: '2026-12-22', dueDate: '2027-01-05' }); // same occurrence every day
		expect(pmDue(s, TODAY, cal('2026-12-01'))).toMatchObject({ occurrenceDate: '2026-11-17' }); // overdue
	});

	it('calibration: nothing on record is due now', () => {
		expect(pmDue({ _id: 'p3', trigger: { kind: 'calibration_due', leadDays: 14 } }, TODAY, none)).toMatchObject({ occurrenceDate: TODAY, rollOver: false, why: 'No calibration on record' });
	});

	it('usageCount leaves maintenance entries out', () => {
		expect(usageCount([{ usageType: 'run' }, { usageType: 'maintenance' }, {}])).toBe(2);
		expect(usageCount(undefined)).toBe(0);
	});
});

describe('checklist', () => {
	const checklist = [
		{ _id: 'a', text: 'Wipe rotor' },
		{ _id: 'b', text: 'Record speed', requiresValue: true, unit: 'rpm' }
	];

	it('refuses done until every line is ticked and required values are present', () => {
		expect(checklistProblem(checklist, [])).toBe(CHECKLIST_MESSAGE);
		expect(checklistProblem(checklist, [{ itemId: 'a', done: true }])).toBe(CHECKLIST_MESSAGE);
		expect(checklistProblem(checklist, [{ itemId: 'a', done: true }, { itemId: 'b', done: true, value: ' ' }])).toBe(CHECKLIST_MESSAGE);
		expect(checklistProblem(checklist, [{ itemId: 'a', done: true }, { itemId: 'b', done: true, value: '8000' }])).toBeNull();
	});

	it('a schedule with no checklist never refuses', () => {
		expect(checklistProblem([], [])).toBeNull();
		expect(checklistProblem(null, null)).toBeNull();
	});

	it('normaliseResults keeps the schedule order, drops unknown lines, and a typed value counts as ticked', () => {
		const out = normaliseResults(checklist, [{ itemId: 'zzz', done: true }, { itemId: 'b', value: ' 8000 ' }, 'junk']);
		expect(out).toEqual([
			{ itemId: 'a', text: 'Wipe rotor', done: false, value: null, unit: null },
			{ itemId: 'b', text: 'Record speed', done: true, value: '8000', unit: 'rpm' }
		]);
	});
});

describe('calibration sign-off', () => {
	const at = new Date('2026-12-29T18:00:00Z');
	it('uses the schedule interval', () => {
		expect(nextCalibrationDue(at, { kind: 'calibration_due', intervalDays: 180 }).toISOString()).toBe('2027-06-27T12:00:00.000Z');
	});
	it('falls back to the previous record’s interval, then to a year', () => {
		const prev = { calibrationDate: '2026-01-01T12:00:00Z', nextCalibrationDue: '2026-04-01T12:00:00Z' }; // 90 days
		expect(nextCalibrationDue(at, { kind: 'calibration_due' }, prev).toISOString()).toBe('2027-03-29T12:00:00.000Z');
		expect(nextCalibrationDue(at, { kind: 'calibration_due' }).toISOString()).toBe('2027-12-29T12:00:00.000Z');
	});
});

describe('editor validation', () => {
	const base = { title: ' Grease bearings ', target: { type: 'equipment', id: 'eq1' } };

	it('cleans a calendar schedule', () => {
		const out = cleanPmSchedule({ ...base, trigger: { kind: 'calendar', frequency: { kind: 'daily', interval: '30' } }, checklist: [{ text: ' Check ' }, { text: '' }] }, TODAY);
		expect(out.title).toBe('Grease bearings');
		expect(out.trigger).toMatchObject({ kind: 'calendar', startDate: TODAY, frequency: { kind: 'daily', interval: 30 } });
		expect(out.checklist).toHaveLength(1);
		expect(describeTrigger(out.trigger)).toMatch(/30/);
	});

	it('says what is wrong', () => {
		const bad = (input: Record<string, any>, msg: RegExp) => expect(() => cleanPmSchedule(input, TODAY)).toThrowError(msg);
		bad({ title: '', trigger: { kind: 'calendar' } }, /title/);
		bad({ title: 'x', target: { type: 'equipment' }, trigger: { kind: 'usage', every: 5 } }, /Pick what/);
		bad({ ...base, trigger: { kind: 'nope' } }, /Unknown trigger/);
		bad({ ...base, trigger: { kind: 'calendar', frequency: { kind: 'weekly', daysOfWeek: [] } } }, /day of the week/);
		bad({ ...base, trigger: { kind: 'usage', counter: 'manual', every: 0 } }, /at least 1/);
		bad({ title: 'x', target: { type: 'other', name: 'Bench' }, trigger: { kind: 'calibration_due' } }, /equipment target/);
		bad({ title: 'x', target: { type: 'other' }, trigger: { kind: 'usage', counter: 'equipment.usageLog', every: 5 } }, /equipment target/);
		expect(() => cleanPmSchedule({ title: '' }, TODAY)).toThrowError(PmInputError);
	});

	it('supply: under the reorder point is a signal; an unknown actual is not', () => {
		expect(supplyDue(2, 3)).toBe(true);
		expect(supplyDue(3, 3)).toBe(false);
		expect(supplyDue(null, 3)).toBe(false);
		expect(cleanSupplyTarget({ name: 'Gloves', metric: { kind: 'manual', params: { value: '4' } }, target: 10, reorderPoint: 3 })).toMatchObject({ metric: { params: { value: 4 } }, batchSize: 1 });
		expect(() => cleanSupplyTarget({ name: 'Gloves', metric: { kind: 'manual', params: { value: 1 } }, target: 2, reorderPoint: 3 })).toThrowError(/above the target/);
		expect(() => cleanSupplyTarget({ name: 'Tips', metric: { kind: 'part_stock', params: {} }, target: 2, reorderPoint: 1 })).toThrowError(/Pick a part/);
	});
});

/** The shared generator with PM / supply style occurrences. */
function world(occurrences: (dateKey: string) => DueOccurrence[], members = ['u1', 'u2']) {
	const w = {
		today: TODAY,
		items: [] as (NewRoutineItem & { id: string; open: boolean })[],
		records: new Set<string>(),
		cursor: 0,
		redates: 0
	};
	const store: GenerateStore = {
		today: () => w.today,
		dueOccurrences: async (d) => occurrences(d),
		itemExists: async (sid, d) => w.items.some((i) => i.routine.scheduleId === sid && i.routine.occurrenceDate === d),
		recordExists: async (sid, d) => w.records.has(`${sid}|${d}`),
		openItemFor: async (sid, notDate) => {
			const i = w.items.find((x) => x.routine.scheduleId === sid && x.open && x.routine.occurrenceDate !== notDate);
			return i ? { id: i.id, occurrenceDate: i.routine.occurrenceDate } : null;
		},
		redate: async () => { w.redates++; },
		roster: async () => ({ id: 'r', memberIds: members, cursor: w.cursor, away: [] }),
		advanceCursor: async () => w.cursor++,
		isActiveUser: async () => true,
		createItem: async (input) => {
			w.items.push({ ...input, id: `t${w.items.length + 1}`, open: true });
			return 'created';
		}
	};
	return { w, store };
}
const occ = (over: Partial<DueOccurrence> & { scheduleId: string }): DueOccurrence => ({
	occurrenceDate: TODAY, title: over.scheduleId, description: '', fixedOwnerId: null, tags: ['pm'], sort: [0, '', over.scheduleId, over.scheduleId], ...over
});

describe('generator with PM and supply occurrences', () => {
	it('a standing signal makes one item and is left alone on later days while it is open', async () => {
		const { w, store } = world((d) => [occ({ scheduleId: 'standing:gloves', occurrenceDate: d, rollOver: false, sourceRef: 'standing:gloves', tags: ['supply'] })]);
		w.today = '2026-12-28';
		expect(await runGenerate(store, 'supply', '2026-12-28', ACTOR)).toMatchObject({ created: 1 });
		w.today = TODAY;
		const second = await runGenerate(store, 'supply', TODAY, ACTOR);
		expect(second).toMatchObject({ created: 0, skipped: 1, redated: 0 });
		expect(w.redates).toBe(0);
		expect(w.items).toHaveLength(1);
		expect(w.items[0]).toMatchObject({ source: 'routine:supply', sourceRef: 'standing:gloves', tags: ['supply'], routine: { kind: 'supply', occurrenceDate: '2026-12-28' } });
		expect(w.cursor).toBe(1); // the roster moved once
	});

	it('once a standing item is closed and the signal is still there, the next day gets a new one', async () => {
		const { w, store } = world((d) => [occ({ scheduleId: 'pm-usage', occurrenceDate: d, rollOver: false })]);
		w.today = '2026-12-28';
		await runGenerate(store, 'pm', '2026-12-28', ACTOR);
		w.items[0].open = false;
		w.today = TODAY;
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 1 });
		expect(w.items.map((i) => i.assigneeId)).toEqual(['u1', 'u2']);
	});

	it('a calibration occurrence keeps its lead date and real due date, and is made once', async () => {
		const { w, store } = world(() => [occ({ scheduleId: 'pm-cal', occurrenceDate: '2026-12-22', dueDate: '2027-01-05', rollOver: false })]);
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 1 });
		expect(w.items[0]).toMatchObject({ dueDate: '2027-01-05', sourceRef: 'pm:pm-cal', routine: { kind: 'pm', scheduleId: 'pm-cal', occurrenceDate: '2026-12-22' } });
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 0, skipped: 1 });
		w.items[0].open = false; // done, but the calibration record has not moved the due date yet
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 0, skipped: 1 });
	});

	it('a skipped calibration occurrence is not made again', async () => {
		const { w, store } = world(() => [occ({ scheduleId: 'pm-cal', occurrenceDate: '2026-12-22', rollOver: false })]);
		w.records.add('pm-cal|2026-12-22');
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 0, skipped: 1 });
	});

	it('a calendar PM schedule rolls over like cleaning', async () => {
		const { w, store } = world((d) => [occ({ scheduleId: 'pm-cal-daily', occurrenceDate: d })]);
		w.today = '2026-12-28';
		await runGenerate(store, 'pm', '2026-12-28', ACTOR);
		w.today = TODAY;
		expect(await runGenerate(store, 'pm', TODAY, ACTOR)).toMatchObject({ created: 0, redated: 1 });
		expect(w.redates).toBe(1);
	});

	it('an occurrence dated after the run day is treated as the run day', async () => {
		const { w, store } = world(() => [occ({ scheduleId: 'odd', occurrenceDate: '2027-02-01' })]);
		await runGenerate(store, 'pm', TODAY, ACTOR);
		expect(w.items[0].routine.occurrenceDate).toBe(TODAY);
	});
});
