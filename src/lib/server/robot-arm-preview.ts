/**
 * The Animate scratch recording (2026-11-05): every Play and Go To writes its
 * rendered path to the Pi as one recording and replays it by the path the Pi
 * answers with. Restore with `replace: true` (recordings_admin.py) overwrites
 * in one call and answers with the path, so nothing else is needed.
 *
 * The Pi call is injected so it can be unit-tested.
 */
import type { RecordingSidecar } from './robot-arm-client';

export interface PreviewArm {
	restoreRecording(body: { name: string; jsonl: string; meta: RecordingSidecar | null; replace?: boolean }): Promise<{ restored: string; replaced?: boolean; path?: string }>;
}

export class PreviewWriteError extends Error {}

const msgOf = (err: unknown) => (err as Error)?.message ?? String(err);

/**
 * Write `jsonl` as the recording `name` on the Pi, replacing any file of that
 * name, and return the path to replay it by.
 */
export async function writePreviewRecording(arm: PreviewArm, name: string, jsonl: string, meta: RecordingSidecar | null): Promise<string> {
	let reply: { path?: string };
	try {
		reply = await arm.restoreRecording({ name, jsonl, meta, replace: true });
	} catch (err) {
		throw new PreviewWriteError(`The Pi did not take the path: ${msgOf(err)}`);
	}
	if (!reply?.path) throw new PreviewWriteError(`The Pi accepted "${name}" but did not answer with its path.`);
	return reply.path;
}
