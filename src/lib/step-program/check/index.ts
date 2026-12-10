/**
 * Step Program safety check (STEP-PROGRAM-1 §11). Pure: program in, verdict out.
 * BIMS refuses to run a program whose check is not ok; the runner re-checks
 * the live state before every step (§7.6) for what a static check cannot see.
 *
 * Everything is computed from the program itself (no `zone` field is trusted):
 *  - the happens-before graph over both tracks and both branches of every
 *    ifDecision (./happens-before.ts) → signals, deadlock, variables, collision;
 *  - the OT-2 track walked over every path (./walk.ts) → bounds, lift rule,
 *    speeds, tips, liquid, Safe Stop.
 * Rule ids are the spec's; messages are short plain English.
 */
import { ARM_ONLY, HELD_WELL, OT2_ONLY, STEP_PROGRAM_SCHEMA } from '../types';
import { tubeModelsOf } from '../tube-model';
import type { CheckIssue, CheckResult, Step, StepProgram, StepType } from '../types';
import { buildHbGraph, concurrent, guardCovered, mayOverlap, type HbGraph } from './happens-before';
import { initialState, Ot2Walker, type Report, type WalkState } from './walk';
import { guardedZoneAt, hasWell, OT2_SLOT_ORIGINS, tipWells, wellPoint } from '../simulate/geometry';
import { nominalScenario, simulate } from '../simulate';

export const CHECKER_VERSION = 'step-checker/0.2.0';

export { buildHbGraph, concurrent, doneBeforeStart, happensBefore, guardCovered, guardsCompatible, mayOverlap, stepsConcurrent } from './happens-before';
export type { HbGraph, Guard } from './happens-before';

const ALL_TYPES: StepType[] = [...OT2_ONLY, ...ARM_ONLY, 'signal', 'waitFor', 'ifDecision', 'pausePoint', 'note', 'delay', 'cartOutcome'];
const ARM_MOTION = new Set<StepType>(['playArm', 'fire', 'conveyor']);
const SAFE_STOP_TYPES = new Set<StepType>(['lift', 'moveToWell', 'blowOut', 'dropTip', 'home', 'delay', 'note']);

class Issues {
	errors: CheckIssue[] = [];
	warnings: CheckIssue[] = [];
	private seen = new Set<string>();
	add(level: 'error' | 'warn', rule: string, stepId: string | null, message: string) {
		const k = `${level}|${rule}|${stepId}|${message}`;
		if (this.seen.has(k)) return;
		this.seen.add(k);
		(level === 'error' ? this.errors : this.warnings).push({ rule, stepId, message });
	}
	err = (rule: string, stepId: string | null, message: string) => this.add('error', rule, stepId, message);
	warn = (rule: string, stepId: string | null, message: string) => this.add('warn', rule, stepId, message);
}

/** Every step of a list, branches included, with the track it is on. */
function* allSteps(steps: Step[] | undefined): Generator<Step> {
	for (const s of steps ?? []) {
		yield s;
		if (s && s.type === 'ifDecision') {
			yield* allSteps(s.fill);
			yield* allSteps(s.skip);
		}
	}
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

export function checkProgram(program: StepProgram, ctx: { checkedAt: string }): CheckResult {
	const I = new Issues();
	const summary: CheckResult['summary'] = { tipsWorstCase: 0, waxNeededUl: 0, plannedSeconds: { ot2: 0, arm: 0 }, steps: { ot2: 0, arm: 0 } };
	const result = (): CheckResult => ({
		ok: I.errors.length === 0,
		errors: I.errors,
		warnings: I.warnings,
		checkerVersion: CHECKER_VERSION,
		checkedAt: ctx.checkedAt,
		summary
	});

	// ── schema / shape ─────────────────────────────────────────────────────
	if (!program || program.schema !== STEP_PROGRAM_SCHEMA) {
		I.err('schema', null, `Schema must be ${STEP_PROGRAM_SCHEMA}`);
		if (!program || !program.tracks || !program.setup) return result();
	}
	if (!Array.isArray(program.tracks?.ot2) || !Array.isArray(program.tracks?.arm) || !Array.isArray(program.safeStop)) {
		I.err('schema', null, 'Tracks and Safe Stop must be step lists');
		return result();
	}

	const ot2All = [...allSteps(program.tracks.ot2)];
	const armAll = [...allSteps(program.tracks.arm)];
	summary.steps = { ot2: ot2All.length, arm: armAll.length };

	// ── structure ─────────────────────────────────────────────────────────
	const ids = new Map<string, number>();
	for (const s of [...ot2All, ...armAll, ...allSteps(program.safeStop)]) {
		if (!s || typeof s.id !== 'string' || !s.id) {
			I.err('structure.ids', null, 'A step has no id');
			continue;
		}
		ids.set(s.id, (ids.get(s.id) ?? 0) + 1);
	}
	for (const [id, n] of ids) if (n > 1) I.err('structure.ids', id, `Step id used ${n} times`);

	let shapeOk = true;
	for (const [track, list] of [['ot2', ot2All], ['arm', armAll]] as const) {
		for (const s of list) {
			if (!s || !ALL_TYPES.includes(s.type)) {
				I.err('structure.track-types', s?.id ?? null, `Unknown step type ${String(s?.type)}`);
				shapeOk = false;
			} else if (track === 'arm' && OT2_ONLY.includes(s.type)) {
				I.err('structure.track-types', s.id, `${s.type} is an OT-2 step on the arm track`);
			} else if (track === 'ot2' && ARM_ONLY.includes(s.type)) {
				I.err('structure.track-types', s.id, `${s.type} is an arm step on the OT-2 track`);
			}
		}
	}
	if (!shapeOk) return result();

	try {
		checkRest(program, I, summary);
	} catch (e) {
		I.err('structure.values', null, `Program could not be checked: ${e instanceof Error ? e.message : String(e)}`);
	}
	return result();
}

function checkRest(program: StepProgram, I: Issues, summary: CheckResult['summary']) {
	checkLabware(program, I);
	checkSetupValues(program, I);

	// ── runner ────────────────────────────────────────────────────────────
	const r = program.runner;
	if (!r || !isInt(r.lookahead) || r.lookahead < 1 || r.lookahead > 8) I.err('runner', null, 'Lookahead must be 1 to 8');
	if (!r || !(Number(r.armLinkLostMs) >= 500)) I.err('runner', null, 'Arm link lost time must be at least 500 ms');
	if (!r || typeof r.armPiUrl !== 'string' || !/^http:\/\/[^\s/]+/.test(r.armPiUrl)) I.err('runner', null, 'Arm Pi URL must be http://');

	// ── variables: names ──────────────────────────────────────────────────
	const carts = program.meta?.carts;
	for (const s of [...allSteps(program.tracks.ot2), ...allSteps(program.tracks.arm)]) {
		const c = 'cart' in s ? (s as { cart?: unknown }).cart : undefined;
		if (c === undefined && s.type !== 'scanBarcode' && s.type !== 'checkCart' && s.type !== 'ifDecision' && s.type !== 'cartOutcome') continue;
		if (!isInt(c) || c < 1 || !isInt(carts) || c > carts) I.err('vars.names', s.id, `Cart ${String(c)} is not one of carts 1 to ${String(carts)}`);
	}

	// ── happens-before: signals, deadlock, variables ──────────────────────
	const g = buildHbGraph(program.tracks);
	checkSignals(g, I);
	checkVars(g, I);

	// ── the OT-2 track over every path ────────────────────────────────────
	const report: Report = (rule, stepId, message, level = 'error') => I.add(level, rule, stepId, message);
	const walker = new Ot2Walker(program, report);
	let finals: WalkState[] = [];
	try {
		finals = walker.walk(program.tracks.ot2, [initialState(program)]);
	} catch (e) {
		I.err('structure.values', null, `Program could not be walked: ${e instanceof Error ? e.message : String(e)}`);
	}

	// tips
	const tipsWorst = finals.reduce((m, s) => Math.max(m, s.tips), 0);
	summary.tipsWorstCase = tipsWorst;
	const su = program.setup;
	const left = su.tiprackRefilled ? su.tipsInRack : su.tipsInRack - Math.max(0, su.firstTipIndex);
	if (tipsWorst > left) {
		const msg = `Needs up to ${tipsWorst} tips, ${left} left in the rack`;
		if (su.tiprackRefilled) I.err('tip.count', null, msg);
		else I.warn('tip.count', null, msg);
	}
	const waxOut = finals.reduce((m, s) => Math.max(m, s.waxOut), 0);
	// Reagent: the liquid of every tube together, each with its dead volume.
	const deadVolumes = tubeModelsOf(su).reduce((m, t) => m + t.deadVolume, 0);
	summary.waxNeededUl = waxOut > 0 ? Math.round((waxOut + deadVolumes) * 1000) / 1000 : 0;
	if (finals.some((s) => s.tip)) I.warn('tip.state', null, 'The run can end with a tip on');

	// ── collision and Safe Travel Height ──────────────────────────────────
	checkCollision(program, g, walker, I);
	for (const s of finals) {
		const z = guardedZoneAt(program, s.pos);
		if (z) {
			I.err('collision.arm-vs-stage', null, `The OT-2 track can end low at the ${z}`);
			break;
		}
	}

	// ── Safe Stop from every reachable state ──────────────────────────────
	checkSafeStop(program, walker, I);

	// ── summary timing ────────────────────────────────────────────────────
	try {
		const sim = simulate(program, nominalScenario(program));
		for (const t of sim.timeline) {
			summary.plannedSeconds[t.track] = Math.max(summary.plannedSeconds[t.track], t.endS);
		}
	} catch {
		// timing is informative only
	}
}

function checkLabware(program: StepProgram, I: Issues) {
	const su = program.setup;
	for (const role of ['tiprack', 'tuberack'] as const) {
		const lw = su.labware?.filter((l) => l.role === role) ?? [];
		if (lw.length !== 1) {
			I.err('structure.labware', null, `Need exactly one ${role === 'tiprack' ? 'tip rack' : 'tube rack'}`);
			continue;
		}
		if (!OT2_SLOT_ORIGINS[lw[0].slot]) I.err('structure.labware', null, `Slot ${lw[0].slot} is not a deck slot`);
		const def = lw[0].definition as { wells?: unknown } | null;
		if (!def || typeof def !== 'object' || !def.wells) I.err('structure.labware', null, `${role === 'tiprack' ? 'Tip rack' : 'Tube rack'} has no definition`);
	}
	for (const tm of su.tubeModel ? tubeModelsOf(su) : [su.tubeModel]) {
		if (!hasWell(program, 'tuberack', tm?.well)) {
			I.err('structure.labware', null, `No ${tm?.lookup === 'clamped' ? '' : 'wax '}tube well ${tm?.well} in the tube rack`);
		} else if (tm.lookup !== 'clamped') {
			// A 'clamped' (reagent) model carries the .py's own fixed rim / bottom, not the rack's.
			const top = wellPoint(program, 'tuberack', tm.well, 'top');
			const bottom = wellPoint(program, 'tuberack', tm.well, 'bottom');
			if (top && Math.abs(top.z - tm.rimZ) > 0.01) I.err('structure.labware', null, `Tube rim z ${tm.rimZ} does not match the rack (${top.z.toFixed(2)})`);
			if (bottom && Math.abs(bottom.z - tm.bottomZ) > 0.01) I.err('structure.labware', null, `Tube bottom z ${tm.bottomZ} does not match the rack (${bottom.z.toFixed(2)})`);
		}
	}
	const wells = tipWells(program);
	if (!(su.tipsInRack > 0) || su.tipsInRack > wells.length) I.err('structure.labware', null, `Tips in rack ${su.tipsInRack} does not fit the rack's ${wells.length} wells`);
	const safeIds = new Set([...allSteps(program.safeStop)].map((s) => s?.id));
	for (const s of [...allSteps(program.tracks.ot2), ...allSteps(program.safeStop)]) {
		const check = (role: 'tiprack' | 'tuberack', well: string) => {
			if (well === HELD_WELL && role === 'tuberack' && (s.type === 'moveToWell' || s.type === 'blowOut')) {
				// The tube the tip last drew from: only the Safe Stop knows it.
				if (!safeIds.has(s.id)) I.err('structure.labware', s.id, `Well ${HELD_WELL} only in the Safe Stop`);
				return;
			}
			if (!hasWell(program, role, well)) I.err('structure.labware', s.id, `No well ${well} in the ${role === 'tiprack' ? 'tip rack' : 'tube rack'}`);
		};
		switch (s.type) {
			case 'moveToWell':
				check(s.labware, s.well);
				break;
			case 'pickUpTip':
				if (s.well !== 'next') check('tiprack', s.well);
				break;
			case 'aspirate':
			case 'park':
			case 'dispenseToWell':
			case 'blowOut':
				check('tuberack', s.well);
				break;
			case 'touchTip':
				check(s.labware, s.well);
				break;
		}
	}
	for (const name of ['stage', 'calibrator'] as const) {
		if (!program.zones?.some((z) => z.name === name)) I.err('structure.zones', null, `No ${name} zone`);
	}
}

function checkSetupValues(program: StepProgram, I: Issues) {
	const su = program.setup;
	const tm = su.tubeModel;
	const b = program.bounds;
	const fin = (...n: unknown[]) => n.every((x) => typeof x === 'number' && Number.isFinite(x));
	if (!fin(su.maxPerAspiration, su.tipCapacity, su.sourceVolume, su.firstTipIndex, su.tipsInRack)) I.err('structure.values', null, 'Setup numbers must be numbers');
	for (const m of tm ? tubeModelsOf(su) : [tm]) {
		if (!m || !fin(m.rimZ, m.bottomZ, m.coverMm, m.maxDepthBelowRim, m.minTipClearance, m.deadVolume) || !(m.rimZ > m.bottomZ)) {
			I.err('structure.values', null, 'Tube model numbers are not valid');
		}
		const keys = m?.table?.map((r) => r[0]) ?? [];
		if (keys.length < 2 || keys.some((k, i) => i > 0 && !(k > keys[i - 1])) || !m.table.every((r) => fin(r[0], r[1]))) {
			I.err('structure.values', null, 'Tube table must have rising volumes');
		}
		if (m && m.lookup !== undefined && m.lookup !== 'clamped') I.err('structure.values', null, 'Tube lookup must be clamped when given');
	}
	if (su.tubeModels) {
		const wells = su.tubeModels.map((m) => m?.well);
		if (new Set(wells).size !== wells.length) I.err('structure.values', null, 'A tube is listed twice');
		if (tm && !wells.includes(tm.well)) I.err('structure.values', null, 'The first tube must be one of the tubes');
		const vols = su.sourceVolumes ?? {};
		for (const m of su.tubeModels) {
			const v = vols[m?.well];
			if (!fin(v)) I.err('structure.values', null, `Tube ${m?.well} has no starting volume`);
			else if (v < m.deadVolume) I.err('liquid.source', null, `Tube ${m.well} starts below its dead volume`);
		}
	} else if (su.sourceVolumes) I.err('structure.values', null, 'Tube volumes need the tube list');
	if (!b || !fin(b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z) || !(b.min.x < b.max.x && b.min.y < b.max.y && b.min.z < b.max.z)) {
		I.err('bounds', null, 'Bounds are not valid');
	} else if (!(program.liftedZ <= b.max.z)) {
		I.err('bounds', null, 'Lifted Z is above the deck bounds');
	}
	if (!su.tubeModels && su.sourceVolume < (tm?.deadVolume ?? 0)) I.err('liquid.source', null, 'Wax tube starts below its dead volume');
}

function checkSignals(g: HbGraph, I: Issues) {
	for (const [name, es] of g.signalsByName) {
		const live = es.filter((e) => !g.nodes[e].dead);
		for (let i = 0; i < live.length; i++) {
			for (let j = i + 1; j < live.length; j++) {
				const a = g.nodes[live[i]];
				const b = g.nodes[live[j]];
				const both = Object.keys(a.guard).every((k) => b.guard[Number(k)] === undefined || b.guard[Number(k)] === a.guard[Number(k)]);
				if (both) I.err('signals.unique', b.step.id, `Signal "${name}" can be sent twice`);
			}
		}
	}
	for (const [w, es] of g.emitters) {
		const wn = g.nodes[w];
		if (wn.dead || wn.step.type !== 'waitFor') continue;
		const name = wn.step.name;
		const other = es.filter((e) => g.nodes[e].track !== wn.track && !g.nodes[e].dead);
		if (!es.length) {
			I.err('signals.matched', wn.step.id, `Nothing sends "${name}"`);
		} else if (!other.length) {
			I.err('signals.matched', wn.step.id, `"${name}" is only sent on the same track`);
		} else if (!guardCovered(wn.guard, other.map((e) => g.nodes[e].guard))) {
			I.err('signals.matched', wn.step.id, `"${name}" is not sent on every path to this wait`);
		}
	}
	if (g.cyclic.length) {
		const waits = g.cyclic.map((i) => g.nodes[i]).filter((n) => n.kind === 'step' && n.step.type === 'waitFor');
		const first = waits[0] ?? g.nodes[g.cyclic[0]];
		const names = [...new Set(waits.map((n) => (n.step.type === 'waitFor' ? n.step.name : '')))].slice(0, 4).join(', ');
		I.err('signals.deadlock', first.step.id, `Deadlock: the tracks wait on each other${names ? ` (${names})` : ''}`);
	}
}

/** vars.defined: every read is preceded by a write on every path. */
function checkVars(g: HbGraph, I: Issues) {
	const writers = new Map<string, number[]>();
	const w = (name: string, idx: number) => writers.set(name, [...(writers.get(name) ?? []), idx]);
	for (const n of g.nodes) {
		if (n.kind !== 'step' || n.dead) continue;
		const s = n.step;
		if (s.type === 'probeTip') w('adjust', n.idx);
		if (s.type === 'scanBarcode') w(`cart.${s.cart}.barcode`, n.idx);
		if (s.type === 'checkCart') w(`cart.${s.cart}.decision`, n.idx);
	}
	for (const n of g.nodes) {
		if (n.kind !== 'step' || n.dead) continue;
		const s = n.step;
		const reads: string[] = [];
		if (s.type === 'move' && s.applyAdjust) reads.push('adjust');
		if (s.type === 'ifDecision') reads.push(`cart.${s.cart}.decision`);
		if (s.type === 'checkCart') reads.push(`cart.${s.cart}.barcode`);
		for (const v of reads) {
			const before = (writers.get(v) ?? []).filter((x) => g.mustBefore[n.idx].has(x));
			if (!guardCovered(n.guard, before.map((x) => g.nodes[x].guard))) {
				I.err('vars.defined', s.id, `${v} may be read before it is set`);
			}
		}
	}
}

function checkCollision(program: StepProgram, g: HbGraph, walker: Ot2Walker, I: Issues) {
	const armNodes = g.nodes.filter((n) => n.kind === 'step' && !n.dead && ARM_MOTION.has(n.step.type));
	const zoneNodes: { idx: number; zone: string }[] = [];
	for (const n of g.nodes) {
		if (n.kind !== 'step' || n.dead || n.track !== 'ot2') continue;
		const z = walker.facts.inZone.get(n.step.id);
		if (z) zoneNodes.push({ idx: n.idx, zone: z });
	}
	for (const a of armNodes) {
		// mayOverlap, not concurrent: an OT-2 waitFor low over the stage is low
		// for the whole wait, including while the arm plays the step that signals it.
		const hit = zoneNodes.find((z) => mayOverlap(g, a.idx, z.idx));
		if (hit) {
			I.err('collision.arm-vs-stage', a.step.id, `Arm may move while the OT-2 is low at the ${hit.zone} (${g.nodes[hit.idx].step.id})`);
		}
		// Safe Height travel while the arm plays is allowed since 2026-12-09 (§14.23): the arm only meets the OT-2 at the scanner.
	}
}

function checkSafeStop(program: StepProgram, walker: Ot2Walker, I: Issues) {
	const steps = program.safeStop;
	for (const s of allSteps(steps)) {
		if (!SAFE_STOP_TYPES.has(s.type)) I.err('safe-stop', s.id, `${s.type} is not allowed in Safe Stop`);
	}
	const motions = steps.filter((s) => s.type !== 'delay' && s.type !== 'note');
	if (!motions.length || (motions[0].type !== 'lift' && motions[0].type !== 'home')) {
		I.err('safe-stop', motions[0]?.id ?? null, 'Safe Stop must start with a lift');
	}
	if (!motions.some((s) => s.type === 'dropTip')) I.err('safe-stop', null, 'Safe Stop must drop the tip');
	if (!motions.length || motions[motions.length - 1].type !== 'home') I.err('safe-stop', null, 'Safe Stop must end with a home');
	if (!steps.every((s) => SAFE_STOP_TYPES.has(s.type))) return;

	const starts: WalkState[] = [initialState(program), ...walker.facts.stopStates.values()];
	for (const start of starts) {
		const report: Report = (rule, stepId, message) => I.err('safe-stop', stepId, `${message} (${rule})`);
		const w = new Ot2Walker(program, report, false);
		let st: WalkState = start;
		for (const s of steps) {
			if (s.type === 'blowOut' && !(st.tip && st.holding > 1e-9)) continue;
			if (s.type === 'dropTip' && !st.tip) continue;
			if (s.type === 'dropTip' && st.holding > 1e-9) I.err('safe-stop', s.id, 'Safe Stop drops a tip that still holds wax');
			st = w.step(s, st);
		}
		if (st.tip) I.err('safe-stop', null, 'Safe Stop can leave the tip on');
	}
}
