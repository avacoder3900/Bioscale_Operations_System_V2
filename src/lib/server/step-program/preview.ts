/**
 * Resolve, compile, stamp and check a Step Program WITHOUT saving it
 * (STEP-PROGRAM-1 §5, §11). compileStepProgram uses it before it saves, and
 * scripts/step-program/dry-compile.ts uses it read-only against real data, so
 * both go through exactly the same resolver, compiler and checker.
 */
import { STEP_PROGRAM_SCHEMA, type CheckResult, type CompileOptions, type StepProgram } from '$lib/step-program/types';
import type { CompileInputs, ReagentCompileInputs } from '$lib/step-program/compile';
import { runChecker, runCompiler, stampOf } from './common';
import { resolveCompileInputs, resolveReagentCompileInputs } from './inputs';
import { StepProgramError } from './service';

export interface CompilePreview {
	inputs: CompileInputs | ReagentCompileInputs;
	program: StepProgram;
	programJson: string;
	/** sha256 hex of programJson. */
	stamp: string;
	check: CheckResult;
}

export async function compileWithoutSaving(
	robot: { _id: string; name?: string; bridgeDeviceId?: string },
	name: string,
	options: CompileOptions,
	compiledBy: string
): Promise<CompilePreview> {
	const inputs = options.fluid === 'reagent' ? await resolveReagentCompileInputs(robot, options) : await resolveCompileInputs(robot, options);
	const now = new Date().toISOString();
	const program = runCompiler(inputs, options, { compiledAt: now, compiledBy, name });
	if (program?.schema !== STEP_PROGRAM_SCHEMA) throw new StepProgramError(500, 'Compiler Returned An Unknown Schema');
	const programJson = JSON.stringify(program);
	const check = runChecker(program, now);
	return { inputs, program, programJson, stamp: stampOf(programJson), check };
}
