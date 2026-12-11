/**
 * Robot arm change log — the writes and reads (2026-11-06).
 *
 * One entry point, like the OT-2's applyMaintenanceRecord: every BIMS route
 * that changes an arm setting calls logArmChange() beside its AuditLog row,
 * so the Maintenance page's Change Log fills itself. Labels are checked here
 * (page, hardware, key) so a typo cannot get into the log. Never throws: a
 * change that happened must not fail because its log row did not.
 *
 * From the audit trail (2026-11-06): settings that were only audited (Run
 * Setup, Stage Calibration, protocol deploys, the tunnel address) go through
 * logChangesFromAudit() beside their AuditLog row; the labels come from
 * $lib/robot-arm/change-from-audit, and row ids from the audit id, so the
 * backfill of past rows never writes one twice.
 */
import { connectDB } from './db/connection';
import { generateId } from './db/utils';
import { floorEnabled } from './floor/config';
import { OpentronProtocol, OpentronsRobot, RobotArmChange } from './db/models';
import { setStamp, type RobotArmSetLike } from './robot-arm-set';
import { andFilter, setIdStamp, setRowFilter } from './robot-arm-set-logs';
import { AUDIT_CHANGE_ACTIONS, changesFromAudit, type AuditNames, type AuditRowLike } from '$lib/robot-arm/change-from-audit';
import {
	changeLine,
	isArmHardware,
	isArmKey,
	isArmPage,
	isArmSource,
	type ArmChangeLabel,
	type ArmHardware,
	type ArmPage,
	type ArmSource
} from '$lib/robot-arm/change-labels';

export type ArmUser = { _id: string; username: string } | null;

export interface ArmChangeInput extends ArmChangeLabel {
	source: ArmSource;
	note?: string | null;
	details?: unknown;
	/** When it happened; defaults to now (the seed sets past dates). */
	at?: Date;
}

export interface ArmChangeRow {
	_id: string;
	at: string;
	page: ArmPage;
	hardware: ArmHardware;
	key: string;
	target: string | null;
	oldValue: unknown;
	newValue: unknown;
	unit: string | null;
	source: ArmSource;
	line: string;
	note: string | null;
	changedBy: { _id?: string; username?: string } | null;
	/** pi.service.unclean_stop rows (2026-11-10): the previous run's last journal lines, as the Pi sent them. */
	journal?: string[] | null;
	journalNote?: string | null;
	crash?: string | null;
}

/** Keys whose details the Change Log shows (the rest keep their details out of the list read). */
const KEYS_WITH_JOURNAL = new Set(['pi.service.unclean_stop']);

export function validateArmChange(e: ArmChangeInput): string | null {
	if (!isArmPage(e.page)) return `unknown page "${e.page}"`;
	if (!isArmHardware(e.hardware)) return `unknown hardware "${e.hardware}"`;
	if (!isArmKey(e.key)) return `bad key "${e.key}"`;
	if (!isArmSource(e.source)) return `unknown source "${e.source}"`;
	return null;
}

/**
 * Write one change row. Returns its id, or null when the write failed (logged, never thrown).
 * `opts.set`: the Robot Arm Set the change is for; `opts.setId`: its id (a Pi's call gives its own Set);
 * both left out = the default Set.
 */
export async function logArmChange(user: ArmUser, e: ArmChangeInput, opts: { id?: string; set?: RobotArmSetLike | null; setId?: string | null } = {}): Promise<string | null> {
	const bad = validateArmChange(e);
	if (bad) {
		console.warn(`[arm-change-log] not logged: ${bad}`);
		return null;
	}
	try {
		await connectDB();
		const stamp = opts.set ? setIdStamp(opts.set) : opts.setId ? { setId: opts.setId } : await setStamp();
		// On the floor with a logged-in user behind it: the Floor Write API (logs.appendChange, queued offline).
		if (floorEnabled()) {
			const _id = opts.id ?? generateId();
			const row = { _id, ...stamp, at: e.at ?? new Date(), page: e.page, hardware: e.hardware, key: e.key, target: e.target ?? null, oldValue: e.oldValue ?? null, newValue: e.newValue ?? null, unit: e.unit ?? null, source: e.source, line: changeLine(e), note: e.note ?? null, details: e.details ?? null, changedBy: user ? { _id: user._id, username: user.username } : null };
			const f = await import('./floor/log-writer');
			const r = await f.floorLog('logs.appendChange', { data: f.wire(row) });
			if (r) return r.ok ? _id : null;
		}
		const doc = await RobotArmChange.create({
			...(opts.id ? { _id: opts.id } : {}),
			...stamp,
			at: e.at ?? new Date(),
			page: e.page,
			hardware: e.hardware,
			key: e.key,
			target: e.target ?? null,
			oldValue: e.oldValue ?? null,
			newValue: e.newValue ?? null,
			unit: e.unit ?? null,
			source: e.source,
			line: changeLine(e),
			note: e.note ?? null,
			details: e.details ?? null,
			changedBy: user ? { _id: user._id, username: user.username } : null
		});
		return String(doc._id);
	} catch (err) {
		console.warn('[arm-change-log] write failed:', err instanceof Error ? err.message : err);
		return null;
	}
}

/** Newest first; one Robot Arm Set's rows when `set` is given (robot-arm-set-logs). */
export async function listArmChanges(o: { limit?: number; set?: RobotArmSetLike | null } = {}): Promise<ArmChangeRow[]> {
	await connectDB();
	const rows = await RobotArmChange.find(setRowFilter(o.set))
		.sort({ at: -1 })
		.limit(Math.min(Math.max(o.limit ?? 200, 1), 1000))
		.select('at page hardware key target oldValue newValue unit source line note changedBy details')
		.lean();
	return JSON.parse(JSON.stringify(rows)).map(({ details, ...r }: any) => {
		if (!KEYS_WITH_JOURNAL.has(r.key) || !details) return r;
		return {
			...r,
			journal: Array.isArray(details.journal) ? details.journal.map(String).slice(-200) : null,
			journalNote: typeof details.journalNote === 'string' ? details.journalNote : null,
			crash: typeof details.crash === 'string' ? details.crash : null
		};
	});
}

/** The newest logged value for a key (and target): what the arm is meant to be set to. Of one Robot Arm Set when `set` is given. */
export async function lastLoggedValue(key: string, target: string | null = null, set?: RobotArmSetLike | null): Promise<{ newValue: unknown; at: Date } | null> {
	await connectDB();
	const row = (await RobotArmChange.findOne(andFilter({ key, target, source: { $ne: 'test' } }, setRowFilter(set)))
		.sort({ at: -1 })
		.select('newValue at')
		.lean()) as { newValue?: unknown; at?: Date } | null;
	return row ? { newValue: row.newValue ?? null, at: new Date(row.at ?? 0) } : null;
}

/** OT-2 names, and the protocol's file name for a library deploy: what changesFromAudit labels with. */
export async function auditNames(rows: AuditRowLike[]): Promise<AuditNames> {
	await connectDB();
	const robots = (await OpentronsRobot.find({}).select('_id name').lean()) as { _id: string; name?: string }[];
	const protocolIds = [...new Set(rows.filter((r) => r.action === 'deploy').map((r) => r.recordId))];
	const protocols = protocolIds.length ? ((await OpentronProtocol.find({ _id: { $in: protocolIds } }).select('_id fileName').lean()) as { _id: string; fileName?: string }[]) : [];
	return {
		robots: Object.fromEntries(robots.map((r) => [String(r._id), r.name ?? ''])),
		protocols: Object.fromEntries(protocols.map((p) => [String(p._id), p.fileName ?? String(p._id)]))
	};
}

/**
 * The Change Log rows for one audit row (ids armchg-audit-<audit id>-<n>; one
 * already there is skipped). Returns how many were written. Never throws.
 */
export async function logChangesFromAudit(user: ArmUser, a: AuditRowLike, o: { at?: Date; names?: AuditNames; setId?: string | null } = {}): Promise<number> {
	if (!AUDIT_CHANGE_ACTIONS.has(a.action)) return 0;
	try {
		const names = o.names ?? (await auditNames([a]));
		const changes = changesFromAudit(a, names);
		let written = 0;
		for (let i = 0; i < changes.length; i++) {
			const id = `armchg-audit-${a._id}-${i + 1}`;
			if (await RobotArmChange.exists({ _id: id })) continue;
			const { source, note, ...label } = changes[i];
			if (await logArmChange(user, { ...label, source, note: note ?? null, details: { auditId: a._id, auditAction: a.action }, at: o.at }, { id, setId: o.setId })) written++;
		}
		return written;
	} catch (err) {
		console.warn('[arm-change-log] audit row not logged:', err instanceof Error ? err.message : err);
		return 0;
	}
}
