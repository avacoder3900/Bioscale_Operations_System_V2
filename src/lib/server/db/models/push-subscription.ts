import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

/**
 * One row per browser or installed phone app that a person turned notifications on
 * for (hub PRD 19 R4). `endpoint` is the push service's address for that device and
 * works like a password for sending to it: never log it and never return it to
 * anyone but its owner. Written only by src/lib/server/push.
 */
const pushSubscriptionSchema = new Schema(
	{
		_id: { type: String, default: () => generateId() },
		userId: { type: String, required: true },
		endpoint: { type: String, required: true },
		keys: {
			type: new Schema({ p256dh: { type: String, required: true }, auth: { type: String, required: true } }, { _id: false }),
			required: true
		},
		deviceLabel: { type: String, default: '' },
		userAgent: { type: String, default: '', maxlength: 300 },
		kindsOff: { type: [String], default: [] },
		createdAt: { type: Date, required: true },
		lastOkAt: { type: Date, default: null },
		failCount: { type: Number, default: 0 }
	},
	{ collection: 'push_subscriptions', versionKey: false }
);
pushSubscriptionSchema.index({ endpoint: 1 }, { unique: true });
pushSubscriptionSchema.index({ userId: 1 });

export const PushSubscription =
	(mongoose.models.PushSubscription as mongoose.Model<any>) || mongoose.model('PushSubscription', pushSubscriptionSchema);
