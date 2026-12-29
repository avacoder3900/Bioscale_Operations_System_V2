/**
 * Audit rows for sign-in events (PRD 02 §9): AuditLog with tableName 'auth'.
 * Never pass a password, token, challenge or key here. Writing the row must not
 * break the request it describes, so failures are logged and swallowed.
 */
import { connectDB, AuditLog, generateId } from '$lib/server/db';

export type AuthEvent =
	| 'SIGN_IN'
	| 'SIGN_IN_REFUSED_LIMIT'
	| 'PASSWORD_CHANGED'
	| 'PASSWORD_RESET_BY_ADMIN'
	| 'SESSIONS_ENDED'
	| 'PASSKEY_ADDED'
	| 'PASSKEY_REMOVED'
	| 'PASSKEY_COUNTER_REGRESSION'
	| 'STEP_UP_SUCCESS'
	| 'STEP_UP_FAILURE';

export type AuthEventInput = {
	action: AuthEvent;
	/** The user the event is about (user id, or the typed username when no user matched). */
	recordId: string;
	/** Who did it (username); defaults to the subject for self-service events. */
	changedBy?: string | null;
	data?: Record<string, unknown>;
	sessionId?: string | null;
	ip?: string | null;
	userAgent?: string | null;
};

export async function logAuthEvent(e: AuthEventInput): Promise<void> {
	try {
		await connectDB();
		await AuditLog.create({
			_id: generateId(),
			tableName: 'auth',
			recordId: e.recordId,
			action: e.action,
			newData: e.data,
			changedBy: e.changedBy ?? undefined,
			changedAt: new Date(),
			// The first 6 characters name the session on the "Your sessions" list; the full id is not needed here.
			sessionId: e.sessionId ? e.sessionId.slice(0, 6) : undefined,
			ipAddress: e.ip ?? undefined,
			userAgent: e.userAgent ? e.userAgent.slice(0, 300) : undefined
		});
	} catch (err) {
		console.error('[auth audit] not written:', err instanceof Error ? err.name : 'error');
	}
}

/** Address and browser of a request, for sessions and audit rows. */
export function requestClient(event: { getClientAddress?: () => string; request: Request }): { ip: string; userAgent: string } {
	let ip = '';
	try {
		ip = event.getClientAddress?.() ?? '';
	} catch {
		ip = '';
	}
	return { ip: ip.slice(0, 64), userAgent: (event.request.headers.get('user-agent') ?? '').slice(0, 300) };
}
