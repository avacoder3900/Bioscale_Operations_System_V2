import { describe, expect, it } from 'vitest';
import type { HoldHum, MotionAnalysis, MotionGroup } from './sonic-motion';
import {
	alignGroups,
	alignHoldHum,
	hasMotionTiming,
	holdHumByPause,
	linePath,
	median,
	niceTicks,
	patternMatches,
	pauseKeyForHum,
	pearson,
	pickReference,
	signed,
	timingSummaries,
	type MotionCompareRecording
} from './sonic-motion-compare';

/** g(id, t0, dur, gap) → a matched group; g(id, null) → unmatched. */
function g(id: number, t0: number | null, dur = 1, gap: number | null = 0.5, unheard: MotionGroup['unheard'] = null): MotionGroup {
	const matched = t0 != null;
	return {
		id,
		steps: [id],
		label: `Step ${id}`,
		t0,
		t1: matched ? t0 + dur : null,
		durationS: matched ? dur : null,
		expectedS: 1,
		gapBeforeS: matched ? gap : null,
		expectedGapS: 0.5,
		matched,
		unheard
	};
}

const hum = (t0: number, relDb: number): HoldHum => ({ t0, t1: t0 + 0.4, levelDb: -40 + relDb, relDb, harmonicsDb: [] });

function motion(groups: MotionGroup[], holdHum: HoldHum[] = []): MotionAnalysis {
	return {
		version: 1,
		at: '2026-12-16T00:00:00Z',
		check: { peakDbfs: -6, clippedSamples: 0, roomDb: -60, motionDb: -30, motionOverRoomDb: 30, hiss: [], problems: [] },
		window: null,
		segments: [],
		groups,
		steps: [],
		holdHum,
		matched: { groups: groups.filter((x) => x.matched).length, of: groups.filter((x) => !x.unheard).length }
	};
}

const rec = (id: string, m: MotionAnalysis): MotionCompareRecording => ({ id, label: id.toUpperCase(), spuUdi: null, recordedAt: null, motion: m });

describe('median', () => {
	it('handles odd, even, empty and junk', () => {
		expect(median([3, 1, 2])).toBe(2);
		expect(median([4, 1, 2, 3])).toBe(2.5);
		expect(median([])).toBeNull();
		expect(median([null, undefined, NaN, 5])).toBe(5);
	});
});

describe('pearson', () => {
	it('is 1 for a scaled copy and -1 for a mirror', () => {
		expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 10);
		expect(pearson([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 10);
	});
	it('skips nulls and needs 3 pairs with spread', () => {
		expect(pearson([1, null, 3, 5], [1, 9, 3, 5])).toBeCloseTo(1, 10);
		expect(pearson([1, 2], [1, 2])).toBeNull();
		expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
	});
});

describe('pickReference', () => {
	const a = rec('a', motion([]));
	const b = rec('b', motion([]));
	it('finds by id, falls back to the first', () => {
		expect(pickReference([a, b], 'b')).toBe(b);
		expect(pickReference([a, b], 'zz')).toBe(a);
		expect(pickReference([], 'a')).toBeNull();
	});
});

describe('alignGroups', () => {
	const ref = rec('ref', motion([g(1, 0, 1.0), g(2, 2, 2.0, 1.0), g(3, null, 1, null, 'After Recording')]));
	const other = rec('o', motion([g(1, 0.3, 1.1), g(2, null), g(3, 5, 0.8), g(4, 7, 1)]));

	it('rows are the union of group ids in order, differences are this-minus-reference', () => {
		const rows = alignGroups([ref, other], 'ref');
		expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4]);
		expect(rows[0].cells[0].diffS).toBeNull(); // reference itself
		expect(rows[0].cells[1].diffS).toBeCloseTo(0.1, 10);
		expect(rows[1].cells[1].diffS).toBeNull(); // other unmatched
		expect(rows[1].cells[0].gapBeforeS).toBe(1.0);
		expect(rows[2].cells[0].unheard).toBe('After Recording');
		expect(rows[2].cells[1].diffS).toBeNull(); // reference unmatched
		expect(rows[3].cells[0].present).toBe(false);
	});

	it('swaps sign when the reference changes', () => {
		const rows = alignGroups([ref, other], 'o');
		expect(rows[0].cells[0].diffS).toBeCloseTo(-0.1, 10);
		expect(rows[0].cells[1].diffS).toBeNull();
	});

	it('ignores recordings with no motion', () => {
		const broken = { ...rec('x', motion([])), motion: null as unknown as MotionAnalysis };
		const rows = alignGroups([broken, ref, other], 'ref');
		expect(rows[0].cells).toHaveLength(2);
	});
});

describe('timingSummaries', () => {
	it('reports matched counts and median absolute difference over shared groups', () => {
		const ref = rec('ref', motion([g(1, 0, 1), g(2, 2, 2), g(3, 5, 1)]));
		const o = rec('o', motion([g(1, 0, 1.2), g(2, 2, 1.9), g(3, null)]));
		const [s0, s1] = timingSummaries([ref, o], 'ref');
		expect(s0).toMatchObject({ matched: 3, of: 3, medianAbsDiffS: null, shared: 3 });
		expect(s1.matched).toBe(2);
		expect(s1.shared).toBe(2);
		expect(s1.medianAbsDiffS).toBeCloseTo(0.15, 10);
	});

	it('is null with nothing shared', () => {
		const ref = rec('ref', motion([g(1, null)]));
		const o = rec('o', motion([g(1, 0)]));
		expect(timingSummaries([ref, o], 'ref')[1].medianAbsDiffS).toBeNull();
		expect(hasMotionTiming(ref)).toBe(false);
		expect(hasMotionTiming(o)).toBe(true);
	});
});

describe('pauseKeyForHum', () => {
	const groups = [g(1, 0, 1), g(2, null), g(3, 3, 1), g(4, 6, 1)];
	it('is the last matched group ending at or before the hum', () => {
		expect(pauseKeyForHum(groups, { t0: 1.5 })).toBe(1); // group 2 unmatched, skipped
		expect(pauseKeyForHum(groups, { t0: 4 })).toBe(3); // edge: t1 === t0
		expect(pauseKeyForHum(groups, { t0: 9 })).toBe(4);
		expect(pauseKeyForHum(groups, { t0: -1 })).toBeNull();
		expect(pauseKeyForHum(null, { t0: 2 })).toBeNull();
	});
});

describe('holdHumByPause / alignHoldHum / patternMatches', () => {
	// Same pattern, other SPU runs 0.4 s later: pauses still line up by group id.
	const ref = rec('ref', motion([g(1, 0, 1), g(2, 3, 1), g(3, 6, 1), g(4, 9, 1)], [hum(1.5, 1), hum(4.5, -2), hum(7.5, 0.5), hum(10.5, 0.5)]));
	const late = rec('late', motion([g(1, 0.4, 1), g(2, 3.4, 1), g(3, 6.4, 1), g(4, 9.4, 1)], [hum(1.9, 2), hum(4.9, -4), hum(7.9, 1), hum(10.9, 1)]));
	const flip = rec('flip', motion([g(1, 0, 1), g(2, 3, 1), g(3, 6, 1), g(4, 9, 1)], [hum(1.5, -1), hum(4.5, 2), hum(7.5, -0.5), hum(10.5, -0.5)]));

	it('averages two hums in one pause', () => {
		const m = holdHumByPause(motion([g(1, 0, 1)], [hum(1.2, 1), hum(1.8, 3)]));
		expect(m.get(1)).toBe(2);
	});

	it('aligns pauses by group id and differences against the reference', () => {
		const rows = alignHoldHum([ref, late, flip], 'ref');
		expect(rows.map((r) => r.afterGroupId)).toEqual([1, 2, 3, 4]);
		expect(rows[0].label).toBe('After Step 1');
		expect(rows[1].cells[1].diffDb).toBeCloseTo(-2, 10);
		expect(rows[1].cells[0].diffDb).toBeNull();
	});

	it('correlates the pattern with the reference', () => {
		const [p0, p1, p2] = patternMatches([ref, late, flip], 'ref');
		expect(p0.r).toBeNull();
		expect(p1.r).toBeCloseTo(1, 10);
		expect(p1.shared).toBe(4);
		expect(p2.r).toBeCloseTo(-1, 10);
	});

	it('is null with too few shared pauses', () => {
		const short = rec('s', motion([g(1, 0, 1)], [hum(1.5, 0)]));
		expect(patternMatches([ref, short], 'ref')[1]).toMatchObject({ shared: 1, r: null });
	});
});

describe('chart helpers', () => {
	it('niceTicks covers the range and includes zero', () => {
		const t = niceTicks(-0.13, 0.42, 5);
		expect(t[0]).toBeLessThanOrEqual(-0.13);
		expect(t[t.length - 1]).toBeGreaterThanOrEqual(0.42);
		expect(t).toContain(0);
		expect(niceTicks(0, 0).length).toBeGreaterThan(1);
	});
	it('linePath breaks at nulls', () => {
		expect(linePath([{ x: 0, y: 0 }, { x: 1, y: 1 }, null, { x: 3, y: 3 }])).toBe('M0.0,0.0L1.0,1.0M3.0,3.0');
	});
	it('signed formats with a sign', () => {
		expect(signed(0.1234)).toBe('+0.12');
		expect(signed(-0.1)).toBe('−0.10');
		expect(signed(-0.001)).toBe('0.00');
		expect(signed(null)).toBe('—');
	});
});
