/**
 * The three VAPID values (hub PRD 19 R1–R3). Server only. The private key leaves this
 * module in one direction: into `web-push` to sign a request. It is never logged and
 * no endpoint returns it. Any value missing or malformed → the feature is "Not Set Up".
 */
import { env } from '$env/dynamic/private';

export type PushKeys = { publicKey: string; privateKey: string; subject: string };

const B64URL = /^[A-Za-z0-9_-]+$/;
const bytes = (v: string) => Math.floor((v.length * 3) / 4);

export function readPushKeys(source: Record<string, string | undefined>): PushKeys | null {
	const publicKey = (source.VAPID_PUBLIC_KEY ?? '').trim();
	const privateKey = (source.VAPID_PRIVATE_KEY ?? '').trim();
	const subject = (source.VAPID_SUBJECT ?? '').trim();
	if (!publicKey || !privateKey || !subject) return null;
	if (!B64URL.test(publicKey) || bytes(publicKey) !== 65) return null;
	if (!B64URL.test(privateKey) || bytes(privateKey) !== 32) return null;
	if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !/^https:\/\/\S+$/.test(subject)) return null;
	return { publicKey, privateKey, subject };
}

export function getPushKeys(): PushKeys | null {
	return readPushKeys({
		VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY,
		VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY || process.env.VAPID_PRIVATE_KEY,
		VAPID_SUBJECT: env.VAPID_SUBJECT || process.env.VAPID_SUBJECT
	});
}
