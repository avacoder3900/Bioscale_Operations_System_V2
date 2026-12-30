/**
 * Sending phone notifications (hub PRD 19 §6).
 *
 * `notify` never throws and never blocks the caller for long: with no keys, with the
 * kill switch off, or when the push service is down, the work that called it still
 * finishes. A notification shows on a lock screen, so it carries a task number and one
 * short line at most (D3): never description text, transcripts or session notes.
 */
import webpush from 'web-push';
import { connectDB, HubSetting, PushSubscription } from '$lib/server/db';
import { getPushKeys } from './config.js';
import { BODY_MAX, FAIL_LIMIT, buildPayload, cleanText, isPushKind, taskLine, type NotifyResult, type PushMessage } from './logic.js';

export type { NotifyResult, PushMessage } from './logic.js';

const NOTHING: NotifyResult = { sent: 0, removed: 0, skipped: 0 };
const SEND_TIMEOUT_MS = 5000;
const TTL_SECONDS = 12 * 60 * 60;

/** R2 + R17: keys present and `hub_settings.pushEnabled` not switched off (missing = on). */
export async function pushState(): Promise<{ configured: boolean; enabled: boolean; publicKey: string | null }> {
	const keys = getPushKeys();
	if (!keys) return { configured: false, enabled: false, publicKey: null };
	await connectDB();
	const doc = (await HubSetting.findById('hub').select('pushEnabled').lean()) as any;
	const on = doc?.pushEnabled !== false;
	return { configured: true, enabled: on, publicKey: keys.publicKey };
}

export async function notify(userId: string, msg: PushMessage): Promise<NotifyResult> {
	return notifyMany([userId], msg);
}

export async function notifyMany(userIds: string[], msg: PushMessage): Promise<NotifyResult> {
	const result: NotifyResult = { ...NOTHING };
	try {
		const ids = [...new Set((Array.isArray(userIds) ? userIds : []).filter((x) => typeof x === 'string' && x))];
		if (!ids.length || !msg || !isPushKind(msg.kind)) return result;
		const keys = getPushKeys();
		if (!keys) return result;
		await connectDB();
		const settings = (await HubSetting.findById('hub').select('pushEnabled').lean()) as any;
		if (settings?.pushEnabled === false) return result;

		const payload = buildPayload(msg);
		if (!payload.title) return result;
		const body = JSON.stringify(payload);
		const subs = (await PushSubscription.find({ userId: { $in: ids } }).lean()) as any[];

		await Promise.all(
			subs.map(async (sub) => {
				if (Array.isArray(sub.kindsOff) && sub.kindsOff.includes(msg.kind)) {
					result.skipped++;
					return;
				}
				try {
					await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.keys?.p256dh, auth: sub.keys?.auth } }, body, {
						vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
						TTL: TTL_SECONDS,
						timeout: SEND_TIMEOUT_MS
					});
					result.sent++;
					await PushSubscription.updateOne({ _id: sub._id }, { $set: { lastOkAt: new Date(), failCount: 0 } }).catch(() => {});
				} catch (e) {
					const status = Number((e as any)?.statusCode) || 0;
					try {
						if (status === 404 || status === 410 || (sub.failCount ?? 0) + 1 >= FAIL_LIMIT) {
							await PushSubscription.deleteOne({ _id: sub._id });
							result.removed++;
						} else {
							await PushSubscription.updateOne({ _id: sub._id }, { $inc: { failCount: 1 } });
						}
					} catch {
						// the next send sorts it out
					}
					// The status only: an error object can carry the endpoint and request headers.
					console.warn(`[push] send failed (${msg.kind}) status ${status || 'none'}`);
				}
			})
		);
	} catch (e) {
		console.warn('[push] notify skipped:', e instanceof Error ? e.name : 'error');
	}
	return result;
}

type ItemLike = { id?: string; trackingNumber?: string | null; title?: string | null };

/** R15 `assigned`: someone else put items on your list. One notification for one give. */
export async function notifyAssigned(userId: string, items: ItemLike[], actorId: string): Promise<NotifyResult> {
	if (!userId || userId === actorId || !items?.length) return { ...NOTHING };
	const first = items[0];
	const body = items.length === 1 ? taskLine(first.trackingNumber, first.title) : `${items.length} Items`;
	return notify(userId, { kind: 'assigned', title: 'On Your List', body, url: '/app/tasks', tag: items.length === 1 && first.id ? `task-${first.id}` : 'assigned' });
}

/**
 * Hub PRD 30 R12: the morning review put work on your list. One notification
 * for one Apply, however many tasks: "3 New Tasks On Your List". The body is
 * task numbers only (D3: a lock screen shows it).
 */
export async function notifyNewTasks(userId: string, items: ItemLike[], actorId: string): Promise<NotifyResult> {
	if (!userId || userId === actorId || !items?.length) return { ...NOTHING };
	const n = items.length;
	const body = n === 1 ? taskLine(items[0].trackingNumber, items[0].title) : items.map((i) => i.trackingNumber).filter(Boolean).join(', ');
	return notify(userId, { kind: 'assigned', title: `${n} New ${n === 1 ? 'Task' : 'Tasks'} On Your List`, body: cleanText(body, BODY_MAX), url: '/app/tasks', tag: 'morning-review' });
}

type SessionLike = { _id?: unknown; id?: unknown; trackingNumber?: string | null; taskTitle?: string | null; requestedBy?: { _id?: string | null } | null };
export type SessionEvent = { type: 'ended' } | { type: 'stuck'; reason: 'trust_prompt' | 'sign_in' | 'failed_start' };
const STUCK_REASON: Record<string, string> = { trust_prompt: 'Trust Prompt', sign_in: 'Sign-In', failed_start: 'Failed Start' };

/**
 * R15 `session_ended` / `session_stuck`, to the person who asked for the session.
 * Not called yet (R16): the call sites in hub/sessions.ts are wired afterwards.
 * The stuck reason is one of three fixed labels, so no runner text reaches a lock screen.
 */
export async function notifySessionEvent(session: SessionLike, event: SessionEvent): Promise<NotifyResult> {
	const userId = session?.requestedBy?._id ? String(session.requestedBy._id) : '';
	if (!userId || !event) return { ...NOTHING };
	const id = String(session._id ?? session.id ?? '');
	const tag = id ? `session-${id}` : 'session';
	if (event.type === 'ended') {
		return notify(userId, { kind: 'session_ended', title: 'Session Finished', body: taskLine(session.trackingNumber, session.taskTitle), url: '/app/agents', tag });
	}
	if (event.type === 'stuck') {
		const reason = STUCK_REASON[event.reason] ?? 'Needs A Person';
		return notify(userId, { kind: 'session_stuck', title: 'Session Needs You', body: taskLine(session.trackingNumber, reason), url: '/app/agents', tag });
	}
	return { ...NOTHING };
}

type ReviewLike = ItemLike & { assignee?: { _id?: string | null } | null; reviewerId?: string | null };

/**
 * R15 `review_ready`, to the reviewer (the review item's owner, else its `reviewerId`).
 * `url` is where a tap goes: the morning review opens /app/review (hub PRD 30 R16).
 */
export async function notifyReviewReady(item: ReviewLike, url = '/app/tasks'): Promise<NotifyResult> {
	const userId = String(item?.assignee?._id ?? item?.reviewerId ?? '');
	if (!userId) return { ...NOTHING };
	return notify(userId, { kind: 'review_ready', title: 'Review Ready', body: cleanText(item.title, BODY_MAX), url, tag: item.id ? `review-${item.id}` : 'review' });
}
