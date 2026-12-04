/**
 * Test support for the golden comparison (STEP-PROGRAM-1 §6.7). Not used by
 * the app.
 *
 *  - inputsFromFixture: the CompileInputs / CompileOptions the protocol mode
 *    sent for a recorded run (its run-time parameters + the labware it loaded).
 *  - expandOt2: a SMALL OT-2-only expansion of a program into robot commands,
 *    following the runner mapping (spec §7.2) and the .py's own bookkeeping
 *    (source_volume, holding, tube_depth_for). Builder A's simulate() is the
 *    real reference; the orchestrator switches the golden test to it at
 *    integration. This copy exists only so the compiler can be proved against
 *    the robot's recording before simulate() lands.
 *  - normalizeRecording / compareCommands: the recording side and the match.
 */
import type { ArmAnimationInput, CompileInputs } from '../index';
import type { CompileOptions, IfDecisionStep, Point3, Step, StepProgram } from '../../types';
import { tipWells } from '../labware';
import { TOUCH_TIP_RADIUS, TOUCH_TIP_SPEED_MM_S } from '../constants';

export interface GoldenFixture {
	runId: string;
	robot: { _id: string; name: string } | null;
	loop: { cycles: { index: number; chainedGrab: boolean }[] } | null;
	waxRun: { pipetteTipState?: { before?: { nextTipIndex?: number } } | null };
	runTimeParameters: Record<string, any>;
	decisions: Record<string, 'fill' | 'skip'>;
	barcodes: Record<string, string | null>;
	duplicatedPauses: number[];
	probe: { baseline: { x: number; y: number } | null; adjusts: { x: number; y: number }[] };
	labware: { slot: string; loadName: string; definition: unknown }[];
	commands: { seq: number; commandType: string; params: Record<string, any> }[];
}

export interface Cmd {
	commandType: string;
	params: Record<string, any>;
	/** The program step (expansion) or the recorded seq (recording). */
	from: string;
}

// ── Inputs ──────────────────────────────────────────────────────────────────

/** A stand-in arm animation (the golden comparison is OT-2 only). */
export function fakeAnimation(name: string, id: string, poses: number[][]): ArmAnimationInput {
	return {
		kind: 'move_set',
		id,
		name,
		keyframes: poses.map((positions, i) => ({ poseId: `${id}-p${i}`, name: `${name} ${i + 1}`, positions, holdS: 0, durationS: 1, easing: 'ease' as const }))
	};
}

export const FAKE_ARM = {
	grab: fakeAnimation('Grab', 'grab', [
		[2048, 1500, 2500, 2000, 2048, 1800],
		[2300, 1600, 2400, 2100, 2048, 2200]
	]),
	withdraw: fakeAnimation('Withdraw', 'withdraw', [
		[2300, 1600, 2400, 2100, 2048, 2200],
		[1800, 1500, 2600, 1900, 2048, 1800]
	]),
	fail: fakeAnimation('Fail', 'fail', [
		[2300, 1600, 2400, 2100, 2048, 2200],
		[1600, 1500, 2600, 1900, 2048, 1800]
	])
};

export function inputsFromFixture(f: GoldenFixture): { inputs: CompileInputs; options: CompileOptions; trackerTipIndex: number } {
	const p = f.runTimeParameters;
	const n = (k: string, d = 0) => (p[k] === undefined || p[k] === null ? d : Number(p[k]));
	const lw = (slot: string) => {
		const l = f.labware.find((x) => x.slot === slot);
		if (!l?.definition) throw new Error(`fixture has no labware in slot ${slot}`);
		return l;
	};
	const tip = lw('11');
	const tube = lw('10');
	const holeOffsets = Array.from({ length: 12 }, (_, i) => {
		const k = String(i + 1).padStart(2, '0');
		return { dx: n(`hole_${k}_dx`), dy: n(`hole_${k}_dy`), dz: n(`hole_${k}_dz`) };
	});
	const bims = n('bims_next_tip_index', -1);
	const inputs: CompileInputs = {
		robot: { id: f.robot?._id ?? 'robot', name: f.robot?.name ?? 'Robot', slot: /\b([A-Z]\d{2})\b/.exec(f.robot?.name ?? '')?.[1] ?? '' },
		cart: { x: n('arm_cart_x'), y: n('arm_cart_y'), z: n('arm_cart_z'), rotationDeg: n('arm_cart_rotation_deg', 90), holeOffsets },
		scan: { x: n('arm_scan_x'), y: n('arm_scan_y'), z: n('arm_scan_z') },
		dispenseDepth: n('dispense_depth', -1),
		channels: { c: !!p.row_pattern_0, b: !!p.row_pattern_1, a: p.row_pattern_2 === undefined ? true : !!p.row_pattern_2 },
		gateVolumes: { g1: n('vol_gate1', 1.6), g2: n('vol_gate2', 1.6), g3: n('vol_gate3', 1.6), g4: n('vol_gate4', 1.6) },
		calibrator: { x: n('cal_x'), y: n('cal_y'), zCal: n('z_cal'), maxTipAdjust: n('max_tip_adjust', 4), minTipClearance: n('min_tip_clearance', 1.5) },
		useTipCalibration: p.use_tip_calibration !== false,
		aspirateRemainder: n('aspirate_remainder', 11.5),
		// bims_native: the global offset (0 on every BIMS run) + each rack's own CALIB-5 offset.
		tiprack: {
			loadName: tip.loadName,
			definition: tip.definition,
			offset: { x: n('offset_x') + n('tiprack_offset_x'), y: n('offset_y') + n('tiprack_offset_y'), z: n('offset_z') + n('tiprack_offset_z') }
		},
		tuberack: {
			loadName: tube.loadName,
			definition: tube.definition,
			offset: { x: n('offset_x') + n('tuberack_offset_x'), y: n('offset_y') + n('tuberack_offset_y'), z: n('offset_z') + n('tuberack_offset_z') }
		},
		tip: { firstTipIndex: Math.max(0, bims), exact: !!p.bims_tip_exact && bims >= 0, refilled: !!p.tiprack_refilled },
		arm: FAKE_ARM,
		sources: { fixture: f.runId }
	};
	const options: CompileOptions = {
		carts: n('cartridges', 1),
		fluid: p.wax === false ? 'dry' : 'wax',
		liftMode: 'home',
		finalHome: true,
		chainGrab: !!f.loop?.cycles?.[0]?.chainedGrab,
		scanSource: 'ot2-scanner',
		lookahead: 1
	};
	return { inputs, options, trackerTipIndex: Number(f.waxRun?.pipetteTipState?.before?.nextTipIndex ?? 0) };
}

// ── The .py's tube model (source_height, tube_depth_for, park's fallback) ──

function sourceHeight(table: [number, number][], bottomZ: number, v: number): number {
	const keys = table.map((t) => t[0]);
	// bisect.bisect_left(keys, v), then the .py interpolates between [i] and [i+1] (extrapolating below the first key).
	let i = 0;
	while (i < keys.length && keys[i] < v) i++;
	const ratio = (v - keys[i]) / (keys[i + 1] - keys[i]);
	return bottomZ + table[i][1] + (table[i + 1][1] - table[i][1]) * ratio;
}

function tubeDepthFor(p: StepProgram, sourceVolume: number, aspirateVolume: number): number | null {
	const t = p.setup.tubeModel;
	const end = t.rimZ - sourceHeight(t.table, t.bottomZ, sourceVolume - aspirateVolume);
	if (end + t.coverMm > t.maxDepthBelowRim) return null;
	const floor = t.bottomZ + t.minTipClearance;
	let below = end + t.coverMm;
	if (t.rimZ - below < floor) below = t.rimZ - floor;
	return below;
}

// ── Expansion (OT-2 track only) ─────────────────────────────────────────────

export interface ExpandScenario {
	decisions: Record<number, 'fill' | 'skip'>;
	baseline: { x: number; y: number };
	probes: { xSteps: number | null; ySteps: number | null }[];
	trackerTipIndex: number;
}

const pyRound1 = (v: number) => Math.round(v * 10) / 10;

export function expandOt2(p: StepProgram, sc: ExpandScenario): { commands: Cmd[]; adjust: { x: number; y: number } } {
	const out: Cmd[] = [];
	const tips = tipWells(p.setup.labware.find((l) => l.role === 'tiprack')!.definition);
	let tipIndex = p.setup.tiprackRefilled ? 0 : p.setup.tipIndexExact ? p.setup.firstTipIndex : Math.max(sc.trackerTipIndex, p.setup.firstTipIndex);
	let adjust = { x: 0, y: 0 };
	let sv = p.setup.sourceVolume; // the .py's source_volume: minus what went into carts
	let holding = 0; // the .py's holding: the aspirated volume, minus dispenses into carts, 0 after a blow-out
	let probeNo = 0;
	const R = (step: Step) => step.id;
	const push = (commandType: string, params: Record<string, any>, step: Step) => out.push({ commandType, params, from: R(step) });
	const tubeLoc = (z: number) => ({ origin: 'top', offset: { x: 0, y: 0, z } });
	const mtc = (to: Point3, direct: boolean, step: Step, speed?: number) =>
		push('moveToCoordinates', { coordinates: { ...to }, forceDirect: direct, ...(speed !== undefined ? { speed } : {}) }, step);

	const probe = (step: Extract<Step, { type: 'probeTip' }>) => {
		if (!step.enabled) {
			adjust = { x: 0, y: 0 };
			return;
		}
		const sc1 = sc.probes[probeNo++];
		if (!sc1) throw new Error('scenario has no probe outcome');
		const { x: cx, y: cy, z } = step.calibrator;
		push('home', { axes: ['rightZ'] }, step);
		mtc({ x: cx, y: cy, z }, false, step);
		const sweep = (x0: number, y0: number, axis: 'x' | 'y', steps: number | null) => {
			mtc({ x: x0, y: y0, z }, true, step, 20);
			let shift = 0.1;
			let reached = false;
			let n = 0;
			while (!reached) {
				mtc(axis === 'x' ? { x: x0 - shift, y: y0, z } : { x: x0, y: y0 - shift, z }, true, step, 5);
				shift += 0.1;
				if (shift > 5) break;
				n += 1;
				reached = steps !== null && n >= steps;
			}
			return { ok: reached, shift };
		};
		const xr = sweep(cx - 0.6, cy - 6.5, 'x', sc1.xSteps);
		const xOffset = pyRound1(sc.baseline.x - xr.shift);
		let yOffset = 0;
		let yOk = false;
		if (xr.ok) {
			const yr = sweep(cx + 8.829, cy - 7.5, 'y', sc1.ySteps);
			yOk = yr.ok;
			yOffset = pyRound1(sc.baseline.y - yr.shift);
		}
		mtc({ x: cx + 2.0, y: cy + 1.0, z }, true, step, 20);
		mtc({ x: cx + 2.0, y: cy + 1.0, z: z + 20 }, true, step, 20);
		push('home', { axes: ['rightZ'] }, step);
		if (!xr.ok || !yOk || Math.abs(xOffset) > step.maxAdjust || Math.abs(yOffset) > step.maxAdjust) {
			throw new Error('this helper expands an accepted probe only (simulate() covers the retries)');
		}
		adjust = { x: xOffset, y: yOffset };
	};

	const run = (steps: Step[]) => {
		for (const s of steps) {
			switch (s.type) {
				case 'home':
					push('home', {}, s);
					break;
				case 'lift':
					if (s.toZ !== undefined) throw new Error('this helper expands full lifts only');
					push('home', { axes: ['rightZ'] }, s);
					break;
				case 'pickUpTip':
					push('pickUpTip', { wellName: s.well === 'next' ? tips[tipIndex] : s.well, wellLocation: { origin: 'top', offset: { x: 0, y: 0, z: 0 } } }, s);
					if (s.well === 'next') tipIndex += 1;
					break;
				case 'probeTip':
					probe(s);
					break;
				case 'move':
					mtc(s.applyAdjust ? { x: s.to.x + adjust.x, y: s.to.y + adjust.y, z: s.to.z } : s.to, s.direct, s, s.speed);
					break;
				case 'moveToWell':
					push('moveToWell', { wellName: s.well, wellLocation: { origin: s.origin, offset: { ...s.offset } } }, s);
					break;
				case 'aspirate': {
					const below = s.depth === 'tubeModel' ? tubeDepthFor(p, sv, s.volume) : s.depth.belowTop;
					if (below === null) throw new Error('Wax Tube Too Low');
					push('moveToWell', { wellName: s.well, wellLocation: tubeLoc(-below) }, s);
					if (s.draw) push('aspirateInPlace', { volume: s.volume, flowRate: s.flowRate }, s);
					holding = s.volume; // aspirate_batch() returns aspirate_volume, drawn or not
					break;
				}
				case 'dispense':
					if (s.draw) push('dispenseInPlace', { volume: s.volume, flowRate: s.flowRate }, s);
					sv -= s.volume;
					holding -= s.volume;
					break;
				case 'dispenseToWell':
					if (s.draw) push('dispense', { wellName: s.well, wellLocation: { origin: s.origin, offset: { ...s.offset } }, volume: s.volume, flowRate: s.flowRate }, s);
					break;
				case 'blowOut':
					if (s.draw) push('blowout', { wellName: s.well, wellLocation: tubeLoc(0), flowRate: s.flowRate }, s);
					holding = 0;
					break;
				case 'touchTip':
					push('touchTip', { wellName: s.well, wellLocation: tubeLoc(s.vOffset), radius: TOUCH_TIP_RADIUS, speed: TOUCH_TIP_SPEED_MM_S }, s);
					break;
				case 'park': {
					let below = tubeDepthFor(p, sv, Math.max(holding, s.remainder));
					if (below === null) below = p.setup.tubeModel.rimZ - (p.setup.tubeModel.bottomZ + p.setup.tubeModel.minTipClearance);
					push('moveToWell', { wellName: s.well, wellLocation: tubeLoc(-below) }, s);
					break;
				}
				case 'dropTip':
					push('moveToAddressableAreaForDropTip', { addressableAreaName: 'fixedTrash', offset: { x: 0, y: 0, z: 0 }, alternateDropLocation: true, ignoreTipConfiguration: true }, s);
					push('dropTipInPlace', {}, s);
					break;
				case 'delay':
					// Runner-local; compared against the run's waitForDuration commands.
					push('waitForDuration', { seconds: s.seconds }, s);
					break;
				case 'ifDecision': {
					const d = sc.decisions[(s as IfDecisionStep).cart];
					if (!d) throw new Error(`scenario has no decision for cart ${s.cart}`);
					run(d === 'fill' ? s.fill : s.skip);
					break;
				}
				default:
					// signal, waitFor, scanBarcode, checkCart, cartOutcome, note, pausePoint: no robot command.
					break;
			}
		}
	};
	run(p.tracks.ot2);
	return { commands: out, adjust };
}

// ── The recording side ──────────────────────────────────────────────────────

/** The handshake and setup commands (allowed differences, spec §6.7). */
export const IGNORED_RECORDED = new Set(['comment', 'waitForResume', 'loadLabware', 'loadPipette', 'reloadLabware']);

/**
 * The robot's commands as the runner would send them: `aspirate` at a well
 * location becomes moveToWell + aspirateInPlace (§7.2). A repeated pause (a
 * Movement Log quirk: the first entry after a resume logged as a copy of the
 * pause) becomes a 'lost' marker standing for at most one command.
 */
export function normalizeRecording(f: GoldenFixture): Cmd[] {
	const dup = new Set(f.duplicatedPauses ?? []);
	const out: Cmd[] = [];
	for (const c of f.commands) {
		const from = `seq ${c.seq}`;
		if (dup.has(c.seq)) {
			out.push({ commandType: 'lost', params: {}, from });
			continue;
		}
		if (IGNORED_RECORDED.has(c.commandType)) continue;
		const p = c.params ?? {};
		if (c.commandType === 'aspirate') {
			out.push({ commandType: 'moveToWell', params: { wellName: p.wellName, wellLocation: p.wellLocation, labwareId: p.labwareId }, from });
			out.push({ commandType: 'aspirateInPlace', params: { volume: p.volume, flowRate: p.flowRate }, from });
			continue;
		}
		out.push({ commandType: c.commandType, params: p, from });
	}
	return out;
}

/** Probe micro-moves (speed 5) are compared as a count and an end position (§6.7). */
export function collapseProbeSweeps(cmds: Cmd[]): Cmd[] {
	const out: Cmd[] = [];
	for (const c of cmds) {
		const micro = c.commandType === 'moveToCoordinates' && c.params.speed === 5;
		const last = out[out.length - 1];
		if (micro && last?.commandType === 'probeSweep') {
			last.params.count += 1;
			last.params.end = c.params.coordinates;
		} else if (micro) {
			out.push({ commandType: 'probeSweep', params: { count: 1, end: c.params.coordinates }, from: c.from });
		} else out.push(c);
	}
	return out;
}

const MM = 0.01;
const UL = 1e-6;

function near(a: unknown, b: unknown, tol: number): boolean {
	return Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) <= tol;
}

function pointNear(a: any, b: any): boolean {
	return !!a && !!b && near(a.x ?? 0, b.x ?? 0, MM) && near(a.y ?? 0, b.y ?? 0, MM) && near(a.z ?? 0, b.z ?? 0, MM);
}

function locNear(a: any, b: any): boolean {
	return !!a && !!b && a.origin === b.origin && pointNear(a.offset, b.offset);
}

/** Why an expanded command does not match a recorded one, or null when it does. */
export function mismatch(e: Cmd, r: Cmd): string | null {
	if (e.commandType !== r.commandType) return `commandType ${e.commandType} ≠ ${r.commandType}`;
	const a = e.params;
	const b = r.params;
	const bad = (what: string) => `${e.commandType} ${what}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
	switch (e.commandType) {
		case 'home':
			return JSON.stringify(a.axes ?? null) === JSON.stringify(b.axes ?? null) ? null : bad('axes');
		case 'moveToCoordinates':
			if (!pointNear(a.coordinates, b.coordinates)) return bad('coordinates');
			if (!!a.forceDirect !== !!b.forceDirect) return bad('forceDirect');
			if ((a.speed === undefined) !== (b.speed === undefined) || (a.speed !== undefined && !near(a.speed, b.speed, UL))) return bad('speed');
			return null;
		case 'probeSweep':
			return a.count === b.count && pointNear(a.end, b.end) ? null : bad('count / end');
		case 'moveToWell':
			return a.wellName === b.wellName && locNear(a.wellLocation, b.wellLocation) ? null : bad('location');
		case 'aspirateInPlace':
		case 'dispenseInPlace':
			return near(a.volume, b.volume, UL) && near(a.flowRate, b.flowRate, UL) ? null : bad('volume / flowRate');
		case 'dispense':
			return a.wellName === b.wellName && locNear(a.wellLocation, b.wellLocation) && near(a.volume, b.volume, UL) && near(a.flowRate, b.flowRate, UL) ? null : bad('location / volume / flowRate');
		case 'blowout':
			return a.wellName === b.wellName && locNear(a.wellLocation, b.wellLocation) && near(a.flowRate, b.flowRate, UL) ? null : bad('location / flowRate');
		case 'touchTip':
			return a.wellName === b.wellName && locNear(a.wellLocation, b.wellLocation) && near(a.radius, b.radius, UL) && near(a.speed, b.speed, UL) ? null : bad('location / radius / speed');
		case 'pickUpTip':
			return a.wellName === b.wellName && locNear(a.wellLocation, b.wellLocation) ? null : bad('well');
		case 'moveToAddressableAreaForDropTip':
			return a.addressableAreaName === b.addressableAreaName && pointNear(a.offset, b.offset) && !!a.alternateDropLocation === !!b.alternateDropLocation && !!a.ignoreTipConfiguration === !!b.ignoreTipConfiguration
				? null
				: bad('area');
		case 'dropTipInPlace':
			return null;
		case 'waitForDuration':
			return near(a.seconds, b.seconds, UL) ? null : bad('seconds');
		default:
			return bad('unknown command');
	}
}

/**
 * Walk both lists in order. A recorded 'lost' marker matches nothing when the
 * next recorded command already matches (the lost entry was a comment), else
 * exactly one expanded command. Returns the problems (empty = identical) and
 * how many expanded commands the lost markers stood for.
 */
export function compareCommands(expanded: Cmd[], recorded: Cmd[]): { problems: string[]; lostAbsorbed: string[] } {
	const problems: string[] = [];
	const lostAbsorbed: string[] = [];
	let i = 0;
	let j = 0;
	while (i < expanded.length && j < recorded.length) {
		const r = recorded[j];
		if (r.commandType === 'lost') {
			const next = recorded[j + 1];
			if (next && next.commandType !== 'lost' && !mismatch(expanded[i], next)) {
				j += 1;
				continue;
			}
			lostAbsorbed.push(`${r.from} ↔ ${expanded[i].from} (${expanded[i].commandType})`);
			i += 1;
			j += 1;
			continue;
		}
		const why = mismatch(expanded[i], r);
		if (why) {
			problems.push(`#${i} ${expanded[i].from} vs ${r.from}: ${why}`);
			if (problems.length > 10) break;
		}
		i += 1;
		j += 1;
	}
	while (j < recorded.length && recorded[j].commandType === 'lost') j += 1;
	if (i < expanded.length) problems.push(`expanded has ${expanded.length - i} more command(s), from ${expanded[i].from}`);
	if (j < recorded.length) problems.push(`recording has ${recorded.length - j} more command(s), from ${recorded[j].from}`);
	return { problems, lostAbsorbed };
}

/** The probe scenario as recorded: the number of 0.1 mm steps in each sweep (speed-5 moves between the speed-20 starts). */
export function recordedProbe(f: GoldenFixture): { xSteps: number; ySteps: number }[] {
	const out: { xSteps: number; ySteps: number }[] = [];
	let phase: 'none' | 'x' | 'y' | 'exit' = 'none';
	let cur = { xSteps: 0, ySteps: 0 };
	for (const c of f.commands) {
		if (c.commandType !== 'moveToCoordinates') continue;
		const sp = c.params?.speed;
		if (sp === 20) {
			if (phase === 'none') {
				phase = 'x';
				cur = { xSteps: 0, ySteps: 0 };
			} else if (phase === 'x') phase = 'y';
			else if (phase === 'y') {
				out.push(cur);
				phase = 'exit'; // the first exit move; the second (z + 20) follows
			} else phase = 'none';
		} else if (sp === 5 && phase === 'x') cur.xSteps += 1;
		else if (sp === 5 && phase === 'y') cur.ySteps += 1;
	}
	return out;
}
