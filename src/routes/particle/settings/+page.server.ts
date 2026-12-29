import { fail } from '@sveltejs/kit';
import { connectDB, Integration, AuditLog, generateId } from '$lib/server/db';
import { requirePermission, isAdmin } from '$lib/server/permissions';
import {
	testConnection,
	syncDevices,
	linkDevicesToSpus,
	testProductConnection,
	clearParticleProductCache,
	isParticleProductRole,
	PARTICLE_PRODUCT_TYPE,
	FIELD_FUNCTION_ALLOWLIST
} from '$lib/server/particle';
import type { PageServerLoad, Actions } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const integ = await Integration.findOne({ type: 'particle' }).lean() as any;
	// Products of the R&D / field split (hub PRD 11 §5.5). Tokens are never selected.
	const productDocs = (await Integration.find({ type: PARTICLE_PRODUCT_TYPE })
		.select('productSlug role isActive updatedBy updatedAt')
		.sort({ productSlug: 1 })
		.lean()) as any[];

	return {
		products: productDocs.map((p) => ({
			id: String(p._id),
			productSlug: p.productSlug ?? '',
			role: p.role ?? null,
			isActive: p.isActive !== false,
			updatedBy: p.updatedBy ?? null,
			updatedAt: p.updatedAt ? new Date(p.updatedAt).toISOString() : null
		})),
		canManageProducts: isAdmin(locals.user),
		fieldFunctionAllowlist: [...FIELD_FUNCTION_ALLOWLIST],
		hasToken: Boolean(integ?.accessToken),
		isActive: Boolean(integ?.isActive),
		organizationSlug: integ?.organizationSlug ?? null,
		lastSyncAt: integ?.lastSyncAt ?? null,
		lastSyncStatus: integ?.lastSyncStatus ?? null,
		lastSyncError: integ?.lastSyncError ?? null
	};
};

export const actions: Actions = {
	saveToken: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();

		const form = await request.formData();
		const accessToken = form.get('accessToken')?.toString()?.trim();
		if (!accessToken) return fail(400, { error: 'Access token is required' });

		// Verify the token works before saving
		try {
			await testConnection(accessToken);
		} catch (err) {
			return fail(400, { error: `Invalid token: ${err instanceof Error ? err.message : String(err)}` });
		}

		// Upsert integration record
		const existing = await Integration.findOne({ type: 'particle' }).lean() as any;
		if (existing) {
			await Integration.updateOne(
				{ _id: existing._id },
				{ $set: { accessToken, isActive: true } }
			);
		} else {
			await Integration.create({
				_id: generateId(),
				type: 'particle',
				accessToken,
				isActive: true,
				syncIntervalMinutes: 30
			});
		}

		await AuditLog.create({
			_id: generateId(),
			tableName: 'integrations',
			recordId: existing?._id ?? 'new',
			action: existing ? 'UPDATE' : 'INSERT',
			newData: { type: 'particle', hasToken: true },
			changedBy: locals.user!.username ?? locals.user!._id
		});

		return { success: true, message: 'Particle access token saved and verified.' };
	},

	testConnection: async ({ locals }) => {
		requirePermission(locals.user, 'spu:read');
		await connectDB();

		const integ = await Integration.findOne({ type: 'particle' }).lean() as any;
		if (!integ?.accessToken) return fail(400, { error: 'No access token configured' });

		try {
			const result = await testConnection(integ.accessToken);
			return { success: true, message: `Connection OK — ${result.deviceCount} device(s) found.` };
		} catch (err) {
			return fail(400, { error: `Connection failed: ${err instanceof Error ? err.message : String(err)}` });
		}
	},

	syncNow: async ({ locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();

		// Mark in-progress
		await Integration.updateOne(
			{ type: 'particle' },
			{ $set: { lastSyncStatus: 'in_progress' } }
		);

		try {
			const result = await syncDevices({ _id: locals.user!._id, username: locals.user!.username });
			const suffix = result.created.length ? ` Created ${result.created.length} new SPU(s).` : '';
			if (result.errors.length) {
				return {
					success: true,
					message: `Synced ${result.synced} device(s) with ${result.errors.length} error(s).${suffix}`,
					created: result.created,
					errors: result.errors
				};
			}
			return {
				success: true,
				message: `Successfully synced ${result.synced} device(s).${suffix}`,
				created: result.created
			};
		} catch (err) {
			await Integration.updateOne(
				{ type: 'particle' },
				{ $set: { lastSyncStatus: 'error', lastSyncError: err instanceof Error ? err.message : String(err) } }
			);
			return fail(400, { error: `Sync failed: ${err instanceof Error ? err.message : String(err)}` });
		}
	},

	linkToSpus: async ({ locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();

		try {
			const result = await linkDevicesToSpus({ _id: locals.user!._id, username: locals.user!.username });
			const parts = [];
			if (result.created.length) parts.push(`${result.created.length} SPU(s) auto-created`);
			if (result.linked) parts.push(`${result.linked} SPU(s) linked`);
			if (result.alreadyLinked) parts.push(`${result.alreadyLinked} already linked`);
			if (result.unmatched.length) parts.push(`${result.unmatched.length} unmatched`);
			if (result.errors.length) parts.push(`${result.errors.length} error(s)`);

			return {
				success: true,
				message: parts.join(', ') + '.',
				created: result.created,
				errors: result.errors,
				unmatched: result.unmatched
			};
		} catch (err) {
			return fail(400, { error: `Link failed: ${err instanceof Error ? err.message : String(err)}` });
		}
	},

	// Adds a product or replaces its role / token. Admin only: the role decides whether
	// BIMS may send commands to that product's devices.
	saveProduct: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		if (!isAdmin(locals.user)) return fail(403, { error: 'Only an admin can change Particle products' });
		await connectDB();

		const form = await request.formData();
		const productSlug = form.get('productSlug')?.toString()?.trim() ?? '';
		const role = form.get('role')?.toString();
		const accessToken = form.get('accessToken')?.toString()?.trim();
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(productSlug)) {
			return fail(400, { error: 'Product must be a Particle product id or slug' });
		}
		if (!isParticleProductRole(role)) return fail(400, { error: 'Role must be R&D or Field' });

		const existing = await Integration.findOne({ type: PARTICLE_PRODUCT_TYPE, productSlug }).lean() as any;
		if (!existing && !accessToken) return fail(400, { error: 'Access token is required for a new product' });

		if (accessToken) {
			try {
				await testProductConnection(productSlug, accessToken);
			} catch (err) {
				return fail(400, { error: `Token does not work for product ${productSlug}: ${err instanceof Error ? err.message : String(err)}` });
			}
		}

		const updatedBy = locals.user!.username ?? locals.user!._id;
		if (existing) {
			await Integration.updateOne(
				{ _id: existing._id },
				{ $set: { role, isActive: true, updatedBy, ...(accessToken ? { accessToken } : {}) } }
			);
		} else {
			await Integration.create({
				_id: generateId(),
				type: PARTICLE_PRODUCT_TYPE,
				productSlug,
				role,
				accessToken,
				isActive: true,
				updatedBy
			});
		}
		clearParticleProductCache();

		await AuditLog.create({
			_id: generateId(),
			tableName: 'integrations',
			recordId: existing?._id ?? 'new',
			action: existing ? 'UPDATE' : 'INSERT',
			oldData: existing ? { type: PARTICLE_PRODUCT_TYPE, productSlug, role: existing.role ?? null } : undefined,
			newData: { type: PARTICLE_PRODUCT_TYPE, productSlug, role, tokenReplaced: Boolean(accessToken) },
			changedBy: updatedBy
		});

		return { success: true, message: `Product ${productSlug} saved as ${role === 'rnd' ? 'R&D' : 'Field'}.` };
	},

	removeProduct: async ({ request, locals }) => {
		requirePermission(locals.user, 'spu:write');
		if (!isAdmin(locals.user)) return fail(403, { error: 'Only an admin can change Particle products' });
		await connectDB();

		const form = await request.formData();
		const id = form.get('id')?.toString() ?? '';
		const existing = await Integration.findOne({ _id: id, type: PARTICLE_PRODUCT_TYPE }).select('productSlug role').lean() as any;
		if (!existing) return fail(404, { error: 'Product not found' });

		await Integration.deleteOne({ _id: existing._id, type: PARTICLE_PRODUCT_TYPE });
		clearParticleProductCache();

		await AuditLog.create({
			_id: generateId(),
			tableName: 'integrations',
			recordId: existing._id,
			action: 'DELETE',
			oldData: { type: PARTICLE_PRODUCT_TYPE, productSlug: existing.productSlug, role: existing.role ?? null },
			changedBy: locals.user!.username ?? locals.user!._id
		});

		return { success: true, message: `Product ${existing.productSlug} removed.` };
	},

	disconnect: async ({ locals }) => {
		requirePermission(locals.user, 'spu:write');
		await connectDB();

		await Integration.updateOne(
			{ type: 'particle' },
			{ $set: { accessToken: null, isActive: false } }
		);

		await AuditLog.create({
			_id: generateId(),
			tableName: 'integrations',
			recordId: 'particle',
			action: 'UPDATE',
			newData: { type: 'particle', disconnected: true },
			changedBy: locals.user!.username ?? locals.user!._id
		});

		return { success: true, message: 'Particle integration disconnected.' };
	}
};

export const config = { maxDuration: 60 };
