/**
 * Movement Log types (2026-11-06) — the broad groups each row's kind falls
 * in, so the log can be narrowed to "every Opentron liquid step" as well as
 * to one exact type ("Aspirate"). Pure: no DB.
 *
 * A group id carries its device ("ot2:liquid"), so picking a group also
 * picks the machine. An OT-2 kind no group names falls in "ot2:other".
 */
import type { MoveDevice } from './ot2-move-log';

export type { MoveDevice };

export interface MoveGroup {
	id: string;
	device: MoveDevice;
	title: string;
	/** The kinds in the group; empty for the catch-all "Other". */
	kinds: string[];
}

export const MOVE_GROUPS: MoveGroup[] = [
	{ id: 'arm:servo', device: 'arm', title: 'Servo Move', kinds: ['move', 'jog'] },
	{ id: 'arm:whole', device: 'arm', title: 'Whole Arm Move', kinds: ['jog_cartesian', 'hold'] },
	{ id: 'arm:torque', device: 'arm', title: 'Torque', kinds: ['torque_on', 'torque_off'] },
	{ id: 'arm:playback', device: 'arm', title: 'Playback', kinds: ['play', 'record', 'leader', 'task'] },
	{ id: 'arm:loop', device: 'arm', title: 'Loop Step', kinds: ['loop_step'] },
	{ id: 'arm:stop', device: 'arm', title: 'Stop', kinds: ['stop'] },
	{ id: 'arm:reading', device: 'arm', title: 'Servo Reading', kinds: ['reading_before', 'reading_after'] },
	// 2026-11-10: where each play left the arm, and each pose save against where the arm was ($lib/robot-arm/arrival).
	{ id: 'arm:arrival', device: 'arm', title: 'Arrival', kinds: ['arrival'] },
	{ id: 'arm:pose', device: 'arm', title: 'Pose Saved', kinds: ['pose_save'] },
	{ id: 'arm:fire', device: 'arm', title: 'Conveyor Belt And Trapdoor Solenoids', kinds: ['fire', 'fire_sequence', 'conveyor', 'conveyor_stop', 'fires_play', 'fires_stop'] },
	{ id: 'arm:scan', device: 'arm', title: 'Chute Barcode Scan', kinds: ['chute_scan'] },
	{
		id: 'ot2:movement',
		device: 'ot2',
		title: 'Movement',
		kinds: ['moveToWell', 'moveToCoordinates', 'moveRelative', 'moveToAddressableArea', 'moveToAddressableAreaForDropTip', 'home', 'retractAxis', 'moveLabware']
	},
	{
		id: 'ot2:liquid',
		device: 'ot2',
		title: 'Liquid',
		kinds: ['aspirate', 'dispense', 'aspirateInPlace', 'dispenseInPlace', 'blowout', 'blowOut', 'blowOutInPlace', 'touchTip', 'mix', 'airGapInPlace', 'prepareToAspirate']
	},
	{ id: 'ot2:tips', device: 'ot2', title: 'Tips', kinds: ['pickUpTip', 'dropTip', 'dropTipInPlace'] },
	{ id: 'ot2:wait', device: 'ot2', title: 'Wait', kinds: ['waitForDuration', 'waitForResume', 'delay'] },
	{
		id: 'ot2:setup',
		device: 'ot2',
		title: 'Setup',
		kinds: ['loadLabware', 'reloadLabware', 'loadPipette', 'loadModule', 'loadLiquid', 'configureForVolume', 'configureNozzleLayout']
	},
	{ id: 'ot2:lights', device: 'ot2', title: 'Lights', kinds: ['setRailLights', 'lights_on', 'lights_off', 'lights'] },
	{ id: 'ot2:comment', device: 'ot2', title: 'Comment', kinds: ['comment'] },
	// 2026-11-10: the run's play / pause / stop (robot side and BIMS's sends) and run-level errors ($lib/robot-arm/run-history).
	{ id: 'ot2:run', device: 'ot2', title: 'Run Control', kinds: ['run_action', 'run_action_sent', 'run_error'] },
	{ id: 'ot2:other', device: 'ot2', title: 'Other', kinds: [] },
	// The link (2026-11-06): every BIMS -> OT-2 hop, through the arm Pi's cable or the queue.
	// ot2_robot_logs (2026-12-10): the robot server's own logs after a hop's 5xx, linked to the hop by moveId.
	{ id: 'link:hop', device: 'link', title: 'OT-2 Hop', kinds: ['ot2_call', 'ot2_robot_logs'] },
	// 2026-11-10: each loop step the arm Pi asked BIMS for, as BIMS and the Pi each saw it. Old rows only: the Protocol loop is retired (2026-12-10).
	{ id: 'link:drive', device: 'link', title: 'Arm Pi Drive Step', kinds: ['drive_received', 'drive_answered', 'pi_drive_step', 'pi_drive_note'] },
	// 2026-11-10: the instruction / announcement handshake as the Pi saw it (read from the Pi when a loop ends).
	{ id: 'link:handshake', device: 'link', title: 'Loop Handshake', kinds: ['pi_loop_event'] },
	// 2026-11-24: every change of the arm Pi's output pins, as the Pi recorded it ($lib/robot-arm/gpio-events).
	{ id: 'gpio:pin', device: 'gpio', title: 'Pin Change', kinds: ['gpio_on', 'gpio_off'] },
	{ id: 'gpio:boot', device: 'gpio', title: 'Service Start', kinds: ['gpio_boot'] },
	{ id: 'gpio:warning', device: 'gpio', title: 'High With No Cause', kinds: ['gpio_unexplained', 'gpio_stuck'] },
	// 2026-12-03: arm camera video and the Pi's heat ($lib/robot-arm/video-events).
	{ id: 'video:stream', device: 'video', title: 'Stream', kinds: ['video_stream_start', 'video_stream_end'] },
	{ id: 'video:viewer', device: 'video', title: 'Viewer', kinds: ['video_view_start', 'video_view_end'] },
	{ id: 'video:heat', device: 'video', title: 'Heat', kinds: ['video_sample', 'video_cooldown', 'video_baseline', 'video_service_start'] },
	{ id: 'video:problem', device: 'video', title: 'Refused Or No Video', kinds: ['video_refused', 'video_auth_refused', 'video_view_fallback'] }
];

const BY_ID = new Map(MOVE_GROUPS.map((g) => [g.id, g]));

export const moveGroup = (id: string | null | undefined): MoveGroup | null => (id ? (BY_ID.get(id) ?? null) : null);

/** The group a row's kind falls in. Arm kinds are all named; an unnamed OT-2 kind is Other. */
export function groupOfKind(device: string | null | undefined, kind: string): MoveGroup | null {
	const d: MoveDevice = device === 'ot2' || device === 'link' || device === 'gpio' || device === 'video' ? device : 'arm';
	return MOVE_GROUPS.find((g) => g.device === d && g.kinds.includes(kind)) ?? (d === 'ot2' ? BY_ID.get('ot2:other')! : null);
}

/** Mongo condition on `kind` for a group: its kinds, or for Other every OT-2 kind no group names. */
export function groupKindQuery(g: MoveGroup): { $in: string[] } | { $nin: string[] } {
	if (g.kinds.length) return { $in: g.kinds };
	return { $nin: MOVE_GROUPS.filter((x) => x.device === g.device).flatMap((x) => x.kinds) };
}

/*
 * Multi-select filters (2026-12-10). Device, Type and Servo are each a set of
 * chips: null = every chip on (the default), [] = none on (no rows).
 *
 *   ?devices=arm,ot2&groups=ot2:liquid,arm:servo&servos=1,2
 *
 * A missing param means all; an empty one (devices=) means none. Old links
 * with one device= / group= / servo= still read the same as before.
 */
export const MOVE_DEVICES: MoveDevice[] = ['arm', 'ot2', 'link', 'gpio', 'video'];
export const MOVE_SERVOS = [1, 2, 3, 4, 5, 6];
const NON_ARM = MOVE_DEVICES.filter((d) => d !== 'arm');
const GROUP_IDS = MOVE_GROUPS.map((g) => g.id);

export interface MoveSelection {
	devices: MoveDevice[] | null;
	groups: string[] | null;
	servos: number[] | null;
}

export const ALL_SELECTED: MoveSelection = { devices: null, groups: null, servos: null };

const isDevice = (d: string): d is MoveDevice => (MOVE_DEVICES as string[]).includes(d);
const isServo = (n: number) => Number.isInteger(n) && n >= 1 && n <= 6;

/** In `all`'s order, null when every item is in. */
function normalize<T>(picked: T[], all: T[]): T[] | null {
	const set = new Set(picked);
	const out = all.filter((x) => set.has(x));
	return out.length === all.length ? null : out;
}

/** A comma list param: absent = undefined; empty = []; all junk = null (treated as all). */
function listParam<T>(p: URLSearchParams, key: string, read: (s: string) => T | null, all: T[]): T[] | null | undefined {
	if (!p.has(key)) return undefined;
	const raw = (p.get(key) ?? '').slice(0, 2000).trim();
	if (!raw) return [];
	const picked = raw
		.split(',')
		.map((s) => read(s.trim()))
		.filter((x): x is T => x !== null);
	return picked.length ? normalize(picked, all) : null;
}

/** The selection a URL asks for; never throws. */
export function parseMoveSelection(p: URLSearchParams): MoveSelection {
	const devices = listParam(p, 'devices', (s) => (isDevice(s) ? s : null), MOVE_DEVICES);
	const groups = listParam(p, 'groups', (s) => (BY_ID.has(s) ? s : null), GROUP_IDS);
	const servos = listParam(p, 'servos', (s) => (isServo(Number(s)) ? Number(s) : null), MOVE_SERVOS);
	const legacy = legacyMoveSelection({ device: p.get('device'), group: p.get('group'), servo: p.get('servo') });
	return {
		devices: devices !== undefined ? devices : legacy.devices,
		groups: groups !== undefined ? groups : legacy.groups,
		servos: servos !== undefined ? servos : legacy.servos
	};
}

/** One device / group / servo, as the log took them before 2026-12-10: a servo means the arm, a group its device. */
export function legacyMoveSelection(o: { device?: string | null; group?: string | null; servo?: number | string | null }): MoveSelection {
	const s = Number(o.servo);
	const servo = o.servo != null && o.servo !== '' && isServo(s) ? s : null;
	const g = moveGroup(o.group);
	const device = servo ? 'arm' : (g?.device ?? (o.device && isDevice(o.device) ? o.device : null));
	return { devices: device ? [device] : null, groups: g ? [g.id] : null, servos: servo ? [servo] : null };
}

/** Flip one chip. From all-on, the rest stay on; back to every chip = null. */
export function toggleChip<T>(picked: T[] | null, all: T[], item: T): T[] | null {
	const base = picked ?? all;
	return normalize(base.includes(item) ? base.filter((x) => x !== item) : [...base, item], all);
}

/** The selection's query string parts, commas left readable ("devices=arm,ot2"). */
export function moveSelectionQuery(sel: MoveSelection): string[] {
	const out: string[] = [];
	if (sel.devices) out.push(`devices=${sel.devices.join(',')}`);
	if (sel.groups) out.push(`groups=${sel.groups.join(',')}`);
	if (sel.servos) out.push(`servos=${sel.servos.join(',')}`);
	return out;
}

/** Is a device's chip on, and is a group's (its device on too)? */
export const deviceOn = (sel: MoveSelection, d: MoveDevice) => !sel.devices || sel.devices.includes(d);
export const groupOn = (sel: MoveSelection, id: string) => !sel.groups || sel.groups.includes(id);

/** Matches no row (every chip of a row turned off). */
export const NO_ROWS = { _id: { $in: [] as string[] } };

/**
 * The Mongo query for a selection. One clause per device on: the arm's is
 * "no device or not another's" (rows from before 2026-11-06 carry none);
 * a device whose Type chips are all on adds no kind condition, otherwise
 * its groups' kinds ($in), or with a catch-all group on ("ot2:other") every
 * kind but the off groups' ($nin). Servos narrow only the arm's clause; a
 * whole-arm row (no servo, no goals, not a Conveyor or Trapdoor fire)
 * matches any servo. An exact kind wins over the groups.
 */
export function buildMoveQuery(
	sel: MoveSelection,
	o: { sinceMinutes?: number | null; kind?: string | null; now?: number; fireKinds?: Iterable<string> } = {}
): Record<string, unknown> {
	const q: Record<string, unknown> = {};
	if (o.kind) q.kind = o.kind;
	if (o.sinceMinutes && o.sinceMinutes > 0) q.at = { $gte: new Date((o.now ?? Date.now()) - o.sinceMinutes * 60_000) };
	const clauses: Record<string, unknown>[] = [];
	const free: MoveDevice[] = [];
	for (const d of sel.devices ?? MOVE_DEVICES) {
		const c: Record<string, unknown> = {};
		if (!o.kind) {
			const mine = MOVE_GROUPS.filter((g) => g.device === d);
			const on = mine.filter((g) => groupOn(sel, g.id));
			if (!on.length) continue;
			if (on.length < mine.length) {
				c.kind = on.some((g) => !g.kinds.length)
					? { $nin: mine.filter((g) => !on.includes(g)).flatMap((g) => g.kinds) }
					: { $in: on.flatMap((g) => g.kinds) };
			}
		}
		if (d === 'arm' && sel.servos) {
			if (!sel.servos.length) continue;
			c.$or = [
				{ servo: sel.servos.length === 1 ? sel.servos[0] : { $in: sel.servos } },
				...sel.servos.map((s) => ({ [`goals.${s}`]: { $exists: true } })),
				{ servo: null, goals: null, kind: { $nin: [...(o.fireKinds ?? [])] } }
			];
		}
		if (!Object.keys(c).length) free.push(d);
		else clauses.push({ device: d === 'arm' ? { $nin: NON_ARM } : d, ...c });
	}
	if (!free.length && !clauses.length) return { ...q, ...NO_ROWS };
	if (free.length === MOVE_DEVICES.length) return q;
	// Devices with nothing else to match share one clause.
	const freeArm = free.includes('arm');
	const freeOthers = free.filter((d) => d !== 'arm');
	if (freeArm) clauses.unshift({ device: { $nin: NON_ARM.filter((d) => !freeOthers.includes(d)) } });
	else if (freeOthers.length) clauses.unshift({ device: freeOthers.length === 1 ? freeOthers[0] : { $in: freeOthers } });
	if (clauses.length === 1) return { ...q, ...clauses[0] };
	return { ...q, $or: clauses };
}
