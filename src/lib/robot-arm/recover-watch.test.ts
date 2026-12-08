import { describe, it, expect } from 'vitest';
import { newRecoverWatch, stepRecoverWatch, bimsQuiet, recoverLabel, type QuietReading } from './recover-watch';

const ok = (): QuietReading => ({
	armPi: { answering: true, detail: null },
	runner: { known: true, answering: true, quietMs: 0, detail: null },
	ot2: { answering: true, quietMs: 0, detail: null }
});
const piDown = (): QuietReading => ({ ...ok(), armPi: { answering: false, detail: 'timeout' } });
const runnerQuiet = (ms: number): QuietReading => ({ ...ok(), runner: { known: true, answering: false, quietMs: ms, detail: null } });

describe('recover watch', () => {
	it('hidden while everything answers', () => {
		let w = newRecoverWatch();
		for (let t = 0; t <= 60_000; t += 3000) w = stepRecoverWatch(w, ok(), t);
		expect(w.shown).toBe(false);
	});

	it('arm Pi quiet: shows at 15 s, not before', () => {
		let w = stepRecoverWatch(newRecoverWatch(), piDown(), 0);
		w = stepRecoverWatch(w, piDown(), 12_000);
		expect(w.shown).toBe(false);
		w = stepRecoverWatch(w, piDown(), 15_000);
		expect(w.shown).toBe(true);
		expect(recoverLabel(w, 15_000)).toBe('Recover: Arm Pi Not Answering 15 s');
	});

	it('a Pi blip resets its clock', () => {
		let w = stepRecoverWatch(newRecoverWatch(), piDown(), 0);
		w = stepRecoverWatch(w, ok(), 9000);
		w = stepRecoverWatch(w, piDown(), 12_000);
		w = stepRecoverWatch(w, piDown(), 20_000);
		expect(w.shown).toBe(false);
	});

	it('runner quiet uses its own check-in age', () => {
		expect(stepRecoverWatch(newRecoverWatch(), runnerQuiet(14_000), 0).shown).toBe(false);
		const w = stepRecoverWatch(newRecoverWatch(), runnerQuiet(16_000), 0);
		expect(w.shown).toBe(true);
		expect(recoverLabel(w, 0)).toBe('Recover: Runner Not Answering 16 s');
	});

	it('a robot with no runner ignores the runner', () => {
		const r = { ...ok(), runner: { known: false, answering: false, quietMs: 0, detail: null } };
		expect(stepRecoverWatch(newRecoverWatch(), r, 0).shown).toBe(false);
	});

	it('the OT-2 alone quiet does not show it', () => {
		const r = { ...ok(), ot2: { answering: false, quietMs: 60_000, detail: 'offline' } };
		expect(stepRecoverWatch(newRecoverWatch(), r, 0).shown).toBe(false);
	});

	it('everything quiet says Nothing Answering', () => {
		const r: QuietReading = {
			armPi: { answering: false, detail: null },
			runner: { known: true, answering: false, quietMs: 30_000, detail: null },
			ot2: { answering: false, quietMs: 31_000, detail: null }
		};
		let w = stepRecoverWatch(newRecoverWatch(), r, 0);
		w = stepRecoverWatch(w, r, 15_000);
		expect(w.shown).toBe(true);
		expect(recoverLabel(w, 15_000)).toBe('Recover: Nothing Answering 31 s');
	});

	it('stays until everything answers for 10 s', () => {
		let w = stepRecoverWatch(newRecoverWatch(), runnerQuiet(20_000), 0);
		w = stepRecoverWatch(w, ok(), 3000);
		w = stepRecoverWatch(w, ok(), 9000);
		expect(w.shown).toBe(true);
		expect(recoverLabel(w, 9000)).toBe('Recover');
		w = stepRecoverWatch(w, { ...ok(), ot2: { answering: false, quietMs: 1000, detail: null } }, 12_000);
		w = stepRecoverWatch(w, ok(), 15_000);
		w = stepRecoverWatch(w, ok(), 24_000);
		expect(w.shown).toBe(true);
		w = stepRecoverWatch(w, ok(), 25_000);
		expect(w.shown).toBe(false);
	});

	it('the label names only what has been quiet 15 s', () => {
		let w = stepRecoverWatch(newRecoverWatch(), runnerQuiet(20_000), 0);
		w = stepRecoverWatch(w, { ...runnerQuiet(23_000), armPi: { answering: false, detail: null } }, 3000);
		expect(recoverLabel(w, 3000)).toBe('Recover: Runner Not Answering 23 s');
		w = stepRecoverWatch(w, runnerQuiet(5000), 6000);
		expect(recoverLabel(w, 6000)).toBe('Recover');
	});

	it('BIMS quiet after 15 s of failed reads, cleared by the next good read', () => {
		let w = stepRecoverWatch(newRecoverWatch(), null, 0);
		w = stepRecoverWatch(w, null, 14_000);
		expect(bimsQuiet(w, 14_000)).toBe(false);
		expect(bimsQuiet(w, 15_000)).toBe(true);
		w = stepRecoverWatch(w, ok(), 16_000);
		expect(bimsQuiet(w, 16_000)).toBe(false);
	});
});
