/**
 * Pure view helpers for the Step Program pages (STEP-PROGRAM-1 §10): which
 * numbers of a step the Teach page may edit, how steps group, how signals pair
 * up across the tracks, and the labels the Run tab shows. No I/O; shared by the
 * Svelte components and the route actions.
 */
import type { Step, StepProgram, CheckIssue } from '$lib/step-program/types';
import type { RunMode, RunModeReadiness, StepRunOptions, StepRunStatus, StepRunView } from '$lib/server/step-program/service';

export type EditTrack = 'ot2' | 'arm' | 'safeStop';

/** The per-step structure buttons (the route maps them to a StepStructureEdit). */
export type StructureOp = 'moveUp' | 'moveDown' | 'delete' | 'insertPause' | 'insertNote' | 'insertDelay';

/** One editable number of a step. path is the dot path inside the step (StepEdit.path). */
export interface EditableField {
	path: string;
	label: string;
	value: number;
	/** Whole numbers only (ms, steps, counts). */
	integer: boolean;
}

/** Read a dot path ("to.z", "depth.belowTop") inside a step. */
export function getPath(obj: unknown, path: string): unknown {
	let cur: unknown = obj;
	for (const key of path.split('.')) {
		if (cur == null || typeof cur !== 'object') return undefined;
		cur = (cur as Record<string, unknown>)[key];
	}
	return cur;
}

type FieldSpec = { path: string; label: string; integer?: boolean };

/** The numeric values each step type exposes on the Teach page. Units stay lower case. */
const FIELDS: Partial<Record<Step['type'], FieldSpec[]>> = {
	lift: [{ path: 'toZ', label: 'To Z (mm)' }],
	park: [{ path: 'remainder', label: 'Remainder (µL)' }],
	move: [
		{ path: 'to.x', label: 'X (mm)' },
		{ path: 'to.y', label: 'Y (mm)' },
		{ path: 'to.z', label: 'Z (mm)' },
		{ path: 'speed', label: 'Speed (mm/s)' }
	],
	moveToWell: [
		{ path: 'offset.x', label: 'Offset X (mm)' },
		{ path: 'offset.y', label: 'Offset Y (mm)' },
		{ path: 'offset.z', label: 'Offset Z (mm)' },
		{ path: 'speed', label: 'Speed (mm/s)' }
	],
	aspirate: [
		{ path: 'volume', label: 'Volume (µL)' },
		{ path: 'flowRate', label: 'Flow Rate (µL/s)' },
		{ path: 'depth.belowTop', label: 'Below Top (mm)' }
	],
	dispense: [
		{ path: 'volume', label: 'Volume (µL)' },
		{ path: 'flowRate', label: 'Flow Rate (µL/s)' }
	],
	dispenseToWell: [
		{ path: 'volume', label: 'Volume (µL)' },
		{ path: 'flowRate', label: 'Flow Rate (µL/s)' },
		{ path: 'offset.z', label: 'Offset Z (mm)' }
	],
	blowOut: [{ path: 'flowRate', label: 'Flow Rate (µL/s)' }],
	touchTip: [{ path: 'vOffset', label: 'V Offset (mm)' }],
	delay: [{ path: 'seconds', label: 'Seconds (s)' }],
	probeTip: [
		{ path: 'calibrator.x', label: 'Calibrator X (mm)' },
		{ path: 'calibrator.y', label: 'Calibrator Y (mm)' },
		{ path: 'calibrator.z', label: 'Calibrator Z (mm)' },
		{ path: 'maxAdjust', label: 'Max Adjust (mm)' }
	],
	scanBarcode: [{ path: 'timeoutMs', label: 'Timeout (ms)', integer: true }],
	checkCart: [{ path: 'timeoutMs', label: 'Timeout (ms)', integer: true }],
	playArm: [{ path: 'arrivalTolerance', label: 'Arrival Tolerance (steps)', integer: true }],
	fire: [{ path: 'ms', label: 'Pulse (ms)', integer: true }],
	conveyor: [{ path: 'ms', label: 'Run (ms)', integer: true }],
	waitFor: [{ path: 'timeoutS', label: 'Timeout (s)' }]
};

/** The editable numbers present on this step (an optional value that is absent is not offered). */
export function editableFields(step: Step): EditableField[] {
	const specs = FIELDS[step.type] ?? [];
	const out: EditableField[] = [];
	for (const s of specs) {
		const v = getPath(step, s.path);
		if (typeof v === 'number' && Number.isFinite(v)) out.push({ path: s.path, label: s.label, value: v, integer: !!s.integer });
	}
	return out;
}

/** Find a step by id anywhere in a track, ifDecision branches included. */
export function findStep(steps: Step[], id: string): Step | null {
	for (const s of steps) {
		if (s.id === id) return s;
		if (s.type === 'ifDecision') {
			const hit = findStep(s.fill, id) ?? findStep(s.skip, id);
			if (hit) return hit;
		}
	}
	return null;
}

export function trackSteps(program: StepProgram, track: EditTrack): Step[] {
	return track === 'safeStop' ? program.safeStop : program.tracks[track];
}

/** Consecutive steps that share a group, in order. A step with no group joins a group named ''. */
export function groupSteps(steps: Step[]): { group: string; steps: Step[] }[] {
	const out: { group: string; steps: Step[] }[] = [];
	for (const s of steps) {
		const g = s.group ?? '';
		const last = out[out.length - 1];
		if (last && last.group === g) last.steps.push(s);
		else out.push({ group: g, steps: [s] });
	}
	return out;
}

export interface SignalRef {
	track: 'ot2' | 'arm';
	stepId: string;
	label: string;
}

/** Every signal name → the step that emits it and the steps that wait for it, on both tracks. */
export function signalMap(program: StepProgram): Map<string, { signals: SignalRef[]; waits: SignalRef[] }> {
	const map = new Map<string, { signals: SignalRef[]; waits: SignalRef[] }>();
	const entry = (name: string) => {
		let e = map.get(name);
		if (!e) map.set(name, (e = { signals: [], waits: [] }));
		return e;
	};
	const walk = (steps: Step[], track: 'ot2' | 'arm') => {
		for (const s of steps) {
			if (s.type === 'signal') entry(s.name).signals.push({ track, stepId: s.id, label: s.label });
			else if (s.type === 'waitFor') entry(s.name).waits.push({ track, stepId: s.id, label: s.label });
			else if (s.type === 'ifDecision') {
				walk(s.fill, track);
				walk(s.skip, track);
			}
		}
	};
	walk(program.tracks.ot2, 'ot2');
	walk(program.tracks.arm, 'arm');
	return map;
}

/** A short plain description of what a step does, beside its label. */
export function stepDetail(step: Step): string {
	const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
	switch (step.type) {
		case 'lift':
			return step.toZ != null ? `To Z ${n(step.toZ)}` : 'Z Home';
		case 'park':
			return `Tube ${step.well}`;
		case 'move':
			return `${step.direct ? 'Direct' : 'Planned'} · ${step.zone}${step.applyAdjust ? ' · Adjust' : ''}`;
		case 'moveToWell':
			return `${step.labware} ${step.well} ${step.origin}`;
		case 'pickUpTip':
			return step.well === 'next' ? 'Next Tip' : step.well;
		case 'aspirate':
			return `${step.well} · ${step.depth === 'tubeModel' ? 'Tube Model' : `${n(step.depth.belowTop)} mm`}${step.draw ? '' : ' · Dry'}`;
		case 'dispense':
			return `${step.hole ?? ''}${step.cart != null ? ` · Cart ${step.cart}` : ''}${step.draw ? '' : ' · Dry'}`;
		case 'dispenseToWell':
		case 'blowOut':
			return `${step.well}${step.draw ? '' : ' · Dry'}`;
		case 'touchTip':
			return step.well;
		case 'probeTip':
			return step.enabled ? (step.retryWithFreshTip ? 'Retry With Fresh Tip' : 'No Retry') : 'Off';
		case 'scanBarcode':
			return `Cart ${step.cart} · ${step.source === 'arm-chute' ? 'Arm Chute' : 'OT-2 Scanner'}`;
		case 'checkCart':
			return `Cart ${step.cart} · Offline ${step.offline === 'skip' ? 'Skip' : 'Pause'}`;
		case 'playArm':
			return `${step.animation.name} · ${n(step.durationS)} s${step.hasFires ? ' · Fires' : ''}`;
		case 'fire':
			return `GPIO ${step.pin}`;
		case 'ifDecision':
			return `Cart ${step.cart}`;
		case 'pausePoint':
			return step.message;
		case 'note':
			return step.text;
		case 'cartOutcome':
			return `Cart ${step.cart} ${step.outcome === 'filled' ? 'Filled' : 'Skipped'}`;
		default:
			return '';
	}
}

/** The check summary on the list: "Ok" or "N Errors". */
export function checkLabel(p: { checkOk: boolean; errorCount: number }): string {
	if (p.checkOk) return 'Ok';
	return `${p.errorCount} Error${p.errorCount === 1 ? '' : 's'}`;
}

/** Issues grouped by step id (null = program-wide), for the step cards. */
export function issuesByStep(issues: CheckIssue[]): Map<string | null, CheckIssue[]> {
	const m = new Map<string | null, CheckIssue[]>();
	for (const i of issues) {
		const list = m.get(i.stepId) ?? [];
		list.push(i);
		m.set(i.stepId, list);
	}
	return m;
}

/** DOM id of a step card (check links jump to it). */
export const stepAnchor = (stepId: string) => `step-${stepId.replace(/[^A-Za-z0-9_.-]/g, '_')}`;

export const STEP_RUN_STATUS_LABEL: Record<StepRunStatus, string> = {
	queued: 'Queued',
	preflight: 'Starting',
	running: 'Running',
	paused: 'Paused',
	stopping: 'Stopping',
	completed: 'Completed',
	stopped: 'Stopped',
	failed: 'Failed'
};

const TERMINAL: StepRunStatus[] = ['completed', 'stopped', 'failed'];
export const isTerminalStepRun = (s: StepRunStatus) => TERMINAL.includes(s);

/** What the Run tab's load gives the Run Mode section and the Step Program panel. */
export interface StepProgramPanelData {
	/** False until the server side is built (the service answers 501) or when it failed to read. */
	available: boolean;
	error: string | null;
	mode: RunMode;
	readiness: RunModeReadiness | null;
	/** The Step Program run's own settings (Run Mode, shown only in Step Program mode). */
	options: StepRunOptions;
	activeRun: StepRunView | null;
}

export type RunButtons = { pause: boolean; resume: boolean; grabTip: boolean; stop: boolean };

/**
 * Which run buttons work right now (2026-12-09: show only what works, hide the rest).
 * Queued / Starting: Stop only. Running: Pause, Grab Tip From, Stop. Paused: Resume, Grab Tip From, Stop.
 * Stopping or ended: none. A sent control hides its button until the runner answers; a sent Stop hides all.
 * Stop comes back while Stopping / Stop Sent only when the runner has gone silent (another Stop ends it in BIMS).
 */
export function runButtons(status: StepRunStatus, pending: string | null, runnerSilent: boolean): RunButtons {
	const none: RunButtons = { pause: false, resume: false, grabTip: false, stop: false };
	if (status === 'completed' || status === 'stopped' || status === 'failed') return none;
	const stopSent = pending === 'stop';
	const live = status === 'running' || status === 'paused';
	return {
		pause: status === 'running' && !stopSent && pending !== 'pause',
		resume: status === 'paused' && !stopSent && pending !== 'resume',
		grabTip: live && !stopSent && !(pending ?? '').startsWith('retryTip:'),
		stop: (status !== 'stopping' && !stopSent) || runnerSilent
	};
}
