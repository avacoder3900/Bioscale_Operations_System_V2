/**
 * Phone notifications (hub PRD 19): the rules that need no database and no network.
 * Kinds, text limits, which push services the server will call, and the shape of a
 * browser's subscription.
 */

export const PUSH_KINDS = ['assigned', 'session_ended', 'session_stuck', 'review_ready', 'test'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** Kinds a person can switch off on a device (R18). `test` is always on. */
export const SWITCHABLE_KINDS = ['assigned', 'session_ended', 'session_stuck', 'review_ready'] as const;
export const KIND_LABEL: Record<(typeof SWITCHABLE_KINDS)[number], string> = {
	assigned: 'On Your List',
	session_ended: 'Session Finished',
	session_stuck: 'Session Needs You',
	review_ready: 'Review Ready'
};

export const TITLE_MAX = 60;
export const BODY_MAX = 120;
export const TAG_MAX = 64;
export const LABEL_MAX = 60;
export const USER_AGENT_MAX = 300;
export const ENDPOINT_MAX = 1024;
/** Other failures in a row before a subscription is dropped (R5). */
export const FAIL_LIMIT = 5;
export const MAX_DEVICES_PER_USER = 10;

export type PushMessage = { kind: PushKind; title: string; body?: string; url?: string; tag?: string };
export type PushPayload = { title: string; body: string; tag: string; url: string };
export type NotifyResult = { sent: number; removed: number; skipped: number };

export const isPushKind = (v: unknown): v is PushKind => typeof v === 'string' && (PUSH_KINDS as readonly string[]).includes(v);

/** One line of plain text: control characters out, spaces collapsed, cut to `max` characters. */
export function cleanText(value: unknown, max: number): string {
	const text = String(value ?? '')
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	const chars = [...text];
	return chars.length <= max ? text : chars.slice(0, Math.max(0, max - 1)).join('').trimEnd() + '…';
}

/** Only a path on this site: starts with one `/`, no scheme, no `//`, no backslash. Anything else → `/app`. */
export function safeAppPath(value: unknown): string {
	const v = typeof value === 'string' ? value.trim() : '';
	if (!v.startsWith('/') || v.startsWith('//') || v.includes('\\') || v.length > 300) return '/app';
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(v)) return '/app';
	return v;
}

/** What goes over the air (R7, R14, D3): a title, one short line, a tag and a path. Nothing else. */
export function buildPayload(msg: PushMessage): PushPayload {
	const tag = String(msg.tag ?? msg.kind).replace(/[^A-Za-z0-9._:-]/g, '').slice(0, TAG_MAX) || msg.kind;
	return { title: cleanText(msg.title, TITLE_MAX), body: cleanText(msg.body, BODY_MAX), tag, url: safeAppPath(msg.url) };
}

/** `TASK-123 <short line>`, or the short line alone when the item has no number. */
export function taskLine(trackingNumber: string | null | undefined, line: unknown): string {
	return [cleanText(trackingNumber, 20), cleanText(line, BODY_MAX)].filter(Boolean).join(' ');
}

/**
 * R10: the server only ever posts to the push services browsers really use, so a
 * made-up subscription cannot make it call some other address.
 */
const PUSH_HOSTS: { exact?: string; suffix?: string }[] = [
	{ exact: 'fcm.googleapis.com' }, // Chrome, Edge on Android, Android apps
	{ exact: 'jmt17.google.com' }, // Chrome's newer endpoint host
	{ exact: 'android.googleapis.com' },
	{ suffix: '.push.apple.com' }, // Safari, iPhone Home Screen apps
	{ exact: 'updates.push.services.mozilla.com' }, // Firefox
	{ suffix: '.push.services.mozilla.com' },
	{ suffix: '.notify.windows.com' } // Edge on Windows
];

export function isAllowedPushEndpoint(endpoint: unknown): boolean {
	if (typeof endpoint !== 'string' || !endpoint || endpoint.length > ENDPOINT_MAX) return false;
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return false;
	}
	if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
	const host = url.hostname.toLowerCase();
	return PUSH_HOSTS.some((h) => (h.exact ? host === h.exact : host.endsWith(h.suffix!) && host.length > h.suffix!.length));
}

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const b64urlBytes = (v: string) => Math.floor((v.replace(/=+$/, '').length * 3) / 4);

export type CleanSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };

/** A browser's `PushSubscription.toJSON()`, checked. Returns null for anything that is not one. */
export function parseSubscription(value: unknown): CleanSubscription | null {
	const v = value as any;
	if (!v || typeof v !== 'object' || !isAllowedPushEndpoint(v.endpoint)) return null;
	const p256dh = v.keys?.p256dh;
	const auth = v.keys?.auth;
	if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
	if (!B64URL.test(p256dh) || !B64URL.test(auth)) return null;
	if (b64urlBytes(p256dh) !== 65 || b64urlBytes(auth) !== 16) return null; // P-256 point, 16-byte secret
	return { endpoint: v.endpoint, keys: { p256dh, auth } };
}

/** The kinds a person may switch off, de-duplicated; unknown names and `test` are dropped. */
export function cleanKindsOff(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return (SWITCHABLE_KINDS as readonly string[]).filter((k) => value.includes(k));
}

/** A sliding one-minute limit kept in this server process (R13). */
export function makeRateLimiter(limit: number, windowMs = 60_000) {
	const hits = new Map<string, number[]>();
	return (key: string, now = Date.now()): boolean => {
		const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
		if (recent.length >= limit) {
			hits.set(key, recent);
			return false;
		}
		recent.push(now);
		hits.set(key, recent);
		if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
		return true;
	};
}
