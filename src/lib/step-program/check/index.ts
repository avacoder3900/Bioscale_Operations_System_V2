/**
 * Step Program safety check (STEP-PROGRAM-1 §11). Pure: program in, verdict out.
 * BIMS refuses to run a program whose check is not ok; the runner re-checks
 * the live state before every step (§7.6) for what a static check cannot see.
 */
import type { CheckResult, StepProgram } from '../types';

export const CHECKER_VERSION = 'step-checker/0.1.0';

export function checkProgram(_program: StepProgram, _ctx: { checkedAt: string }): CheckResult {
	throw new Error('checkProgram: not implemented');
}
