import mongoose, { Schema } from 'mongoose';

/**
 * BimsSigningKey — BIMS's own Ed25519 signing key pair (ARM-SIGN-1, 2026-12-10).
 *
 * One document per purpose; `_id: 'arm-pi'` signs every BIMS call to an arm Pi
 * ($lib/server/arm-signing). The private key never leaves BIMS: each Pi holds
 * only `publicKey` and checks the signature on every call, so a stolen Pi
 * cannot impersonate BIMS and BIMS stores no per-Pi secret.
 *
 * Written once by scripts/arm-signing-key.ts --apply (insert only, never an
 * overwrite). `privateKeyPkcs8` is `select: false`: an ordinary query never
 * returns it; only the signer asks for it with `.select('+privateKeyPkcs8')`.
 */
const bimsSigningKeySchema = new Schema(
	{
		_id: { type: String, required: true },
		algorithm: { type: String, enum: ['ed25519'], default: 'ed25519' },
		/** First 16 hex of sha256(raw public key); sent as x-bims-key-id. */
		keyId: { type: String, required: true },
		/** Raw 32-byte Ed25519 public key, base64. Not secret: installed on every Pi. */
		publicKey: { type: String, required: true },
		/** PKCS#8 DER private key, base64. Secret. */
		privateKeyPkcs8: { type: String, required: true, select: false },
		createdAt: { type: Date, default: () => new Date() },
		createdBy: String
	},
	{ versionKey: false }
);

export const BimsSigningKey =
	mongoose.models.BimsSigningKey ||
	mongoose.model('BimsSigningKey', bimsSigningKeySchema, 'bims_signing_keys');
