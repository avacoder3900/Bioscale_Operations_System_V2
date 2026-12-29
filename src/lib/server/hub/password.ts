/**
 * The second step before a spawn. The prototype's in-process password check that
 * lived here moved to `$lib/server/step-up` (PRD 02 R13): counters in the database,
 * audit rows, and the passkey path. This file only re-exports what the spawn route uses.
 */
export {
	verifyPasswordStepUp,
	requireStepUp,
	spawnStepUpMethods,
	StepUpError,
	stepUpErrorResponse,
	STEP_UP_PASSKEY_WINDOW_MS
} from '$lib/server/step-up';
