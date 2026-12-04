/**
 * The OT-2's software version as BIMS sees it (STEP-PROGRAM-1 §9.5), recorded
 * from the bridge heartbeat (metadata.health = the robot's GET /health) and the
 * step runner's heartbeat (robot.api_version / system_version) into
 * robot_software_versions. "Robot Software Changed: <from> → <to>" while the
 * current version differs from the first one seen.
 *
 * Never throws: a heartbeat must not fail because of this. Each server
 * instance remembers what it last wrote per robot, so an unchanged heartbeat
 * (every 10 s) costs no database round trip after the first.
 */
import { connectDB, RobotSoftwareVersion } from '$lib/server/db';
import { robotIdForDevice } from '$lib/server/services/robot-link/resolve-robot';

export interface SoftwareVersion {
	api: string | null;
	system: string | null;
}

const vstr = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

/** The version fields of a GET /health body (api_version, system_version); null when it carries neither. */
export function versionFromHealth(health: unknown): SoftwareVersion | null {
	if (!health || typeof health !== 'object') return null;
	const h = health as Record<string, unknown>;
	const v = { api: vstr(h.api_version), system: vstr(h.system_version) };
	return v.api || v.system ? v : null;
}

export const sameVersion = (a: SoftwareVersion | null | undefined, b: SoftwareVersion | null | undefined): boolean =>
	(a?.api ?? null) === (b?.api ?? null) && (a?.system ?? null) === (b?.system ?? null);

/** "7.0.2 (System 1.4.6)" — the robot server version first, the OS build after. */
export function versionLabel(v: SoftwareVersion | null | undefined): string {
	if (!v) return 'Unknown';
	if (v.api && v.system) return `${v.api} (System ${v.system})`;
	return v.api ?? (v.system ? `System ${v.system}` : 'Unknown');
}

/** The Run tab's warning for one robot_software_versions row, or null. */
export function versionWarning(doc: { first?: SoftwareVersion | null; current?: SoftwareVersion | null } | null | undefined): string | null {
	if (!doc?.first || !doc?.current || sameVersion(doc.first, doc.current)) return null;
	return `Robot Software Changed: ${versionLabel(doc.first)} → ${versionLabel(doc.current)}`;
}

const CACHE_MS = 10 * 60_000;
const lastWritten = new Map<string, { v: SoftwareVersion; at: number }>();

/** Tests only. */
export function resetSoftwareVersionCache(): void {
	lastWritten.clear();
}

/**
 * Record one sighting of a robot's version. Returns what happened, for logs and
 * tests: 'first' (new row), 'changed', 'same', 'skipped' (nothing to record) or
 * 'error'. Never throws.
 */
export async function recordRobotSoftwareVersion(
	robotId: string | null | undefined,
	v: SoftwareVersion | null,
	at: Date,
	source: 'bridge' | 'runner'
): Promise<'first' | 'changed' | 'same' | 'skipped' | 'error'> {
	if (!robotId || !v) return 'skipped';
	try {
		const cached = lastWritten.get(robotId);
		if (cached && sameVersion(cached.v, v) && at.getTime() - cached.at < CACHE_MS) return 'same';
		await connectDB();
		const now = { api: v.api, system: v.system, at };
		const doc = (await RobotSoftwareVersion.findById(robotId).select('current').lean()) as { current?: SoftwareVersion } | null;
		let result: 'first' | 'changed' | 'same';
		if (!doc) {
			try {
				await RobotSoftwareVersion.create({ _id: robotId, first: now, current: now, changes: [] });
				result = 'first';
			} catch (e) {
				// Two heartbeats raced to create it: the other one's row stands; the next sighting compares.
				if ((e as { code?: number })?.code !== 11000) throw e;
				result = 'same';
			}
		} else if (sameVersion(doc.current, v)) {
			result = 'same';
		} else {
			// Conditional on the version it replaces, so two writers never log one change twice.
			const prev = { api: doc.current?.api ?? null, system: doc.current?.system ?? null };
			await RobotSoftwareVersion.updateOne(
				{ _id: robotId, 'current.api': prev.api, 'current.system': prev.system },
				{ $set: { current: now }, $push: { changes: { from: { ...prev, at: (doc.current as { at?: Date })?.at ?? null }, to: now, at, source } } }
			);
			result = 'changed';
		}
		lastWritten.set(robotId, { v: { api: v.api, system: v.system }, at: at.getTime() });
		return result;
	} catch (e) {
		console.warn('[step-program] robot software version not recorded', robotId, e instanceof Error ? e.message : e);
		return 'error';
	}
}

/**
 * The bridge heartbeat's hook (called from sampleHeartbeatLink): the bridge's
 * deviceId → robot, metadata.health → version. Never throws.
 */
export async function recordSoftwareFromBridgeHeartbeat(deviceId: string, metadata: Record<string, unknown> | undefined, now: Date): Promise<void> {
	try {
		const v = versionFromHealth(metadata?.health);
		if (!v) return;
		const robotId = await robotIdForDevice(deviceId).catch(() => null);
		await recordRobotSoftwareVersion(robotId, v, now, 'bridge');
	} catch (e) {
		console.warn('[step-program] bridge software version not recorded', deviceId, e instanceof Error ? e.message : e);
	}
}
