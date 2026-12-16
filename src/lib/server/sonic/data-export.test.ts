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
	{ index: 0, kind: 'idle', label: 'Idle', t0: 0, t1: 4 },
	{ index: 1, kind: 'motor', label: 'Motor Run', t0: 4, t1: 10 }
];

const anomaly = {
	id: 'a1',
	kind: 'tone' as const,
	t0: 5,
	t1: 5.5,
	t: 5.234,
	step: 1,
	stepLabel: 'Motor Run',
	fLo: 390.4,
	fHi: 410.6,
	deltaDb: 7.26,
	z: 4,
	severity: 'medium' as const,
	note: 'tone at 400 Hz'
};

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
					review: { status: 'verified', startS: 0.123, endS: 9.876, by: 'x', history: [] }
				},
				processedData: {
					analysis: { version: 2, durationS: 10, sampleRate: 48000, sourceRate: 48000, channels: 1, codec: 'alac', lossless: true, maxHz: 20000, microphone: 'Dayton iMM-6C' },
					fingerprint: fakeFingerprint(),
					windowAnalysis: {
						version: 1,
						window: { startS: 0.123, endS: 9.876 },
						alignment: { method: 'landmarks', gridS: 0.25, warp: [0, 1], offsetS: 0, scale: 1.0123, corr: 0.9, quality: 'good' },
						steps,
						anomalies: [anomaly],
						summary: { total: 1, bySeverity: { low: 0, medium: 1, high: 0 }, byKind: {}, stepsWithAnomalies: [1], referenceCount: 4, truncated: false }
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
		const m = stepMetrics(fakeFingerprint(), steps[1], [anomaly]);
		expect(m.bins).toBe(12);
		expect(m.durationS).toBe(6);
		expect(m.level.meanDb).toBe(-25.9); // mean of −30 … −21.75
		expect(m.level.maxDb).toBe(-21.7); // −21.75 rounds half up
		expect(m.level.p10Db).toBe(-29.2);
		expect(m.level.p90Db).toBe(-22.6);
		expect(m.level.stdDb).toBe(2.6);
		expect(m.medianDomHz).toBe(401);
		expect(m.bandsDb).toEqual([-40, -41, -42]);
		expect(m.anomalies).toEqual([
			{ kind: 'tone', t: 5.23, t0: 5, t1: 5.5, fLo: 390, fHi: 411, deltaDb: 7.3, severity: 'medium', note: 'tone at 400 Hz' }
		]);
	});
	it('leaves quiet steps without a dominant frequency or anomalies', () => {
		const m = stepMetrics(fakeFingerprint(), steps[0], [anomaly]);
		expect(m.level.meanDb).toBe(-60);
		expect(m.level.stdDb).toBe(0);
		expect(m.medianDomHz).toBeNull();
		expect(m.anomalies).toEqual([]);
	});
	it('falls back to the anomaly time when it has no step index', () => {
		const m = stepMetrics(fakeFingerprint(), steps[1], [{ ...anomaly, step: null }]);
		expect(m.anomalies).toHaveLength(1);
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
		expect(r.review).toEqual({ status: 'verified', startS: 0.12, endS: 9.88, reason: null });
		expect(r.overall.rmsDb).toBe(-35);
		expect(r.overall.flatness).toBe(0.123);
		expect(r.overall.tones).toEqual([{ hz: 400, db: -33.3 }]);
		expect(r.events).toEqual([{ startS: 4, endS: 10, peakDb: -21, meanDb: -25.6, domHz: 400 }]);
		expect(r.alignment).toEqual({ method: 'landmarks', scale: 1.01, corr: 0.9, quality: 'good' });
		expect(r.anomalySummary.total).toBe(1);
		expect(r.bandCentersHz).toHaveLength(3);
		expect(r.steps).toHaveLength(2);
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
		expect(r.steps).toEqual([]);
		expect(r.lossless).toBe(false);
	});
});
