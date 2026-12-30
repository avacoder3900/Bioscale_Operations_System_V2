import { json } from '@sveltejs/kit';
import { hasPermission } from '$lib/server/permissions';
import {
	listDevices,
	listProducts,
	listAllProductDevices,
	listConfiguredProducts,
	type ParticleProductRole
} from '$lib/server/particle';
import type { RequestHandler } from './$types';

type Entry = {
	online: boolean;
	lastHeard: string | null;
	firmwareVersion: string | null;
	systemVersion: string | null;
	/** Set once the R&D / field split is configured (hub PRD 11 §5.5). */
	productSlug?: string;
	productRole?: ParticleProductRole;
};

/** Folds one product-endpoint device row into the map (the "vNN → vMM" firmware state lives only there). */
function mergeProductDevice(devices: Record<string, Entry>, d: any) {
	if (!d?.id) return;
	const entry = (devices[d.id] ??= {
		online: !!d.online,
		lastHeard: null,
		firmwareVersion: null,
		systemVersion: null
	});
	const fw = d.firmware_version;
	const desired = d.desired_firmware_version;
	if (fw !== null && fw !== undefined) {
		entry.firmwareVersion = `v${fw}`;
		if (desired !== null && desired !== undefined && String(desired) !== String(fw)) {
			entry.firmwareVersion += ` → v${desired}`;
		}
	}
	if (!entry.systemVersion && d.system_firmware_version) {
		entry.systemVersion = d.system_firmware_version;
	}
	const heard = d.last_heard ?? d.last_handshake_at;
	if (!entry.lastHeard && heard) entry.lastHeard = heard;
	return entry;
}

// Live fleet connectivity for the /spu inventory (SPU-INV-04), keyed by
// particleDeviceId for client-side row merge. Read-only, so it covers field
// devices as well as R&D ones.
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user || !hasPermission(locals.user, 'spu:read')) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	try {
		const devices: Record<string, Entry> = {};
		const configured = await listConfiguredProducts();

		// Split mode (P2): the configured products, explicitly — each read with its own
		// token. Nothing outside that list is asked for.
		if (configured.length > 0) {
			const productErrors: string[] = [];
			for (const p of configured) {
				try {
					for (const d of await listAllProductDevices(p.productSlug)) {
						const entry = mergeProductDevice(devices, d);
						if (entry) {
							entry.productSlug = p.productSlug;
							entry.productRole = p.role;
						}
					}
				} catch (err) {
					productErrors.push(`${p.productSlug}: ${err instanceof Error ? err.message : 'unavailable'}`);
				}
			}
			if (productErrors.length === configured.length) {
				return json({ error: productErrors.join('; ') }, { status: 502 });
			}
			return json({
				devices,
				products: configured,
				...(productErrors.length ? { productErrors } : {}),
				fetchedAt: new Date().toISOString()
			});
		}

		// Legacy single-token mode, unchanged until products are configured.
		const list = await listDevices();
		for (const d of list) {
			devices[d.id] = {
				online: !!d.online,
				lastHeard: d.last_heard ?? null,
				// firmware_version is number for product devices, string elsewhere; this
				// surface is typed string, so normalise rather than widen it too.
				firmwareVersion: d.firmware_version != null ? String(d.firmware_version) : null,
				systemVersion: d.system_firmware_version ?? null
			};
		}

		// Product-fleet enrichment: the user-scoped list above returns no
		// firmware_version for product devices — only the product endpoints carry
		// the console's "vNN" number (and the "vNN → vMM" pending-update state).
		// Best-effort: a failure here still returns the base connectivity data.
		try {
			const products = await listProducts();
			for (const p of products) {
				const pdevs = await listAllProductDevices(p.id ?? p.slug ?? '');
				for (const d of pdevs) mergeProductDevice(devices, d);
			}
		} catch {
			// keep base data
		}

		return json({ devices, fetchedAt: new Date().toISOString() });
	} catch (err) {
		return json(
			{ error: err instanceof Error ? err.message : 'Particle API unavailable' },
			{ status: 502 }
		);
	}
};
