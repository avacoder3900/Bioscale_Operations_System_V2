import { describe, it, expect } from 'vitest';
import {
	runGenerate,
	nextUp,
	isAwayOn,
	FUTURE_DAY_MESSAGE,
	type AwayEntry,
	type DueOccurrence,
	type GenerateStore,
	type NewRoutineItem
} from './logic';

const ACTOR = { _id: 'system', username: 'system' };
const TODAY = '2026-12-29';
const TOMORROW = '2026-12-30';

type Item = NewRoutineItem & { id: string; status: 'open' | 'done' };
type Sched = { id: string; title: string; area: string; areaOrder?: number; fixed?: string | null; days?: string[] };

/** In-memory stand-in for Mongo, with the same guarantees (unique schedule+date, atomic cursor). */
function makeWorld(opts: { schedules: Sched[]; members?: string[] | null; away?: AwayEntry[]; inactive?: string[]; today?: string }) {
	const w = {
		today: opts.today ?? TODAY,
		items: [] as Item[],
		records: [] as { scheduleId: string; dueDate: string; status: string; notes: string; by: string }[],
		roster: opts.members === null ? null : { id: 'r1', memberIds: opts.members ?? [], cursor: 0, away: opts.away ?? [] },
		inactive: new Set(opts.inactive ?? []),
		redates: [] as { id: string; from: string; to: string }[],
		seq: 0
	};
	const store: GenerateStore = {
		today: () => w.today,
		dueOccurrences: async (dateKey) =>
			opts.schedules
				.filter((s) => !s.days || s.days.includes(dateKey))
				.map<DueOccurrence>((s) => ({
					scheduleId: s.id,
					occurrenceDate: dateKey,
					title: `${s.title} — ${s.area}`,
					description: '',
					fixedOwnerId: s.fixed ?? null,
					tags: ['cleaning'],
					sort: [s.areaOrder ?? 0, s.area, s.title, s.id]
				})),
		itemExists: async (sid, d) => w.items.some((i) => i.routine.scheduleId === sid && i.routine.occurrenceDate === d),
		recordExists: async (sid, d) => w.records.some((r) => r.scheduleId === sid && r.dueDate === d),
		openItemFor: async (sid, notDate) => {
			const i = w.items.find((x) => x.routine.scheduleId === sid && x.status === 'open' && x.routine.occurrenceDate !== notDate);
			return i ? { id: i.id, occurrenceDate: i.routine.occurrenceDate } : null;
		},
		redate: async (item, occ, to) => {
			if (!w.records.some((r) => r.scheduleId === occ.scheduleId && r.dueDate === item.occurrenceDate)) {
				w.records.push({ scheduleId: occ.scheduleId, dueDate: item.occurrenceDate, status: 'skipped', notes: `Missed — rolled into ${to}`, by: 'system' });
			}
			const i = w.items.find((x) => x.id === item.id)!;
			i.routine.occurrenceDate = to;
			i.dueDate = to;
			w.redates.push({ id: item.id, from: item.occurrenceDate, to });
		},
		roster: async () => (w.roster ? { ...w.roster, memberIds: [...w.roster.memberIds] } : null),
		advanceCursor: async () => w.roster!.cursor++,
		isActiveUser: async (id) => !w.inactive.has(id),
		createItem: async (input) => {
			if (w.items.some((i) => i.routine.scheduleId === input.routine.scheduleId && i.routine.occurrenceDate === input.routine.occurrenceDate)) {
				return 'duplicate';
			}
			w.items.push({ ...input, routine: { ...input.routine }, id: `t${++w.seq}`, status: 'open' });
			return 'created';
		}
	};
	const owner = (sid: string) => w.items.find((i) => i.routine.scheduleId === sid)?.assigneeId;
	return { w, store, owner, run: (d = w.today) => runGenerate(store, 'cleaning', d, ACTOR) };
}

// PRD 12 §11 seed: S2 (Assembly Bench) sorts before S1 (Wax Room); S3 is fixed to nick.
const SEED: Sched[] = [
	{ id: 'S1', title: 'Mop floor', area: 'Wax Room' },
	{ id: 'S2', title: 'Wipe benches', area: 'Assembly Bench' },
	{ id: 'S3', title: 'Empty sharps', area: 'Wax Room', fixed: 'nick' }
];

describe('rotation', () => {
	it('A1: fixed person keeps their schedule, the rest go round the roster in area order', async () => {
		const { w, run, owner } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		const r = await run();
		expect(r).toMatchObject({ created: 3, skipped: 0, redated: 0, toHolding: 0, errors: [] });
		expect(owner('S2')).toBe('jacob');
		expect(owner('S1')).toBe('alejandro');
		expect(owner('S3')).toBe('nick');
		expect(w.roster!.cursor).toBe(2); // the fixed schedule did not use a turn
		const item = w.items.find((i) => i.routine.scheduleId === 'S2')!;
		expect(item).toMatchObject({
			title: 'Wipe benches — Assembly Bench',
			workMode: 'hands_on',
			tags: ['cleaning'],
			dueDate: TODAY,
			source: 'routine:cleaning',
			sourceRef: 'cleaning:S2',
			routine: { kind: 'cleaning', scheduleId: 'S2', occurrenceDate: TODAY }
		});
	});

	it('wraps round the roster and carries the cursor into the next day', async () => {
		const schedules: Sched[] = ['a', 'b', 'c'].map((x) => ({ id: x, title: x, area: 'Lab' }));
		const { w, run } = makeWorld({ schedules, members: ['u1', 'u2'], today: TOMORROW });
		await run(TODAY);
		expect(w.items.map((i) => i.assigneeId)).toEqual(['u1', 'u2', 'u1']);
		w.items.forEach((i) => (i.status = 'done'));
		await run(TOMORROW);
		expect(w.items.slice(3).map((i) => i.assigneeId)).toEqual(['u2', 'u1', 'u2']);
		expect(w.roster!.cursor).toBe(6);
	});

	it('sorts by area order, then area name, then title, then id', async () => {
		const schedules: Sched[] = [
			{ id: '4', title: 'B', area: 'Alpha', areaOrder: 2 },
			{ id: '3', title: 'B', area: 'Zeta', areaOrder: 1 },
			{ id: '2', title: 'A', area: 'Zeta', areaOrder: 1 },
			{ id: '1', title: 'A', area: 'Beta', areaOrder: 1 }
		];
		const { w, run } = makeWorld({ schedules, members: ['u1', 'u2', 'u3', 'u4'] });
		await run();
		expect(w.items.map((i) => i.routine.scheduleId)).toEqual(['1', '2', '3', '4']);
		expect(w.items.map((i) => i.assigneeId)).toEqual(['u1', 'u2', 'u3', 'u4']);
	});

	it('A8: someone away is passed over, uses up their turn and gets no make-up', async () => {
		const { w, run, owner } = makeWorld({
			schedules: SEED,
			members: ['jacob', 'alejandro'],
			away: [{ userId: 'jacob', from: TODAY, to: TODAY }]
		});
		const r = await run();
		expect(r.created).toBe(3);
		expect(owner('S2')).toBe('alejandro');
		expect(owner('S1')).toBe('alejandro');
		expect(w.roster!.cursor).toBe(4); // jacob, alejandro, jacob, alejandro
	});

	it('an away period that does not cover the day changes nothing', async () => {
		const { run, owner } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'], away: [{ userId: 'jacob', from: '2026-12-20', to: '2026-12-28' }] });
		await run();
		expect(owner('S2')).toBe('jacob');
		expect(isAwayOn([{ userId: 'j', from: '2026-12-28', to: '2026-12-30' }], 'j', TODAY)).toBe(true);
		expect(isAwayOn([{ userId: 'j', from: '2026-12-28', to: '2026-12-30' }], 'k', TODAY)).toBe(false);
	});

	it('an inactive roster member is passed over', async () => {
		const { run, owner } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'], inactive: ['jacob'] });
		await run();
		expect(owner('S2')).toBe('alejandro');
		expect(owner('S1')).toBe('alejandro');
	});

	it('an inactive fixed person makes the schedule rotate (R5)', async () => {
		const { w, run, owner } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'], inactive: ['nick'] });
		await run();
		// Order: S2 (Assembly Bench), then Wax Room by title: Empty sharps (S3), Mop floor (S1).
		expect(owner('S2')).toBe('jacob');
		expect(owner('S3')).toBe('alejandro');
		expect(owner('S1')).toBe('jacob');
		expect(w.roster!.cursor).toBe(3);
	});

	it('A9: empty roster, no roster, or everyone away → holding', async () => {
		for (const world of [
			makeWorld({ schedules: SEED, members: [] }),
			makeWorld({ schedules: SEED, members: null }),
			makeWorld({
				schedules: SEED,
				members: ['jacob', 'alejandro'],
				away: [
					{ userId: 'jacob', from: TODAY, to: TODAY },
					{ userId: 'alejandro', from: '2026-12-01', to: '2027-01-05' }
				]
			})
		]) {
			const r = await world.run();
			expect(r).toMatchObject({ created: 3, toHolding: 2 });
			expect(world.owner('S1')).toBeNull();
			expect(world.owner('S2')).toBeNull();
			expect(world.owner('S3')).toBe('nick');
		}
	});

	it('nextUp previews the turns without moving anything', () => {
		expect(nextUp(['a', 'b', 'c'], 4, () => false)).toEqual(['b', 'c', 'a']);
		expect(nextUp(['a', 'b', 'c'], 4, (id) => id === 'b')).toEqual(['c', 'a', 'c']);
		expect(nextUp(['a', 'b'], 0, () => true)).toEqual([]);
		expect(nextUp([], 3, () => false)).toEqual([]);
	});
});

describe('idempotency', () => {
	it('A2: a second run creates nothing and does not move the cursor', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		await run();
		const again = await run();
		expect(again).toMatchObject({ created: 0, skipped: 3, redated: 0, toHolding: 0 });
		expect(w.items).toHaveLength(3);
		expect(w.roster!.cursor).toBe(2);
		await run();
		expect(w.roster!.cursor).toBe(2);
	});

	it('still skips once the item is done', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		await run();
		w.items.forEach((i) => (i.status = 'done'));
		expect(await run()).toMatchObject({ created: 0, skipped: 3 });
	});

	it('skips an occurrence already signed off on the cleaning page', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		w.records.push({ scheduleId: 'S2', dueDate: TODAY, status: 'completed', notes: '', by: 'zane' });
		const r = await run();
		expect(r).toMatchObject({ created: 2, skipped: 1 });
		expect(w.items.some((i) => i.routine.scheduleId === 'S2')).toBe(false);
		expect(w.roster!.cursor).toBe(1); // only S1 took a turn
	});

	it('A12: two runs at the same moment make one item per schedule', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		const [a, b] = await Promise.all([run(), run()]);
		expect(w.items).toHaveLength(3);
		expect(a.created + b.created).toBe(3);
		expect(a.created + a.skipped).toBe(3);
		expect(b.created + b.skipped).toBe(3);
		expect([...a.errors, ...b.errors]).toEqual([]);
	});

	it('A11: refuses a future day and a malformed day', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob'] });
		await expect(run(TOMORROW)).rejects.toThrow(FUTURE_DAY_MESSAGE);
		await expect(run('2026-13-40')).rejects.toThrow();
		expect(w.items).toHaveLength(0);
	});

	it('one failing schedule does not stop the others', async () => {
		const { w, store } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'] });
		const create = store.createItem;
		store.createItem = async (input, actor) => {
			if (input.routine.scheduleId === 'S2') throw new Error('boom');
			return create(input, actor);
		};
		const r = await runGenerate(store, 'cleaning', TODAY, ACTOR);
		expect(r.created).toBe(2);
		expect(r.errors).toEqual(['Wipe benches — Assembly Bench: boom']);
		expect(w.items).toHaveLength(2);
	});
});

describe('rollover', () => {
	it('A7: an undone item is re-dated, keeps its owner, and the missed day becomes a system skip', async () => {
		const { w, run, owner } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'], today: TOMORROW });
		await run(TODAY);
		// S1 and S3 get done; S2 (jacob) is left open.
		w.items.filter((i) => i.routine.scheduleId !== 'S2').forEach((i) => (i.status = 'done'));
		const cursorBefore = w.roster!.cursor;

		const r = await run(TOMORROW);
		expect(r).toMatchObject({ created: 2, redated: 1, skipped: 0 });

		const s2 = w.items.filter((i) => i.routine.scheduleId === 'S2');
		expect(s2).toHaveLength(1); // R14: never a second open item for the schedule
		expect(s2[0].routine.occurrenceDate).toBe(TOMORROW);
		expect(s2[0].dueDate).toBe(TOMORROW);
		expect(owner('S2')).toBe('jacob');
		expect(w.records).toEqual([{ scheduleId: 'S2', dueDate: TODAY, status: 'skipped', notes: `Missed — rolled into ${TOMORROW}`, by: 'system' }]);
		// The re-dated schedule took no turn: only S1 advanced the roster.
		expect(w.roster!.cursor).toBe(cursorBefore + 1);
	});

	it('running again after a rollover is a no-op', async () => {
		const { w, run } = makeWorld({ schedules: SEED, members: ['jacob', 'alejandro'], today: TOMORROW });
		await run(TODAY);
		await run(TOMORROW);
		const cursor = w.roster!.cursor;
		const r = await run(TOMORROW);
		expect(r).toMatchObject({ created: 0, redated: 0, skipped: 3 });
		expect(w.redates).toHaveLength(3);
		expect(w.records).toHaveLength(3);
		expect(w.roster!.cursor).toBe(cursor);
	});

	it('R13: an open weekly item is left alone until its schedule is due again', async () => {
		const weekly: Sched[] = [{ id: 'W', title: 'Deep clean', area: 'Lab', days: ['2026-12-18', '2026-12-25'] }];
		const { w, run } = makeWorld({ schedules: weekly, members: ['u1', 'u2'], today: '2026-12-25' });
		await run('2026-12-18');
		for (const d of ['2026-12-19', '2026-12-22', '2026-12-24']) {
			expect(await run(d)).toMatchObject({ created: 0, redated: 0, skipped: 0 });
		}
		expect(w.items[0].routine.occurrenceDate).toBe('2026-12-18');
		expect(w.records).toHaveLength(0);

		expect(await run('2026-12-25')).toMatchObject({ created: 0, redated: 1 });
		expect(w.items).toHaveLength(1);
		expect(w.items[0].routine.occurrenceDate).toBe('2026-12-25');
		expect(w.items[0].assigneeId).toBe('u1');
		expect(w.records[0]).toMatchObject({ dueDate: '2026-12-18', status: 'skipped' });
	});

	it('does not overwrite a record that already exists for the missed day', async () => {
		const { w, run } = makeWorld({ schedules: [SEED[1]], members: ['jacob'], today: TOMORROW });
		await run(TODAY);
		w.records.push({ scheduleId: 'S2', dueDate: TODAY, status: 'completed', notes: 'done on paper', by: 'zane' });
		await run(TOMORROW);
		expect(w.records).toHaveLength(1);
		expect(w.records[0].status).toBe('completed');
	});

	it('back-filling an older day does not add a second open item', async () => {
		const { w, run } = makeWorld({ schedules: [SEED[1]], members: ['jacob'], today: TOMORROW });
		await run(TOMORROW);
		expect(await run(TODAY)).toMatchObject({ created: 0, redated: 0, skipped: 1 });
		expect(w.items).toHaveLength(1);
		expect(w.items[0].routine.occurrenceDate).toBe(TOMORROW);
	});
});
