/**
 * Shared bits of the Step Program server (STEP-PROGRAM-1 §9): the stamp, the
 * run status sets, the AuditLog row, and the guarded calls into the compiler
 * and the checker (builders B and A; until they land they throw "not
 * implemented", which surfaces as a 501 instead of a 500).
 */
import crypto from 'node:crypto';
import { AuditLog, generateId } from '$lib/server/db';
import { compileArmReagentLine, compileArmWaxLine, type CompileContext, type CompileInputs, type ReagentCompileInputs } from '$lib/step-program/compile';
import { checkProgram } from '$lib/step-program/check';
import type { CheckResult, CompileOptions, StepProgram } from '$lib/step-program/types';
import { StepProgramError } from './service';

export type User = { _id: string; username: string };

/** Who the runner's own changes are attributed to. */
export const STEP_RUNNER_USER: User = { _id: 'step-runner', username: 'Step Runner' };

export const ACTIVE_STATUSES = ['queued', 'preflight', 'running', 'paused', 'stopping'] as const;
export const TERMINAL_STATUSES = ['completed', 'stopped', 'failed'] as const;
export const isTerminal = (s: unknown): boolean => (TERMINAL_STATUSES as readonly string[]).includes(String(s));
export const isActive = (s: unknown): boolean => (ACTIVE_STATUSES as readonly string[]).includes(String(s));

/** sha256 hex of the program text — exactly what the runner computes over the bytes it downloads (UTF-8). */
export function stampOf(programJson: string): string {
	return crypto.createHash('sha256').update(programJson, 'utf8').digest('hex');
}

export const opRef = (u: User) => ({ _id: u._id, username: u.username });

export const iso = (d: unknown): string | null => {
	if (!d) return null;
	const t = new Date(d as string);
	return Number.isFinite(t.getTime()) ? t.toISOString() : null;
};

/** One AuditLog row, the arm-wax-fill pattern (newData carries the acting user's id). */
export async function audit(user: User, action: string, tableName: string, recordId: string, newData: Record<string, unknown>): Promise<void> {
	await AuditLog.create({
		_id: generateId(),
		tableName,
		recordId,
		action,
		newData: { ...newData, userId: user._id },
		changedAt: new Date(),
		changedBy: user.username
	});
}

/** An audit row that must never fail the operation it records (runner-side effects). */
export async function auditQuiet(user: User, action: string, tableName: string, recordId: string, newData: Record<string, unknown>): Promise<void> {
	try {
		await audit(user, action, tableName, recordId, newData);
	} catch (e) {
		console.error('[step-program] audit failed:', action, recordId, e instanceof Error ? e.message : e);
	}
}

const notImplemented = (e: unknown) => e instanceof Error && /not implemented/i.test(e.message);

/**
 * The compiler for the options' fluid (compileArmWaxLine, or compileArmReagentLine for
 * 'reagent', 2026-12-10) through its contract; a stub's "not implemented" is a 501, any
 * other compiler error a 422.
 */
export function runCompiler(inputs: CompileInputs | ReagentCompileInputs, options: CompileOptions, ctx: CompileContext): StepProgram {
	try {
		return options.fluid === 'reagent' ? compileArmReagentLine(inputs as ReagentCompileInputs, options, ctx) : compileArmWaxLine(inputs as CompileInputs, options, ctx);
	} catch (e) {
		if (e instanceof StepProgramError) throw e;
		if (notImplemented(e)) throw new StepProgramError(501, 'Compiler Not Available');
		throw new StepProgramError(422, `Compile Failed: ${e instanceof Error ? e.message : String(e)}`);
	}
}

/** checkProgram through its contract; a stub's "not implemented" is a 501. */
export function runChecker(program: StepProgram, checkedAt: string): CheckResult {
	try {
		return checkProgram(program, { checkedAt });
	} catch (e) {
		if (e instanceof StepProgramError) throw e;
		if (notImplemented(e)) throw new StepProgramError(501, 'Checker Not Available');
		throw new StepProgramError(500, `Check Failed: ${e instanceof Error ? e.message : String(e)}`);
	}
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Long-poll budget: the runner asks for up to 20 s; Vercel's limit here is 30 s. */
export const MAX_WAIT_MS = 20_000;
export function clampWait(waitMs: unknown): number {
	const n = Number(waitMs);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.min(MAX_WAIT_MS, Math.floor(n));
}
