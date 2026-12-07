/**
 * Teach-page edits of a compiled Step Program (STEP-PROGRAM-1 §10). Pure: a
 * program in, a new program out, or an error string. The caller re-checks the
 * result (checkProgram) and re-stamps it; nothing here decides safety beyond
 * "only these values may change, and they keep their type".
 *
 * Value edits: only the leaves listed in EDITABLE for the step's type; a
 * number stays a finite number, a string a string, a boolean a boolean, and
 * the leaf must already exist (no new fields).
 * Structure edits: delete / move up / move down a step within its list (an
 * ifDecision branch counts as its own list), insert a Pause Point, Note or
 * Delay after a step. Signals, waits, branches, cart checks and cart outcomes
 * are the program's skeleton and are never deleted or moved.
 */
import type { Step, StepProgram } from '$lib/step-program/types';
import { CONVEYOR_MAX_PULSE_MS, MAX_PULSE_MS, MIN_PULSE_MS } from '$lib/robot-arm/animation';
import type { StepEdit, StepStructureEdit } from './service';

/** Which dot paths of each step type the Teach page may change. `label` is editable on every step. */
export const EDITABLE: Partial<Record<Step['type'], readonly string[]>> = {
	lift: ['toZ'],
	park: ['remainder'],
	move: ['to.x', 'to.y', 'to.z', 'speed'],
	moveToWell: ['offset.x', 'offset.y', 'offset.z', 'speed'],
	aspirate: ['volume', 'flowRate'],
	dispense: ['volume', 'flowRate'],
	dispenseToWell: ['volume', 'flowRate', 'offset.x', 'offset.y', 'offset.z'],
	blowOut: ['flowRate'],
	touchTip: ['vOffset'],
	delay: ['seconds'],
	probeTip: ['maxAdjust'],
	scanBarcode: ['timeoutMs'],
	checkCart: ['timeoutMs', 'offline'],
	playArm: ['arrivalTolerance'],
	fire: ['ms'],
	conveyor: ['ms'],
	waitFor: ['timeoutS'],
	pausePoint: ['message'],
	note: ['text']
};

/** Allowed string values for string leaves that are enums. */
const ENUM_LEAVES: Record<string, readonly string[]> = { 'checkCart.offline': ['pause', 'skip'] };

/** The Protocol mode's arrival limit (robot-arm-animation.ts ARRIVAL_TOL_STEPS); a copy so this file stays pure. */
const ARRIVAL_TOL_STEPS = 150;

/**
 * Ranges a number leaf must stay inside ([min, max], minExclusive for "> min").
 * The checker proves motion, tips and liquid; these are the values it does not
 * judge, held to the limits the Protocol mode already has: the .py's own
 * add_parameters() bounds (max_tip_adjust 0.3–12, aspirate_remainder 0–18), the
 * Protocol mode's arrival limit (checkArrival, 150 steps), the Pi's pulse caps.
 * A leaf not listed here is left to the checker.
 */
export const NUMBER_RANGES: Record<string, { min: number; max: number; minExclusive?: boolean }> = {
	volume: { min: 0, max: 1000 },
	flowRate: { min: 0, max: 1000, minExclusive: true },
	speed: { min: 0, max: 400, minExclusive: true },
	seconds: { min: 0, max: 3600 },
	remainder: { min: 0, max: 18 },
	'probeTip.maxAdjust': { min: 0.3, max: 12 },
	timeoutMs: { min: 0, max: 600_000, minExclusive: true },
	timeoutS: { min: 0, max: 86_400, minExclusive: true },
	arrivalTolerance: { min: 1, max: ARRIVAL_TOL_STEPS },
	'fire.ms': { min: MIN_PULSE_MS, max: MAX_PULSE_MS },
	'conveyor.ms': { min: 1, max: CONVEYOR_MAX_PULSE_MS }
};

function rangeOf(type: string, path: string) {
	return NUMBER_RANGES[`${type}.${path}`] ?? NUMBER_RANGES[path] ?? null;
}

/** Never moved or deleted: the program's synchronisation and cart skeleton. */
export const FIXED_TYPES: ReadonlySet<Step['type']> = new Set(['signal', 'waitFor', 'ifDecision', 'checkCart', 'cartOutcome']);

type StepList = Step[];

/** Every list of steps on a track: the track itself and each ifDecision branch, recursively. */
function* lists(list: StepList): Generator<StepList> {
	yield list;
	for (const s of list) {
		if (s.type === 'ifDecision') {
			yield* lists(s.fill);
			yield* lists(s.skip);
		}
	}
}

/** The list holding step `id` on this track, and its index there. */
export function locate(track: StepList, id: string): { list: StepList; index: number } | null {
	for (const l of lists(track)) {
		const index = l.findIndex((s) => s.id === id);
		if (index >= 0) return { list: l, index };
	}
	return null;
}

function trackOf(program: StepProgram, track: StepEdit['track']): StepList | null {
	if (track === 'safeStop') return program.safeStop;
	if (track === 'ot2' || track === 'arm') return program.tracks[track];
	return null;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Apply value edits; returns the new program or an error string (nothing applied). */
export function applyValueEdits(program: StepProgram, edits: StepEdit[]): { program: StepProgram; changes: { stepId: string; path: string; from: unknown; to: unknown }[] } | { error: string } {
	if (!Array.isArray(edits) || edits.length === 0) return { error: 'No Changes' };
	if (edits.length > 500) return { error: 'Too Many Changes' };
	const next = clone(program);
	const changes: { stepId: string; path: string; from: unknown; to: unknown }[] = [];
	for (const e of edits) {
		const track = trackOf(next, e?.track);
		if (!track) return { error: 'Unknown Track' };
		const at = locate(track, String(e.stepId ?? ''));
		if (!at) return { error: `Step Not Found: ${e.stepId}` };
		const step = at.list[at.index] as unknown as Record<string, unknown>;
		const type = step.type as Step['type'];
		const path = String(e.path ?? '');
		if (path !== 'label' && !(EDITABLE[type] ?? []).includes(path)) return { error: `Not Editable: ${type} ${path}` };
		const keys = path.split('.');
		let holder: Record<string, unknown> = step;
		for (const k of keys.slice(0, -1)) {
			const v = holder[k];
			if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: `Not Editable: ${type} ${path}` };
			holder = v as Record<string, unknown>;
		}
		const leaf = keys[keys.length - 1];
		const old = holder[leaf];
		let value = e.value;
		const optionalNumber = old === undefined && ['toZ', 'speed', 'timeoutS'].includes(leaf);
		if (old === undefined && !optionalNumber) return { error: `Not Editable: ${type} ${path}` };
		if (typeof old === 'number' || optionalNumber) {
			const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
			if (!Number.isFinite(n)) return { error: `Not A Number: ${path}` };
			const range = rangeOf(type, path);
			if (range && ((range.minExclusive ? n <= range.min : n < range.min) || n > range.max)) {
				return { error: `Out Of Range: ${path} ${range.minExclusive ? 'Above' : 'From'} ${range.min} To ${range.max}` };
			}
			value = n;
		} else if (typeof old === 'string') {
			if (typeof value !== 'string') return { error: `Not Text: ${path}` };
			value = value.trim();
			if (path === 'label' && !value) return { error: 'Label Required' };
			if ((value as string).length > 200) return { error: `Too Long: ${path}` };
			const allowed = ENUM_LEAVES[`${type}.${path}`];
			if (allowed && !allowed.includes(value as string)) return { error: `Not Allowed: ${path} ${value}` };
		} else if (typeof old === 'boolean') {
			if (typeof value !== 'boolean') return { error: `Not True Or False: ${path}` };
		} else {
			return { error: `Not Editable: ${type} ${path}` };
		}
		if (old !== value) {
			holder[leaf] = value;
			changes.push({ stepId: String(step.id), path, from: old ?? null, to: value });
		}
	}
	return { program: next, changes };
}

const INSERTABLE = new Set(['pausePoint', 'note', 'delay']);
export const MAX_INSERT_DELAY_S = 3600;

/** Apply one structure edit; `newId` makes the inserted step's id unique. */
export function applyStructureEdit(program: StepProgram, edit: StepStructureEdit, newId: () => string): { program: StepProgram; summary: Record<string, unknown> } | { error: string } {
	if (!edit || typeof edit !== 'object') return { error: 'Unknown Edit' };
	const next = clone(program);
	const track = edit.track === 'ot2' || edit.track === 'arm' ? next.tracks[edit.track] : null;
	if (!track) return { error: 'Unknown Track' };

	if (edit.op === 'delete' || edit.op === 'moveUp' || edit.op === 'moveDown') {
		const at = locate(track, String(edit.stepId ?? ''));
		if (!at) return { error: `Step Not Found: ${edit.stepId}` };
		const step = at.list[at.index];
		if (FIXED_TYPES.has(step.type)) return { error: `Cannot ${edit.op === 'delete' ? 'Delete' : 'Move'} A ${step.type} Step` };
		if (edit.op === 'delete') {
			at.list.splice(at.index, 1);
			return { program: next, summary: { op: 'delete', track: edit.track, step: { id: step.id, type: step.type, label: step.label } } };
		}
		const j = edit.op === 'moveUp' ? at.index - 1 : at.index + 1;
		if (j < 0 || j >= at.list.length) return { error: edit.op === 'moveUp' ? 'Already First' : 'Already Last' };
		const other = at.list[j];
		if (FIXED_TYPES.has(other.type)) return { error: `Cannot Move Past A ${other.type} Step` };
		at.list[at.index] = other;
		at.list[j] = step;
		return { program: next, summary: { op: edit.op, track: edit.track, stepId: step.id, swappedWith: other.id } };
	}

	if (edit.op === 'insertAfter') {
		const s = edit.step;
		if (!s || !INSERTABLE.has(s.type)) return { error: 'Only A Pause Point, Note Or Delay Can Be Inserted' };
		const label = String(s.label ?? '').trim();
		if (!label) return { error: 'Label Required' };
		if (label.length > 200) return { error: 'Label Too Long' };
		const at = locate(track, String(edit.afterStepId ?? ''));
		if (!at) return { error: `Step Not Found: ${edit.afterStepId}` };
		const after = at.list[at.index];
		const id = `${after.id}.ins-${newId()}`;
		let step: Step;
		if (s.type === 'delay') {
			const seconds = Number(s.seconds);
			if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_INSERT_DELAY_S) return { error: `Delay Must Be 0 To ${MAX_INSERT_DELAY_S} s` };
			step = { id, label, group: after.group, type: 'delay', seconds };
		} else if (s.type === 'pausePoint') {
			const message = String(s.message ?? label).trim().slice(0, 200);
			step = { id, label, group: after.group, type: 'pausePoint', message };
		} else {
			const text = String(s.text ?? label).trim().slice(0, 500);
			step = { id, label, group: after.group, type: 'note', text };
		}
		if (step.group === undefined) delete (step as { group?: string }).group;
		at.list.splice(at.index + 1, 0, step);
		return { program: next, summary: { op: 'insertAfter', track: edit.track, afterStepId: after.id, step } };
	}
	return { error: 'Unknown Edit' };
}
