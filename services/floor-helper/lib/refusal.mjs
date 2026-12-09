/**
 * The control refusal rules, ported from BIMS `controlRefusal`
 * (src/lib/server/step-program/service.ts). Keep the two in step: both are
 * tested against test/refusal-cases.json (node --test here, vitest in BIMS).
 */

const TERMINAL = ['completed', 'stopped', 'failed'];
export const isTerminal = (s) => TERMINAL.includes(String(s));

/** Why a run in `status` refuses `action`, or null. Pure. */
export function controlRefusal(status, action, controls) {
	if (isTerminal(status)) return 'Run Already Ended';
	if (controls.some((c) => c.action === 'stop')) return 'Stop Already Sent';
	if (action === 'stop') return null;
	if (status === 'queued') return 'Run Not Started';
	const pending = controls.filter((c) => !c.ackedAt).map((c) => c.action);
	if (action === 'pause') {
		if (status !== 'running' && status !== 'preflight') return 'Run Not Running';
		if (pending.includes('pause')) return 'Pause Already Sent';
		return null;
	}
	if (action === 'resume') {
		if (status !== 'paused') return 'Run Not Paused';
		if (pending.includes('resume')) return 'Resume Already Sent';
		return null;
	}
	if (action.startsWith('retryTip:')) {
		if (status !== 'running' && status !== 'paused') return 'Run Not Running';
		if (pending.some((a) => a.startsWith('retryTip:'))) return 'Grab Tip Already Sent';
		return null;
	}
	return 'Unknown Action';
}

/** The actions the page may send: BIMS controlStepRun's set, plus 'abort' (the page's Recover). */
export const isKnownAction = (a) =>
	a === 'pause' || a === 'resume' || a === 'stop' || a === 'abort' || (typeof a === 'string' && /^retryTip:[A-H](?:[1-9]|1[0-2])$/.test(a));
