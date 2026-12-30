/**
 * Self-service account actions (PRD 02 R9–R10): change my password, list and end
 * my sessions.
 */
import bcrypt from 'bcryptjs';
import { connectDB, Session, User } from '$lib/server/db';
import { endUserSessions } from './auth';
import { logAuthEvent } from './auth-events';
import { BCRYPT_COST, validateNewPassword } from './password-policy';
import { verifyPasswordStepUp } from './step-up';

export class PasswordWeakError extends Error {
	constructor(public problems: string[]) {
		super('Password not accepted');
	}
}

type Client = { ip?: string | null; userAgent?: string | null };

/**
 * Change the signed-in user's password. The current password is checked like a
 * step-up (counted, limited). Every other session of the user ends; this one stays.
 */
export async function changeOwnPassword(locals: App.Locals, current: unknown, next: unknown, client: Client = {}): Promise<{ sessionsEnded: number }> {
	await verifyPasswordStepUp(locals as any, current, client); // throws StepUpError
	const user = locals.user!;
	const problems = validateNewPassword(next, user.username);
	if (!problems.length && next === current) problems.push('Choose a password different from the current one');
	if (problems.length) throw new PasswordWeakError(problems);

	await connectDB();
	const passwordHash = await bcrypt.hash(next as string, BCRYPT_COST);
	await User.updateOne({ _id: user._id }, { $set: { passwordHash, passwordChangedAt: new Date() }, $unset: { mustChangePassword: '' } });
	const sessionsEnded = await endUserSessions(String(user._id), locals.session!._id);
	const base = { recordId: String(user._id), changedBy: user.username, sessionId: locals.session!._id, ...client };
	await logAuthEvent({ ...base, action: 'PASSWORD_CHANGED' });
	await logAuthEvent({ ...base, action: 'SESSIONS_ENDED', data: { count: sessionsEnded, reason: 'password_changed' } });
	return { sessionsEnded };
}

export type SessionView = { id6: string; userAgent: string | null; ip: string | null; createdAt: string | null; lastUsedAt: string | null; current: boolean };

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null);

/** The user's sessions, newest use first. Only the first 6 characters of each id leave the server. */
export async function listOwnSessions(userId: string, currentSessionId: string | null): Promise<SessionView[]> {
	await connectDB();
	const rows = (await Session.find({ userId, expiresAt: { $gt: new Date() } }).lean()) as any[];
	return rows
		.map((s) => ({
			id6: String(s._id).slice(0, 6),
			userAgent: s.userAgent ?? null,
			ip: s.ip ?? null,
			createdAt: iso(s.createdAt),
			lastUsedAt: iso(s.lastUsedAt),
			current: String(s._id) === currentSessionId
		}))
		.sort((a, b) => Number(b.current) - Number(a.current) || (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''));
}

/** End one of the user's own sessions by its 6-character name. Returns how many ended. */
export async function endOwnSession(locals: App.Locals, id6: string, client: Client = {}): Promise<number> {
	if (!/^[0-9a-f]{6}$/.test(id6)) return 0;
	await connectDB();
	const user = locals.user!;
	const r = await Session.deleteMany({ userId: String(user._id), _id: { $regex: `^${id6}` } });
	const count = r.deletedCount ?? 0;
	if (count) await logAuthEvent({ recordId: String(user._id), changedBy: user.username, sessionId: locals.session?._id, ...client, action: 'SESSIONS_ENDED', data: { count, reason: 'signed_out', session: id6 } });
	return count;
}

/** "Sign out everywhere else". */
export async function endOtherSessions(locals: App.Locals, client: Client = {}): Promise<number> {
	const user = locals.user!;
	const count = await endUserSessions(String(user._id), locals.session!._id);
	if (count) await logAuthEvent({ recordId: String(user._id), changedBy: user.username, sessionId: locals.session!._id, ...client, action: 'SESSIONS_ENDED', data: { count, reason: 'signed_out_everywhere_else' } });
	return count;
}
