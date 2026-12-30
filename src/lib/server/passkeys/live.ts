/** The database-backed PasskeyDeps (User.passkeys, webauthn_challenges, Session.stepUp). */
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse
} from '@simplewebauthn/server';
import { connectDB, User, WebauthnChallenge } from '$lib/server/db';
import { logAuthEvent, requestClient } from '../auth-events';
import { saveSessionStepUp } from '../step-up';
import { relyingParty } from './config';
import type { Ctx, PasskeyDeps, StoredPasskey } from './service';

export const livePasskeyDeps: PasskeyDeps = {
	async list(userId) {
		await connectDB();
		const u = (await User.findById(userId).select('passkeys').lean()) as any;
		return (u?.passkeys ?? []) as StoredPasskey[];
	},
	async add(userId, passkey, max) {
		await connectDB();
		// `passkeys.<max-1>` exists only when the user already has `max`.
		const r = await User.updateOne(
			{ _id: userId, [`passkeys.${max - 1}`]: { $exists: false }, 'passkeys._id': { $ne: passkey._id } },
			{ $push: { passkeys: passkey } }
		);
		return r.modifiedCount === 1;
	},
	async advance(userId, credentialId, from, to, at) {
		await connectDB();
		// Matched on the counter read earlier, so two answers with the same counter cannot both pass.
		const r = await User.updateOne(
			{ _id: userId, passkeys: { $elemMatch: { _id: credentialId, counter: from } } },
			{ $set: { 'passkeys.$.counter': to, 'passkeys.$.lastUsedAt': at } }
		);
		return r.matchedCount === 1;
	},
	async remove(userId, credentialId) {
		await connectDB();
		const r = await User.updateOne({ _id: userId, 'passkeys._id': credentialId }, { $pull: { passkeys: { _id: credentialId } } });
		return r.modifiedCount === 1;
	},
	async removeAll(userId) {
		await connectDB();
		const u = (await User.findOneAndUpdate({ _id: userId }, { $set: { passkeys: [] } }, { projection: { passkeys: 1 }, lean: true })) as any;
		return u?.passkeys?.length ?? 0;
	},
	async rename(userId, credentialId, name) {
		await connectDB();
		const r = await User.updateOne({ _id: userId, 'passkeys._id': credentialId }, { $set: { 'passkeys.$.name': name } });
		return r.matchedCount === 1;
	},
	async saveChallenge(sessionId, challenge, purpose, expiresAt) {
		await connectDB();
		await WebauthnChallenge.updateOne({ _id: sessionId }, { $set: { challenge, purpose, expiresAt } }, { upsert: true });
	},
	async takeChallenge(sessionId, purpose) {
		await connectDB();
		const row = (await WebauthnChallenge.findOneAndDelete({ _id: sessionId, purpose }).lean()) as any;
		return row ? { challenge: row.challenge, expiresAt: row.expiresAt } : null;
	},
	saveStepUp: saveSessionStepUp,
	audit: (e) => void logAuthEvent(e),
	notifyAdmins(summary, detailsHtml) {
		void import('$lib/server/notifications')
			.then(({ notifyAdminEvent }) => notifyAdminEvent({ event: 'login_failed', summary, detailsHtml }))
			.catch(() => {});
	},
	lib: { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse }
};

/** The ceremony context of a signed-in request. */
export function passkeyCtx(event: { locals: App.Locals; url: URL; request: Request; getClientAddress?: () => string }): Ctx {
	const { user, session } = event.locals;
	if (!user || !session) throw new Error('passkeyCtx needs a signed-in request');
	return { user: { _id: String(user._id), username: user.username }, sessionId: session._id, rp: relyingParty(event.url), ...requestClient(event) };
}

export async function passkeyCount(userId: string): Promise<number> {
	return (await livePasskeyDeps.list(userId)).length;
}
