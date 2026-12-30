import { describe, expect, it } from 'vitest';
import { checkProgram, CHECKER_VERSION } from '.';
import { buildHbGraph, concurrent, guardCovered, happensBefore, stepsConcurrent } from './happens-before';
import { buildVectorProgram, VECTOR_SPECS, type VectorProgramOptions } from '../__vectors__/build';
import type { CheckResult, Step, StepProgram } from '../types';

const CTX = { checkedAt: '2026-12-04T00:00:00.000Z' };
const base = (over: Partial<VectorProgramOptions> = {}): StepProgram =>
	buildVectorProgram({ ...VECTOR_SPECS['wax-3cart-fill-skip-fill'].options, ...over });

// ── program surgery ─────────────────────────────────────────────────────────
type Loc = { list: Step[]; i: number };
function locate(steps: Step[], id: string): Loc | null {
	for (let i = 0; i < steps.length; i++) {
		const s = steps[i];
		if (s.id === id) return { list: steps, i };
		if (s.type === 'ifDecision') {
			const f = locate(s.fill, id) ?? locate(s.skip, id);
			if (f) return f;
		}
	}
	return null;
}
function where(p: StepProgram, id: string): Loc {
	const l = locate(p.tracks.ot2, id) ?? locate(p.tracks.arm, id) ?? locate(p.safeStop, id);
	if (!l) throw new Error(`no step ${id}`);
	return l;
}
const get = <T extends Step['type']>(p: StepProgram, id: string, _t?: T) => {
	const l = where(p, id);
	return l.list[l.i] as Extract<Step, { type: T }>;
};
const remove = (p: StepProgram, id: string) => {
	const l = where(p, id);
	l.list.splice(l.i, 1);
};
const insertAfter = (p: StepProgram, id: string, ...steps: Step[]) => {
	const l = where(p, id);
	l.list.splice(l.i + 1, 0, ...steps);
};
const insertBefore = (p: StepProgram, id: string, ...steps: Step[]) => {
	const l = where(p, id);
	l.list.splice(l.i, 0, ...steps);
};

const rules = (r: CheckResult) => r.errors.map((e) => e.rule);
function expectError(p: StepProgram, rule: string, stepId?: string | null, message?: RegExp) {
	const r = checkProgram(p, CTX);
	const hit = r.errors.filter((e) => e.rule === rule && (stepId === undefined || e.stepId === stepId) && (!message || message.test(e.message)));
	expect(hit, `expected ${rule}${stepId ? ` at ${stepId}` : ''}; got ${JSON.stringify(r.errors)}`).not.toHaveLength(0);
	expect(r.ok).toBe(false);
	return r;
}

describe('checkProgram: passing programs', () => {
	const cases: [string, Partial<VectorProgramOptions>][] = [
		['3 carts wax chainGrab, all rows', {}],
		['2 carts wax no chainGrab, row V', { carts: 2, chainGrab: false, channels: { c: false, b: false, a: true } }],
		['2 carts wax arm-chute', { carts: 2, scanSource: 'arm-chute' }],
		['4 carts safe height', { carts: 4, liftMode: 'safeHeight' }],
		['1 cart no final home', { carts: 1, finalHome: false }],
		['24 carts, row V', { carts: 24, channels: { c: false, b: false, a: true } }]
	];
	for (const [name, over] of cases) {
		it(name, () => {
			const r = checkProgram(base(over), CTX);
			expect(r.errors).toEqual([]);
			expect(r.ok).toBe(true);
			expect(r.checkerVersion).toBe(CHECKER_VERSION);
			expect(r.checkedAt).toBe(CTX.checkedAt);
		});
	}
	it('summary: worst-case tips (probe retry), wax needed, seconds and step counts', () => {
		const r = checkProgram(base(), CTX);
		expect(r.summary.tipsWorstCase).toBe(2);
		// 3 carts × 12 holes (3 × 2.2 + 1.8 per row) + 50 µL dead volume
		expect(r.summary.waxNeededUl).toBeCloseTo(3 * 25.2 + 50, 6);
		expect(r.summary.plannedSeconds.ot2).toBeGreaterThan(60);
		expect(r.summary.plannedSeconds.arm).toBeGreaterThan(30);
		expect(r.summary.steps.ot2).toBeGreaterThan(50);
		expect(r.summary.steps.arm).toBeGreaterThan(10);
	});
});

describe('structure', () => {
	it('schema', () => {
		const p = base();
		(p as { schema: string }).schema = 'bims.step-program/0';
		expectError(p, 'schema');
	});
	it('structure.ids', () => {
		const p = base();
		get(p, 'ot2.c2.scan.read').id = 'ot2.c1.scan.read';
		expectError(p, 'structure.ids', 'ot2.c1.scan.read');
	});
	it('structure.track-types: an arm play on the OT-2 track, a pick-up on the arm track', () => {
		const p = base();
		insertAfter(p, 'ot2.start.lift', { ...get(p, 'arm.start.grab'), id: 'ot2.bad.play' });
		insertAfter(p, 'arm.start.wait-calibrated', { id: 'arm.bad.tip', label: 'Pick Up Tip', type: 'pickUpTip', well: 'next' });
		const r = expectError(p, 'structure.track-types', 'ot2.bad.play');
		expect(r.errors.some((e) => e.rule === 'structure.track-types' && e.stepId === 'arm.bad.tip')).toBe(true);
	});
	it('structure.labware: a well that is not in the rack; a tube model off the rack', () => {
		const p = base();
		get(p, 'ot2.start.park.tube', 'moveToWell').well = 'Z9';
		expectError(p, 'structure.labware', 'ot2.start.park.tube');
		const q = base();
		q.setup.tubeModel.rimZ += 2;
		expectError(q, 'structure.labware', null, /rim/);
	});
	it('structure.zones and structure.zone', () => {
		const p = base();
		p.zones = p.zones.filter((z) => z.name !== 'stage');
		expectError(p, 'structure.zones');
		const q = base();
		get(q, 'ot2.c1.fill.b1.h1.arrive', 'move').zone = 'tube';
		expectError(q, 'structure.zone', 'ot2.c1.fill.b1.h1.arrive');
	});
});

describe('signals', () => {
	it('signals.unique: a signal sent twice on one path', () => {
		const p = base();
		insertAfter(p, 'ot2.start.calibrated', { id: 'ot2.again', label: 'Signal', type: 'signal', name: 'calibrated' });
		expectError(p, 'signals.unique', 'ot2.again');
	});
	it('signals.unique: the same signal in both branches is fine (clear:i)', () => {
		expect(rules(checkProgram(base(), CTX))).not.toContain('signals.unique');
	});
	it('signals.matched: nothing sends it', () => {
		const p = base();
		insertAfter(p, 'arm.start.wait-calibrated', { id: 'arm.nope', label: 'Wait', type: 'waitFor', name: 'nope' });
		expectError(p, 'signals.matched', 'arm.nope', /Nothing sends/);
	});
	it('signals.matched: only sent on the same track', () => {
		const p = base();
		insertAfter(p, 'arm.start.wait-calibrated', { id: 'arm.self.sig', label: 'Signal', type: 'signal', name: 'self' }, { id: 'arm.self.wait', label: 'Wait', type: 'waitFor', name: 'self' });
		expectError(p, 'signals.matched', 'arm.self.wait', /same track/);
	});
	it('signals.matched: sent only in the fill branch, waited on every path', () => {
		const p = base();
		// the arm waits for filled:2 outside its branch: a skipped cart 2 never sends it
		insertBefore(p, 'arm.c2.decide', { id: 'arm.c2.badwait', label: 'Wait', type: 'waitFor', name: 'filled:2' });
		expectError(p, 'signals.matched', 'arm.c2.badwait', /every path/);
	});
	it('signals.deadlock: the tracks wait on each other', () => {
		const p = base();
		insertBefore(p, 'ot2.start.probe', { id: 'ot2.wait.arm', label: 'Wait', type: 'waitFor', name: 'armReady' });
		insertAfter(p, 'arm.start.wait-calibrated', { id: 'arm.ready', label: 'Signal', type: 'signal', name: 'armReady' });
		expectError(p, 'signals.deadlock', undefined, /Deadlock/);
	});
});

describe('variables', () => {
	it('vars.defined: the arm branches on a decision it never waited for', () => {
		const p = base();
		remove(p, 'arm.c2.wait-decided');
		expectError(p, 'vars.defined', 'arm.c2.decide', /cart\.2\.decision/);
	});
	it('vars.defined: an adjusted move before the probe', () => {
		const p = base();
		const arrive = get(p, 'ot2.c1.fill.b1.h1.arrive', 'move');
		insertBefore(p, 'ot2.start.probe', { ...arrive, id: 'ot2.early.move', to: { ...arrive.to, z: 150 } });
		expectError(p, 'vars.defined', 'ot2.early.move', /adjust/);
	});
	it('vars.defined: checkCart before its scan', () => {
		const p = base();
		remove(p, 'ot2.c2.scan.read');
		expectError(p, 'vars.defined', 'ot2.c2.check', /barcode/);
	});
	it('vars.names: a cart outside 1..carts', () => {
		const p = base();
		get(p, 'ot2.c3.check', 'checkCart').cart = 7;
		expectError(p, 'vars.names', 'ot2.c3.check');
	});
});

describe('motion', () => {
	it('bounds: a point off the deck', () => {
		const p = base();
		get(p, 'ot2.c1.scan.move', 'move').to.x = 500;
		expectError(p, 'bounds', 'ot2.c1.scan.move');
	});
	it('bounds: an adjusted hole near the edge counts the max adjust', () => {
		const p = base();
		p.bounds.max.x = 199.181 + 2; // X2 at x 199.181; the adjust may add 10
		expectError(p, 'bounds', 'ot2.c1.fill.b1.h1.arrive');
	});
	it('lift-rule: a planned move from the tube to the stage without a lift', () => {
		const p = base();
		remove(p, 'ot2.c1.fill.b1.h1.lift');
		expectError(p, 'lift-rule', 'ot2.c1.fill.b1.h1.arrive', /Lift before moving from tube to stage/);
	});
	it('lift-rule: a planned move low over the stage', () => {
		const p = base();
		get(p, 'ot2.c1.fill.b1.h2.hop', 'move').direct = false;
		expectError(p, 'lift-rule', 'ot2.c1.fill.b1.h2.hop', /low over the stage/);
	});
	it('lift-rule: a hop across rows', () => {
		const p = base({ carts: 1, channels: { c: false, b: true, a: true }, chainGrab: false });
		// rows W (h5 … h8) and V (h9 … h12), one batch each: make the arrival into row V a hop
		remove(p, 'ot2.c1.fill.b2.h9.lift');
		remove(p, 'ot2.c1.fill.b2.h9.delay-arriveSettle');
		get(p, 'ot2.c1.fill.b2.h9.arrive', 'move').direct = true;
		remove(p, 'ot2.c1.fill.b1.lift');
		remove(p, 'ot2.c1.fill.b1.blowout');
		remove(p, 'ot2.c1.fill.b2.aspirate');
		remove(p, 'ot2.c1.fill.b2.delay-afterAspirate');
		for (const s of ['settle.top', 'settle.delay-settle', 'settle.touch', 'settle.drip']) remove(p, `ot2.c1.fill.b2.${s}`);
		expectError(p, 'lift-rule', 'ot2.c1.fill.b2.h9.arrive', /row W to row V/);
	});
	it('lift-rule: a hop that dips below the hole height + 5', () => {
		const p = base();
		get(p, 'ot2.c1.fill.b1.h2.hop', 'move').to.z -= 2;
		expectError(p, 'lift-rule', 'ot2.c1.fill.b1.h2.hop', /below the hole height/);
	});
	it('lift-rule: a direct move between zones low', () => {
		const p = base();
		get(p, 'ot2.c1.scan.move', 'move').direct = true;
		remove(p, 'ot2.c1.scan.lift');
		expectError(p, 'lift-rule', 'ot2.c1.scan.move', /Direct move/);
	});
	it('lift-rule: no lift or home before the first move', () => {
		const p = base();
		remove(p, 'ot2.start.lift');
		expectError(p, 'lift-rule', 'ot2.start.pick', /first move/);
	});
	it('no start home: the program starts with its lift and checks OK', () => {
		const p = base();
		expect(p.tracks.ot2[0].id).toBe('ot2.start.lift');
		expect(checkProgram(p, { checkedAt: 'x' }).errors).toEqual([]);
	});
	it('structure.values: a touch tip speed or radius out of range', () => {
		const p = base();
		get(p, 'ot2.start.park.settle.touch', 'touchTip').speed = 90;
		expectError(p, 'structure.values', 'ot2.start.park.settle.touch', /speed must be 1 to 80/);
		const q = base();
		get(q, 'ot2.start.park.settle.touch', 'touchTip').radius = 2;
		expectError(q, 'structure.values', 'ot2.start.park.settle.touch', /radius must be 0\.1 to 1/);
	});
	it('safe-height: below the zone tops + 10', () => {
		const p = base({ liftMode: 'safeHeight' });
		get(p, 'ot2.c1.scan.lift', 'lift').toZ = 120;
		expectError(p, 'safe-height', 'ot2.c1.scan.lift', /below 139\.75/); // the scan zone's top (the scan tip end, 129.75) + 10
	});
	it('safe-height: the Y floor (tip calibrator Y) holds the lift and the move after it', () => {
		const ok = base({ liftMode: 'safeHeight' });
		expect(ok.safeTravelMinY).toBeTypeOf('number');
		expect(checkProgram(ok, CTX).errors.filter((e) => e.rule === 'safe-height')).toEqual([]);
		const p = base({ liftMode: 'safeHeight' });
		p.safeTravelMinY = 250; // above the scan point (y 244 in the vectors)
		expectError(p, 'safe-height', 'ot2.c1.scan.move', /below the safe travel Y floor 250/);
		const q = base({ liftMode: 'safeHeight' });
		delete q.safeTravelMinY;
		expectError(q, 'safe-height', 'ot2.c1.scan.lift', /needs a Y floor/);
	});
	it('safe-height: a safe lift while the arm may move is allowed (§14.23)', () => {
		const p = base({ liftMode: 'safeHeight' });
		get(p, 'ot2.c1.fill.b3.lift', 'lift').toZ = 140; // the withdraw follows filled:1 right after this lift
		expect(checkProgram(p, CTX).errors.filter((e) => /arm may move/.test(e.message))).toEqual([]);
	});
	it('speed', () => {
		const p = base();
		get(p, 'ot2.c1.scan.move', 'move').speed = 500;
		expectError(p, 'speed', 'ot2.c1.scan.move');
		const q = base();
		get(q, 'ot2.start.park.tube', 'moveToWell').speed = 0;
		expectError(q, 'speed', 'ot2.start.park.tube');
	});
});

describe('tips and liquid', () => {
	it('tip.state: no tip for the probe and the aspirate', () => {
		const p = base();
		remove(p, 'ot2.start.pick');
		const r = expectError(p, 'tip.state', 'ot2.start.probe');
		expect(r.errors.some((e) => e.rule === 'tip.state' && e.stepId === 'ot2.start.park.aspirate')).toBe(true);
	});
	it('tip.state: a pick-up with a tip on; a drop with none', () => {
		const p = base();
		insertAfter(p, 'ot2.start.pick', { id: 'ot2.tip2', label: 'Pick Up Tip', type: 'pickUpTip', well: 'next' });
		expectError(p, 'tip.state', 'ot2.tip2');
		const q = base();
		insertAfter(q, 'ot2.end.drop', { id: 'ot2.drop2', label: 'Drop Tip', type: 'dropTip' });
		expectError(q, 'tip.state', 'ot2.drop2');
	});
	it('tip.count: a warning when the rack may run out, an error when even a full rack is short', () => {
		const p = base();
		p.setup.firstTipIndex = 95;
		const r = checkProgram(p, CTX);
		expect(r.ok).toBe(true);
		expect(r.warnings.map((w) => w.rule)).toContain('tip.count');
		const q = base();
		q.setup.tiprackRefilled = true;
		q.setup.tipsInRack = 1;
		expectError(q, 'tip.count', null, /2 tips, 1 left/);
	});
	it('liquid.capacity', () => {
		const p = base();
		get(p, 'ot2.start.park.aspirate', 'aspirate').volume = 21.5;
		expectError(p, 'liquid.capacity', 'ot2.start.park.aspirate');
	});
	it('liquid.dispense: more than held (no remainder left after the drip-back)', () => {
		const p = base();
		get(p, 'ot2.start.park.aspirate', 'aspirate').volume = 8.4; // the batch only, no remainder
		expectError(p, 'liquid.dispense', 'ot2.c1.fill.b1.h4.dispense');
	});
	it('liquid.where: aspirate from another well; dispense over the tip rack', () => {
		const p = base();
		get(p, 'ot2.start.park.aspirate', 'aspirate').well = 'A1';
		expectError(p, 'liquid.where', 'ot2.start.park.aspirate');
		const q = base();
		insertAfter(q, 'ot2.start.park.settle.drip', { id: 'ot2.lift.x', label: 'Lift', type: 'lift' }, { id: 'ot2.to.rack', label: 'Rack', type: 'moveToWell', labware: 'tiprack', well: 'A1', origin: 'top', offset: { x: 0, y: 0, z: 10 } }, { id: 'ot2.bad.disp', label: 'Dispense', type: 'dispense', volume: 1, flowRate: 2, draw: true });
		expectError(q, 'liquid.where', 'ot2.bad.disp');
	});
	it('liquid.depth: the tube model says too deep (Wax Tube Too Low)', () => {
		const p = base();
		p.setup.tubeModel.maxDepthBelowRim = 30;
		expectError(p, 'liquid.depth', 'ot2.start.park.aspirate', /Wax Tube Too Low/);
		expect(rules(checkProgram(p, CTX))).toContain('liquid.depth');
	});
	it('liquid.depth: past the tube table', () => {
		const p = base();
		p.setup.sourceVolume = 2100;
		expectError(p, 'liquid.depth', 'ot2.start.park.aspirate', /past the tube table/);
	});
	it('depth: a descent deeper than 2.5 mm under the lowest hole rim (one hole, or every hole)', () => {
		const p = base();
		get(p, 'ot2.c1.fill.b1.h4.down', 'move').to.z -= 20;
		expectError(p, 'depth', 'ot2.c1.fill.b1.h4.down');
		const ot2Steps = (prog: StepProgram): Step[] => {
			const out: Step[] = [];
			const visit = (ss: Step[]) => ss.forEach((x) => (x.type === 'ifDecision' ? (visit(x.fill), visit(x.skip)) : out.push(x)));
			visit(prog.tracks.ot2);
			return out;
		};
		const q = base();
		for (const x of ot2Steps(q)) if (x.type === 'move' && x.id.endsWith('.down')) x.to.z -= 0.6;
		expectError(q, 'depth', 'ot2.c1.fill.b1.h1.down');
		const r = base();
		for (const x of ot2Steps(r)) if (x.type === 'move' && x.zone === 'stage') x.to.z -= 30;
		expectError(r, 'depth', 'ot2.c1.fill.b1.h1.arrive');
	});

	it('depth: the scan move below the scan height', () => {
		const p = base();
		get(p, 'ot2.c1.scan.move', 'move').to.z = 20;
		expectError(p, 'depth', 'ot2.c1.scan.move');
	});

	it('depth: tube moves past the floor clearance, past the max depth, or off the axis below the rim', () => {
		const touch = base();
		get(touch, 'ot2.c1.fill.b1.settle.touch', 'touchTip').vOffset = -40;
		expectError(touch, 'depth', 'ot2.c1.fill.b1.settle.touch');
		const drip = base();
		get(drip, 'ot2.c1.fill.b1.settle.drip', 'dispenseToWell').offset.z = -40;
		expectError(drip, 'depth', 'ot2.c1.fill.b1.settle.drip');
		const deep = base();
		get(deep, 'ot2.c1.fill.b1.settle.top', 'moveToWell').offset.z = -60;
		expectError(deep, 'depth', 'ot2.c1.fill.b1.settle.top');
		const side = base();
		get(side, 'ot2.c1.fill.b1.settle.top', 'moveToWell').offset.x = 3;
		expectError(side, 'depth', 'ot2.c1.fill.b1.settle.top', /axis/);
	});

	it('liquid.source: the dead volume would be eaten into', () => {
		const p = base();
		p.setup.sourceVolume = 60; // needs 50 + 75.6: the 5th hole of cart 1 takes it to 49
		expectError(p, 'liquid.source', 'ot2.c1.fill.b2.h5.dispense');
	});
});

describe('collision', () => {
	it('collision.arm-vs-stage: the withdraw without waiting for filled', () => {
		const p = base();
		remove(p, 'arm.c1.fill.wait-filled');
		expectError(p, 'collision.arm-vs-stage', 'arm.c1.fill.withdraw-grab', /low at the (scan|stage)/);
	});
	it('collision.arm-vs-stage: the calibrator is not guarded (§14.23), so a grab during the probe passes', () => {
		const p = base();
		get(p, 'arm.start.wait-calibrated', 'waitFor').name = 'early';
		insertAfter(p, 'ot2.start.pick', { id: 'ot2.early', label: 'Signal', type: 'signal', name: 'early' });
		expect(checkProgram(p, CTX).errors.filter((e) => e.rule === 'collision.arm-vs-stage')).toEqual([]);
	});
	it('collision.arm-vs-stage: the OT-2 may wait low in a stage hole while the arm plays (§14.23)', () => {
		const p = base();
		// filled:1 sent with the tip still down in X2, then the OT-2 waits there for the withdraw
		remove(p, 'ot2.c1.fill.filled');
		insertAfter(
			p,
			'ot2.c1.fill.b1.h1.dispense',
			{ id: 'ot2.c1.fill.filled', label: 'Signal', type: 'signal', name: 'filled:1' },
			{ id: 'ot2.c1.wait.withdrawn', label: 'Wait', type: 'waitFor', name: 'withdrawn:1' }
		);
		insertAfter(p, 'arm.c1.fill.withdraw-grab', { id: 'arm.c1.withdrawn', label: 'Signal', type: 'signal', name: 'withdrawn:1' });
		// §14.23: low in a hole at the stage is not a collision zone any more
		expect(checkProgram(p, CTX).errors.filter((e) => e.rule === 'collision.arm-vs-stage')).toEqual([]);
	});
	it('collision.arm-vs-stage: the OT-2 track may end low over the stage, not over the scan (§14.23)', () => {
		const p = base({ carts: 1 });
		const arrive = get(p, 'ot2.c1.fill.b1.h1.arrive', 'move');
		const end = p.tracks.ot2.findIndex((s) => s.id === 'ot2.end.done');
		p.tracks.ot2.splice(end, 0, { id: 'ot2.end.lift3', label: 'Lift', type: 'lift' }, { ...arrive, id: 'ot2.end.low', applyAdjust: false });
		expect(checkProgram(p, CTX).errors.filter((e) => e.rule === 'collision.arm-vs-stage')).toEqual([]);
		const q = base({ carts: 1 });
		const scan = get(q, 'ot2.c1.scan.move', 'move');
		const qend = q.tracks.ot2.findIndex((s) => s.id === 'ot2.end.done');
		q.tracks.ot2.splice(qend, 0, { id: 'ot2.end.lift3', label: 'Lift', type: 'lift' }, { ...scan, id: 'ot2.end.low' });
		expectError(q, 'collision.arm-vs-stage', null, /end low at the scan/);
	});
	it('collision.arm-vs-stage: the scan zone is protected like the stage (§14.10)', () => {
		const p = base();
		// a fire while the OT-2 is low at the scan position reading cart 1
		insertAfter(p, 'arm.start.on-stage', { id: 'arm.fire', label: 'Fire', type: 'fire', pin: 17, ms: 200 });
		expectError(p, 'collision.arm-vs-stage', 'arm.fire', /low at the scan \(ot2\.c1\.scan\.move\)/);
	});
	it('a fire step counts as arm motion', () => {
		const p = base();
		insertAfter(p, 'arm.start.on-stage', { id: 'arm.fire', label: 'Fire', type: 'fire', pin: 17, ms: 200 });
		expectError(p, 'collision.arm-vs-stage', 'arm.fire');
	});
});

describe('safe-stop and runner', () => {
	it('safe-stop: must drop the tip', () => {
		const p = base();
		remove(p, 'safe.drop');
		expectError(p, 'safe-stop', null, /drop the tip/);
	});
	it('safe-stop: must start with a lift (it may start low over the stage)', () => {
		const p = base();
		remove(p, 'safe.lift');
		expectError(p, 'safe-stop', undefined, /start with a lift/);
	});
	it('safe-stop: no liquid handling inside', () => {
		const p = base();
		p.safeStop.splice(2, 0, { id: 'safe.asp', label: 'Aspirate', type: 'aspirate', volume: 1, flowRate: 1, well: 'A3', depth: 'tubeModel', draw: true });
		expectError(p, 'safe-stop', 'safe.asp');
	});
	it('safe-stop: without the blow-out a wax tip is dropped full', () => {
		const p = base();
		remove(p, 'safe.blowout');
		expectError(p, 'safe-stop', 'safe.drop', /still holds wax/);
	});
	it('runner', () => {
		const p = base();
		p.runner = { lookahead: 0, armLinkLostMs: 100, armPiUrl: 'https://x' };
		const r = expectError(p, 'runner');
		expect(r.errors.filter((e) => e.rule === 'runner')).toHaveLength(3);
	});
	it('reagent fields: the held tube only in the Safe Stop, a bottom blow-out, a clamped model', () => {
		const p = base();
		for (const s of p.safeStop) {
			if (s.type === 'moveToWell' || s.type === 'blowOut') s.well = 'held';
			if (s.type === 'blowOut') Object.assign(s, { origin: 'bottom', offset: { x: 0, y: 0, z: 2.4 } });
		}
		expect(checkProgram(p, CTX).errors).toEqual([]);
		const q = base();
		get(q, 'ot2.end.tube', 'moveToWell').well = 'held';
		expectError(q, 'structure.labware', 'ot2.end.tube', /only in the Safe Stop/);
		// A clamped model carries the .py's own rim / bottom, not the rack's: no mismatch.
		const c = base();
		Object.assign(c.setup.tubeModel, { lookup: 'clamped', rimZ: c.setup.tubeModel.rimZ + 2 });
		expect(checkProgram(c, CTX).errors.filter((e) => /does not match the rack/.test(e.message))).toEqual([]);
	});
	it('reagent fields: a dispense names a tube that is not one; a tube list without volumes', () => {
		const p = base();
		get(p, 'ot2.c1.fill.b1.h1.dispense', 'dispense').source = 'D9';
		expectError(p, 'liquid.where', 'ot2.c1.fill.b1.h1.dispense', /not a tube/);
		const q = base();
		q.setup.tubeModels = [q.setup.tubeModel];
		expectError(q, 'structure.values', null, /no starting volume/);
	});
	it('a malformed program is refused, not thrown', () => {
		const p = base();
		(p.setup as { tubeModel: unknown }).tubeModel = undefined;
		expect(checkProgram(p, CTX).ok).toBe(false);
		expect(checkProgram({} as StepProgram, CTX).ok).toBe(false);
	});
});

describe('happens-before', () => {
	const p = base();
	const g = buildHbGraph(p.tracks);
	const n = (id: string) => g.byStepId.get(id)![0];
	it('program order and signal → waitFor', () => {
		expect(happensBefore(g, n('ot2.start.probe'), n('arm.start.grab'))).toBe(true);
		expect(happensBefore(g, n('arm.start.grab'), n('ot2.c1.scan.move'))).toBe(true);
		expect(happensBefore(g, n('ot2.c1.scan.move'), n('arm.start.grab'))).toBe(false);
	});
	it('across branches: the withdraw of cart 1 (fill) is before cart 2 scan in every scenario that runs both', () => {
		expect(happensBefore(g, n('arm.c1.fill.withdraw-grab'), n('ot2.c2.scan.move'))).toBe(true);
		expect(happensBefore(g, n('arm.c1.skip.fail'), n('ot2.c2.scan.move'))).toBe(true);
	});
	it('concurrency: the withdraw runs alongside the last blow-out and the park', () => {
		expect(stepsConcurrent(g, 'arm.c1.fill.withdraw-grab', 'ot2.c1.fill.b3.blowout')).toBe(true);
		expect(stepsConcurrent(g, 'arm.c1.fill.withdraw-grab', 'ot2.c1.fill.b3.h12.dispense')).toBe(false);
		// never in the same scenario
		expect(concurrent(g, n('arm.c1.skip.fail'), n('ot2.c1.fill.b3.blowout'))).toBe(false);
	});
	it('guardCovered', () => {
		expect(guardCovered({}, [{ 1: 'fill' }, { 1: 'skip' }])).toBe(true);
		expect(guardCovered({}, [{ 1: 'fill' }])).toBe(false);
		expect(guardCovered({ 1: 'fill' }, [{ 1: 'fill' }])).toBe(true);
		expect(guardCovered({}, [{ 1: 'fill', 2: 'fill' }, { 1: 'skip' }, { 2: 'skip' }])).toBe(true);
		expect(guardCovered({}, [{ 1: 'fill', 2: 'fill' }, { 1: 'skip' }])).toBe(false);
	});
});
