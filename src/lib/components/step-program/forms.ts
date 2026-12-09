/**
 * Form parsing for the Step Program pages (STEP-PROGRAM-1 §10). Pure: a field
 * reader in, a typed value or a short Title Case error out. The routes call
 * these and pass the result to $lib/server/step-program/service.
 */
import type { CompileOptions } from '$lib/step-program/types';
import { CART_CHECK_MAX_AGE_DEFAULT_S, CART_CHECK_MAX_AGE_MAX_S, CART_CHECK_MAX_AGE_MIN_S } from '$lib/step-program/cart-check';
import { LOOKAHEAD_DEFAULT } from '$lib/step-program/compile/constants';
import type { StepEdit, StepStructureEdit } from '$lib/server/step-program/service';

/** Reads one form field as a string, or null when absent. */
export type FieldReader = (name: string) => string | null;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const bad = <T>(error: string): Parsed<T> => ({ ok: false, error });

function intIn(raw: string | null, min: number, max: number): number | null {
	if (raw == null || raw.trim() === '') return null;
	const n = Number(raw);
	return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const isOn = (raw: string | null) => raw === 'on' || raw === 'true';

/** The New Step Program form → { robotId, name, options }. */
export function parseCompileForm(field: FieldReader): Parsed<{ robotId: string; name: string; options: CompileOptions }> {
	const name = (field('name') ?? '').trim();
	if (!name) return bad('Name Is Required');
	if (name.length > 120) return bad('Name Too Long');
	const robotId = (field('robotId') ?? '').trim();
	if (!robotId) return bad('Robot Is Required');
	const carts = intIn(field('carts'), 1, 24);
	if (carts == null) return bad('Carts Must Be 1 To 24');
	const fluid = field('fluid') || 'wax';
	if (fluid !== 'wax') return bad('Only Real Wax Runs');
	const liftMode = field('liftMode');
	if (liftMode !== 'home' && liftMode !== 'safeHeight') return bad('Lift Mode Must Be Home Or Safe Height');
	let safeTravelZ: number | undefined;
	if (liftMode === 'safeHeight') {
		const raw = field('safeTravelZ');
		const z = raw == null || raw.trim() === '' ? NaN : Number(raw);
		if (!Number.isFinite(z) || z <= 0) return bad('Safe Travel Z Is Required For Safe Height');
		safeTravelZ = z;
	}
	const scanSource = field('scanSource');
	if (scanSource !== 'ot2-scanner' && scanSource !== 'arm-chute') return bad('Scan Source Must Be OT-2 Scanner Or Arm Chute');
	const rawLookahead = field('lookahead');
	const lookahead = rawLookahead == null || rawLookahead.trim() === '' ? LOOKAHEAD_DEFAULT : intIn(rawLookahead, 1, 8);
	if (lookahead == null) return bad('Lookahead Must Be 1 To 8');
	// §14.22 Cart Check: Live (or no field, as before) adds nothing to the options.
	const cartCheck = field('cartCheck') ?? 'live';
	if (cartCheck !== 'live' && cartCheck !== 'prefetched') return bad('Cart Check Must Be Live Or Pre-fetched');
	let cartCheckMaxAgeS: number | undefined;
	if (cartCheck === 'prefetched') {
		const raw = field('cartCheckMaxAgeS');
		const age = raw == null || raw.trim() === '' ? CART_CHECK_MAX_AGE_DEFAULT_S : intIn(raw, CART_CHECK_MAX_AGE_MIN_S, CART_CHECK_MAX_AGE_MAX_S);
		if (age == null) return bad(`Snapshot Max Age Must Be ${CART_CHECK_MAX_AGE_MIN_S} To ${CART_CHECK_MAX_AGE_MAX_S} s`);
		cartCheckMaxAgeS = age;
	}
	const options: CompileOptions = {
		carts,
		fluid,
		liftMode,
		finalHome: isOn(field('finalHome')),
		chainGrab: isOn(field('chainGrab')),
		scanSource,
		lookahead
	};
	if (safeTravelZ !== undefined) options.safeTravelZ = safeTravelZ;
	if (cartCheck === 'prefetched') {
		options.cartCheck = 'prefetched';
		options.cartCheckMaxAgeS = cartCheckMaxAgeS;
	}
	return { ok: true, value: { robotId, name, options } };
}

const TRACKS = ['ot2', 'arm', 'safeStop'] as const;
const PATH_RE = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/;

/** The Save Values payload (JSON array of StepEdit, numbers only). */
export function parseStepEdits(raw: string | null): Parsed<StepEdit[]> {
	if (!raw) return bad('No Values To Save');
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return bad('Values Unreadable');
	}
	if (!Array.isArray(data) || data.length === 0) return bad('No Values To Save');
	if (data.length > 2000) return bad('Too Many Values');
	const edits: StepEdit[] = [];
	for (const e of data) {
		if (!e || typeof e !== 'object') return bad('Values Unreadable');
		const { track, stepId, path, value } = e as Record<string, unknown>;
		if (typeof track !== 'string' || !(TRACKS as readonly string[]).includes(track)) return bad('Unknown Track');
		if (typeof stepId !== 'string' || !stepId) return bad('Step Missing');
		if (typeof path !== 'string' || !PATH_RE.test(path)) return bad('Bad Value Path');
		if (typeof value !== 'number' || !Number.isFinite(value)) return bad(`Not A Number: ${stepId} ${path}`);
		edits.push({ track: track as StepEdit['track'], stepId, path, value });
	}
	return { ok: true, value: edits };
}

/** The per-step structure buttons → one StepStructureEdit. */
export function parseStructureEdit(field: FieldReader): Parsed<StepStructureEdit> {
	const op = field('op');
	const track = field('track');
	const stepId = (field('stepId') ?? '').trim();
	if (track !== 'ot2' && track !== 'arm') return bad('Unknown Track');
	if (!stepId) return bad('Step Missing');
	if (op === 'delete' || op === 'moveUp' || op === 'moveDown') return { ok: true, value: { op, track, stepId } };
	if (op !== 'insertPause' && op !== 'insertNote' && op !== 'insertDelay') return bad('Unknown Edit');
	if (op === 'insertPause') {
		const message = (field('message') ?? '').trim();
		if (!message) return bad('Pause Message Is Required');
		return { ok: true, value: { op: 'insertAfter', track, afterStepId: stepId, step: { type: 'pausePoint', label: 'Pause', message } } };
	}
	if (op === 'insertNote') {
		const text = (field('text') ?? '').trim();
		if (!text) return bad('Note Text Is Required');
		return { ok: true, value: { op: 'insertAfter', track, afterStepId: stepId, step: { type: 'note', label: 'Note', text } } };
	}
	const raw = field('seconds');
	const seconds = raw == null || raw.trim() === '' ? NaN : Number(raw);
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600) return bad('Delay Must Be Over 0 And At Most 3600 s');
	return { ok: true, value: { op: 'insertAfter', track, afterStepId: stepId, step: { type: 'delay', label: 'Delay', seconds } } };
}

/** The Run Mode select. */
export function parseRunMode(raw: string | null): Parsed<'protocol' | 'step-program'> {
	return raw === 'protocol' || raw === 'step-program' ? { ok: true, value: raw } : bad('Unknown Run Mode');
}
