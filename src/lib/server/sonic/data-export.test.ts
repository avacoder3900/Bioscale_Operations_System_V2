import { describe, it, expect } from 'vitest';
import { bandCentersHz, binRange, exportRecording, stepMetrics } from './data-export';

/** 10 s at 0.5 s bins: 0–4 s quiet (−60), 4–10 s running (−30 … −21), 3 bands. */
function fakeFingerprint() {
	const n = 20;
	const levelDb = Array.from({ length: n }, (_, i) => (i < 8 ? -60 : -30 + (i - 8) * 0.75));
	const domHz = Array.from({ length: n }, (_, i) => (i < 8 ? null : 400 + (i % 2)));
	const bands = Array.from({ length: n }, (_, i) => (i < 8 ? [-70, -71, -72] : [-40, -41.04, -42]));
	return {
		durationS: 10,
		sampleRate: 48000,
		envDb: new Array(200).fill(-50),
		binS: 0.5,
		levelDb,
		domHz,
		bands,
		psdDb: [-100.04, -90.06, -80],
		psdHzStep: 5.86,
		lossless: true,
		maxHz: 20000,
		summary: {
			rmsDb: -35.04,
			peakDbfs: -12.26,
			noiseFloorDb: -61,
			centroidHz: 812.4,
			rolloffHz: 3010.6,
			flatness: 0.12345,
			bandLevels: [-40, -45, -50, -60, -70],
			tones: [[400.4, -33.33]] as [number, number][]
		},
		events: [[4, 10, -21, -25.56, 400.2]] as [number, number, number, number, number | null][]
	};
}

const steps = [
	{ index: 1, kind: 'delay', label: 'Wait 4.0 s', short: 'Wait 4.0 s', t0: 0, t1: 4, measured: false },
	{ index: 2, kind: 'move', label: 'Move 2000 µm', short: 'Move +2000 µm', t0: 4, t1: 10, measured: true }
];

function fakeSession(extra: Record<string, unknown> = {}) {
	return {
		_id: 'sess1',
		type: 'sonic',
		spuUdi: 'SPU-0217',
		spuId: 'spu1',
		createdAt: new Date('2026-12-14T10:00:00Z'),
		results: [
			{
				rawData: {
					fileName: '0217.m4a',
					notes: 'bench',
					via: 'upload',
					review: { status: 'unusable', reason: 'door slam', by: 'x', history: [] }
				},
				processedData: {
					analysis: { version: 2, durationS: 10, sampleRate: 48000, sourceRate: 48000, channels: 1, codec: 'alac', lossless: true, maxHz: 20000, microphone: 'Dayton iMM-6C' },
					fingerprint: fakeFingerprint(),
					motion: {
						version: 1,
						at: '2026-12-16T10:00:00.000Z',
						check: { peakDbfs: -12.26, clippedSamples: 0, roomDb: -60.04, motionDb: -30.06, motionOverRoomDb: 29.98, hiss: [{ t0: 1.234, t1: 2.345, riseDb: 3.33 }], problems: ['Room Hiss'] },
						window: { startS: 4.001, endS: 9.999 },
						segments: [{ t0: 4, t1: 10, levelDb: 30 }],
						groups: [{ id: 1, steps: [2], label: 'Step 2', t0: 4.004, t1: 9.996, durationS: 5.992, expectedS: 6.0012, gapBeforeS: null, expectedGapS: 4, matched: true }],
						steps,
						holdHum: [{ t0: 0.5, t1: 3.5, levelDb: -48.26, relDb: 0.04, harmonicsDb: [-50.04, -55.06] }],
						matched: { groups: 1, of: 1 }
					},
					spectrogram: { fileId: 'big' }
				},
				...extra
			}
		]
	};
}

describe('binRange', () => {
	it('takes bins whose midpoint is inside the span', () => {
		expect(binRange(0.5, 20, 0, 4)).toEqual([0, 8]);
		expect(binRange(0.5, 20, 4, 10)).toEqual([8, 20]);
		expect(binRange(0.5, 20, 1.1, 2.1)).toEqual([2, 4]);
	});
	it('gives a short span the bin holding its midpoint', () => {
		expect(binRange(0.5, 20, 1.05, 1.2)).toEqual([2, 3]);
	});
	it('clamps to the series and handles empty spans', () => {
		expect(binRange(0.5, 20, 8, 30)).toEqual([16, 20]);
		expect(binRange(0.5, 20, 5, 5)).toEqual([0, 0]);
		expect(binRange(0.5, 20, 40, 50)).toEqual([0, 0]);
	});
});

describe('bandCentersHz', () => {
	it('labels 1/3-octave bands by their geometric centre', () => {
		const c = bandCentersHz(23);
		expect(c).toHaveLength(23);
		expect(c[0]).toBe(112);
		expect(c[22]).toBeGreaterThan(17000);
	});
});

describe('stepMetrics', () => {
	it('aggregates level, dominant frequency, and bands over the step', () => {
		const m = stepMetrics(fakeFingerprint(), steps[1]);
		expect(m.bins).toBe(12);
		expect(m.durationS).toBe(6);
		expect(m.measured).toBe(true);
		expect(m.short).toBe('Move +2000 µm');
		expect(m.level.meanDb).toBe(-25.9); // mean of −30 … −21.75
		expect(m.level.maxDb).toBe(-21.7); // −21.75 rounds half up
		expect(m.level.p10Db).toBe(-29.2);
		expect(m.level.p90Db).toBe(-22.6);
		expect(m.level.stdDb).toBe(2.6);
		expect(m.medianDomHz).toBe(401);
		expect(m.bandsDb).toEqual([-40, -41, -42]);
	});
	it('leaves quiet steps without a dominant frequency', () => {
		const m = stepMetrics(fakeFingerprint(), steps[0]);
		expect(m.level.meanDb).toBe(-60);
		expect(m.level.stdDb).toBe(0);
		expect(m.medianDomHz).toBeNull();
		expect(m.measured).toBe(false);
	});
});

describe('exportRecording', () => {
	it('builds a compact summary record without raw series', () => {
		const r = exportRecording(fakeSession()) as any;
		expect(r.id).toBe('sess1');
		expect(r.spuUdi).toBe('SPU-0217');
		expect(r.recordedAt).toBe('2026-12-14T10:00:00.000Z');
		expect(r.microphone).toBe('Dayton iMM-6C');
		expect(r.codec).toBe('alac');
		expect(r.lossless).toBe(true);
		expect(r.unusable).toEqual({ reason: 'door slam' });
		expect(r.overall.rmsDb).toBe(-35);
		expect(r.overall.flatness).toBe(0.123);
		expect(r.overall.tones).toEqual([{ hz: 400, db: -33.3 }]);
		expect(r.events).toEqual([{ startS: 4, endS: 10, peakDb: -21, meanDb: -25.6, domHz: 400 }]);
		expect(r.motionVersion).toBe(1);
		expect(r.window).toEqual({ startS: 4, endS: 10 });
		expect(r.check).toEqual({ peakDbfs: -12.3, clippedSamples: 0, roomDb: -60, motionDb: -30.1, motionOverRoomDb: 30, hiss: [{ t0: 1.23, t1: 2.35, riseDb: 3.3 }], problems: ['Room Hiss'] });
		expect(r.matched).toEqual({ groups: 1, of: 1 });
		expect(r.groups).toEqual([{ id: 1, steps: [2], label: 'Step 2', t0: 4, t1: 10, durationS: 5.99, expectedS: 6, gapBeforeS: null, expectedGapS: 4, matched: true }]);
		expect(r.holdHum).toEqual([{ t0: 0.5, t1: 3.5, levelDb: -48.3, relDb: 0, harmonicsDb: [-50, -55.1] }]);
		expect(r.bandCentersHz).toHaveLength(3);
		expect(r.steps).toHaveLength(2);
		expect(r.steps.map((x: any) => x.measured)).toEqual([false, true]);
		expect(JSON.stringify(r)).not.toContain('anomal');
		expect(r.series).toBeUndefined();
		expect(JSON.stringify(r)).not.toContain('spectrogram');
	});
	it('adds the raw series with detail full', () => {
		const r = exportRecording(fakeSession(), { detail: 'full' }) as any;
		expect(r.series.binS).toBe(0.5);
		expect(r.series.levelDb).toHaveLength(20);
		expect(r.series.domHz[0]).toBeNull();
		expect(r.series.bandsDb[10]).toEqual([-40, -41, -42]);
		expect(r.series.psdDb).toEqual([-100, -90.1, -80]);
		expect(r.series.psdHzStep).toBe(5.86);
	});
	it('copes with an unanalysed recording', () => {
		const r = exportRecording({ _id: 'x', type: 'sonic', results: [{ rawData: { fileName: 'a.m4a' }, processedData: { analysis: { error: 'too short' } } }] }) as any;
		expect(r.analysisError).toBe('too short');
		expect(r.overall).toBeNull();
		expect(r.steps).toBeNull();
		expect(r.lossless).toBe(false);
	});
	it('returns the motion fields as null for a recording analyzed before the motion analysis', () => {
		const old = fakeSession() as any;
		delete old.results[0].processedData.motion;
		old.results[0].processedData.windowAnalysis = { anomalies: [{ kind: 'click' }], summary: { total: 1 } };
		const r = exportRecording(old) as any;
		for (const k of ['check', 'matched', 'groups', 'holdHum', 'steps', 'window', 'motionVersion']) expect(r[k]).toBeNull();
		expect(r.overall.rmsDb).toBe(-35);
		expect(JSON.stringify(r)).not.toContain('anomal');
	});
});
