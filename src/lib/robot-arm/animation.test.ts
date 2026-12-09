import { describe, expect, it } from 'vitest';
import {
	clampToJointLimits,
	autoDurationS,
	buildPath,
	bulkPoseMessage,
	daysLeftLabel,
	cleanKeyframes,
	cleanPoseIds,
	cleanOffsets,
	composeAnimationJsonl,
	cleanStepGains,
	gainFrames,
	stepGainsLabel,
	fireFrames,
	fireOnlySchedule,
	newFireStep,
	stepCountLabel,
	MIN_FIRE_WAIT_S,
	axisTicks,
	ease,
	friendlyName,
	heatCheck,
	heatLevel,
	flattenSequence,
	jogChunks,
	keyframePositions,
	pathStats,
	planPoseDelete,
	poseGroup,
	POSE_BULK_MAX,
	sliderRange,
	stepToward,
	type ResolvedKeyframe
} from './animation';

const A = [2048, 1500, 2600, 2048, 2100, 1800];
const B = [2348, 1700, 2400, 2048, 2100, 1800];
const C = [2648, 1900, 2200, 2248, 2300, 2100];

function kf(name: string, positions: number[], o: Partial<ResolvedKeyframe> = {}): ResolvedKeyframe {
	return { poseId: name, name, positions, holdS: 0, durationS: 1, easing: 'ease', ...o };
}

const speeds = (goal: number[][], rate: number, s: number) => goal.slice(1).map((g, i) => (g[s] - goal[i][s]) * rate);

describe('easing', () => {
	it('every easing goes 0 → 1 and stays inside', () => {
		for (const e of ['ease', 'linear', 'in', 'out', 'flow'] as const) {
			expect(ease(e, 0)).toBe(0);
			expect(ease(e, 1)).toBe(1);
			expect(ease(e, 0.5)).toBeGreaterThan(0);
			expect(ease(e, 0.5)).toBeLessThan(1);
		}
		expect(ease('ease', 0.5)).toBeCloseTo(0.5, 9);
		expect(ease('in', 0.5)).toBeLessThan(0.5);
		expect(ease('out', 0.5)).toBeGreaterThan(0.5);
	});
});

describe('durations', () => {
	it('auto duration is comfortable, not fast', () => {
		expect(autoDurationS(A, B)).toBe(0.5); // 300 / 600
	});
	it('cleanKeyframes rejects bad input and defaults the easing', () => {
		expect(cleanKeyframes([{ poseId: 'p', holdS: 1.26, durationS: 2, easing: 'bogus' }])).toEqual([{ poseId: 'p', holdS: 1.3, durationS: 2, easing: 'ease' }]);
		expect(() => cleanKeyframes([{ poseId: '', durationS: 1 }])).toThrow(/no pose/);
		expect(() => cleanKeyframes([{ poseId: 'p', durationS: 0.05 }])).toThrow(/duration/);
	});
});

describe('buildPath', () => {
	it('one segment with easy ease: starts at A, ends exactly at B, settles (slow at both ends)', () => {
		const p = buildPath([kf('A', A), kf('B', B, { durationS: 2 })], { rateHz: 30 });
		expect(p.goal[0]).toEqual(A);
		expect(p.goal[p.goal.length - 1]).toEqual(B);
		expect(p.durationS).toBe(2);
		expect(p.t.length).toBe(61);
		const v = speeds(p.goal, 30, 0);
		expect(Math.abs(v[0])).toBeLessThan(Math.abs(v[30]));
		expect(Math.abs(v[v.length - 1])).toBeLessThan(Math.abs(v[30]));
		// monotone on the servo that moves
		for (let i = 1; i < p.goal.length; i++) expect(p.goal[i][0]).toBeGreaterThanOrEqual(p.goal[i - 1][0]);
	});

	it('a hold keeps the pose flat for its whole length', () => {
		const p = buildPath([kf('A', A), kf('B', B, { durationS: 1, holdS: 1 }), kf('C', C, { durationS: 1 })], { rateHz: 10 });
		expect(p.durationS).toBe(3);
		for (let i = 10; i <= 20; i++) expect(p.goal[i]).toEqual(B);
		expect(p.markers.map((m) => m.t)).toEqual([0, 1, 3]);
	});

	it('flow carries velocity through the middle pose; ease stops there', () => {
		const stop = buildPath([kf('A', A), kf('B', B, { durationS: 1 }), kf('C', C, { durationS: 1 })], { rateHz: 30 });
		const flow = buildPath([kf('A', A), kf('B', B, { durationS: 1, easing: 'flow' }), kf('C', C, { durationS: 1, easing: 'flow' })], { rateHz: 30 });
		const vStop = speeds(stop.goal, 30, 0);
		const vFlow = speeds(flow.goal, 30, 0);
		// frame 30 is the arrival at B
		expect(Math.abs(vStop[29])).toBeLessThan(40);
		expect(Math.abs(vFlow[29])).toBeGreaterThan(200);
		expect(flow.goal[30]).toEqual(B); // still passes exactly through the pose
		expect(flow.goal[flow.goal.length - 1]).toEqual(C);
	});

	it('a lead-in starts where the arm is and tweens to the first pose', () => {
		const now = [2000, 1400, 2700, 2048, 2100, 1800];
		const p = buildPath([kf('A', A), kf('B', B, { durationS: 1 })], { rateHz: 10, leadIn: { from: now } });
		expect(p.goal[0]).toEqual(now);
		expect(p.markers[0]).toMatchObject({ kind: 'lead-in', index: -1, t: 0 });
		expect(p.markers[1]).toMatchObject({ label: 'A', t: autoDurationS(now, A) });
		expect(p.goal[p.goal.length - 1]).toEqual(B);
	});

	it('no lead-in when the arm is already at the first pose', () => {
		const p = buildPath([kf('A', A), kf('B', B)], { rateHz: 10, leadIn: { from: A } });
		expect(p.markers[0]).toMatchObject({ kind: 'pose', label: 'A', t: 0 });
	});

	it('no speed limit on a step (2026-11-06): a very fast move renders and pathStats only reports the rate', () => {
		const far = [A[0] + 2000, ...A.slice(1)];
		// 2000 steps in the 0.2 s minimum (10,000 steps/s): past the old 7000 steps/s cap, and nothing refuses or flags it.
		const p = buildPath([kf('A', A), kf('far', far, { durationS: 0.2 })]);
		expect(p.goal[p.goal.length - 1][0]).toBe(far[0]);
		const stats = pathStats(p);
		expect(stats.maxStepsPerS[0]).toBeGreaterThan(7000);
		expect(stats).not.toHaveProperty('tooFast');
	});
});

describe('sequences', () => {
	it('joins move sets with an automatic transition into the next set', () => {
		const flat = flattenSequence([
			{ name: 'wave', keyframes: [kf('A', A), kf('B', B, { durationS: 1 })], join: { durationS: null, easing: 'ease' } },
			{ name: 'bow', keyframes: [kf('C', C), kf('A', A, { durationS: 2 })], join: { durationS: null, easing: 'ease' } }
		]);
		expect(flat.map((k) => k.name)).toEqual(['wave · A', 'wave · B', 'bow · C', 'bow · A']);
		expect(flat[2].durationS).toBe(autoDurationS(B, C));
		expect((flat[2] as any).kind).toBe('join');
		const p = buildPath(flat, { rateHz: 10 });
		expect(p.markers.map((m) => m.kind)).toEqual(['pose', 'pose', 'join', 'pose']);
	});
	it('a set that starts where the last ended just extends the hold', () => {
		const flat = flattenSequence([
			{ name: 'x', keyframes: [kf('A', A), kf('B', B, { holdS: 1 })], join: { durationS: null, easing: 'ease' } },
			{ name: 'y', keyframes: [kf('B', B, { holdS: 0.5 }), kf('C', C)], join: { durationS: null, easing: 'ease' } }
		]);
		expect(flat.length).toBe(3);
		expect(flat[1].holdS).toBe(1.5);
	});
});

describe('composeAnimationJsonl', () => {
	it('writes the Pi recording format with the first frame as neutral', () => {
		const p = buildPath([kf('A', A), kf('B', B, { durationS: 1 })], { rateHz: 10 });
		const out = composeAnimationJsonl(p, { jointNames: ['a', 'b', 'c', 'd', 'e', 'f'], title: 'test', now: new Date('2026-10-21T00:00:00Z') });
		const lines = out.jsonl.trim().split('\n').map((l) => JSON.parse(l));
		expect(lines[0]).toMatchObject({ event: 'header', rate_hz: 10, follower_neutral: A, animated: 'test', hold_at_end: true });
		expect(lines[1]).toEqual({ event: 'frame', t: 0, goal: A });
		// No settle flag on any frame (2026-11-06): the Pi replays the goals exactly.
		expect(lines[lines.length - 2]).toEqual({ event: 'frame', t: 1, goal: B });
		expect(lines.some((l) => 'settle' in l || 'target' in l)).toBe(false);
		expect(lines[lines.length - 1]).toEqual({ event: 'footer', duration_s: 1, frames: 11 });
		expect(out.frames).toBe(11);
	});
});

describe('timeline offsets', () => {
	it('cleanOffsets keeps six whole steps within the limit and drops all-zero', () => {
		expect(cleanOffsets([1.4, -2.6, 0, 0, 0, 5000], 1000)).toEqual([1, -3, 0, 0, 0, 1000]);
		expect(cleanOffsets([0, 0, 0, 0, 0, 0], 1000)).toBeNull();
		expect(cleanOffsets([1, 2], 1000)).toBeNull();
		expect(cleanOffsets(undefined, 1000)).toBeNull();
	});
	it('cleanKeyframes keeps offsets only when something moved', () => {
		const [a, b] = cleanKeyframes([
			{ poseId: 'p', durationS: 1, offsets: [0, 12, 0, 0, 0, 0] },
			{ poseId: 'q', durationS: 1, offsets: [0, 0, 0, 0, 0, 0] }
		]);
		expect(a.offsets).toEqual([0, 12, 0, 0, 0, 0]);
		expect('offsets' in b).toBe(false);
	});
	it('keyframePositions adds the offsets only, clamped to the encoder (no droop trim since 2026-11-06)', () => {
		expect(keyframePositions([100, 2000, 4090, 0, 0, 0], [0, 30, 10, -5, 0, 0])).toEqual([100, 2030, 4095, 0, 0, 0]);
		expect(keyframePositions(A)).toEqual(A);
	});
	it('markers carry each pose position, so the timeline can draw its dots', () => {
		const p = buildPath([kf('A', A), kf('B', B)], { rateHz: 10 });
		expect(p.markers.map((m) => m.positions)).toEqual([A, B]);
	});
});

describe('jog', () => {
	it('splits a jog into same-sign pieces the Pi accepts, remainder last', () => {
		expect(jogChunks(10)).toEqual([10]);
		expect(jogChunks(300)).toEqual([300]);
		expect(jogChunks(650)).toEqual([300, 300, 50]);
		expect(jogChunks(-650)).toEqual([-300, -300, -50]);
		expect(jogChunks(0)).toEqual([]);
		expect(jogChunks(7.9)).toEqual([7]);
		expect(jogChunks(25, 10)).toEqual([10, 10, 5]);
	});
});

describe('servo temperature', () => {
	it('levels at 48 / 55 / 65 °C; missing readings are ok', () => {
		expect([30, 48, 55, 64, 65, null].map(heatLevel)).toEqual(['ok', 'warm', 'hot', 'hot', 'stop', 'ok']);
	});
	it('heatCheck lists the servos too hot to move and the hottest reading', () => {
		expect(heatCheck([40, 66, 56, null, 30, 70])).toEqual({ tooHot: [2, 6], hot: [3], maxC: 70 });
		expect(heatCheck([null, null])).toEqual({ tooHot: [], hot: [], maxC: null });
	});
});

describe('friendly names', () => {
	it('drops the .jsonl extension and the recording timestamp', () => {
		expect(friendlyName('telop3-20261022-191057 + anihalf')).toBe('telop3 + anihalf');
		expect(friendlyName('grab_20261021_143302.jsonl')).toBe('grab');
		expect(friendlyName('Over tray')).toBe('Over tray');
		expect(friendlyName('20261021-143302')).toBe('20261021-143302');
	});
	it('poseGroup splits "<group> · <label>"', () => {
		expect(poseGroup('Cleanedup grab · step 49')).toEqual({ group: 'Cleanedup grab', label: 'step 49' });
		expect(poseGroup('rec-20261022-191057.jsonl · start')).toEqual({ group: 'rec', label: 'start' });
		expect(poseGroup('hover')).toEqual({ group: null, label: 'hover' });
	});
});

describe('sliders', () => {
	it('sliderRange pads the used travel and stays inside the encoder', () => {
		expect(sliderRange([2000, 2200])).toEqual({ min: 1500, max: 2700 });
		expect(sliderRange([100, 3000])).toEqual({ min: 0, max: 3400 });
		expect(sliderRange([4000])).toEqual({ min: 2895, max: 4095 });
		expect(sliderRange([])).toEqual({ min: 0, max: 4095 });
	});
	it('axisTicks are round numbers inside the range', () => {
		expect(axisTicks(1500, 2700)).toEqual([1600, 1800, 2000, 2200, 2400, 2600]);
		expect(axisTicks(0, 4095)).toEqual([0, 1000, 2000, 3000, 4000]);
	});
	it('stepToward caps each live move', () => {
		expect(stepToward(2000, 2100, 150)).toBe(2100);
		expect(stepToward(2000, 2500, 150)).toBe(2150);
		expect(stepToward(2000, 1000, 150)).toBe(1850);
	});
});

describe('cleanPoseIds', () => {
	it('trims, drops blanks and de-duplicates in order', () => {
		expect(cleanPoseIds([' a ', 'b', '', 'a', null, 'c'])).toEqual(['a', 'b', 'c']);
	});
	it('refuses an empty selection and one over the cap', () => {
		expect(() => cleanPoseIds([])).toThrow(/No poses/);
		expect(() => cleanPoseIds(Array.from({ length: POSE_BULK_MAX + 1 }, (_, i) => `p${i}`))).toThrow(/At most/);
	});
});

describe('planPoseDelete', () => {
	const poses = [
		{ _id: 'live', name: 'Live', archived: false },
		{ _id: 'free', name: 'Free', archived: true },
		{ _id: 'used', name: 'Used', archived: true }
	];
	it('deletes only archived poses no move set uses', () => {
		const plan = planPoseDelete(['live', 'free', 'used', 'gone'], poses, [{ name: 'Pick', poseIds: ['used', 'used', 'live'] }]);
		expect(plan.deletable).toEqual(['free']);
		expect(plan.skipped.map((s) => [s.id, s.reason])).toEqual([
			['live', 'not archived — archive it first'],
			['used', 'used by move set "Pick"'],
			['gone', 'not found']
		]);
	});
	it('names at most three move sets', () => {
		const sets = ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name, poseIds: ['used'] }));
		expect(planPoseDelete(['used'], poses, sets).skipped[0].reason).toBe('used by move set "A", "B", "C" and 2 more');
	});
});

describe('daysLeftLabel', () => {
	it('counts whole days up, never below zero', () => {
		const now = Date.parse('2026-11-04T12:00:00Z');
		expect(daysLeftLabel('2026-12-04T12:00:00Z', now)).toBe('30 Days Left');
		expect(daysLeftLabel('2026-11-05T01:00:00Z', now)).toBe('1 Day Left');
		expect(daysLeftLabel('2026-11-01T00:00:00Z', now)).toBe('0 Days Left');
		expect(daysLeftLabel(null, now)).toBe('');
	});
});

describe('bulkPoseMessage', () => {
	it('counts and lists what was skipped', () => {
		expect(bulkPoseMessage('Archived', 1, [])).toBe('Archived 1 pose.');
		expect(bulkPoseMessage('Deleted', 2, [{ id: 'x', name: 'Used', reason: 'used by move set "Pick"' }])).toBe('Deleted 2 poses. Skipped 1: "Used" (used by move set "Pick").');
	});
});

describe('chute barcode scan after a trapdoor fire', () => {
	const scanFire = (solenoid: 'A' | 'B' | 'conveyor'): ResolvedKeyframe => ({
		poseId: '',
		name: `Fire ${solenoid}`,
		positions: [],
		holdS: 1,
		durationS: 0,
		easing: 'linear',
		fire: { solenoid, pulseMs: 100, scan: true, scanDelayMs: 150 }
	});

	it('cleanKeyframes keeps Scan Barcode After on a trapdoor and drops it on the belt', () => {
		const [a, belt, b] = cleanKeyframes([
			{ fire: { solenoid: 'A', pulseMs: 100, scan: true }, holdS: 1 },
			{ fire: { solenoid: 'conveyor', pulseMs: 600, scan: true }, holdS: 1 },
			{ fire: { solenoid: 'B', pulseMs: 100, scan: 'yes' }, holdS: 1 }
		]);
		expect(a.fire).toEqual({ solenoid: 'A', pulseMs: 100, scan: true, scanDelayMs: 0 });
		expect(belt.fire).toEqual({ solenoid: 'conveyor', pulseMs: 600 });
		expect(b.fire).toEqual({ solenoid: 'B', pulseMs: 100 });
	});

	it('Scan Delay is kept per step and checked', () => {
		const [k] = cleanKeyframes([{ fire: { solenoid: 'A', pulseMs: 100, scan: true, scanDelayMs: 250.4 }, holdS: 1 }]);
		expect(k.fire).toEqual({ solenoid: 'A', pulseMs: 100, scan: true, scanDelayMs: 250 });
		expect(() => cleanKeyframes([{ fire: { solenoid: 'A', pulseMs: 100, scan: true, scanDelayMs: 20000 }, holdS: 1 }])).toThrow(/scan delay/);
		expect(() => cleanKeyframes([{ fire: { solenoid: 'A', pulseMs: 100, scan: true, scanDelayMs: -1 }, holdS: 1 }])).toThrow(/scan delay/);
	});

	it('the replay frame and the fires-only schedule carry scan', () => {
		const p = buildPath([kf('a', A, { holdS: 0.5 }), scanFire('A'), kf('b', B)], { rateHz: 10 });
		const line = composeAnimationJsonl(p, { jointNames: ['a', 'b', 'c', 'd', 'e', 'f'], title: 't' })
			.jsonl.split('\n')
			.map((l) => (l ? JSON.parse(l) : null))
			.find((r) => r?.fire);
		expect(line.fire).toEqual({ pin: 17, ms: 100, solenoid: 'A', scan: true, scan_delay_ms: 150 });
		expect(fireOnlySchedule([scanFire('B')])!.fires[0]).toEqual({ t: 0, pin: 27, ms: 100, solenoid: 'B', scan: true, scan_delay_ms: 150 });
	});
});

describe('fire steps (cartridge trapdoor solenoids)', () => {
	function fire(solenoid: 'A' | 'B' | 'conveyor', o: Partial<ResolvedKeyframe> = {}): ResolvedKeyframe {
		const k = newFireStep(solenoid);
		return { ...k, name: `Fire ${solenoid}`, positions: [], ...o };
	}

	it('holds the arm on the previous pose for the pulse plus the wait, and fires at the start', () => {
		const p = buildPath([kf('a', A, { holdS: 0.5 }), fire('A', { fire: { solenoid: 'A', pulseMs: 200 }, holdS: 1 }), kf('b', B, { durationS: 2 })], { rateHz: 10 });
		const m = p.markers.find((x) => x.kind === 'fire')!;
		expect(m.t).toBe(0.5);
		expect(m.holdS).toBeCloseTo(1.2);
		expect(m.positions).toEqual(A);
		expect(m.fire).toEqual({ solenoid: 'A', pulseMs: 200, pin: 17 });
		// Still on A until the fire step is over, then 2 s to B.
		expect(p.goal[Math.round(1.6 * 10)]).toEqual(A);
		expect(p.durationS).toBeCloseTo(0.5 + 1.2 + 2);
		expect(p.goal[p.goal.length - 1]).toEqual(B);
	});

	it('a path that starts with a fire step fires where the arm is, then leads in', () => {
		const p = buildPath([fire('B'), kf('a', A)], { rateHz: 10, leadIn: { from: B } });
		expect(p.markers.map((m) => m.kind)).toEqual(['lead-in', 'fire', 'pose']);
		expect(p.markers[1].positions).toEqual(B);
		expect(p.markers[1].fire?.pin).toBe(27);
	});

	it('fire steps only: holds the arm where it is; without the arm there is nowhere to hold', () => {
		const p = buildPath([fire('A'), fire('B')], { rateHz: 10, leadIn: { from: C } });
		expect(p.goal.every((g) => g.join() === C.join())).toBe(true);
		expect(() => buildPath([fire('A')], { rateHz: 10 })).toThrow(/arm's position/);
	});

	it('writes each fire on its frame, and counts them in the header', () => {
		const p = buildPath([kf('a', A, { holdS: 1 }), fire('A'), fire('B'), kf('b', B, { durationS: 2 })], { rateHz: 30 });
		const fires = fireFrames(p);
		expect(fires.map((f) => [f.solenoid, f.pin, f.ms])).toEqual([['A', 17, 100], ['B', 27, 100]]);
		// A fires when the pose hold ends; B one pulse + wait later.
		expect(fires[0].t).toBeCloseTo(1);
		expect(fires[1].t - fires[0].t).toBeCloseTo(1.1);
		const out = composeAnimationJsonl(p, { jointNames: ['a', 'b', 'c', 'd', 'e', 'f'], title: 't' });
		const lines = out.jsonl.trim().split('\n').map((l) => JSON.parse(l));
		expect(lines[0].fires).toBe(2);
		expect(out.fires).toBe(2);
		expect(lines.filter((l) => l.fire).map((l) => l.fire)).toEqual([
			{ pin: 17, ms: 100, solenoid: 'A' },
			{ pin: 27, ms: 100, solenoid: 'B' }
		]);
	});

	it('a conveyor step fires GPIO 22 (Pin 15) with its own long pulse', () => {
		expect(newFireStep('conveyor').fire).toEqual({ solenoid: 'conveyor', pulseMs: 600 });
		const p = buildPath([kf('a', A, { holdS: 1 }), fire('conveyor', { fire: { solenoid: 'conveyor', pulseMs: 5000 } }), fire('A')], { rateHz: 30 });
		expect(fireFrames(p).map((f) => [f.solenoid, f.pin, f.ms])).toEqual([['conveyor', 22, 5000], ['A', 17, 100]]);
		// The trapdoor fires after the belt's pulse + wait: 1 + 5 + 1 s.
		expect(fireFrames(p)[1].t).toBeCloseTo(7);
	});

	it('fireOnlySchedule times a fires-only list like the replay; any pose means the arm plays it', () => {
		const s = fireOnlySchedule([fire('conveyor', { holdS: 1 }), fire('A', { holdS: 0.5 })]);
		expect(s).toEqual({ fires: [{ t: 0, pin: 22, ms: 600, solenoid: 'conveyor' }, { t: 1.6, pin: 17, ms: 100, solenoid: 'A' }], durationS: 2.2 });
		expect(fireOnlySchedule([kf('a', A), fire('A')])).toBeNull();
		expect(fireOnlySchedule([])).toBeNull();
	});

	it('cleanKeyframes keeps conveyor steps; only the belt may pulse past 2 s', () => {
		const belt = { poseId: '', holdS: 1, durationS: 0, easing: 'linear', fire: { solenoid: 'conveyor', pulseMs: 30000 } };
		expect(cleanKeyframes([belt])[0].fire).toEqual({ solenoid: 'conveyor', pulseMs: 30000 });
		expect(() => cleanKeyframes([{ ...belt, fire: { solenoid: 'A', pulseMs: 30000 } }])).toThrow(/20–2000 ms/);
		expect(() => cleanKeyframes([{ ...belt, fire: { solenoid: 'conveyor', pulseMs: 600001 } }])).toThrow(/20–600000 ms/);
		expect(() => cleanKeyframes([{ ...belt, fire: { solenoid: 'C', pulseMs: 100 } }])).toThrow(/conveyor belt/);
	});

	it('no fire steps → no fires field in the header (older recordings unchanged)', () => {
		const out = composeAnimationJsonl(buildPath([kf('a', A), kf('b', B)]), { jointNames: [], title: 't' });
		expect(JSON.parse(out.jsonl.split('\n')[0]).fires).toBeUndefined();
	});

	it('sequences: fire steps pass through, and the join runs from the last pose', () => {
		const flat = flattenSequence([
			{ name: 'Pick', keyframes: [kf('a', A)], join: { durationS: null, easing: 'ease' } },
			{ name: 'Drop', keyframes: [fire('A'), fire('B')], join: { durationS: null, easing: 'ease' } },
			{ name: 'Place', keyframes: [kf('b', B)], join: { durationS: 3, easing: 'linear' } }
		]);
		expect(flat.map((k) => k.name)).toEqual(['Pick · a', 'Drop · Fire A', 'Drop · Fire B', 'Place · b']);
		expect(flat[3]).toMatchObject({ durationS: 3, easing: 'linear', kind: 'join' });
	});

	it('cleanKeyframes keeps a fire step, allows a 0 s wait and refuses a negative one', () => {
		const [k] = cleanKeyframes([{ fire: { solenoid: 'B', pulseMs: 300 }, holdS: 0.8 }]);
		expect(k).toEqual({ poseId: '', holdS: 0.8, durationS: 0, easing: 'linear', fire: { solenoid: 'B', pulseMs: 300 } });
		expect(MIN_FIRE_WAIT_S).toBe(0);
		expect(cleanKeyframes([{ fire: { solenoid: 'conveyor', pulseMs: 600 }, holdS: 0 }])[0].holdS).toBe(0);
		expect(cleanKeyframes([{ fire: { solenoid: 'A', pulseMs: 100 }, holdS: 0 }])[0].holdS).toBe(0);
		expect(() => cleanKeyframes([{ fire: { solenoid: 'B', pulseMs: 300 }, holdS: -0.1 }])).toThrow(/wait/);
		expect(() => cleanKeyframes([{ fire: { solenoid: 'C', pulseMs: 300 }, holdS: 1 }])).toThrow(/solenoid/);
		expect(() => cleanKeyframes([{ fire: { solenoid: 'A', pulseMs: 5000 }, holdS: 1 }])).toThrow(/pulse/);
	});

	it('labels step counts', () => {
		expect(stepCountLabel([kf('a', A)])).toBe('1 pose');
		expect(stepCountLabel([kf('a', A), fire('A'), kf('b', B)])).toBe('2 poses · 1 fire');
	});
});

describe('step PID (2026-11-19)', () => {
	const frames = (jsonl: string) => jsonl.trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.event === 'frame');

	it('cleans a step: whole numbers in range, one entry per servo, blanks dropped', () => {
		expect(cleanStepGains([{ servo: 3, i: 0, d: '' }, { servo: 2, p: null }])).toEqual([{ servo: 3, i: 0 }]);
		expect(cleanStepGains([{ servo: 3, i: 2 }, { servo: 3, d: 30 }])).toEqual([{ servo: 3, i: 2, d: 30 }]);
		expect(cleanStepGains([])).toBeNull();
		expect(cleanStepGains(undefined)).toBeNull();
		expect(() => cleanStepGains([{ servo: 3, p: 0 }], 4)).toThrow(/step 4: Elbow P must be a whole number 1–64/);
		expect(() => cleanStepGains([{ servo: 3, i: 255 }])).toThrow(/0–254/);
		expect(() => cleanStepGains([{ servo: 3, i: 1.5 }])).toThrow(/whole number/);
		expect(() => cleanStepGains([{ servo: 7, i: 1 }])).toThrow(/servo 7/);
	});

	it('keeps gains through cleanKeyframes and labels them', () => {
		const [k] = cleanKeyframes([{ poseId: 'r6', holdS: 0.5, durationS: 1, easing: 'ease', gains: [{ servo: 3, i: 0 }, { servo: 2, d: 30, i: 1 }] }]);
		expect(k.gains).toEqual([{ servo: 2, d: 30, i: 1 }, { servo: 3, i: 0 }]);
		expect(stepGainsLabel(k.gains)).toBe('Shoulder D 30 I 1 · Elbow I 0');
		const [plain] = cleanKeyframes([{ poseId: 'r6', holdS: 0, durationS: 1, easing: 'ease' }]);
		expect('gains' in plain).toBe(false);
	});

	it('sets on the frame the move into the step starts and restores where its hold ends', () => {
		// a (start, hold 0.5) -> b (1 s in, hold 0.5, gains) -> c (1 s in)
		const p = buildPath([kf('a', A, { holdS: 0.5 }), kf('b', B, { holdS: 0.5, gains: [{ servo: 3, i: 0 }] }), kf('c', C)], { rateHz: 10 });
		const g = gainFrames(p);
		expect([...g.keys()]).toEqual([5, 20]);
		expect(g.get(5)).toEqual({ set: [{ id: 3, i: 0 }] });
		expect(g.get(20)).toEqual({ restore: true });
		const out = composeAnimationJsonl(p, { jointNames: [], title: 't' });
		expect(out.gainSteps).toBe(1);
		expect(JSON.parse(out.jsonl.split('\n')[0]).gain_steps).toBe(1);
		const f = frames(out.jsonl);
		expect(f[5].gains).toEqual({ set: [{ id: 3, i: 0 }] });
		expect(f[20].gains).toEqual({ restore: true });
		expect(f.filter((x) => x.gains).length).toBe(2);
	});

	it('one frame restores then sets when the next step has its own gains', () => {
		const p = buildPath([kf('a', A), kf('b', B, { gains: [{ servo: 3, i: 0 }] }), kf('c', C, { gains: [{ servo: 2, d: 30 }] })], { rateHz: 10 });
		const g = gainFrames(p);
		expect(g.get(0)).toEqual({ set: [{ id: 3, i: 0 }] });
		expect(g.get(10)).toEqual({ restore: true, set: [{ id: 2, d: 30 }] });
		expect(g.get(20)).toEqual({ restore: true });
	});

	it('a play without gains has no gains frames and no header field', () => {
		const out = composeAnimationJsonl(buildPath([kf('a', A), kf('b', B)]), { jointNames: [], title: 't' });
		expect(out.gainSteps).toBe(0);
		expect(out.jsonl).not.toContain('gain');
	});

	it('a sequence keeps each step its gains', () => {
		const flat = flattenSequence([
			{ name: 'one', keyframes: [kf('a', A), kf('b', B, { gains: [{ servo: 3, i: 0 }] })], join: { durationS: null, easing: 'ease' } },
			{ name: 'two', keyframes: [kf('c', C)], join: { durationS: null, easing: 'ease' } }
		]);
		expect(flat.filter((k) => k.gains).map((k) => k.name)).toEqual(['one · b']);
	});
});

describe('clampToJointLimits (pose editor caps, 2026-12-04)', () => {
	it('holds a nudge at the cap', () => {
		expect(clampToJointLimits(0, 3240, 3290)).toBe(3250);
		expect(clampToJointLimits(1, 900, 850)).toBe(880);
		expect(clampToJointLimits(5, 2110, 2060)).toBe(2100);
	});
	it('lets a value already past a cap stay or come back, never go further', () => {
		expect(clampToJointLimits(5, 2570, 2569)).toBe(2569);
		expect(clampToJointLimits(5, 2570, 2620)).toBe(2570);
		expect(clampToJointLimits(2, 3010, 3005)).toBe(3005);
		expect(clampToJointLimits(2, 2995, 3020)).toBe(3000);
	});
	it('caps the wrist roll at the servo limit 126 and at 2500', () => {
		expect(clampToJointLimits(4, 140, 90)).toBe(126);
		expect(clampToJointLimits(4, 2480, 2520)).toBe(2500);
	});
	it('lets a signed read below the cap only come back up', () => {
		expect(clampToJointLimits(4, -300, -310)).toBe(-300);
		expect(clampToJointLimits(4, -300, -250)).toBe(-250);
	});
});
