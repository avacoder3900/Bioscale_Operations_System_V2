/**
 * Teach-page edits (STEP-PROGRAM-1 §10): only whitelisted leaves change, types
 * hold, the sync skeleton never moves, inserts get unique ids. Pure.
 */
import { describe, it, expect } from 'vitest';
import { applyStructureEdit, applyValueEdits, locate } from './edits';
import { tinyProgram } from './__tests__/program-fixture';

describe('applyValueEdits', () => {
	it('changes an editable number, inside an ifDecision branch too, and reports from/to', () => {
		const p = tinyProgram();
		const r = applyValueEdits(p, [
			{ track: 'ot2', stepId: 'ot2.c1.move', path: 'to.z', value: 31.5 },
			{ track: 'ot2', stepId: 'ot2.c1.fill.delay', path: 'seconds', value: '2' }
		]);
		if ('error' in r) throw new Error(r.error);
		expect(r.changes).toEqual([
			{ stepId: 'ot2.c1.move', path: 'to.z', from: 30, to: 31.5 },
			{ stepId: 'ot2.c1.fill.delay', path: 'seconds', from: 3, to: 2 }
		]);
		const move = locate(r.program.tracks.ot2, 'ot2.c1.move')!;
		expect((move.list[move.index] as any).to.z).toBe(31.5);
		// The input program is untouched.
		expect((p.tracks.ot2[3] as any).to.z).toBe(30);
	});

	it('sets an optional number that was absent (lift.toZ, move.speed)', () => {
		const r = applyValueEdits(tinyProgram(), [{ track: 'ot2', stepId: 'ot2.lift1', path: 'toZ', value: 120 }]);
		if ('error' in r) throw new Error(r.error);
		expect((r.program.tracks.ot2[1] as any).toZ).toBe(120);
	});

	it('refuses fields that are not editable, unknown steps, type changes and bad enums — nothing applied', () => {
		const p = tinyProgram();
		expect(applyValueEdits(p, [{ track: 'ot2', stepId: 'ot2.c1.move', path: 'zone', value: 'stage' }])).toEqual({ error: 'Not Editable: move zone' });
		expect(applyValueEdits(p, [{ track: 'arm', stepId: 'arm.grab', path: 'jsonl', value: 'x' }])).toEqual({ error: 'Not Editable: playArm jsonl' });
		expect(applyValueEdits(p, [{ track: 'ot2', stepId: 'nope', path: 'label', value: 'x' }])).toEqual({ error: 'Step Not Found: nope' });
		expect(applyValueEdits(p, [{ track: 'ot2', stepId: 'ot2.c1.move', path: 'to.z', value: 'abc' }])).toEqual({ error: 'Not A Number: to.z' });
		expect(applyValueEdits(p, [{ track: 'ot2', stepId: 'ot2.c1.check', path: 'offline', value: 'fill' }])).toEqual({ error: 'Not Allowed: offline fill' });
		expect(applyValueEdits(p, [{ track: 'ot2', stepId: 'ot2.c1.move', path: 'label', value: '  ' }])).toEqual({ error: 'Label Required' });
		expect(applyValueEdits(p, [])).toEqual({ error: 'No Changes' });
		// A good edit followed by a bad one applies neither.
		expect('error' in applyValueEdits(p, [{ track: 'ot2', stepId: 'ot2.c1.move', path: 'to.z', value: 1 }, { track: 'ot2', stepId: 'ot2.home', path: 'type', value: 'x' }])).toBe(true);
	});

	it('holds the values the checker does not judge to the Protocol mode limits', () => {
		const p = tinyProgram();
		const one = (stepId: string, path: string, value: number, track: 'ot2' | 'arm' = 'ot2') => applyValueEdits(p, [{ track, stepId, path, value }]);
		expect(one('arm.grab', 'arrivalTolerance', 5000, 'arm')).toHaveProperty('error');
		expect(one('arm.grab', 'arrivalTolerance', 0, 'arm')).toHaveProperty('error');
		expect(one('arm.grab', 'arrivalTolerance', 120, 'arm')).not.toHaveProperty('error');
		expect(one('ot2.c1.fill.delay', 'seconds', -1)).toHaveProperty('error');
		expect(one('ot2.c1.fill.d1', 'volume', -2)).toHaveProperty('error');
		expect(one('ot2.c1.fill.d1', 'flowRate', 0)).toHaveProperty('error');
		expect(one('ot2.c1.check', 'timeoutMs', 0)).toHaveProperty('error');
		expect(one('ot2.c1.move', 'speed', 500)).toHaveProperty('error');
		expect(one('ot2.c1.move', 'speed', 50)).not.toHaveProperty('error');
		// Coordinates are the checker's (bounds, lift rule): no range here.
		expect(one('ot2.c1.move', 'to.x', -5)).not.toHaveProperty('error');
	});

	it('edits the safe-stop steps by their own track', () => {
		const r = applyValueEdits(tinyProgram(), [{ track: 'safeStop', stepId: 'stop.lift', path: 'label', value: 'Lift Up' }]);
		if ('error' in r) throw new Error(r.error);
		expect(r.program.safeStop[0].label).toBe('Lift Up');
	});
});

describe('applyStructureEdit', () => {
	it('inserts a Delay after a step in a branch with a unique id and the group', () => {
		const r = applyStructureEdit(tinyProgram(), { op: 'insertAfter', track: 'ot2', afterStepId: 'ot2.c1.fill.d1', step: { type: 'delay', label: 'Wait', seconds: 1.5 } }, () => 'abc123');
		if ('error' in r) throw new Error(r.error);
		const at = locate(r.program.tracks.ot2, 'ot2.c1.fill.d1.ins-abc123')!;
		expect(at.list[at.index]).toEqual({ id: 'ot2.c1.fill.d1.ins-abc123', label: 'Wait', type: 'delay', seconds: 1.5 });
		expect(at.index).toBe(1);
	});

	it('inserts a Pause Point and a Note; refuses other types and a bad delay', () => {
		const ok = applyStructureEdit(tinyProgram(), { op: 'insertAfter', track: 'arm', afterStepId: 'arm.grab', step: { type: 'pausePoint', label: 'Check Cart', message: 'Look' } }, () => 'q');
		if ('error' in ok) throw new Error(ok.error);
		expect(ok.program.tracks.arm[2]).toMatchObject({ type: 'pausePoint', message: 'Look' });
		expect(applyStructureEdit(tinyProgram(), { op: 'insertAfter', track: 'arm', afterStepId: 'arm.grab', step: { type: 'move' as any, label: 'X' } }, () => 'q')).toHaveProperty('error');
		expect(applyStructureEdit(tinyProgram(), { op: 'insertAfter', track: 'arm', afterStepId: 'arm.grab', step: { type: 'delay', label: 'X', seconds: -1 } }, () => 'q')).toHaveProperty('error');
	});

	it('moves and deletes ordinary steps but never the sync skeleton', () => {
		const up = applyStructureEdit(tinyProgram(), { op: 'moveUp', track: 'ot2', stepId: 'ot2.lift1' }, () => 'q');
		if ('error' in up) throw new Error(up.error);
		expect(up.program.tracks.ot2.slice(0, 2).map((s) => s.id)).toEqual(['ot2.lift1', 'ot2.home']);
		expect(applyStructureEdit(tinyProgram(), { op: 'moveUp', track: 'ot2', stepId: 'ot2.home' }, () => 'q')).toEqual({ error: 'Already First' });
		expect(applyStructureEdit(tinyProgram(), { op: 'delete', track: 'ot2', stepId: 'ot2.sig.cal' }, () => 'q')).toHaveProperty('error');
		expect(applyStructureEdit(tinyProgram(), { op: 'delete', track: 'ot2', stepId: 'ot2.c1.check' }, () => 'q')).toHaveProperty('error');
		// The move would cross a signal: refused.
		expect(applyStructureEdit(tinyProgram(), { op: 'moveDown', track: 'ot2', stepId: 'ot2.lift1' }, () => 'q')).toHaveProperty('error');
		const del = applyStructureEdit(tinyProgram(), { op: 'delete', track: 'ot2', stepId: 'ot2.c1.fill.delay' }, () => 'q');
		if ('error' in del) throw new Error(del.error);
		expect(locate(del.program.tracks.ot2, 'ot2.c1.fill.delay')).toBeNull();
	});
});
