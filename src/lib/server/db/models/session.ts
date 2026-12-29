import mongoose, { Schema } from 'mongoose';
import { generateId } from '../utils.js';

const sessionSchema = new Schema({
	_id: { type: String, default: () => generateId() },
	userId: { type: String, required: true },
	expiresAt: { type: Date, required: true },
	// PRD 02 §5.2. createdAt is set once and never moved by renewal (90-day hard maximum).
	createdAt: { type: Date },
	lastUsedAt: { type: Date },
	// The last successful second step on THIS session; never copied to another session.
	stepUp: {
		type: new Schema({ method: { type: String, enum: ['password', 'passkey'] }, at: Date }, { _id: false }),
		default: undefined
	},
	userAgent: String,
	ip: String
}, { timestamps: false });

sessionSchema.index({ userId: 1 });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema, 'sessions');
