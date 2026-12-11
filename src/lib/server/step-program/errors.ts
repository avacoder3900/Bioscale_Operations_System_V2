/**
 * StepProgramError in a module of its own (wave 3, 2026-12-11), re-exported from
 * service.ts. http.ts (the runner routes' answers) and the floor gates import it from
 * here, so they no longer load service.ts: the http.ts <-> service.ts cycle (through
 * the floor modules) left StepProgramError undefined on a restart's first requests,
 * "Right-hand side of 'instanceof' is not an object" in stepRunnerError.
 *
 * Errors meant for the operator: a status and a short plain message.
 */
export class StepProgramError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
		this.name = 'StepProgramError';
	}
}

/**
 * True for a StepProgramError. Also true for one from another copy of the class (a
 * hot-reloaded module, or a test's stand-in) when it says it is one, by its class
 * name and a numeric status, so an operator's refusal never becomes a 500.
 */
export function isStepProgramError(e: unknown): e is StepProgramError {
	if (e instanceof StepProgramError) return true;
	if (!(e instanceof Error)) return false;
	const status = (e as { status?: unknown }).status;
	// A bundler may rename a second class of the same name (StepProgramError2).
	return (e.name === 'StepProgramError' || /^StepProgramError\d*$/.test(e.constructor?.name ?? '')) && typeof status === 'number' && Number.isInteger(status);
}
