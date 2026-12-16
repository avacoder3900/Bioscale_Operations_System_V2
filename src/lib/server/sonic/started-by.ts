/**
 * How a Sonic recording's test was started: from BIMS (Start Sonic Test, the agent's
 * remote run: run_screen level 2, which homes after each oscillation block until
 * firmware v111) or with the SONIC cartridge.
 *
 * Nothing on the recording says which, so it is inferred: a remote start for the same
 * unit after its previous recording and at most MAX_GAP_MS before this upload means
 * BIMS; anything else means the cartridge. A recording uploaded more than a day after
 * the start reads as Cartridge.
 */
import { AuditLog, ValidationSession } from '$lib/server/db/models';

export type StartedBy = 'BIMS' | 'Cartridge';
export const MAX_GAP_MS = 24 * 3600 * 1000;

/** Pure rule: the latest remote start in (previous recording, this upload], within MAX_GAP_MS. */
export function pickStartedBy(uploadedAt: Date, previousAt: Date | null, remoteStarts: Date[]): { startedBy: StartedBy; remoteStartAt: Date | null } {
	const from = Math.max(previousAt?.getTime() ?? -Infinity, uploadedAt.getTime() - MAX_GAP_MS);
	const hit = remoteStarts
		.filter((d) => d.getTime() > from && d.getTime() <= uploadedAt.getTime())
		.sort((a, b) => b.getTime() - a.getTime())[0];
	return hit ? { startedBy: 'BIMS', remoteStartAt: hit } : { startedBy: 'Cartridge', remoteStartAt: null };
}

/** The rule applied to one recording (two indexed queries). */
export async function startedByFor(s: { _id: string; spuId?: string | null; createdAt?: Date | string | null }) {
	if (!s.spuId || !s.createdAt) return { startedBy: 'Cartridge' as StartedBy, remoteStartAt: null };
	const at = new Date(s.createdAt);
	const prev = (await ValidationSession.findOne({ type: 'sonic', spuId: s.spuId, _id: { $ne: s._id }, createdAt: { $lt: at } })
		.select('createdAt')
		.sort({ createdAt: -1 })
		.lean()) as { createdAt?: Date } | null;
	const starts = (await AuditLog.find({
		tableName: 'spus',
		recordId: s.spuId,
		action: 'sonic_remote_run_requested',
		changedAt: { $gt: new Date(at.getTime() - MAX_GAP_MS), $lte: at }
	})
		.select('changedAt')
		.lean()) as { changedAt: Date }[];
	return pickStartedBy(at, prev?.createdAt ? new Date(prev.createdAt) : null, starts.map((x) => new Date(x.changedAt)));
}
