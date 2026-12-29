/**
 * Browser-side passkey and step-up calls (PRD 02 R19–R20). Shared by the account
 * page and the spawn dialog. Nothing here stores anything in the browser.
 */
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';

export type ApiError = Error & { code?: string; status?: number; problems?: string[]; methods?: string[]; hasPasskey?: boolean };
export type StepUpStatus = { hasPasskey: boolean; passkeys: number; methods: ('passkey' | 'password')[]; validUntil: string | null; passwordFallbackUntil: string };
export type PasskeyView = { id: string; name: string; createdAt: string | null; lastUsedAt: string | null; transports: string[] };

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
	const res = await fetch(url, {
		method,
		headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		const err = new Error(data?.error ?? data?.message ?? `Request failed (${res.status})`) as ApiError;
		Object.assign(err, { code: data?.code, status: res.status, problems: data?.problems, methods: data?.methods, hasPasskey: data?.hasPasskey });
		throw err;
	}
	return data as T;
}

export const passkeysSupported = (): boolean => browserSupportsWebAuthn();

/** A browser prompt the person closed or that timed out reads as a plain sentence, not a DOMException. */
function promptError(e: unknown): Error {
	const name = (e as any)?.name;
	if (name === 'NotAllowedError' || name === 'AbortError') return new Error('The passkey prompt was closed or timed out. Try again.');
	if (name === 'InvalidStateError') return new Error('This device already has a passkey for your account.');
	if (name === 'SecurityError') return new Error('Passkeys do not work on this address. Open BIMS on its usual address (or http://localhost in development).');
	return e instanceof Error ? e : new Error('The passkey prompt failed');
}

export const getStepUpStatus = () => api<StepUpStatus>('GET', '/api/auth/stepup');

/** Confirm with a passkey: options → browser prompt → verify. Resolves with when the confirmation stops counting. */
export async function stepUpWithPasskey(): Promise<{ validUntil: string }> {
	const optionsJSON = await api<any>('POST', '/api/auth/stepup/options');
	let response;
	try {
		response = await startAuthentication({ optionsJSON });
	} catch (e) {
		throw promptError(e);
	}
	return api<{ ok: true; validUntil: string }>('POST', '/api/auth/stepup', { response });
}

export const stepUpWithPassword = (password: string) => api<{ ok: true }>('POST', '/api/auth/stepup/password', { password });

/** Register a passkey on this device. Needs a password step-up in the last 5 minutes. */
export async function registerPasskey(name: string): Promise<PasskeyView> {
	const optionsJSON = await api<any>('POST', '/api/auth/passkeys/options');
	let response;
	try {
		response = await startRegistration({ optionsJSON });
	} catch (e) {
		throw promptError(e);
	}
	return (await api<{ passkey: PasskeyView }>('POST', '/api/auth/passkeys', { response, name })).passkey;
}

export const listPasskeys = async () => (await api<{ passkeys: PasskeyView[] }>('GET', '/api/auth/passkeys')).passkeys;
export const renamePasskey = (id: string, name: string) => api<{ ok: true }>('PATCH', `/api/auth/passkeys/${encodeURIComponent(id)}`, { name });
export const removePasskey = (id: string) => api<{ ok: true }>('DELETE', `/api/auth/passkeys/${encodeURIComponent(id)}`);
