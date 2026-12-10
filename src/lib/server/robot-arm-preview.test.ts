import { describe, expect, it } from 'vitest';
import { PreviewWriteError, writePreviewRecording, type PreviewArm } from './robot-arm-preview';

const NAME = 'animate-preview';
const PATH = 'datasets/animate-preview.jsonl';

/** A fake Pi: recordings_admin.py with replace + path. */
function fakePi(opts: { sessionActive?: boolean } = {}) {
	const calls: string[] = [];
	const arm: PreviewArm = {
		async restoreRecording(body) {
			calls.push(body.replace ? 'restore+replace' : 'restore');
			if (opts.sessionActive) throw new Error('robot-arm 409: a replay session is active — stop it before replacing recordings');
			return { restored: body.name, replaced: true, path: PATH };
		}
	};
	return { arm, calls };
}

describe('writePreviewRecording (2026-11-05: fewer Pi calls before a play)', () => {
	it('one replacing upload, path from its answer', async () => {
		const { arm, calls } = fakePi();
		await expect(writePreviewRecording(arm, NAME, 'x', null)).resolves.toBe(PATH);
		expect(calls).toEqual(['restore+replace']);
	});

	it('a session refusal stops the write and the error says session', async () => {
		const { arm, calls } = fakePi({ sessionActive: true });
		const err = await writePreviewRecording(arm, NAME, 'x', null).catch((e) => e);
		expect(err).toBeInstanceOf(PreviewWriteError);
		expect(String(err.message)).toMatch(/session is active/);
		expect(calls).toEqual(['restore+replace']);
	});
});
