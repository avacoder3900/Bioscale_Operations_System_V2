/**
 * Hub dev seed — mock data for the per-person daily list prototype (branch hub/prototype).
 *
 *   npx tsx --tsconfig tsconfig.json scripts/seed-hub-dev.ts           # add what is missing
 *   npx tsx --tsconfig tsconfig.json scripts/seed-hub-dev.ts --reset   # drop bims_dev, then seed
 *
 * LOCAL ONLY. Refuses to run unless every host in MONGODB_URI is 127.0.0.1 / localhost
 * and the database is `bims_dev` (00-contracts.md: "Anything that seeds or wipes MUST
 * refuse to run unless the URI host is 127.0.0.1 or localhost"). No production data is
 * read or copied: everything below is invented.
 *
 * Without --reset the script is idempotent: documents have fixed ids and are only
 * inserted when absent ($setOnInsert), so changes a tester made survive a re-run.
 * Exceptions, always rewritten: role permissions, each seed user's password hash and
 * roles (so the dev password always works), and the tracking-number counter ($max).
 *
 * Writes go through the raw driver, not the Mongoose models: several models are being
 * extended by other packages (listStatus, routine, voice kinds, …) and a strict schema
 * would drop fields it does not know yet.
 */
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import * as dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { ADMIN_ROLE_PERMISSIONS } from '../src/lib/server/permissions-registry';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, '..', '.env'), quiet: true });

const DEV_DB = 'bims_dev';
const DEV_PASSWORD = 'hub-dev-2026';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LAB_TIMEZONE = 'America/Chicago';

// ---------------------------------------------------------------- safety guard

/** Hosts and database of a mongodb:// URI. Throws on anything it cannot read with certainty. */
function parseMongoUri(uri: string): { hosts: string[]; db: string } {
	if (!uri.startsWith('mongodb://')) {
		// mongodb+srv:// resolves its hosts through DNS — never local.
		throw new Error('only plain mongodb:// URIs are accepted (mongodb+srv:// is never local)');
	}
	const rest = uri.slice('mongodb://'.length);
	const slash = rest.indexOf('/');
	const query = rest.indexOf('?');
	const authorityEnd = slash >= 0 ? slash : query >= 0 ? query : rest.length;
	const authority = rest.slice(0, authorityEnd);
	const hostList = authority.slice(authority.lastIndexOf('@') + 1);
	const hosts = hostList
		.split(',')
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean)
		.map((h) => (h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0]));
	const path = slash >= 0 ? rest.slice(slash + 1) : '';
	const db = decodeURIComponent(path.split('?')[0]);
	return { hosts, db };
}

function assertLocal(uri: string | undefined): { hosts: string[]; db: string } {
	if (!uri) {
		console.error('REFUSED: MONGODB_URI is not set (expected mongodb://127.0.0.1:27017/bims_dev in .env).');
		process.exit(1);
	}
	let parsed: { hosts: string[]; db: string };
	try {
		parsed = parseMongoUri(uri);
	} catch (e) {
		console.error(`REFUSED: ${(e as Error).message}. This script only writes to a local MongoDB.`);
		process.exit(1);
	}
	const notLocal = parsed.hosts.filter((h) => !LOCAL_HOSTS.has(h));
	if (parsed.hosts.length === 0 || notLocal.length > 0) {
		console.error(
			`REFUSED: MONGODB_URI host must be 127.0.0.1 or localhost, got "${parsed.hosts.join(',') || '(none)'}". ` +
				'This script seeds and wipes — it never runs against a remote database.'
		);
		process.exit(1);
	}
	if (parsed.db !== DEV_DB) {
		console.error(`REFUSED: MONGODB_URI database must be "${DEV_DB}", got "${parsed.db || '(none)'}".`);
		process.exit(1);
	}
	return parsed;
}

// ---------------------------------------------------------------- helpers

/**
 * "Today" for every generated date. `--date YYYY-MM-DD` (PRD 11 R12) pins it to noon of
 * that day so the dataset can be rebuilt the same way; a bad value stops the script
 * before anything is connected.
 */
function seedNow(): Date {
	const i = process.argv.indexOf('--date');
	if (i < 0) return new Date();
	const v = process.argv[i + 1] ?? '';
	const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T12:00:00`) : new Date(NaN);
	if (Number.isNaN(d.getTime())) {
		console.error(`REFUSED: --date needs a day as YYYY-MM-DD, got "${v}".`);
		process.exit(1);
	}
	return d;
}
const NOW = seedNow();
const DAY = 86_400_000;
const daysAgo = (n: number, hour = 9) => {
	const d = new Date(NOW.getTime() - n * DAY);
	d.setHours(hour, (n * 7) % 60, 0, 0);
	return d > NOW ? new Date(NOW.getTime() - 60_000) : d;
};
const daysAhead = (n: number) => new Date(NOW.getTime() + n * DAY);
/** 'YYYY-MM-DD' in lab time (same rule as src/lib/server/cleaning/recurrence.ts dateKey). */
const dateKey = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: LAB_TIMEZONE }).format(d);
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const pad3 = (n: number) => String(n).padStart(3, '0');

type Db = NonNullable<typeof mongoose.connection.db>;
type Doc = Record<string, any> & { _id: string };

/** Insert when absent; never touches an existing document. Returns how many were inserted. */
async function insertMissing(db: Db, collection: string, docs: Doc[]): Promise<number> {
	if (docs.length === 0) return 0;
	const res = await db.collection<Doc>(collection).bulkWrite(
		docs.map((doc) => {
			const { _id, ...rest } = doc;
			return { updateOne: { filter: { _id }, update: { $setOnInsert: rest }, upsert: true } };
		}),
		{ ordered: false }
	);
	return res.upsertedCount;
}

// ---------------------------------------------------------------- roles + users

const ENGINEER_BASE = [
	'bims', // membership: required for the new permission model
	'kanban:read',
	'kanban:write',
	// The home page (/) requires spu:read; the rest keep the main nav usable read-only.
	'spu:read',
	'inventory:read',
	'cartridge:read',
	'manufacturing:read',
	'equipment:read',
	'document:read',
	'testResult:read',
	'cleaning:read',
	'cleaning:write'
];

const ROLES = [
	{
		_id: 'devrole_admin',
		name: 'Admin',
		description: 'DEV SEED — every permission (admin:full + bims is the BIMS wildcard)',
		permissions: [...new Set([...ADMIN_ROLE_PERMISSIONS, 'list:manage', 'agent:run'])]
	},
	{
		_id: 'devrole_engineer',
		name: 'Engineer',
		description: 'DEV SEED — daily list read/write and may spawn agent sessions',
		permissions: [...ENGINEER_BASE, 'agent:run']
	},
	{
		_id: 'devrole_engineer_noagent',
		name: 'Engineer (no agent)',
		description: 'DEV SEED — daily list read/write, may NOT spawn agent sessions',
		permissions: [...ENGINEER_BASE]
	},
	{
		// PRD 11 R4: firmware and analysis sessions need their own permission on top of agent:run.
		_id: 'devrole_engineer_areas',
		name: 'Engineer (all areas)',
		description: 'DEV SEED — Engineer plus agent:run:firmware and agent:run:analysis',
		permissions: [...ENGINEER_BASE, 'agent:run', 'agent:run:firmware', 'agent:run:analysis']
	},
	{
		_id: 'devrole_viewer',
		name: 'Viewer',
		description: 'DEV SEED — read only: no list writes, no agent sessions',
		permissions: ENGINEER_BASE.filter((p) => p === 'bims' || p.endsWith(':read'))
	}
];

type UserKey = 'jacob' | 'alejandro' | 'nick' | 'andres' | 'zane' | 'intern1';
/** Has a login but no list, no board column and no place on the roster (PRD 11 R10). */
const EXTRA_USERS = [{ key: 'viewer' as const, firstName: 'View', lastName: 'Only', role: 'devrole_viewer' }];
const USERS: { key: UserKey; firstName: string; lastName: string; role: string }[] = [
	{ key: 'jacob', firstName: 'Jacob', lastName: 'Quick', role: 'devrole_admin' },
	{ key: 'alejandro', firstName: 'Alejandro', lastName: 'Valdez', role: 'devrole_admin' },
	{ key: 'nick', firstName: 'Nick', lastName: 'Cox', role: 'devrole_engineer' },
	{ key: 'andres', firstName: 'Andres', lastName: 'Thrailkill', role: 'devrole_engineer_areas' },
	{ key: 'zane', firstName: 'Zane', lastName: 'Quick', role: 'devrole_engineer' },
	{ key: 'intern1', firstName: 'Intern', lastName: 'One', role: 'devrole_engineer_noagent' }
];
const uid = (k: UserKey | 'viewer') => `devuser_${k}`;
const ref = (k: UserKey) => ({ _id: uid(k), username: k });

async function seedRolesAndUsers(db: Db) {
	for (const r of ROLES) {
		const { _id, ...rest } = r;
		await db
			.collection<Doc>('roles')
			.updateOne({ _id }, { $set: rest, $setOnInsert: { createdAt: NOW } }, { upsert: true });
	}
	const passwordHash = await bcrypt.hash(DEV_PASSWORD, 10); // login uses bcryptjs.compare
	for (const u of [...USERS, ...EXTRA_USERS]) {
		const role = ROLES.find((r) => r._id === u.role)!;
		await db.collection<Doc>('users').updateOne(
			{ _id: uid(u.key) },
			{
				$set: {
					username: u.key,
					passwordHash,
					isActive: true,
					roles: [
						{
							roleId: role._id,
							roleName: role.name,
							assignedAt: NOW,
							assignedBy: 'seed-hub-dev',
							permissions: role.permissions
						}
					],
					updatedAt: NOW
				},
				$setOnInsert: {
					firstName: u.firstName,
					lastName: u.lastName,
					email: `${u.key}@hub-dev.invalid`,
					wipLimit: 3,
					roleHistory: [],
					trainingRecords: [],
					communicationPreferences: [],
					corrections: [],
					createdAt: NOW,
					__v: 0
				}
			},
			{ upsert: true }
		);
	}
	// PRD 06 §5.4: the shared Voicenotes account's webhook key belongs to this service user (no password, no roles).
	await db.collection<Doc>('users').updateOne({ _id: 'devuser_voicenotes' }, { $set: { username: 'voicenotes', firstName: 'Voice', lastName: 'Notes', passwordHash: '!', isActive: true, roles: [], updatedAt: NOW }, $setOnInsert: { createdAt: NOW, __v: 0 } }, { upsert: true });
	await insertMissing(db, 'kanban_people_board', [
		{
			_id: 'default',
			columns: USERS.map((u) => ({ userId: uid(u.key), username: u.key, addedBy: 'jacob', addedAt: NOW })),
			updatedBy: 'jacob',
			createdAt: NOW,
			updatedAt: NOW,
			__v: 0
		}
	]);
}

// ---------------------------------------------------------------- tasks

type ListStatus = 'holding' | 'on_list' | 'doing' | 'waiting' | 'done' | 'dropped';
const LEGACY_FOR: Record<ListStatus, string> = {
	holding: 'captured',
	on_list: 'ready',
	doing: 'wip',
	waiting: 'waiting',
	done: 'done',
	dropped: 'declined'
};
const DATE_FIELD: Record<string, string> = {
	processed: 'processedDate',
	declined: 'declinedDate',
	ready: 'readyDate',
	wip: 'wipDate',
	waiting: 'waitingDate',
	blocked: 'blockedDate',
	review: 'reviewDate',
	done: 'completedDate'
};

interface TaskSeed {
	title: string;
	/** null = legacy-only document: no listStatus / onListSince / workMode / workArea at all. */
	list: ListStatus | null;
	legacy?: string; // legacy status, required when list is null
	who: UserKey | null;
	days: number; // onListSince = this many days ago (createdAt for legacy docs)
	mode?: 'agent' | 'hands_on' | 'either';
	area?: 'none' | 'bims' | 'firmware' | 'analysis' | 'docs';
	project?: string;
	tags?: string[];
	description?: string;
	due?: number; // days from now (negative = overdue)
	deliverables?: [string, 'pending' | 'in_progress' | 'done', string?][];
	waitingOn?: string;
	waitingReason?: string;
	declineReason?: string;
	priority?: number;
	priorityReason?: string;
	pinned?: boolean;
	source?: string;
	sourceRef?: string;
	routine?: { kind: 'cleaning'; scheduleId: string; occurrenceDate: string };
}

const TASKS: TaskSeed[] = [
	// ---- jacob
	{ title: 'Daily list: phone layout for /list (thumb-reach status buttons)', list: 'doing', who: 'jacob', days: 1, mode: 'agent', area: 'bims', project: 'Engineering hub', tags: ['hub', 'bims'], priority: 92, priorityReason: 'Prototype demo is today.', pinned: true,
		deliverables: [['List page renders on a 390 px screen', 'done', 'Checked on iPhone 15.'], ['Status buttons work offline-tolerant', 'in_progress'], ['Spawn button behind second sign-in', 'pending']] },
	{ title: 'Runner: reconcile sessions after the Mini restarts', list: 'on_list', who: 'jacob', days: 3, mode: 'agent', area: 'bims', project: 'Engineering hub', tags: ['hub', 'runner'], priority: 74, priorityReason: 'Needed before anyone relies on Spawn overnight.' },
	{ title: 'SPU firmware: heater PID overshoots 2 °C on cold start', list: 'on_list', who: 'jacob', days: 6, mode: 'agent', area: 'firmware', project: 'SPU firmware 4.x', tags: ['firmware', 'heater'], due: 4,
		description: 'Wax gate 2 melts early on the first run of the day. Logs from three R&D units show the overshoot only when the block starts below 20 °C.' },
	{ title: 'Review Particle product split (R&D vs field) with Alejandro', list: 'waiting', who: 'jacob', days: 4, mode: 'hands_on', area: 'none', project: 'Particle', tags: ['particle'], waitingOn: 'alejandro', waitingReason: 'Needs the list of field unit serials.' },
	{ title: 'Move items out of holding (manager pass)', list: 'on_list', who: 'jacob', days: 0, mode: 'hands_on', area: 'none', project: 'Engineering hub', tags: ['hub', 'routine'], priority: 60 },
	{ title: 'Put the Mini on a UPS and label the outlet', list: 'done', who: 'jacob', days: 2, mode: 'hands_on', area: 'none', project: 'Engineering hub', tags: ['hub', 'infra'] },
	{ title: 'Stop the Cloudflare tunnel and camera vision service on the Mini', list: 'done', who: 'jacob', days: 0, mode: 'hands_on', area: 'none', project: 'Engineering hub', tags: ['hub', 'infra'] },

	// ---- alejandro
	{ title: 'Wax filling: requalify OT-2 deck after pipette swap', list: 'doing', who: 'alejandro', days: 2, mode: 'hands_on', area: 'none', project: 'Cartridge manufacturing', tags: ['manufacturing', 'wax'], due: 1, priority: 88, priorityReason: 'Blocks Thursday’s cartridge lot.',
		deliverables: [['Gravimetric check, 8 channels', 'done', 'All within ±2 %.'], ['Fill 24 test cartridges', 'in_progress'], ['Wax QC sign-off', 'pending']] },
	{ title: 'Reorder streptavidin bead stock (2 vials left)', list: 'on_list', who: 'alejandro', days: 5, mode: 'hands_on', area: 'none', project: 'Inventory', tags: ['inventory', 'reagents'], due: -1 },
	{ title: 'Write receiving checklist for cartridge housings (lot inspection)', list: 'on_list', who: 'alejandro', days: 8, mode: 'either', area: 'docs', project: 'Quality system', tags: ['docs', 'qms'] },
	{ title: 'Fridge 2 temperature excursion: file the deviation', list: 'waiting', who: 'alejandro', days: 3, mode: 'hands_on', area: 'docs', project: 'Quality system', tags: ['qms', 'equipment'], waitingOn: 'Vendor service report', waitingReason: 'Technician visit is scheduled; report follows.' },
	{ title: 'BIMS: inventory count sheet shows retired part numbers', list: 'on_list', who: 'alejandro', days: 1, mode: 'agent', area: 'bims', project: 'BIMS upkeep', tags: ['bims', 'inventory'] },
	{ title: 'Weekly cartridge yield summary for the team', list: 'done', who: 'alejandro', days: 1, mode: 'either', area: 'analysis', project: 'Cartridge manufacturing', tags: ['analysis', 'yield'] },
	{ title: 'Trial of second wax supplier', list: 'dropped', who: 'alejandro', days: 9, mode: 'hands_on', area: 'none', project: 'Cartridge manufacturing', tags: ['wax'], declineReason: 'Current supplier lot passed QC; not worth the requalification.' },

	// ---- nick
	{ title: 'Cartridge well 3: redesign vent to stop bead carry-over', list: 'doing', who: 'nick', days: 4, mode: 'hands_on', area: 'none', project: 'Cartridge rev F', tags: ['cartridge', 'cad'], due: 6,
		deliverables: [['CAD change in Fusion', 'done'], ['Print 10 on the Form 4', 'in_progress', 'Five printed, five curing.'], ['Run carry-over test', 'pending'], ['Update drawing rev', 'pending']] },
	{ title: 'Magnet arm: measure travel repeatability over 500 cycles', list: 'on_list', who: 'nick', days: 2, mode: 'hands_on', area: 'analysis', project: 'SPU mechanics', tags: ['spu', 'magnet'] },
	{ title: 'Firmware: add magnet home-switch debounce', list: 'on_list', who: 'nick', days: 7, mode: 'agent', area: 'firmware', project: 'SPU firmware 4.x', tags: ['firmware', 'magnet'], priority: 55, priorityReason: 'Seven days on the list.' },
	{ title: 'Update SPU assembly work instruction, section 4 photos', list: 'waiting', who: 'nick', days: 5, mode: 'either', area: 'docs', project: 'SPU assembly', tags: ['docs', 'work-instruction'], waitingOn: 'zane', waitingReason: 'Needs new photos of the optics bracket.' },
	{ title: 'Order M2 heat-set inserts (500)', list: 'done', who: 'nick', days: 0, mode: 'hands_on', area: 'none', project: 'SPU assembly', tags: ['inventory'] },
	{ title: 'Check torque on heater block screws, units 14–18', list: 'on_list', who: 'nick', days: 0, mode: 'hands_on', area: 'none', project: 'SPU assembly', tags: ['spu', 'voice'], source: 'voice:spike', sourceRef: 'devmemo_03' },

	// ---- andres
	{ title: 'Cortisol standard curve: rerun 30–250 ng/mL with new tracer lot', list: 'doing', who: 'andres', days: 1, mode: 'hands_on', area: 'analysis', project: 'Cortisol assay', tags: ['assay', 'cortisol'], due: 2, priority: 90, priorityReason: 'Release check for the tracer lot.',
		deliverables: [['Prepare standards', 'done'], ['Run 5 replicates per level', 'in_progress'], ['4PL fit and release check', 'pending']] },
	{ title: 'Analyse f7/f3 ratio drift across last 40 runs', list: 'on_list', who: 'andres', days: 3, mode: 'agent', area: 'analysis', project: 'Cortisol assay', tags: ['analysis', 'optics'] },
	{ title: 'Bead amount titration: 10, 15, 20 µg per cartridge', list: 'on_list', who: 'andres', days: 6, mode: 'hands_on', area: 'none', project: 'Cortisol assay', tags: ['assay', 'beads'] },
	{ title: 'Biotinylation of antibody lot AB-22: confirm degree of labelling', list: 'waiting', who: 'andres', days: 9, mode: 'hands_on', area: 'none', project: 'Reagents', tags: ['reagents', 'conjugation'], waitingOn: 'HABA kit delivery', waitingReason: 'Kit is on back order.' },
	{ title: 'Write up diluent stability spike (4 °C vs room temp)', list: 'on_list', who: 'andres', days: 2, mode: 'agent', area: 'docs', project: 'Reagents', tags: ['docs', 'spike'] },
	{ title: 'Calibrate plate reader for quantum-dot channel check', list: 'done', who: 'andres', days: 3, mode: 'hands_on', area: 'none', project: 'Reagents', tags: ['equipment'] },

	// ---- zane
	{ title: 'Assemble SPUs 19 and 20 (optics + heater stage)', list: 'doing', who: 'zane', days: 2, mode: 'hands_on', area: 'none', project: 'SPU assembly', tags: ['spu', 'assembly'],
		deliverables: [['Unit 19 mechanical build', 'done'], ['Unit 20 mechanical build', 'in_progress'], ['Optics alignment, both', 'pending']] },
	{ title: 'Photograph optics bracket for work instruction', list: 'on_list', who: 'zane', days: 5, mode: 'hands_on', area: 'docs', project: 'SPU assembly', tags: ['docs'] },
	{ title: 'Label and shelve incoming PCB lot', list: 'on_list', who: 'zane', days: 0, mode: 'hands_on', area: 'none', project: 'Inventory', tags: ['inventory', 'receiving'] },
	{ title: 'Wipe down assembly benches and restock gloves', list: 'done', who: 'zane', days: 1, mode: 'hands_on', area: 'none', project: 'Cleaning', tags: ['cleaning'],
		routine: { kind: 'cleaning', scheduleId: 'devsched_bench_daily', occurrenceDate: dateKey(new Date(NOW.getTime() - DAY)) } },

	// ---- intern1
	{ title: 'BIMS: fix typo and column order on parts list export', list: 'doing', who: 'intern1', days: 1, mode: 'agent', area: 'bims', project: 'BIMS upkeep', tags: ['bims', 'good-first-task'] },
	{ title: 'Inventory: count pipette tips and update BIMS', list: 'on_list', who: 'intern1', days: 4, mode: 'hands_on', area: 'none', project: 'Inventory', tags: ['inventory'] },
	{ title: 'Read SPU firmware README and list unclear sections', list: 'on_list', who: 'intern1', days: 2, mode: 'either', area: 'firmware', project: 'Onboarding', tags: ['onboarding', 'firmware'] },
	{ title: 'Transcribe lab notebook pages for run 0412', list: 'waiting', who: 'intern1', days: 3, mode: 'hands_on', area: 'docs', project: 'Cortisol assay', tags: ['docs'], waitingOn: 'andres', waitingReason: 'Notebook is in use until the curve rerun is finished.' },

	// ---- holding (6): nobody's yet
	{ title: 'Centrifuge makes a rattling noise above 8,000 rpm', list: 'holding', who: null, days: 2, mode: 'hands_on', area: 'none', project: 'Equipment', tags: ['equipment'] },
	{ title: 'BIMS: equipment page should show next PM date', list: 'holding', who: null, days: 5, mode: 'agent', area: 'bims', project: 'BIMS upkeep', tags: ['bims', 'pm'] },
	{ title: 'Decide spare-parts stocking level for field SPUs', list: 'holding', who: null, days: 7, mode: 'either', area: 'analysis', project: 'Particle', tags: ['spu', 'field'] },
	{ title: 'Firmware: log optical LED current at start of every read', list: 'holding', who: null, days: 1, mode: 'agent', area: 'firmware', project: 'SPU firmware 4.x', tags: ['firmware', 'optics', 'voice'], source: 'voice:meeting', sourceRef: 'devmemo_05' },
	{ title: 'Eyewash station inspection tag is out of date', list: 'holding', who: null, days: 0, mode: 'hands_on', area: 'none', project: 'Safety', tags: ['safety'] },
	{ title: 'Draft SOP for cartridge lot release', list: 'holding', who: null, days: 9, mode: 'either', area: 'docs', project: 'Quality system', tags: ['docs', 'qms'], due: 14 },

	// ---- legacy-only (6): NO listStatus — exercise deriveListStatus()
	{ title: '[legacy] Heater calibration fixture: replace thermocouple', list: null, legacy: 'ready', who: 'nick', days: 6, project: 'SPU mechanics', tags: ['legacy', 'equipment'] }, // → on_list
	{ title: '[legacy] Evaluate lower-cost cartridge foil seal', list: null, legacy: 'ready', who: null, days: 8, project: 'Cartridge rev F', tags: ['legacy', 'cartridge'] }, // → holding
	{ title: '[legacy] Optics: compare two emission filters', list: null, legacy: 'wip', who: 'andres', days: 4, project: 'Cortisol assay', tags: ['legacy', 'optics'] }, // → doing
	{ title: '[legacy] BIMS: audit log export is slow on big ranges', list: null, legacy: 'wip', who: null, days: 3, project: 'BIMS upkeep', tags: ['legacy', 'bims'] }, // → doing, no assignee (edge case)
	{ title: '[legacy] Idea: barcode the reagent tubes', list: null, legacy: 'captured', who: 'zane', days: 2, project: 'Inventory', tags: ['legacy', 'idea'] }, // → on_list
	{ title: '[legacy] Idea: humidity sensor inside the SPU enclosure', list: null, legacy: 'captured', who: null, days: 9, project: 'SPU mechanics', tags: ['legacy', 'idea'] } // → holding
];

function buildTasks(): Doc[] {
	const rankByUser = new Map<string, number>();
	return TASKS.map((t, i) => {
		const n = i + 1;
		const _id = `devtask_${pad3(n)}`;
		const landed = daysAgo(t.days);
		const created = new Date(landed.getTime() - (t.list ? 2 * 3_600_000 : 0));
		const legacy = t.list ? LEGACY_FOR[t.list] : t.legacy!;
		const closed = t.list === 'done' || t.list === 'dropped';
		// Closed items: closed today when they landed today, else the day after landing (capped at now).
		const changed = closed ? new Date(Math.min(NOW.getTime() - 5 * 60_000, landed.getTime() + (t.days === 0 ? 3_600_000 : DAY))) : landed;
		const creator = t.who ?? 'jacob';

		let personRank = 0;
		if (t.who && !closed) {
			personRank = (rankByUser.get(t.who) ?? 0) + 1;
			rankByUser.set(t.who, personRank);
		}

		const doc: Doc = {
			_id,
			trackingNumber: `TASK-${pad3(n)}`,
			title: t.title,
			description: t.description ?? null,
			status: legacy,
			rank: 0,
			itemType: t.routine ? 'chore' : 'deliverable',
			classOfService: t.routine ? 'chore' : t.due !== undefined ? 'fixed_date' : 'standard',
			origin: 'planned',
			project: t.project ?? null,
			deliverables: (t.deliverables ?? []).map(([title, status, note], j) => ({
				_id: `${_id}_d${j + 1}`,
				title,
				status,
				note: note ?? null,
				updatedAt: status === 'pending' ? null : changed,
				updatedBy: status === 'pending' ? null : creator
			})),
			personRank,
			tags: t.tags ?? [],
			source: t.source ?? 'seed-hub-dev',
			sourceRef: t.sourceRef ?? null,
			statusChangedAt: changed,
			comments: [],
			links: [],
			transitions: [
				{ _id: `${_id}_t1`, fromStatus: null, toStatus: legacy, changedBy: creator, via: t.list ? 'list' : 'ui', reason: 'dev seed', timestamp: changed }
			],
			activityLog: t.list
				? [{ _id: `${_id}_a1`, action: 'list.create', details: { seed: true }, createdAt: created, createdBy: creator }]
				: [],
			proposals: [],
			archived: false,
			createdBy: creator,
			createdAt: created,
			updatedAt: changed,
			__v: 0
		};
		if (t.who) doc.assignee = ref(t.who);
		if (t.due !== undefined) doc.dueDate = t.due >= 0 ? daysAhead(t.due) : daysAgo(-t.due, 17);
		if (DATE_FIELD[legacy]) doc[DATE_FIELD[legacy]] = changed;
		if (t.waitingOn) doc.waitingOn = t.waitingOn;
		if (t.waitingReason) doc.waitingReason = t.waitingReason;
		if (t.declineReason) doc.declineReason = t.declineReason;

		if (t.list) {
			// New list fields (00-contracts.md). Absent on legacy-only documents on purpose.
			doc.listStatus = t.list;
			doc.onListSince = landed;
			doc.workMode = t.mode ?? 'either';
			doc.workArea = t.area ?? 'none';
			doc.listPriority = t.priority ?? null;
			doc.priorityReason = t.priorityReason ?? null;
			doc.managerPinned = t.pinned ?? false;
			if (t.routine) doc.routine = t.routine; // never write routine: null (unique partial index on scheduleId)
			if (t.list !== 'holding') doc.committedAt = landed;
		}
		return doc;
	});
}

// ---------------------------------------------------------------- cleaning + routine

const AREAS: Doc[] = [
	{ _id: 'devarea_wax', name: 'Wax Room', description: 'OT-2 wax filling room', color: '#f59e0b', sortOrder: 1 },
	{ _id: 'devarea_assembly', name: 'Assembly Benches', description: 'SPU assembly benches 1–3', color: '#00d4ff', sortOrder: 2 },
	{ _id: 'devarea_wetlab', name: 'Wet Lab', description: 'Reagent prep, fridges and sinks', color: '#22c55e', sortOrder: 3 }
].map((a) => ({ ...a, isActive: true, createdBy: ref('alejandro'), createdAt: NOW, updatedAt: NOW, __v: 0 }));

const START = dateKey(new Date(NOW.getTime() - 30 * DAY));
const sched = (
	_id: string, areaId: string, title: string, instructions: string,
	frequency: { kind: 'daily' | 'weekly'; interval: number; daysOfWeek: number[] },
	assignedTo?: UserKey
): Doc => ({
	_id,
	areaId,
	areaName: AREAS.find((a) => a._id === areaId)!.name,
	title,
	instructions,
	frequency,
	startDate: START,
	...(assignedTo ? { assignedTo: ref(assignedTo) } : {}),
	isActive: true,
	createdBy: ref('alejandro'),
	createdAt: NOW,
	updatedAt: NOW,
	__v: 0
});
const DAILY = { kind: 'daily' as const, interval: 1, daysOfWeek: [] as number[] };
const weekly = (...daysOfWeek: number[]) => ({ kind: 'weekly' as const, interval: 1, daysOfWeek });

const SCHEDULES: Doc[] = [
	// four unassigned → the round-robin roster picks the owner
	sched('devsched_bench_daily', 'devarea_assembly', 'Wipe down assembly benches', 'Isopropyl wipe on all three benches; restock gloves and wipes.', DAILY),
	sched('devsched_wetlab_daily', 'devarea_wetlab', 'Wet lab: sinks, bench tops, biohazard bin check', 'Wipe bench tops with 10 % bleach then water. Swap the bin if over two-thirds full.', DAILY),
	sched('devsched_wax_weekly', 'devarea_wax', 'Wax room: mop floor and wipe OT-2 enclosure', 'Mop with lab floor cleaner. Wipe the enclosure outside only — do not touch the deck.', weekly(1, 4)),
	sched('devsched_assembly_weekly', 'devarea_assembly', 'Assembly: vacuum floor and empty solder fume filter tray', 'ESD-safe vacuum only.', weekly(5)),
	// two with a fixed owner
	sched('devsched_wax_daily', 'devarea_wax', 'Wax room: clear deck waste and wipe drip tray', 'End of day. Tips to sharps, wax scraps to general waste.', DAILY, 'alejandro'),
	sched('devsched_fridge_weekly', 'devarea_wetlab', 'Wet lab: fridge and freezer wipe-out, check for expired reagents', 'Log anything expired in BIMS before discarding.', weekly(3), 'andres')
];

// ---------------------------------------------------------------- maintenance + supply (hub PRD 12 §6.8)

const stamp = { createdAt: NOW, updatedAt: NOW, __v: 0 };
const PM_EQUIPMENT: Doc[] = [
	// 12 uses logged → the "every 10 uses" schedule below is due
	{ _id: 'deveq_centrifuge', name: 'Centrifuge 1', equipmentType: 'oven', status: 'active', location: 'Wet Lab', isActive: true,
		usageLog: Array.from({ length: 12 }, (_, i) => ({ _id: `deveq_centrifuge_use${i + 1}`, usageType: 'run', notes: 'Spin', operator: ref('andres'), createdAt: new Date(NOW.getTime() - (12 - i) * DAY) })), ...stamp },
	{ _id: 'deveq_fridge2', name: 'Fridge 2', equipmentType: 'fridge', status: 'active', location: 'Wet Lab', isActive: true, usageLog: [], ...stamp },
	{ _id: 'deveq_ot2', name: 'OT-2 Wax Robot', equipmentType: 'robot', status: 'active', location: 'Wax Room', isActive: true, usageLog: [], ...stamp }
];
// Next calibration due in 9 days → inside the 14-day lead of the schedule below
const PM_CALIBRATIONS: Doc[] = [
	{ _id: 'devcal_ot2_1', equipmentId: 'deveq_ot2', equipmentType: 'robot', calibrationDate: new Date(NOW.getTime() - 81 * DAY), nextCalibrationDue: new Date(NOW.getTime() + 9 * DAY),
		performedBy: ref('nick'), status: 'pass', notes: 'Pipette offset and deck calibration', ...stamp }
];
const pmBase = { isActive: true, createdBy: ref('alejandro'), ...stamp };
const PM_SCHEDULES: Doc[] = [
	{ _id: 'devpm_fridge_weekdays', title: 'Check temperature log and door seal', instructions: 'Confirm the Mocreo trace stayed in range; wipe the seal.',
		target: { type: 'equipment', id: 'deveq_fridge2', name: 'Fridge 2' },
		trigger: { kind: 'calendar', frequency: { kind: 'weekly', interval: 1, daysOfWeek: [1, 2, 3, 4, 5] }, startDate: START }, checklist: [], ...pmBase },
	{ _id: 'devpm_centrifuge_30d', title: 'Inspect rotor and lid latch', instructions: 'Look for cracks and corrosion. Log anything found as a quality event.',
		target: { type: 'equipment', id: 'deveq_centrifuge', name: 'Centrifuge 1' },
		trigger: { kind: 'calendar', frequency: { kind: 'daily', interval: 30, daysOfWeek: [] }, startDate: START }, checklist: [], ...pmBase },
	{ _id: 'devpm_centrifuge_usage', title: 'Grease rotor spindle', instructions: 'Every 10 runs. Thin film only.',
		target: { type: 'equipment', id: 'deveq_centrifuge', name: 'Centrifuge 1' },
		trigger: { kind: 'usage', counter: 'equipment.usageLog', every: 10, lastCount: 0 }, checklist: [], ...pmBase },
	{ _id: 'devpm_ot2_calibration', title: 'Calibrate pipette offsets', instructions: 'Run the deck and pipette offset calibration from the Opentrons app.',
		target: { type: 'equipment', id: 'deveq_ot2', name: 'OT-2 Wax Robot' },
		trigger: { kind: 'calibration_due', leadDays: 14, intervalDays: 90 }, assignedTo: ref('nick'),
		checklist: [
			{ _id: 'devpm_ot2_c1', text: 'Tip length calibration', requiresValue: false },
			{ _id: 'devpm_ot2_c2', text: 'Z offset recorded', requiresValue: true, unit: 'mm' }
		], ...pmBase }
];
// One below its reorder point (→ a supply item), one comfortably above
const SUPPLY_TARGETS: Doc[] = [
	{ _id: 'devsupply_gloves', name: 'Nitrile gloves, medium (boxes)', metric: { kind: 'manual', params: { value: 2 } }, target: 10, reorderPoint: 3, batchSize: 10 },
	{ _id: 'devsupply_tips', name: 'P200 filter tips (racks)', metric: { kind: 'manual', params: { value: 40 } }, target: 50, reorderPoint: 10, batchSize: 20 }
].map((t) => ({ ...t, spawnItemType: 'chore', autoCommit: false, spawnSizeClass: 'short', active: true, createdBy: 'seed-hub-dev', ...stamp }));
const KIND_ROSTERS: Doc[] = [
	{ _id: 'devroster_pm', kind: 'pm', memberIds: [uid('nick'), uid('andres'), uid('alejandro')], cursor: 0, isActive: true, away: [], createdAt: NOW, updatedAt: NOW },
	{ _id: 'devroster_supply', kind: 'supply', memberIds: [uid('alejandro'), uid('zane')], cursor: 0, isActive: true, away: [], createdAt: NOW, updatedAt: NOW }
];

// ---------------------------------------------------------------- voice memos

const MEMOS: { id: string; who: UserKey | null; initials: string | null; kind: 'eod' | 'spike' | 'meeting' | 'unsorted'; title: string; days: number; hour: number; durationSec: number | null; tasks?: string[]; transcript: string }[] = [
	{ id: 'devmemo_01', who: 'jacob', initials: 'JQ', kind: 'eod', title: 'JQ EOD', days: 0, hour: 17, durationSec: 96,
		transcript: 'End of day for Jacob. Most of today went into the daily list prototype. The phone layout for the list page is working on my phone and the status buttons are big enough to hit with a thumb. I stopped the Cloudflare tunnel and the camera vision service on the Mini since we are not using it for that anymore, so both of those are done. The Mini is on the UPS now and the outlet is labelled. Still open is the runner reconcile after a restart, I have not started it. The heater overshoot on cold start is still on my list, I looked at the logs from three units for about twenty minutes and it only happens when the block starts under twenty degrees, so I think it is the integral term winding up before the block catches up. Tomorrow I want to get the spawn button behind the second sign in and then go through the holding list with Alejandro, there are six things in there and a couple are a week old.' },
	{ id: 'devmemo_02', who: 'alejandro', initials: 'AV', kind: 'eod', title: 'EOD AV', days: 0, hour: 18, durationSec: 74,
		transcript: 'Alejandro, end of day. The deck requalification after the pipette swap is about half done. The gravimetric check passed on all eight channels, everything was within two percent. I filled twelve of the twenty four test cartridges and will finish the rest first thing tomorrow, then they need wax QC. I did not get to the bead reorder, and that one is now overdue, we are down to two vials so I will do it before anything else in the morning. The fridge two deviation is still waiting on the vendor service report. The weekly yield summary went out yesterday. One new thing, the centrifuge is rattling above eight thousand rpm, I put that in holding because I do not know who should look at it.' },
	{ id: 'devmemo_03', who: 'nick', initials: 'NC', kind: 'spike', title: 'NC spike heater block screws', days: 0, hour: 11, durationSec: 31, tasks: ['devtask_020'],
		transcript: 'Spike from Nick. While I had unit sixteen open I noticed two of the heater block screws were barely finger tight. We should check the torque on the heater block screws on units fourteen through eighteen, they were all built in the same week. I will take it, it is maybe half an hour with the torque driver.' },
	{ id: 'devmemo_04', who: 'nick', initials: 'NC', kind: 'eod', title: 'NC end of day', days: 1, hour: 17, durationSec: 58,
		transcript: 'Nick, end of day. The well three vent change is in CAD and I started the print, five are off the printer and five are still curing so the carry over test will be tomorrow afternoon at the earliest. I ordered the heat set inserts. The magnet travel repeatability test is not started, I need the dial indicator back from the wet lab. The work instruction photos are waiting on Zane. Nothing blocked apart from that.' },
	{ id: 'devmemo_05', who: 'jacob', initials: 'JQ', kind: 'meeting', title: 'Meeting JQ optics sync', days: 1, hour: 14, durationSec: 412, tasks: ['devtask_038'],
		transcript: 'This is Jacob recording the optics sync with Andres and Nick. We went over the ratio drift Andres has been seeing across the last forty runs. Andres thinks about half of it is the tracer lot and the rest is the instrument. Nick pointed out that we do not record the LED current at the start of a read, so we cannot tell a dimming LED from a real change in signal. We agreed the firmware should log the optical LED current at the start of every read, that is a small change but nobody has room for it this week so it goes to holding. Andres will finish the standard curve rerun with the new tracer lot before he touches the drift analysis, because the curve decides whether the lot gets released. Nick asked whether the two emission filters we compared in the spring are still in the drawer, Andres said yes and that comparison was never written up. We did not assign that. On the cartridge side, the well three vent redesign is the only open mechanical change and it should not affect optics. Next sync is the same time next week. Actions, log LED current in firmware, unowned. Standard curve rerun, Andres, by Thursday. Drift analysis, Andres, after the curve.' },
	{ id: 'devmemo_06', who: 'alejandro', initials: 'AV', kind: 'spike', title: 'AV spike - eyewash tag', days: 0, hour: 9, durationSec: 22, tasks: ['devtask_039'],
		transcript: 'Spike from Alejandro, this one is general, put it in holding. The inspection tag on the eyewash station by the wet lab door is out of date, the last signature is from three months ago. Somebody needs to run it for the full flush time, check the flow, and sign and date the tag.' },
	{ id: 'devmemo_07', who: 'jacob', initials: 'JQ', kind: 'eod', title: 'EOD JQ', days: 3, hour: 17, durationSec: null,
		transcript: 'Jacob, end of day. Short one. Wrote the contracts document for the hub and split the work into packages. Talked to Alejandro about the Particle product split, he owes me the list of field unit serials so that one is waiting on him. Did not touch firmware today. Tomorrow is all hub work, list first, then sessions.' },
	{ id: 'devmemo_08', who: null, initials: null, kind: 'unsorted', title: 'Note about the freezer', days: 4, hour: 13, durationSec: 27,
		transcript: 'Quick note, the minus twenty freezer door is not sealing at the bottom corner, there is frost building up along the gasket. It still holds temperature according to the display but somebody should look at the gasket before it gets worse. I do not know whose this is.' }
];

function buildMemos(): Doc[] {
	return MEMOS.map((m) => {
		const recordedAt = daysAgo(m.days, m.hour);
		const receivedAt = new Date(Math.min(NOW.getTime(), recordedAt.getTime() + 90_000));
		// A note with no initials falls back to the key's owner (the shared account → jacob).
		const speaker = ref(m.who ?? 'jacob');
		return {
			_id: m.id,
			source: 'voicenotes',
			sourceNoteId: `dev-seed-${m.id}`,
			speaker,
			initials: m.initials,
			speakerSource: m.initials ? 'initials' : 'key',
			deliveredBy: 'jacob',
			tags: [],
			kind: m.kind,
			experimentRef: null,
			matchedBy: 'title',
			title: m.title,
			transcript: m.transcript,
			wordCount: wordCount(m.transcript),
			durationSec: m.durationSec,
			createdTaskIds: m.tasks ?? [],
			tasksCreated: (m.tasks ?? []).length,
			revisions: [],
			audioUrl: null,
			recordedAt,
			receivedAt,
			lastEventAt: receivedAt,
			lastEvent: 'recording.created',
			sourceDeletedAt: null,
			processed: false,
			processedAt: null,
			processedBy: null,
			digestIds: [],
			linkedKanbanIds: m.tasks ?? [],
			notes: [],
			raw: null,
			createdAt: receivedAt,
			updatedAt: receivedAt,
			__v: 0
		};
	});
}

// ---------------------------------------------------------------- a few domain records

/** PRD 11 R10: just enough for the SPU, parts, equipment and assay pages to render. All invented. */
const seedBy = { _id: 'devuser_jacob', username: 'jacob' };
const spu = (n: number, status: string, assemblyStatus: string, qcStatus: string): Doc => ({
	_id: `devspu_${n}`,
	udi: `BT-M01-9999-900${n}`,
	barcode: `BT-M01-9999-900${n}`,
	status,
	assemblyStatus,
	qcStatus,
	statusTransitions: [{ _id: `devspu_${n}_t1`, from: null, to: status, changedBy: seedBy, changedAt: daysAgo(20 - n), reason: 'dev_seed' }],
	createdBy: 'seed-hub-dev',
	createdAt: daysAgo(20 - n),
	updatedAt: daysAgo(n)
});
const part = (n: number, name: string, category: string, unitOfMeasure: string, inventoryCount: number): Doc => ({
	_id: `devpart_${n}`,
	partNumber: `DEV-PN-00${n}`,
	name,
	description: 'Mock part for the development database',
	category,
	unitOfMeasure,
	inventoryCount,
	sortOrder: n,
	isActive: true,
	bomType: 'spu',
	createdBy: 'seed-hub-dev',
	createdAt: NOW,
	updatedAt: NOW
});
const DOMAIN: Record<string, Doc[]> = {
	spus: [
		spu(1, 'draft', 'created', 'pending'),
		spu(2, 'validating', 'completed', 'pending'),
		spu(3, 'released', 'completed', 'passed')
	],
	part_definitions: [
		part(1, 'Heater block', 'Mechanical', 'each', 24),
		part(2, 'Magnet carriage', 'Mechanical', 'each', 12),
		part(3, 'Main control board', 'Electronics', 'each', 9),
		part(4, 'M3 x 8 screw', 'Hardware', 'each', 480),
		part(5, 'Optics window', 'Optics', 'each', 30)
	],
	equipment: [
		{ _id: 'devequip_fridge', name: 'Dev Fridge 1', equipmentType: 'fridge', location: 'Wet lab', status: 'active', temperatureMinC: 2, temperatureMaxC: 8, alertsEnabled: false, isActive: true, createdAt: NOW, updatedAt: NOW },
		{ _id: 'devequip_oven', name: 'Dev Oven 1', equipmentType: 'oven', location: 'Wax room', status: 'available', temperatureMinC: 55, temperatureMaxC: 65, alertsEnabled: false, isActive: true, createdAt: NOW, updatedAt: NOW }
	],
	assay_definitions: [
		{ _id: 'devassay_cortisol', assayId: 'DEV-CORT-1', name: 'Dev Cortisol (mock)', isActive: true, createdAt: NOW, updatedAt: NOW }
	]
};

// ---------------------------------------------------------------- indexes

/**
 * The app runs with autoIndex off, so a fresh local database has no indexes. Create the
 * few uniqueness/TTL ones this data relies on, with the same keys and options as the
 * schemas (so `scripts/ensure-indexes.ts --apply` sees them as present). Everything else,
 * including the indexes the list/routine packages add, comes from that script.
 */
async function ensureCoreIndexes(db: Db) {
	await db.collection('users').createIndex({ username: 1 }, { unique: true });
	await db.collection('roles').createIndex({ name: 1 }, { unique: true });
	await db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
	await db.collection('kanban_tasks').createIndex({ trackingNumber: 1 }, { unique: true, sparse: true });
	await db.collection('voice_memos').createIndex({ sourceNoteId: 1 }, { unique: true });
}

// ---------------------------------------------------------------- main

const COUNTED = [
	'roles', 'users', 'sessions', 'kanban_people_board', 'kanban_tasks', 'kanban_counters',
	'cleaning_areas', 'cleaning_schedules', 'cleaning_records', 'routine_rosters',
	'hub_settings', 'agent_sessions', 'voice_memos',
	'spus', 'part_definitions', 'equipment', 'assay_definitions'
];

async function main() {
	const uri = process.env.MONGODB_URI;
	const { hosts, db: dbName } = assertLocal(uri);
	const reset = process.argv.includes('--reset');

	await mongoose.connect(uri!, { serverSelectionTimeoutMS: 5000 });
	const db = mongoose.connection.db!;
	// Belt and braces: the connected database must be the one the guard approved.
	if (db.databaseName !== DEV_DB) {
		console.error(`REFUSED: connected to "${db.databaseName}", expected "${DEV_DB}".`);
		await mongoose.disconnect();
		process.exit(1);
	}
	// PRD 11 R8, second guard: a dev database never holds this many people.
	const userCount = await db.collection('users').countDocuments();
	if (userCount > 50) {
		console.error(`REFUSED: "${db.databaseName}" holds ${userCount} users — this does not look like a dev database.`);
		await mongoose.disconnect();
		process.exit(1);
	}
	console.log(`Connected to ${hosts.join(',')} / ${dbName}`);

	if (reset) {
		await db.dropDatabase();
		console.log(`--reset: dropped database ${DEV_DB}`);
	}

	await seedRolesAndUsers(db);

	const tasks = buildTasks();
	const tasksInserted = await insertMissing(db, 'kanban_tasks', tasks);
	// New captures must not collide with TASK-001…TASK-0NN. $max never lowers a counter that moved on.
	await db.collection<Doc>('kanban_counters').updateOne({ _id: 'task' }, { $max: { seq: tasks.length } }, { upsert: true });

	await insertMissing(db, 'cleaning_areas', AREAS);
	await insertMissing(db, 'cleaning_schedules', SCHEDULES);
	await insertMissing(db, 'routine_rosters', [
		{ _id: 'devroster_cleaning', kind: 'cleaning', memberIds: USERS.map((u) => uid(u.key)), cursor: 0, isActive: true, createdAt: NOW, updatedAt: NOW }
	]);
	// Maintenance and supply (PRD 12 §6.8): equipment, a calibration, PM schedules, supply targets, a roster per kind.
	for (const [name, docs] of [['equipment', PM_EQUIPMENT], ['calibration_records', PM_CALIBRATIONS], ['pm_schedules', PM_SCHEDULES], ['kanban_standing_targets', SUPPLY_TARGETS], ['routine_rosters', KIND_ROSTERS]] as const) await insertMissing(db, name, docs);
	await insertMissing(db, 'hub_settings', [{ _id: 'hub', spawnEnabled: true, updatedBy: 'seed-hub-dev', updatedAt: NOW }]);
	const memosInserted = await insertMissing(db, 'voice_memos', buildMemos());
	// agent_sessions starts empty on purpose: sessions are created by Spawn.
	for (const [name, docs] of Object.entries(DOMAIN)) await insertMissing(db, name, docs);

	await ensureCoreIndexes(db);

	console.log(`\nInserted this run: ${tasksInserted} tasks, ${memosInserted} voice memos (0 = already present).`);
	console.log('\nDocument counts:');
	for (const name of COUNTED) {
		console.log(`  ${name.padEnd(22)} ${await db.collection(name).countDocuments()}`);
	}
	const byStatus = await db
		.collection('kanban_tasks')
		.aggregate([{ $group: { _id: { $ifNull: ['$listStatus', '(legacy only)'] }, n: { $sum: 1 } } }, { $sort: { _id: 1 } }])
		.toArray();
	console.log('  tasks by listStatus:   ' + byStatus.map((r) => `${r._id}=${r.n}`).join(', '));

	console.log('\nDev logins (local database only):');
	for (const u of USERS) console.log(`  ${u.key.padEnd(10)} ${ROLES.find((r) => r._id === u.role)!.name}`);
	console.log(`  password for all: ${DEV_PASSWORD}`);

	await mongoose.disconnect();
}

main().catch(async (err) => {
	console.error('Seed failed:', err instanceof Error ? err.message : err);
	await mongoose.disconnect().catch(() => {});
	process.exit(2); // 1 = a guard refused, 2 = an error (PRD 11 §7)
});
