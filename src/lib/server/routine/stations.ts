/**
 * Workstation cleaning and the other rotating schedules — the Mongo side
 * (hub PRD 14 §5 D1). The rules are in station-logic.ts. No new engine: these
 * are cleaning schedules with a `rotation`, read by the cleaning source of the
 * PRD 12 generator, shared out over the PRD 12 cleaning roster.
 */
import { connectDB, CleaningSchedule, KanbanTask, RoutineRoster, User, HubSetting, AuditLog, generateId } from '$lib/server/db';
import { describeFrequency, expandOccurrences, todayKey, addDays, weekday } from '$lib/server/cleaning/recurrence';
import { isAwayOn, type DueOccurrence } from './logic.js';
import { RosterError } from './roster.js';
import {
	allowedUsernamesFor,
	assignStations,
	baseScheduleId,
	cleanChecklist,
	cleanPhotoUrl,
	cleanUsernames,
	perPersonScheduleId,
	stationDescription,
	stationItemTitle,
	workingDayIndex,
	type CarriedStation
} from './station-logic.js';

type Actor = { _id: string; username: string };
const OPEN = ['holding', 'on_list', 'doing', 'waiting'];

export type StationView = {
	id: string;
	title: string;
	label: string | null;
	stationNumber: number | null;
	rotation: string | null;
	instructions: string | null;
	checklist: string[];
	photoUrl: string | null;
	allowedUsernames: string[];
	/** Who may clean it once the chemistry bench setting is applied; null = anyone. */
	effectiveAllowed: string[] | null;
	isChemistryBench: boolean;
	isActive: boolean;
	frequencyText: string;
};

export async function getChemistryBenchStation(): Promise<number | null> {
	await connectDB();
	const doc: any = await HubSetting.findById('hub').select('chemistryBenchStation').lean();
	const n = Number(doc?.chemistryBenchStation);
	return doc?.chemistryBenchStation != null && Number.isInteger(n) && n > 0 ? n : null;
}

/** Which numbered station is the chemistry bench; null clears it. Never touches `spawnEnabled`. */
export async function setChemistryBenchStation(value: unknown, actor: Actor): Promise<number | null> {
	await connectDB();
	const n = value === null || value === '' || value === undefined ? null : Number(value);
	if (n !== null && (!Number.isInteger(n) || n < 1 || n > 99)) throw new RosterError('Pick a station number, or none.');
	const before = await getChemistryBenchStation();
	if (before === n) return n;
	await HubSetting.updateOne(
		{ _id: 'hub' },
		n === null ? { $unset: { chemistryBenchStation: '' } } : { $set: { chemistryBenchStation: n } },
		{ upsert: true, strict: false }
	);
	await AuditLog.create({
		_id: generateId(),
		tableName: 'hub_settings',
		recordId: 'hub',
		action: 'UPDATE',
		oldData: { chemistryBenchStation: before },
		newData: { chemistryBenchStation: n },
		reason: 'Chemistry bench station changed',
		changedBy: actor.username,
		changedAt: new Date()
	});
	return n;
}

function viewOf(s: any, bench: number | null): StationView {
	return {
		id: String(s._id),
		title: String(s.title),
		label: s.label?.trim() || null,
		stationNumber: s.stationNumber ?? null,
		rotation: s.rotation ?? null,
		instructions: s.instructions?.trim() || null,
		checklist: cleanChecklist(s.checklist ?? []),
		photoUrl: cleanPhotoUrl(s.photoUrl),
		allowedUsernames: cleanUsernames(s.allowedUsernames ?? []),
		effectiveAllowed: allowedUsernamesFor(s, bench),
		isChemistryBench: bench != null && Number(s.stationNumber) === bench,
		isActive: s.isActive !== false,
		frequencyText: describeFrequency(s.frequency)
	};
}

/** Every schedule with a rotation (stations first, by number), active or not. */
export async function loadStations(): Promise<{ stations: StationView[]; chemistryBenchStation: number | null }> {
	await connectDB();
	const [rows, bench] = await Promise.all([CleaningSchedule.find({ rotation: { $in: ['one_per_person', 'everyone'] } }).lean() as Promise<any[]>, getChemistryBenchStation()]);
	const stations = rows
		.map((s) => viewOf(s, bench))
		.sort(
			(a, b) =>
				(a.rotation === 'one_per_person' ? 0 : 1) - (b.rotation === 'one_per_person' ? 0 : 1) ||
				(a.stationNumber ?? 999) - (b.stationNumber ?? 999) ||
				a.title.localeCompare(b.title)
		);
	return { stations, chemistryBenchStation: bench };
}

/** One station by an item's schedule id (per-person ids resolve to their schedule). Null when it is not a rotating schedule. */
export async function loadStation(scheduleId: string): Promise<StationView | null> {
	await connectDB();
	const s: any = await CleaningSchedule.findById(baseScheduleId(String(scheduleId ?? ''))).lean();
	if (!s || !s.rotation) return null;
	return viewOf(s, await getChemistryBenchStation());
}

/** Edit a station's label, instructions, checklist, photo link, allowed people and on/off. */
export async function saveStation(
	id: string,
	input: { label?: unknown; instructions?: unknown; checklist?: unknown; photoUrl?: unknown; allowedUsernames?: unknown; isActive?: unknown },
	actor: Actor
): Promise<StationView> {
	await connectDB();
	const s: any = await CleaningSchedule.findById(String(id ?? '')).lean();
	if (!s || !s.rotation) throw new RosterError('That station does not exist.', 404);

	const $set: Record<string, unknown> = {};
	const $unset: Record<string, ''> = {};
	const text = (key: 'label' | 'instructions', v: unknown, max: number) => {
		const next = String(v ?? '').trim().slice(0, max);
		if (next) $set[key] = next;
		else $unset[key] = '';
	};
	if (input.label !== undefined) text('label', input.label, 80);
	if (input.instructions !== undefined) text('instructions', input.instructions, 1000);
	if (input.checklist !== undefined) $set.checklist = cleanChecklist(input.checklist);
	if (input.photoUrl !== undefined) {
		const raw = String(input.photoUrl ?? '').trim();
		const url = cleanPhotoUrl(raw);
		if (raw && !url) throw new RosterError('The photo link must start with https://');
		if (url) $set.photoUrl = url;
		else $unset.photoUrl = '';
	}
	if (input.allowedUsernames !== undefined) $set.allowedUsernames = cleanUsernames(input.allowedUsernames);
	if (input.isActive !== undefined) $set.isActive = input.isActive === true || input.isActive === 'true' || input.isActive === 'on';

	const update: Record<string, unknown> = {};
	if (Object.keys($set).length) update.$set = $set;
	if (Object.keys($unset).length) update.$unset = $unset;
	if (Object.keys(update).length) {
		// strict: false so a dev server still holding the model from before these fields existed saves them too.
		await CleaningSchedule.updateOne({ _id: s._id }, update, { strict: false });
		const keys = [...Object.keys($set), ...Object.keys($unset)];
		await AuditLog.create({
			_id: generateId(),
			tableName: 'cleaning_schedules',
			recordId: String(s._id),
			action: 'UPDATE',
			oldData: Object.fromEntries(keys.map((k) => [k, s[k] ?? null])),
			newData: Object.fromEntries(keys.map((k) => [k, $set[k] ?? null])),
			reason: 'Station details changed',
			changedBy: actor.username,
			changedAt: new Date()
		});
	}
	return (await loadStation(String(s._id)))!;
}

type RosterPeople = { rosterIds: string[]; isAvailable: (userId: string) => boolean; usernameById: Map<string, string>; idByUsername: Map<string, string> };

/** The cleaning roster in turn order, and who on it can work on `dateKey` (active, not away). */
async function rosterPeople(dateKey: string, extraUsernames: string[]): Promise<RosterPeople> {
	const roster: any = await RoutineRoster.findOne({ kind: 'cleaning', isActive: true }).lean();
	const rosterIds: string[] = (roster?.memberIds ?? []).map(String);
	const users = (await User.find({ $or: [{ _id: { $in: rosterIds } }, { username: { $in: extraUsernames } }] })
		.select('_id username isActive')
		.lean()) as any[];
	const active = new Set(users.filter((u) => u.isActive !== false).map((u) => String(u._id)));
	const away = (roster?.away ?? []).map((a: any) => ({ userId: String(a.userId), from: a.from, to: a.to }));
	return {
		rosterIds,
		isAvailable: (id) => active.has(id) && !isAwayOn(away, id, dateKey),
		usernameById: new Map(users.map((u) => [String(u._id), String(u.username)])),
		idByUsername: new Map(users.map((u) => [String(u.username).toLowerCase(), String(u._id)]))
	};
}

function isDueOn(s: any, dateKey: string): boolean {
	return expandOccurrences({ _id: s._id, frequency: s.frequency, startDate: s.startDate, endDate: s.endDate ?? null }, dateKey, dateKey).length === 1;
}

type Plan = { assignments: { station: any; userId: string }[]; carried: { station: any; userId: string | null }[]; people: RosterPeople };

/** Who gets which station on `dateKey`, given what is still open from earlier days. Reads only. */
async function planStations(stations: any[], dateKey: string, bench: number | null): Promise<Plan> {
	const byId = new Map(stations.map((s) => [String(s._id), s]));
	const allowedNames = new Map(stations.map((s) => [String(s._id), allowedUsernamesFor(s, bench)]));
	const people = await rosterPeople(dateKey, [...new Set([...allowedNames.values()].flatMap((a) => a ?? []))]);

	// An earlier day's item that is still open keeps its station and its person.
	const openRows = (await KanbanTask.find({
		'routine.scheduleId': { $in: [...byId.keys()] },
		'routine.occurrenceDate': { $lt: dateKey },
		listStatus: { $in: OPEN },
		archived: { $ne: true }
	})
		.select('routine assignee')
		.lean()) as any[];
	const carried: CarriedStation[] = [];
	for (const t of openRows) {
		const stationId = String(t.routine.scheduleId);
		if (carried.some((c) => c.stationId === stationId)) continue;
		carried.push({ stationId, userId: t.assignee?._id ? String(t.assignee._id) : null });
	}

	const slots = stations.map((s) => {
		const names = allowedNames.get(String(s._id)) ?? null;
		return {
			id: String(s._id),
			number: Number(s.stationNumber ?? 0),
			allowedUserIds: names ? names.map((n) => people.idByUsername.get(n)).filter((x): x is string => !!x) : null
		};
	});
	const assigned = assignStations(slots, people.rosterIds, people.isAvailable, workingDayIndex(dateKey), carried);
	return {
		assignments: assigned.map((a) => ({ station: byId.get(a.stationId), userId: a.userId })),
		carried: carried.map((c) => ({ station: byId.get(c.stationId), userId: c.userId })),
		people
	};
}

/**
 * Due occurrences for the schedules that have a `rotation`. Called by the
 * cleaning source in generate.ts with the active schedules already loaded.
 *
 * Stations: once any station item exists for `dateKey` the day is settled, and
 * only those are returned (the generator then counts them as already there). So
 * a roster edit in the middle of the day cannot hand someone a second station.
 */
export async function rotationOccurrences(dateKey: string, schedules: any[], areaById: Map<string, any>): Promise<DueOccurrence[]> {
	const due = schedules.filter((s) => s.rotation && s.isActive !== false && isDueOn(s, dateKey));
	if (!due.length) return [];
	const out: DueOccurrence[] = [];
	const occurrence = (s: any, scheduleId: string, userId: string | null): DueOccurrence => {
		const area = areaById.get(String(s.areaId));
		const areaName = String(area?.name ?? s.areaName ?? '').trim();
		const order = s.stationNumber != null ? String(s.stationNumber).padStart(3, '0') : String(s.title);
		return {
			scheduleId,
			occurrenceDate: dateKey,
			title: stationItemTitle(s),
			description: stationDescription(s, describeFrequency(s.frequency), dateKey),
			fixedOwnerId: userId,
			tags: s.listTags?.length ? s.listTags.map(String) : ['cleaning'],
			sort: [Number(area?.sortOrder ?? 0), areaName, order, scheduleId]
		};
	};

	const stations = due.filter((s) => s.rotation === 'one_per_person');
	if (stations.length) {
		const ids = stations.map((s) => String(s._id));
		const settled = (await KanbanTask.find({ 'routine.scheduleId': { $in: ids }, 'routine.occurrenceDate': dateKey }).select('routine.scheduleId').lean()) as any[];
		if (settled.length) {
			const have = new Set(settled.map((t) => String(t.routine.scheduleId)));
			for (const s of stations) if (have.has(String(s._id))) out.push(occurrence(s, String(s._id), null));
		} else {
			const plan = await planStations(stations, dateKey, await getChemistryBenchStation());
			for (const c of plan.carried) out.push(occurrence(c.station, String(c.station._id), c.userId));
			for (const a of plan.assignments) out.push(occurrence(a.station, String(a.station._id), a.userId));
		}
	}

	const everyone = due.filter((s) => s.rotation === 'everyone');
	if (everyone.length) {
		const people = await rosterPeople(dateKey, []);
		for (const s of everyone) {
			for (const userId of people.rosterIds) {
				if (people.isAvailable(userId)) out.push(occurrence(s, perPersonScheduleId(String(s._id), userId), userId));
			}
		}
	}
	return out;
}

export type StationPreview = { dateKey: string; rows: { stationId: string; title: string; username: string | null; carried: boolean }[]; unassigned: string[] };

/** The next working day on or after `from`. */
export function nextWorkingDay(from: string): string {
	let d = from;
	while ([0, 6].includes(weekday(d))) d = addDays(d, 1);
	return d;
}

/** Who would get which station on `dateKey` if the generator ran now. Reads only. */
export async function previewStations(dateKey: string = nextWorkingDay(addDays(todayKey(), 1))): Promise<StationPreview> {
	await connectDB();
	const stations = ((await CleaningSchedule.find({ rotation: 'one_per_person', isActive: true }).lean()) as any[]).filter(
		(s) => !s.endDate || s.endDate >= dateKey
	);
	const plan = await planStations(stations, dateKey, await getChemistryBenchStation());
	const name = (id: string | null) => (id ? (plan.people.usernameById.get(id) ?? id) : null);
	const rows = [
		...plan.carried.map((c) => ({ stationId: String(c.station._id), title: stationItemTitle(c.station), username: name(c.userId), carried: true, n: Number(c.station.stationNumber ?? 0) })),
		...plan.assignments.map((a) => ({ stationId: String(a.station._id), title: stationItemTitle(a.station), username: name(a.userId), carried: false, n: Number(a.station.stationNumber ?? 0) }))
	]
		.sort((a, b) => a.n - b.n)
		.map(({ n: _n, ...r }) => r);
	const used = new Set(rows.map((r) => r.stationId));
	return { dateKey, rows, unassigned: stations.filter((s) => !used.has(String(s._id))).sort((a, b) => (a.stationNumber ?? 0) - (b.stationNumber ?? 0)).map((s) => stationItemTitle(s)) };
}

