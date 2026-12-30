/**
 * Hub PRD 14 §5 D1 — workstation cleaning on top of the PRD 12 routine engine.
 *
 * Makes, when missing:
 *   - area "Workstations" with eight stations, Workstation 1 to 8 (Workstation 1
 *     is also labelled "SPU station (Geonosis)"). Each is a cleaning schedule,
 *     Monday to Friday, with `rotation: 'one_per_person'`: every working day each
 *     available person on the cleaning roster gets one station.
 *   - area "Whole lab" with two schedules that are OFF until someone turns them
 *     on: "Record end-of-day note" (daily, everyone) and "Receive and log
 *     deliveries" (rotating over the roster).
 *   - a cleaning roster of the active people who can use the list, only when no
 *     cleaning roster exists. An existing roster is left as it is.
 *
 * Which numbered station is the chemistry bench is not decided. The setting
 * stays unset unless --chemistry-bench=<n> is passed (or it is picked on
 * /list/routine/stations). Once set, that station goes only to jacob, andres
 * and rachel (when that account exists).
 *
 * Dry-run by default; --apply writes. Idempotent: existing documents are never
 * changed, so edits made on the stations page survive a second run.
 * --apply refuses any database that is not on localhost / 127.0.0.1 unless
 * --allow-remote is also passed.
 *
 *   npx tsx --tsconfig tsconfig.json scripts/seed-routine-workstations.ts
 *   npx tsx --tsconfig tsconfig.json scripts/seed-routine-workstations.ts --apply
 */
import * as dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
import { connectDB, CleaningArea, CleaningSchedule, RoutineRoster, HubSetting, User, AuditLog, generateId } from '../src/lib/server/db';
import { todayKey } from '../src/lib/server/cleaning/recurrence';
import { hostsOf, isLocalHost, isLocalUri } from '../src/lib/server/routine/local-uri';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ALLOW_REMOTE = args.includes('--allow-remote');
const benchArg = args.find((a) => a.startsWith('--chemistry-bench='))?.split('=')[1];
const known = (a: string) => ['--apply', '--allow-remote'].includes(a) || a.startsWith('--chemistry-bench=');

const BY = { _id: 'system', username: 'seed-routine-workstations' };
const WEEKDAYS = { kind: 'weekly', interval: 1, daysOfWeek: [1, 2, 3, 4, 5] };
const CHECKLIST = ['Clear surfaces (edit me)', 'Return tools (edit me)', 'Empty bin (edit me)', 'Wipe down (edit me)'];
/** Accounts that are not people on the lab floor. */
const NOT_PEOPLE = ['voicenotes', 'system', 'agent', 'agent001', 'hub-bot'];

async function main() {
	const unknown = args.filter((a) => !known(a));
	if (unknown.length) throw new Error(`Unknown option: ${unknown.join(' ')}`);
	const uri = process.env.MONGODB_URI ?? '';
	if (!uri) throw new Error('MONGODB_URI is not set.');
	const local = isLocalUri(uri);
	if (APPLY && !local && !ALLOW_REMOTE) {
		throw new Error(`REFUSED: --apply only writes to a database on localhost / 127.0.0.1. This one is on ${hostsOf(uri).join(', ') || 'an unknown host'}. Pass --allow-remote if that is really what you want.`);
	}
	let bench: number | null = null;
	if (benchArg !== undefined) {
		bench = Number(benchArg);
		if (!Number.isInteger(bench) || bench < 1 || bench > 8) throw new Error('--chemistry-bench must be a station number from 1 to 8.');
	}

	await connectDB();
	const conn = mongoose.connection;
	if (APPLY && !ALLOW_REMOTE && !isLocalHost(conn.host)) throw new Error(`REFUSED: connected to ${conn.host}.`);
	console.log(`database: ${conn.host}/${conn.db!.databaseName} (${local ? 'local' : 'REMOTE'})   mode: ${APPLY ? 'APPLY' : 'dry-run'}`);

	const today = todayKey();
	let made = 0;
	let kept = 0;
	const ensure = async (Model: any, name: string, doc: Record<string, unknown>) => {
		if (await Model.exists({ _id: doc._id })) {
			kept++;
			console.log(`  keep    ${name}`);
			return;
		}
		made++;
		console.log(`  ${APPLY ? 'create' : 'would create'}  ${name}`);
		if (!APPLY) return;
		await Model.create(doc);
		await AuditLog.create({
			_id: generateId(),
			tableName: Model.collection.name,
			recordId: String(doc._id),
			action: 'INSERT',
			newData: doc,
			reason: 'Hub PRD 14: workstation cleaning seed',
			changedBy: BY.username,
			changedAt: new Date()
		});
	};

	console.log('Areas');
	await ensure(CleaningArea, 'area  Workstations', { _id: 'area_workstations', name: 'Workstations', description: 'The eight numbered workstations', color: '#a855f7', sortOrder: 10, isActive: true, createdBy: BY });
	await ensure(CleaningArea, 'area  Whole lab', { _id: 'area_whole_lab', name: 'Whole lab', description: 'Routine work that is not tied to one room', color: '#64748b', sortOrder: 11, isActive: true, createdBy: BY });

	console.log('Stations (one per person per working day)');
	for (let n = 1; n <= 8; n++) {
		await ensure(CleaningSchedule, `station  Workstation ${n}${n === 1 ? ' — SPU station (Geonosis)' : ''}`, {
			_id: `ws_station_${n}`,
			areaId: 'area_workstations',
			areaName: 'Workstations',
			title: `Workstation ${n}`,
			...(n === 1 ? { label: 'SPU station (Geonosis)' } : {}),
			instructions: 'Leave the station ready for the next person.',
			frequency: WEEKDAYS,
			startDate: today,
			isActive: true,
			rotation: 'one_per_person',
			stationNumber: n,
			checklist: CHECKLIST,
			createdBy: BY
		});
	}

	console.log('Other routine work (off until someone turns it on)');
	await ensure(CleaningSchedule, 'schedule  Record end-of-day note (daily, everyone) — OFF', {
		_id: 'routine_eod_note',
		areaId: 'area_whole_lab',
		areaName: 'Whole lab',
		title: 'Record end-of-day note',
		instructions: 'Say what you finished today, what is next and what is in the way.',
		frequency: WEEKDAYS,
		startDate: today,
		isActive: false,
		rotation: 'everyone',
		listTags: ['routine'],
		createdBy: BY
	});
	await ensure(CleaningSchedule, 'schedule  Receive and log deliveries (rotating) — OFF', {
		_id: 'routine_deliveries',
		areaId: 'area_whole_lab',
		areaName: 'Whole lab',
		title: 'Receive and log deliveries',
		instructions: 'Check the door and the mail room, then log what arrived in BIMS.',
		frequency: WEEKDAYS,
		startDate: today,
		isActive: false,
		listTags: ['routine'],
		createdBy: BY
	});

	console.log('Cleaning roster');
	const users = (await User.find({ isActive: { $ne: false } }).select('_id username roles.permissions').sort({ username: 1 }).lean()) as any[];
	const people = users.filter((u) => {
		const perms: string[] = (u.roles ?? []).flatMap((r: any) => r.permissions ?? []);
		return !NOT_PEOPLE.includes(String(u.username).toLowerCase()) && perms.some((p) => p === 'kanban:write' || p.startsWith('admin:'));
	});
	const roster: any = await RoutineRoster.findOne({ kind: 'cleaning', isActive: true }).lean();
	if (roster) {
		const on = new Set((roster.memberIds ?? []).map(String));
		const names = users.filter((u) => on.has(String(u._id))).map((u) => u.username);
		const missing = people.filter((u) => !on.has(String(u._id))).map((u) => u.username);
		console.log(`  keep    roster of ${on.size}: ${names.join(', ') || '(empty)'}`);
		if (missing.length) console.log(`  note    active people not on the roster (add them on /list/routine if they should clean): ${missing.join(', ')}`);
	} else {
		made++;
		console.log(`  ${APPLY ? 'create' : 'would create'}  roster: ${people.map((u) => u.username).join(', ') || '(nobody)'}`);
		if (APPLY) {
			const _id = generateId();
			await RoutineRoster.create({ _id, kind: 'cleaning', memberIds: people.map((u) => String(u._id)), cursor: 0, isActive: true, away: [], updatedBy: BY });
			await AuditLog.create({ _id: generateId(), tableName: 'routine_rosters', recordId: _id, action: 'INSERT', newData: { kind: 'cleaning', memberIds: people.map((u) => String(u._id)) }, reason: 'Hub PRD 14: workstation cleaning seed', changedBy: BY.username, changedAt: new Date() });
		}
	}

	console.log('Chemistry bench');
	const setting: any = await HubSetting.findById('hub').select('chemistryBenchStation').lean();
	const current = setting?.chemistryBenchStation ?? null;
	if (bench === null) {
		console.log(`  ${current == null ? 'not set (not decided yet): every station is open to everyone' : `keep    Workstation ${current}`}`);
	} else if (current === bench) {
		console.log(`  keep    Workstation ${bench}`);
	} else {
		made++;
		console.log(`  ${APPLY ? 'set' : 'would set'}  Workstation ${bench} (was ${current ?? 'not set'})`);
		if (APPLY) {
			await HubSetting.updateOne({ _id: 'hub' }, { $set: { chemistryBenchStation: bench } }, { upsert: true, strict: false });
			await AuditLog.create({ _id: generateId(), tableName: 'hub_settings', recordId: 'hub', action: 'UPDATE', oldData: { chemistryBenchStation: current }, newData: { chemistryBenchStation: bench }, reason: 'Hub PRD 14: workstation cleaning seed', changedBy: BY.username, changedAt: new Date() });
		}
	}

	console.log(`${APPLY ? 'created' : 'would create'}: ${made}   already there: ${kept}`);
	if (!APPLY && made) console.log('Nothing was written. Run again with --apply to write.');
}

main()
	.catch((e) => {
		console.error(e?.message ?? e);
		process.exitCode = 1;
	})
	.finally(() => mongoose.disconnect());
