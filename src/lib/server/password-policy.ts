/**
 * Password rules for every place a password is SET (PRD 02 R6, D5): at least 12
 * characters, not the username or containing it, not one of the 1,000 most common
 * passwords. No composition rules. Existing passwords are never checked (R7).
 */
import commonRaw from './common-passwords.txt?raw';

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200; // bcrypt reads 72 bytes; this only bounds the work
/** bcrypt cost for new hashes (R8). Older cost-10 hashes are re-hashed at the next successful sign-in. */
export const BCRYPT_COST = 12;

let common: Set<string> | null = null;
function commonPasswords(): Set<string> {
	if (!common) common = new Set(commonRaw.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean));
	return common;
}

/** The list of problems with a new password; empty when it is acceptable. */
export function validateNewPassword(password: unknown, username?: string | null): string[] {
	if (typeof password !== 'string' || !password) return ['Password is required'];
	const problems: string[] = [];
	if (password.length < MIN_PASSWORD_LENGTH) problems.push(`Use at least ${MIN_PASSWORD_LENGTH} characters`);
	if (password.length > MAX_PASSWORD_LENGTH) problems.push(`Use at most ${MAX_PASSWORD_LENGTH} characters`);
	const lower = password.toLowerCase();
	const u = (username ?? '').trim().toLowerCase();
	if (u && lower.includes(u)) problems.push('The password must not contain the username');
	if (commonPasswords().has(lower)) problems.push('That password is one of the most commonly used; choose another');
	return problems;
}

/** One sentence for a form error. */
export function passwordProblemText(problems: string[]): string {
	return `Password not accepted: ${problems.join('; ')}.`;
}

/**
 * R7: when must a user with no recorded password change choose a new one? A banner
 * from the day the rule shipped, a required step 30 days later. An admin reset
 * (`mustChangePassword`) is a required step at once.
 */
export const PASSWORD_RULES_SHIPPED_AT = Date.parse('2026-12-29T00:00:00Z');
export const PASSWORD_RULES_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export function passwordChangeState(
	user: { passwordChangedAt?: unknown; mustChangePassword?: unknown } | null | undefined,
	now = Date.now()
): 'ok' | 'banner' | 'required' {
	if (!user) return 'ok';
	if (user.mustChangePassword === true) return 'required';
	if (user.passwordChangedAt) return 'ok';
	return now >= PASSWORD_RULES_SHIPPED_AT + PASSWORD_RULES_GRACE_MS ? 'required' : 'banner';
}
