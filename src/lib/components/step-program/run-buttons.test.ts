import { describe, expect, it } from 'vitest';
import { STEP_RUN_STATUS_LABEL, runButtons } from './step-view';

describe('runButtons: only what works is shown', () => {
	it('Queued and Starting show Stop only', () => {
		for (const s of ['queued', 'preflight'] as const) expect(runButtons(s, null, false)).toEqual({ pause: false, resume: false, grabTip: false, stop: true });
	});
	it('Running shows Pause, Grab Tip From and Stop', () => {
		expect(runButtons('running', null, false)).toEqual({ pause: true, resume: false, grabTip: true, stop: true });
	});
	it('Paused shows Resume, Grab Tip From and Stop', () => {
		expect(runButtons('paused', null, false)).toEqual({ pause: false, resume: true, grabTip: true, stop: true });
	});
	it('Stopping and ended runs show nothing', () => {
		for (const s of ['stopping', 'completed', 'stopped', 'failed'] as const) expect(runButtons(s, null, false)).toEqual({ pause: false, resume: false, grabTip: false, stop: false });
	});
	it('a sent control hides its button', () => {
		expect(runButtons('running', 'pause', false).pause).toBe(false);
		expect(runButtons('paused', 'resume', false).resume).toBe(false);
		expect(runButtons('running', 'retryTip:B2', false)).toEqual({ pause: true, resume: false, grabTip: false, stop: true });
	});
	it('a sent Stop hides everything', () => {
		expect(runButtons('running', 'stop', false)).toEqual({ pause: false, resume: false, grabTip: false, stop: false });
	});
	it('Stop comes back when the runner is silent while stopping', () => {
		expect(runButtons('stopping', null, true).stop).toBe(true);
		expect(runButtons('running', 'stop', true).stop).toBe(true);
		expect(runButtons('completed', null, true).stop).toBe(false);
	});
	it('Preflight reads Starting', () => {
		expect(STEP_RUN_STATUS_LABEL.preflight).toBe('Starting');
	});
});
