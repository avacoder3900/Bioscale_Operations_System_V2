/**
 * Who is signing a ROG sign-off: the logged-in user, or the holder of a badge
 * scanned on that user's tablet. A badge only says who; whether that person may
 * sign is still decided by their own roles.
 */
import { isAdmin } from '$lib/server/permissions';
import { resolveBadge, BadgeError } from '$lib/server/services/badge-service';
import { readBadgeHolder, RogError, type RogCtx, type RogSigner } from '$lib/server/services/rog';

export async function resolveSigner(ctx: RogCtx, user: any, badge: string): Promise<RogSigner> {
	if (!badge) return { _id: String(user._id), username: user.username, admin: isAdmin(user), via: 'login' };
	if (ctx.test) {
		// Test mode reads the badge without stamping its last use: nothing outside the test collections is written.
		const holder = await readBadgeHolder(badge);
		if (!holder) throw new RogError('That badge is not an active badge');
		return { _id: holder._id, username: holder.username, admin: isAdmin({ roles: holder.roles } as any), via: 'badge' };
	}
	try {
		const holder = await resolveBadge(badge);
		return { _id: String(holder.user._id), username: holder.user.username, admin: isAdmin({ roles: holder.roles } as any), via: 'badge' };
	} catch (err) {
		if (err instanceof BadgeError) throw new RogError(err.message);
		throw err;
	}
}
