/**
 * A person's own notification devices (hub PRD 19 R10–R12). Every write is scoped to
 * the signed-in user's id: nobody can read, change or remove someone else's device.
 */
import { AuditLog, connectDB, generateId, PushSubscription } from '$lib/server/db';
import { LABEL_MAX, MAX_DEVICES_PER_USER, USER_AGENT_MAX, cleanKindsOff, cleanText, parseSubscription } from './logic.js';

export class PushError extends Error {
	constructor(public status: 400 | 404 | 409, message: string) {
		super(message);
	}
}

type Actor = { _id: string; username: string };
export type DeviceView = { deviceLabel: string; kindsOff: string[] };

const view = (doc: any): DeviceView => ({ deviceLabel: doc?.deviceLabel ?? '', kindsOff: cleanKindsOff(doc?.kindsOff) });

async function audit(actor: Actor, recordId: string, action: 'INSERT' | 'UPDATE' | 'DELETE', newData: Record<string, unknown>) {
	// No endpoint and no keys in the audit row: they are what lets someone send to the device.
	await AuditLog.create({ _id: generateId(), tableName: 'push_subscriptions', recordId, action, newData: { ...newData, actorId: actor._id }, changedBy: actor.username, changedAt: new Date() });
}

/** Turn On, and the refresh each time the page opens. An endpoint belongs to whoever is signed in on that browser now. */
export async function saveSubscription(actor: Actor, input: { subscription: unknown; deviceLabel?: unknown; userAgent?: unknown }): Promise<DeviceView> {
	const sub = parseSubscription(input.subscription);
	if (!sub) throw new PushError(400, 'That is not a subscription from a known push service.');
	await connectDB();
	const deviceLabel = cleanText(input.deviceLabel, LABEL_MAX);
	const userAgent = cleanText(input.userAgent, USER_AGENT_MAX);
	const existing = (await PushSubscription.findOne({ endpoint: sub.endpoint }).lean()) as any;

	if (existing && existing.userId === actor._id) {
		await PushSubscription.updateOne({ _id: existing._id }, { $set: { keys: sub.keys, deviceLabel, userAgent } });
		return view({ ...existing, deviceLabel });
	}
	if (existing) {
		// Someone else was signed in on this browser before. The device follows the person using it; their switches do not.
		await PushSubscription.updateOne({ _id: existing._id }, { $set: { userId: actor._id, keys: sub.keys, deviceLabel, userAgent, kindsOff: [], failCount: 0, createdAt: new Date(), lastOkAt: null } });
		await audit(actor, String(existing._id), 'UPDATE', { event: 'push.subscribe', deviceLabel, takenOver: true });
		return view({ deviceLabel, kindsOff: [] });
	}
	if ((await PushSubscription.countDocuments({ userId: actor._id })) >= MAX_DEVICES_PER_USER) {
		throw new PushError(409, `Notifications are on for ${MAX_DEVICES_PER_USER} devices already. Turn one off first.`);
	}
	const _id = generateId();
	await PushSubscription.create({ _id, userId: actor._id, endpoint: sub.endpoint, keys: sub.keys, deviceLabel, userAgent, kindsOff: [], createdAt: new Date(), lastOkAt: null, failCount: 0 });
	await audit(actor, _id, 'INSERT', { event: 'push.subscribe', deviceLabel });
	return view({ deviceLabel, kindsOff: [] });
}

const endpointOf = (v: unknown): string => {
	if (typeof v !== 'string' || !v || v.length > 1024) throw new PushError(400, 'Send the device endpoint.');
	return v;
};

/** Turn Off. Removes only a row the caller owns; someone else's endpoint answers the same "not found". */
export async function removeSubscription(actor: Actor, endpoint: unknown): Promise<{ removed: boolean }> {
	const ep = endpointOf(endpoint);
	await connectDB();
	const doc = (await PushSubscription.findOne({ endpoint: ep, userId: actor._id }).select('_id deviceLabel').lean()) as any;
	if (!doc) return { removed: false };
	await PushSubscription.deleteOne({ _id: doc._id, userId: actor._id });
	await audit(actor, String(doc._id), 'DELETE', { event: 'push.unsubscribe', deviceLabel: doc.deviceLabel ?? '' });
	return { removed: true };
}

export async function setKindsOff(actor: Actor, endpoint: unknown, kindsOff: unknown): Promise<DeviceView> {
	const ep = endpointOf(endpoint);
	if (!Array.isArray(kindsOff)) throw new PushError(400, 'Send the list of kinds to switch off.');
	const clean = cleanKindsOff(kindsOff);
	await connectDB();
	const doc = (await PushSubscription.findOne({ endpoint: ep, userId: actor._id }).lean()) as any;
	if (!doc) throw new PushError(404, 'Notifications are not on for this device.');
	await PushSubscription.updateOne({ _id: doc._id, userId: actor._id }, { $set: { kindsOff: clean } });
	await audit(actor, String(doc._id), 'UPDATE', { event: 'push.kinds', kindsOff: clean });
	return view({ ...doc, kindsOff: clean });
}
