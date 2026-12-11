/**
 * The floor write API's own collections (2026-12-11). Self-contained (mongoose
 * only) so scripts/ensure-indexes.ts and scripts/floor-device-key.ts can load it.
 * Indexes are declared here and created only by `scripts/ensure-indexes.ts --apply`.
 *
 *   floor_devices        one row per floor device: its public key and the permissions it may use
 *   floor_api_nonces     signature nonces taken (replay guard), TTL
 *   floor_api_requests   requestId -> stored result (idempotency), TTL 14 days
 *   floor_api_history    the prior value of every field a permission changed, kept
 *   floor_api_rate       per device + permission counters, one row per minute, TTL
 */
import mongoose from 'mongoose';

const model = (name: string, schema: mongoose.Schema): mongoose.Model<any> => (mongoose.models[name] as mongoose.Model<any>) ?? mongoose.model(name, schema);

const deviceSchema = new mongoose.Schema(
	{
		/** The device id, the same as its FLOOR_ID: 'imac'. */
		_id: { type: String },
		name: { type: String, default: '' },
		/** Raw 32-byte Ed25519 public key, base64. Not secret. */
		publicKey: { type: String, required: true },
		/** First 16 hex of sha256(raw public key). */
		keyId: { type: String, required: true },
		/** Permission names this device may use, or ['*'] for all. */
		permissions: { type: [String], default: [] },
		/** Set: every call from this device is refused. */
		disabledAt: { type: Date, default: null },
		createdAt: { type: Date, default: () => new Date() },
		updatedAt: { type: Date, default: () => new Date() }
	},
	{ collection: 'floor_devices', versionKey: false }
);
export const FloorDevice = model('FloorDevice', deviceSchema);

const nonceSchema = new mongoose.Schema(
	{ _id: { type: String }, expiresAt: { type: Date } },
	{ collection: 'floor_api_nonces', versionKey: false }
);
nonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const FloorApiNonce = model('FloorApiNonce', nonceSchema);

const requestSchema = new mongoose.Schema(
	{
		/** The caller's requestId. */
		_id: { type: String },
		device: String,
		permission: String,
		/** sha256 of the permission, target and data: a reused requestId with other content is refused. */
		contentHash: String,
		result: mongoose.Schema.Types.Mixed,
		at: Date,
		expiresAt: Date
	},
	{ collection: 'floor_api_requests', versionKey: false }
);
requestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const FloorApiRequest = model('FloorApiRequest', requestSchema);

const historySchema = new mongoose.Schema(
	{
		_id: { type: String },
		/** The collection the record lives in. */
		collection: String,
		docId: String,
		/** Only the fields this change touched: their values before and after. */
		before: mongoose.Schema.Types.Mixed,
		after: mongoose.Schema.Types.Mixed,
		/** 'update', 'archive' or 'restore' (wave 3: restoreById). */
		op: String,
		permission: String,
		requestId: String,
		device: String,
		actor: { _id: false, userId: String, username: String, verified: Boolean },
		at: Date
	},
	{ collection: 'floor_api_history', versionKey: false, suppressReservedKeysWarning: true }
);
historySchema.index({ collection: 1, docId: 1, at: -1 });
historySchema.index({ requestId: 1 });
export const FloorApiHistory = model('FloorApiHistory', historySchema);

const rateSchema = new mongoose.Schema(
	{ _id: { type: String }, count: { type: Number, default: 0 }, expiresAt: { type: Date } },
	{ collection: 'floor_api_rate', versionKey: false }
);
rateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const FloorApiRate = model('FloorApiRate', rateSchema);

/** Every index the floor API declares (docs and tests). */
export const FLOOR_API_INDEXES: [string, Record<string, 1 | -1>, Record<string, unknown>][] = [
	['floor_api_nonces', { expiresAt: 1 }, { expireAfterSeconds: 0 }],
	['floor_api_requests', { expiresAt: 1 }, { expireAfterSeconds: 0 }],
	['floor_api_history', { collection: 1, docId: 1, at: -1 }, {}],
	['floor_api_history', { requestId: 1 }, {}],
	['floor_api_rate', { expiresAt: 1 }, { expireAfterSeconds: 0 }]
];
