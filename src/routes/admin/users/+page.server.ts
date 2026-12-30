import { fail } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, User, Role, InviteToken, AuditLog, generateId } from '$lib/server/db';
import bcrypt from 'bcryptjs';
import { BCRYPT_COST, validateNewPassword, passwordProblemText } from '$lib/server/password-policy';
import { endUserSessions } from '$lib/server/auth';
import { logAuthEvent, requestClient } from '$lib/server/auth-events';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'user:read');
	await connectDB();

	const [users, roles] = await Promise.all([
		User.find({}, { passwordHash: 0, 'passkeys.publicKey': 0 }).sort({ createdAt: -1 }).lean(),
		Role.find().lean()
	]);

	return {
		users: users.map((u) => ({
			id: u._id,
			username: u.username,
			email: u.email ?? null,
			firstName: u.firstName ?? null,
			lastName: u.lastName ?? null,
			phone: u.phone ?? null,
			isActive: u.isActive,
			wipLimit: typeof u.wipLimit === 'number' ? u.wipLimit : 3,
			lastLoginAt: u.lastLoginAt ?? null,
			passkeyCount: Array.isArray(u.passkeys) ? u.passkeys.length : 0,
			mustChangePassword: u.mustChangePassword === true,
			createdAt: u.createdAt,
			roles: (u.roles ?? []).map((r: any): { id: string; name: string } => ({ id: r.roleId, name: r.roleName }))
		})),
		roles: roles.map((r) => ({
			id: r._id,
			name: r.name,
			description: r.description ?? null
		}))
	};
};

export const actions: Actions = {
	createUser: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const username = form.get('username')?.toString().trim();
		const password = form.get('password')?.toString();
		const email = form.get('email')?.toString().trim() || undefined;
		const firstName = form.get('firstName')?.toString().trim() || undefined;
		const lastName = form.get('lastName')?.toString().trim() || undefined;

		if (!username || !password) return fail(400, { error: 'Username and password are required' });

		const existing = await User.findOne({ username });
		if (existing) return fail(400, { error: 'Username already exists' });

		// PRD 02 R6: the password rules apply wherever a password is set.
		const problems = validateNewPassword(password, username);
		if (problems.length) return fail(400, { error: passwordProblemText(problems), code: 'PASSWORD_WEAK', problems, action: 'createUser' });

		const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
		const newUserId = generateId();
		await User.create({ _id: newUserId, username, passwordHash, email, firstName, lastName, passwordChangedAt: new Date() });
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: newUserId, action: 'INSERT', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	updateProfile: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		if (!userId) return fail(400, { error: 'User ID required' });

		const updates: any = {};
		for (const field of ['firstName', 'lastName', 'email', 'phone']) {
			const val = form.get(field)?.toString().trim();
			if (val !== undefined) updates[field] = val || undefined;
		}
		await User.updateOne({ _id: userId }, { $set: updates });
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	updateWipLimit: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		const raw = form.get('wipLimit')?.toString();
		if (!userId || raw == null) return fail(400, { error: 'User ID and wipLimit required' });

		const wipLimit = Number(raw);
		if (!Number.isInteger(wipLimit) || wipLimit < 0 || wipLimit > 50) {
			return fail(400, { error: 'wipLimit must be an integer 0–50' });
		}

		await User.updateOne({ _id: userId }, { $set: { wipLimit } });
		await AuditLog.create({
			_id: generateId(),
			tableName: 'users',
			recordId: userId,
			action: 'UPDATE',
			newData: { wipLimit },
			changedBy: locals.user?.username,
			changedAt: new Date()
		});
		return { success: true };
	},

	deactivateUser: async (event) => {
		const { request, locals } = event;
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		if (!userId) return fail(400, { error: 'User ID required' });

		await User.updateOne({ _id: userId }, {
			$set: {
				isActive: false,
				deactivatedAt: new Date(),
				deactivatedBy: { _id: locals.user!._id, username: locals.user!.username }
			}
		});
		// PRD 02 R12: their sessions end now, not at their next request.
		const ended = await endUserSessions(userId);
		await logAuthEvent({ recordId: userId, changedBy: locals.user?.username, sessionId: locals.session?._id, ...requestClient(event), action: 'SESSIONS_ENDED', data: { count: ended, reason: 'deactivated' } });
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	reactivateUser: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		if (!userId) return fail(400, { error: 'User ID required' });

		await User.updateOne({ _id: userId }, {
			$set: { isActive: true },
			$unset: { deactivatedAt: '', deactivatedBy: '', deactivationReason: '' }
		});
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	resetPassword: async (event) => {
		const { request, locals } = event;
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		const newPassword = form.get('newPassword')?.toString();
		if (!userId || !newPassword) return fail(400, { error: 'User ID and password required' });

		const target = (await User.findById(userId).select('username').lean()) as any;
		if (!target) return fail(400, { error: 'User not found' });
		const problems = validateNewPassword(newPassword, target.username);
		if (problems.length) return fail(400, { error: passwordProblemText(problems), code: 'PASSWORD_WEAK', problems, action: 'resetPassword', userId });

		const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);
		// PRD 02 R10: the person must choose their own password next, and every session of theirs ends now.
		await User.updateOne({ _id: userId }, { $set: { passwordHash, mustChangePassword: true, passwordChangedAt: new Date() } });
		const ended = await endUserSessions(userId);
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		const base = { recordId: userId, changedBy: locals.user?.username, sessionId: locals.session?._id, ...requestClient(event) };
		await logAuthEvent({ ...base, action: 'PASSWORD_RESET_BY_ADMIN' });
		await logAuthEvent({ ...base, action: 'SESSIONS_ENDED', data: { count: ended, reason: 'password_reset_by_admin' } });
		return { success: true };
	},

	// PRD 02 R21–R22 (lost device): remove every passkey of a person.
	removePasskeys: async (event) => {
		const { request, locals } = event;
		requirePermission(locals.user, 'user:write');
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		if (!userId || !locals.session) return fail(400, { error: 'User ID required' });
		const { removeAllPasskeys } = await import('$lib/server/passkeys/service');
		const { livePasskeyDeps, passkeyCtx } = await import('$lib/server/passkeys/live');
		await removeAllPasskeys(passkeyCtx(event), userId, livePasskeyDeps);
		return { success: true };
	},

	assignRole: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		const roleId = form.get('roleId')?.toString();
		if (!userId || !roleId) return fail(400, { error: 'User ID and role ID required' });

		const role = await Role.findById(roleId).lean();
		if (!role) return fail(400, { error: 'Role not found' });

		const now = new Date();
		// $set replaces the roles array (single role per user, per SECURITY.md) —
		// $push here previously stacked duplicate role subdocs on reassignment.
		await User.updateOne({ _id: userId }, {
			$set: {
				roles: [{ roleId: role._id, roleName: role.name, permissions: role.permissions, assignedAt: now, assignedBy: locals.user!._id }]
			},
			$push: {
				roleHistory: {
					_id: generateId(), roleId: role._id, roleName: role.name, permissions: role.permissions,
					grantedAt: now, grantedBy: { _id: locals.user!._id, username: locals.user!.username }
				}
			}
		});
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	removeRole: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const userId = form.get('userId')?.toString();
		const roleId = form.get('roleId')?.toString();
		if (!userId || !roleId) return fail(400, { error: 'User ID and role ID required' });

		const now = new Date();
		await User.updateOne({ _id: userId }, { $pull: { roles: { roleId } } });
		// arrayFilters stamps every un-revoked grant of this role, and matches
		// subdocs where revokedAt is absent as well as explicitly null.
		await User.updateOne(
			{ _id: userId },
			{ $set: {
				'roleHistory.$[h].revokedAt': now,
				'roleHistory.$[h].revokedBy': { _id: locals.user!._id, username: locals.user!.username }
			} },
			{ arrayFilters: [{ 'h.roleId': roleId, 'h.revokedAt': null }] }
		);
		await AuditLog.create({ _id: generateId(), tableName: 'users', recordId: userId, action: 'UPDATE', changedBy: locals.user?.username, changedAt: new Date() });
		return { success: true };
	},

	sendInvite: async ({ request, locals }) => {
		requirePermission(locals.user, 'user:write');
		await connectDB();
		const form = await request.formData();
		const email = form.get('email')?.toString().trim();
		const roleId = form.get('roleId')?.toString() || undefined;
		if (!email) return fail(400, { error: 'Email required' });

		const token = generateId();
		await InviteToken.create({
			_id: generateId(), email, token, roleId,
			invitedBy: locals.user!._id,
			expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
		});
		return { success: true, token };
	}
};

export const config = { maxDuration: 60 };
