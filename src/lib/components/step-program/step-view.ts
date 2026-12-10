/**
 * Pure view helpers for the Step Program run (STEP-PROGRAM-1 §10): the run
 * status labels and which run buttons work. No I/O; shared by the Svelte
 * components and the route actions.
 */
import type { StepRunOptions, StepRunStatus, StepRunView } from '$lib/server/step-program/service';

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
	/** The Step Program run's own settings. */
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
