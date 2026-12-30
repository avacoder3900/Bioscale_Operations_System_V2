/**
 * Particle.io Cloud API client for IoT device management.
 * Access tokens are stored in the Integration collection: the original single token
 * (type: 'particle') and, once the R&D / field split is set up, one document per
 * product (type: 'particle_product'). See PARTICLE_PRODUCT_TYPE below.
 */
import { connectDB, Integration, ParticleDevice, generateId } from '$lib/server/db';

const PARTICLE_API_BASE = 'https://api.particle.io/v1';

interface ParticleApiDevice {
	id: string;
	name: string;
	serial_number?: string;
	platform_id: number;
	// Product devices report this as a NUMBER (verified live: SPU 255 returns 97),
	// which is the firmware's PRODUCT_VERSION. Declared string-only previously.
	firmware_version?: number | string;
	system_firmware_version?: string;
	status: string;
	last_heard: string | null;
	last_ip_address?: string;
	online: boolean;
	// GET /v1/devices/:id returns BOTH `connected` and `online` (verified against
	// the live API). Only `online` was declared, so any caller reading `connected`
	// — the magnetometer poll endpoint does — failed to type-check even though it
	// works at runtime.
	connected: boolean;
	/** True when the device is flagged for development in its product, which
	 *  suppresses the product firmware being force-pushed back over a manual flash. */
	development?: boolean;
	firmware_updates_enabled?: boolean;
	/** Split mode only: the configured product this device was listed from. */
	product_slug?: string;
	product_role?: ParticleProductRole;
}

/** PRD 11 §5.5: the hub may command R&D devices; field devices are read-mostly. */
export type ParticleProductRole = 'rnd' | 'field';
export const PARTICLE_PRODUCT_ROLES: readonly ParticleProductRole[] = ['rnd', 'field'];
export const isParticleProductRole = (v: unknown): v is ParticleProductRole =>
	v === 'rnd' || v === 'field';

/**
 * One `integrations` document per configured product (P1):
 *   { type: 'particle_product', productSlug, role: 'rnd' | 'field', accessToken, isActive }
 * A separate `type` from the original single-token document (`type: 'particle'`) so the
 * existing `findOne({ type: 'particle' })` callers and scripts keep reading exactly the
 * document they always did.
 *
 * Two modes:
 *  - legacy: no product document exists. One token, no product check — unchanged behaviour.
 *  - split:  at least one product document exists. The configured products are the
 *    allow-list: every device call goes through `/v1/products/<slug>/…` with that
 *    product's own token, a device in no configured product is refused, and a device in
 *    a `field` product accepts only the functions in FIELD_FUNCTION_ALLOWLIST.
 */
export const PARTICLE_PRODUCT_TYPE = 'particle_product';

/** P3: the only functions BIMS will call on a device in a field product. */
export const FIELD_FUNCTION_ALLOWLIST: readonly string[] = ['get_state', 'upload_log'];

export const FIELD_COMMAND_REFUSED = 'field device — commands are disabled';
export const UNCONFIGURED_PRODUCT_REFUSED =
	'device is not in a configured Particle product — commands are disabled';

/** Thrown before any request is sent to Particle when a command is not allowed. */
export class ParticleCommandRefusedError extends Error {
	readonly code = 'particle_command_refused';
	readonly status = 403;
	constructor(
		message: string,
		public readonly deviceId: string,
		public readonly productSlug: string | null,
		public readonly productRole: ParticleProductRole | null
	) {
		super(message);
		this.name = 'ParticleCommandRefusedError';
	}
}

/** Internal: carries the token, so it never leaves this module. */
interface ProductEntry {
	slug: string;
	role: ParticleProductRole;
	token: string;
}

async function loadProducts(): Promise<ProductEntry[]> {
	await connectDB();
	const docs = (await Integration.find({ type: PARTICLE_PRODUCT_TYPE, isActive: { $ne: false } })
		.sort({ productSlug: 1 })
		.lean()) as any[];
	const out: ProductEntry[] = [];
	for (const d of docs ?? []) {
		const slug = typeof d?.productSlug === 'string' ? d.productSlug.trim() : '';
		if (!slug || !isParticleProductRole(d?.role) || !d?.accessToken) continue;
		out.push({ slug, role: d.role, token: d.accessToken });
	}
	return out;
}

/** The configured products, without tokens. Empty = legacy single-token mode. */
export async function listConfiguredProducts(): Promise<{ productSlug: string; role: ParticleProductRole }[]> {
	return (await loadProducts()).map((p) => ({ productSlug: p.slug, role: p.role }));
}

/**
 * P1: the token for a product role, or — with no role — the original single token.
 * Never log or return the value outside this module's requests.
 */
async function getAccessToken(productRole?: ParticleProductRole): Promise<string> {
	if (productRole) {
		const product = (await loadProducts()).find((p) => p.role === productRole);
		if (!product) {
			throw new Error(`No Particle product with role "${productRole}" is configured. Add one in Particle Settings.`);
		}
		return product.token;
	}
	await connectDB();
	const integ = await Integration.findOne({ type: 'particle' }).lean() as any;
	if (!integ?.accessToken) {
		throw new Error('Particle integration not configured. Add an access token in Settings.');
	}
	return integ.accessToken;
}

async function rawFetch(path: string, token: string, options: RequestInit = {}): Promise<Response> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15000);
	return fetch(`${PARTICLE_API_BASE}${path}`, {
		...options,
		signal: controller.signal,
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
			...options.headers
		}
	}).finally(() => clearTimeout(timeout));
}

/** `token` omitted = the original single token (legacy mode and account-level calls). */
async function particleFetch(path: string, options: RequestInit = {}, token?: string): Promise<Response> {
	const res = await rawFetch(path, token ?? (await getAccessToken()), options);
	if (!res.ok) {
		const body = await res.json().catch(() => ({ error: res.statusText }));
		throw new Error(body.error_description || body.error || `Particle API error: ${res.status}`);
	}
	return res;
}

// ---- which product is a device in (split mode only)

const DEVICE_PRODUCT_TTL_MS = 5 * 60_000;
const deviceProductCache = new Map<string, { slug: string | null; at: number }>();

/** Forget which product each device is in (after the product list changes; tests). */
export function clearParticleProductCache(): void {
	deviceProductCache.clear();
}

/**
 * Finds the configured product a device belongs to by asking each product for it with
 * that product's own token. 404 means "not in this product"; any other failure throws,
 * so a command is never sent on a guess.
 */
async function resolveDeviceProduct(deviceId: string, products: ProductEntry[]): Promise<ProductEntry | null> {
	const hit = deviceProductCache.get(deviceId);
	if (hit && Date.now() - hit.at < DEVICE_PRODUCT_TTL_MS) {
		if (hit.slug === null) return null;
		const cached = products.find((p) => p.slug === hit.slug);
		if (cached) return cached;
	}
	for (const p of products) {
		const res = await rawFetch(`/products/${encodeURIComponent(p.slug)}/devices/${encodeURIComponent(deviceId)}`, p.token);
		if (res.ok) {
			deviceProductCache.set(deviceId, { slug: p.slug, at: Date.now() });
			return p;
		}
		if (res.status !== 404) {
			throw new Error(`Could not check Particle product "${p.slug}" for this device (HTTP ${res.status}). Nothing was sent to the device.`);
		}
	}
	deviceProductCache.set(deviceId, { slug: null, at: Date.now() });
	return null;
}

/** Where a device call goes: the plain device path (legacy) or its product's path and token. */
async function deviceRoute(deviceId: string): Promise<{ split: boolean; product: ProductEntry | null; base: string; token?: string }> {
	const products = await loadProducts();
	if (products.length === 0) return { split: false, product: null, base: `/devices/${deviceId}` };
	const product = await resolveDeviceProduct(deviceId, products);
	if (!product) return { split: true, product: null, base: '' };
	return {
		split: true,
		product,
		base: `/products/${encodeURIComponent(product.slug)}/devices/${encodeURIComponent(deviceId)}`,
		token: product.token
	};
}

/** Read calls: allowed on R&D and field devices, refused for a device in no configured product. */
async function readRoute(deviceId: string) {
	const route = await deviceRoute(deviceId);
	if (route.split && !route.product) {
		throw new Error('Device is not in a configured Particle product.');
	}
	return route;
}

export interface DeviceCommandPolicy {
	mode: 'legacy' | 'split';
	productSlug: string | null;
	productRole: ParticleProductRole | null;
	/** True when any function may be called (legacy mode, or an R&D product). */
	commandsAllowed: boolean;
	/** The functions that may be called when `commandsAllowed` is false. */
	allowedFunctions: readonly string[];
}

/** What BIMS may send to this device. Makes no change; split mode asks Particle which product it is in. */
export async function getDeviceCommandPolicy(deviceId: string): Promise<DeviceCommandPolicy> {
	const route = await deviceRoute(deviceId);
	if (!route.split) return { mode: 'legacy', productSlug: null, productRole: null, commandsAllowed: true, allowedFunctions: [] };
	if (!route.product) return { mode: 'split', productSlug: null, productRole: null, commandsAllowed: false, allowedFunctions: [] };
	const field = route.product.role === 'field';
	return {
		mode: 'split',
		productSlug: route.product.slug,
		productRole: route.product.role,
		commandsAllowed: !field,
		allowedFunctions: field ? FIELD_FUNCTION_ALLOWLIST : []
	};
}

/** P3: resolves the device's product and throws ParticleCommandRefusedError unless the call is allowed. */
async function commandRoute(deviceId: string, functionName: string | null) {
	const route = await deviceRoute(deviceId);
	if (!route.split) return route;
	if (!route.product) throw new ParticleCommandRefusedError(UNCONFIGURED_PRODUCT_REFUSED, deviceId, null, null);
	if (route.product.role === 'field' && !(functionName !== null && FIELD_FUNCTION_ALLOWLIST.includes(functionName))) {
		throw new ParticleCommandRefusedError(FIELD_COMMAND_REFUSED, deviceId, route.product.slug, 'field');
	}
	return route;
}

/**
 * List all devices. Legacy mode: every device the single token sees. Split mode: the
 * devices of the configured products only, each tagged with its product and role.
 */
export async function listDevices(): Promise<ParticleApiDevice[]> {
	const products = await loadProducts();
	if (products.length === 0) {
		const res = await particleFetch('/devices');
		return res.json();
	}
	const out: ParticleApiDevice[] = [];
	const seen = new Set<string>();
	for (const p of products) {
		for (const d of await listAllProductDevices(p.slug)) {
			if (!d?.id || seen.has(d.id)) continue;
			seen.add(d.id);
			deviceProductCache.set(d.id, { slug: p.slug, at: Date.now() });
			out.push({
				...d,
				online: !!d.online,
				connected: d.connected ?? !!d.online,
				last_heard: d.last_heard ?? d.last_handshake_at ?? null,
				product_slug: p.slug,
				product_role: p.role
			});
		}
	}
	return out;
}

/** Get a single device from the Particle Cloud */
export async function getDevice(deviceId: string): Promise<ParticleApiDevice> {
	const route = await readRoute(deviceId);
	const res = await particleFetch(route.base, {}, route.token);
	return res.json();
}

/** List products the token's account has access to. */
export async function listProducts(): Promise<{ id: number; slug?: string; name?: string }[]> {
	const res = await particleFetch('/products');
	const body = await res.json();
	return body?.products ?? [];
}

/**
 * Product-scoped device list, all pages. The user-scoped /devices call returns
 * no firmware_version for product-fleet devices — the console's "Firmware vNN"
 * number only exists on the product endpoint.
 */
export async function listAllProductDevices(productIdOrSlug: number | string): Promise<any[]> {
	const out: any[] = [];
	const perPage = 100;
	// A configured product is read with its own token; anything else with the original one.
	const token = (await loadProducts()).find((p) => p.slug === String(productIdOrSlug))?.token;
	for (let page = 1; page <= 20; page++) {
		const res = await particleFetch(
			`/products/${productIdOrSlug}/devices?per_page=${perPage}&page=${page}`,
			{},
			token
		);
		const body = await res.json();
		const devices: any[] = body?.devices ?? [];
		out.push(...devices);
		const totalPages = body?.meta?.total_pages;
		if (
			devices.length === 0 ||
			(typeof totalPages === 'number' && page >= totalPages) ||
			(totalPages == null && devices.length < perPage)
		) {
			break;
		}
	}
	return out;
}

/**
 * Last known device vitals (GET /v1/diagnostics/:id/last) — the data behind the
 * console's "Last vitals" panel. Payload shape varies by Device OS version, so
 * every field is extracted defensively and may come back null.
 */
export async function getLastVitals(deviceId: string): Promise<{
	updatedAt: string | null;
	signalStrength: number | null;
	signalQuality: number | null;
	operator: string | null;
	accessTechnology: string | null;
	cellGlobalIdentity: string | null;
	roundTripMs: number | null;
	ramUsed: number | null;
	ramTotal: number | null;
	disconnects: number | null;
	rateLimitedPublishes: number | null;
}> {
	const route = await readRoute(deviceId);
	const res = await particleFetch(
		route.product
			? `/products/${encodeURIComponent(route.product.slug)}/diagnostics/${encodeURIComponent(deviceId)}/last`
			: `/diagnostics/${deviceId}/last`,
		{},
		route.token
	);
	const body = await res.json();
	const d = body?.diagnostics ?? {};
	const p = d.payload?.device ?? {};
	const svc = d.payload?.service ?? {};
	const num = (v: unknown): number | null => (typeof v === 'number' && isFinite(v) ? v : null);
	const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
	return {
		updatedAt: str(d.updated_at),
		signalStrength: num(p.network?.signal?.strength),
		signalQuality: num(p.network?.signal?.quality),
		operator: str(p.network?.cellular?.operator),
		accessTechnology: str(
			p.network?.cellular?.radio_access_technology ?? p.network?.signal?.at
		),
		cellGlobalIdentity: str(p.network?.cellular?.cell_global_identity),
		roundTripMs: num(svc.coap?.round_trip),
		ramUsed: num(p.system?.memory?.used),
		ramTotal: num(p.system?.memory?.total),
		disconnects: num(p.cloud?.connection?.disconnects ?? p.cloud?.disconnects),
		rateLimitedPublishes: num(p.cloud?.publish?.rate_limited)
	};
}

/** Ping a device (PUT /v1/devices/:id/ping). Read-only: allowed on field devices. */
export async function pingDevice(deviceId: string): Promise<{ online: boolean; ok: boolean }> {
	const route = await readRoute(deviceId);
	const res = await particleFetch(`${route.base}/ping`, { method: 'PUT' }, route.token);
	return res.json();
}

/** Rename a device. A change to the device record: refused for field devices. */
export async function renameDevice(deviceId: string, name: string): Promise<void> {
	const route = await commandRoute(deviceId, null);
	await particleFetch(route.base, { method: 'PUT', body: JSON.stringify({ name }) }, route.token);
}

/**
 * Call a function on a device. In split mode the device's product is resolved first
 * (P3): a field device accepts only FIELD_FUNCTION_ALLOWLIST, a device in no configured
 * product accepts nothing, and the refusal is thrown before any request to the device.
 */
export async function callFunction(deviceId: string, functionName: string, arg: string = ''): Promise<{ return_value: number }> {
	const route = await commandRoute(deviceId, functionName);
	const res = await particleFetch(
		`${route.base}/${functionName}`,
		{ method: 'POST', body: JSON.stringify({ arg }) },
		route.token
	);
	return res.json();
}

/** Read a variable from a device. Read-only: allowed on field devices. */
export async function getVariable(deviceId: string, variableName: string): Promise<any> {
	const route = await readRoute(deviceId);
	const res = await particleFetch(`${route.base}/${variableName}`, {}, route.token);
	return res.json();
}

/**
 * Check a product token before it is saved: one page of that product's device list.
 * Returns how many devices the product holds.
 */
export async function testProductConnection(productSlug: string, accessToken: string): Promise<{ deviceCount: number }> {
	const res = await rawFetch(`/products/${encodeURIComponent(productSlug)}/devices?per_page=1&page=1`, accessToken);
	if (!res.ok) {
		const body = await res.json().catch(() => ({ error: res.statusText }));
		throw new Error(body.error_description || body.error || `HTTP ${res.status}`);
	}
	const body = await res.json();
	const total = body?.meta?.total_records;
	return { deviceCount: typeof total === 'number' ? total : (body?.devices?.length ?? 0) };
}

/** Test connection by listing devices — returns device count on success */
export async function testConnection(accessToken: string): Promise<{ deviceCount: number }> {
	const res = await fetch(`${PARTICLE_API_BASE}/devices`, {
		headers: { Authorization: `Bearer ${accessToken}` }
	});
	if (!res.ok) {
		const body = await res.json().catch(() => ({ error: res.statusText }));
		throw new Error(body.error_description || body.error || `HTTP ${res.status}`);
	}
	const devices: ParticleApiDevice[] = await res.json();
	return { deviceCount: devices.length };
}

/**
 * Extract trailing numeric ID from a device name or UDI.
 * e.g. "BT-M01-0000-0209" → "0209", "SPU-0209" → "0209"
 */
function extractNumericId(name: string): string | null {
	const match = name.match(/(\d+)$/);
	return match ? match[1] : null;
}

/**
 * Device names that are eligible for SPU auto-creation during linking.
 *
 * Deliberately strict. The Particle account holds far more than SPUs — cartridge
 * decks (Cartridge_Deck_GEN4_001), tip calibrators, bench tools (TOOL-CT-047) and
 * scratch devices (new4, Argon, owl_narwhal) all carry trailing digits and would
 * otherwise mint junk SPU records into a sacred collection. Only the real SPU
 * naming scheme qualifies; everything else still falls through to `unmatched`.
 */
export const SPU_DEVICE_NAME_PATTERN = /^BT-M01-\d{4}-\d{4}$/;

/**
 * Match Particle devices to SPUs by numeric suffix (e.g. BT-M01-0000-0209 ↔ SPU-0209).
 * Updates SPU.particleLink with the Particle device ID and serial number.
 *
 * A device whose name matches SPU_DEVICE_NAME_PATTERN but has no corresponding SPU
 * gets one created automatically (status 'draft'), so a newly registered device shows
 * up in BIMS without a separate manual registration step.
 */
export async function linkDevicesToSpus(
	actor?: { _id?: string; username?: string }
): Promise<{ linked: number; alreadyLinked: number; created: string[]; unmatched: string[]; errors: string[] }> {
	await connectDB();
	const { Spu, AuditLog } = await import('$lib/server/db');
	const devices = await listDevices();
	const allSpus = await Spu.find({}, { _id: 1, udi: 1, particleLink: 1 }).lean() as any[];
	const errors: string[] = [];
	const unmatched: string[] = [];
	const created: string[] = [];
	const actorLabel = actor?.username ?? actor?._id ?? 'system:particle-sync';
	let linked = 0;
	let alreadyLinked = 0;

	// Lookup maps. `spuByNumber` keeps the original raw-suffix behaviour untouched.
	// `spuByNumberNorm` ignores zero-padding so an existing "SPU-255" still matches a
	// device named "BT-M01-0000-0255" instead of minting a duplicate into a sacred
	// (undeletable) collection — but it is consulted ONLY for SPU-named devices, see below.
	const normaliseNum = (num: string) => String(parseInt(num, 10));
	const spuByNumber = new Map<string, any>();
	const spuByNumberNorm = new Map<string, any>();
	const spuByUdi = new Map<string, any>();
	for (const spu of allSpus) {
		if (spu.udi) spuByUdi.set(spu.udi, spu);
		const num = extractNumericId(spu.udi);
		if (num) {
			spuByNumber.set(num, spu);
			spuByNumberNorm.set(normaliseNum(num), spu);
		}
	}

	for (const device of devices) {
		const deviceName = device.name?.trim();
		if (!deviceName) {
			unmatched.push(`Device ${device.id} (no name)`);
			continue;
		}

		// Extract numeric suffix from Particle device name
		const deviceNum = extractNumericId(deviceName);
		if (!deviceNum) {
			unmatched.push(`${deviceName} (no numeric ID)`);
			continue;
		}

		// Exact UDI wins, then raw suffix (unchanged legacy behaviour). The padding-
		// normalised map is a LAST resort and only for devices whose name is a real SPU
		// name — otherwise "Cartridge_Deck_GEN4_001" (suffix "001" → "1") would match SPU
		// BT-M01-0000-0001 (suffix "0001" → "1") and rename it to the deck's name.
		let spu = spuByUdi.get(deviceName) ?? spuByNumber.get(deviceNum);
		if (!spu && SPU_DEVICE_NAME_PATTERN.test(deviceName)) {
			spu = spuByNumberNorm.get(normaliseNum(deviceNum));
		}

		// No SPU for this device yet — auto-create one if the name is a real SPU name.
		if (!spu) {
			if (!SPU_DEVICE_NAME_PATTERN.test(deviceName)) {
				unmatched.push(`${deviceName} (no SPU with number ${deviceNum})`);
				continue;
			}

			let newSpuId: string;
			try {
				newSpuId = generateId();
				const now = new Date();
				await Spu.create({
					_id: newSpuId,
					udi: deviceName,
					// The device name IS the printed identifier for these units.
					barcode: deviceName,
					status: 'draft',
					assemblyStatus: 'created',
					qcStatus: 'pending',
					statusTransitions: [{
						_id: generateId(),
						from: null,
						to: 'draft',
						changedBy: { _id: actor?._id ?? 'system:particle-sync', username: actorLabel },
						changedAt: now,
						reason: 'auto_created_particle_sync'
					}],
					// Deliberately NOT the acting user: /assembly's "Start new build" reuses a
					// recent draft matching { createdBy: <user>, status:'draft',
					// assemblyStatus:'created' }, which would make an operator assemble a
					// physical unit under a UDI already bound to a Particle device.
					createdBy: 'system:particle-sync'
				});
			} catch (err) {
				errors.push(`${deviceName}: auto-create failed — ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}

			// Registered immediately so a later failure can never orphan an SPU that is
			// absent from created[]/the lookup maps — the row cannot be deleted afterwards.
			spu = { _id: newSpuId, udi: deviceName, particleLink: null };
			spuByNumber.set(deviceNum, spu);
			spuByNumberNorm.set(normaliseNum(deviceNum), spu);
			spuByUdi.set(deviceName, spu);
			created.push(deviceName);

			try {
				await AuditLog.create({
					_id: generateId(),
					tableName: 'spus',
					recordId: newSpuId,
					action: 'INSERT',
					newData: {
						udi: deviceName,
						status: 'draft',
						autoCreatedFrom: 'particle',
						particleDeviceId: device.id
					},
					reason: 'Auto-created from Particle device during link',
					changedBy: actorLabel
				});
			} catch (err) {
				errors.push(`${deviceName}: SPU created but audit log failed — ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		// Check if already linked to this device (before the collision guard, so a
		// long-standing link is not re-reported as an error on every single run).
		if (spu.particleLink?.particleDeviceId === device.id) {
			alreadyLinked++;
			continue;
		}

		// Two distinct SPU-named devices share a trailing-digit suffix (e.g.
		// BT-M01-0000-0255 vs BT-M01-0001-0255). Overwriting would silently rename the SPU
		// and steal the other device's link, so refuse and report instead. Non-SPU-named
		// devices are exempt: renaming "SPU-0209" → "BT-M01-0000-0209" is the intended
		// legacy behaviour and must keep working.
		if (spu.udi && spu.udi !== deviceName
			&& SPU_DEVICE_NAME_PATTERN.test(spu.udi) && SPU_DEVICE_NAME_PATTERN.test(deviceName)) {
			errors.push(`${deviceName}: suffix ${deviceNum} already belongs to ${spu.udi} — not relinking`);
			continue;
		}

		try {
			await Spu.updateOne(
				{ _id: spu._id },
				{
					$set: {
						udi: deviceName,
						'particleLink.particleDeviceId': device.id,
						'particleLink.particleSerial': device.serial_number ?? null,
						'particleLink.linkedAt': new Date()
					}
				}
			);
			linked++;
		} catch (err) {
			errors.push(`${deviceName}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return { linked, alreadyLinked, created, unmatched, errors };
}

/**
 * Sync all devices from Particle Cloud into the local ParticleDevice collection.
 * Upserts by particleDeviceId to keep local DB in sync.
 */
export async function syncDevices(
	actor?: { _id?: string; username?: string }
): Promise<{ synced: number; created: string[]; errors: string[] }> {
	await connectDB();
	const devices = await listDevices();
	const errors: string[] = [];
	let synced = 0;

	for (const d of devices) {
		try {
			const existing = await ParticleDevice.findOne({ particleDeviceId: d.id }).lean() as any;
			const update = {
				particleDeviceId: d.id,
				name: d.name,
				serialNumber: d.serial_number ?? null,
				platformId: d.platform_id,
				firmwareVersion: d.firmware_version ?? null,
				systemVersion: d.system_firmware_version ?? null,
				status: d.online ? 'online' : 'offline',
				lastHeardAt: d.last_heard ? new Date(d.last_heard) : null,
				lastIpAddress: d.last_ip_address ?? null
			};

			if (existing) {
				await ParticleDevice.updateOne({ _id: existing._id }, { $set: update });
			} else {
				await ParticleDevice.create({ _id: generateId(), ...update });
			}
			synced++;
		} catch (err) {
			errors.push(`Device ${d.id}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// Update integration sync status
	await Integration.updateOne(
		{ type: 'particle' },
		{
			$set: {
				lastSyncAt: new Date(),
				lastSyncStatus: errors.length ? 'error' : 'success',
				lastSyncError: errors.length ? errors.join('; ') : null
			}
		}
	);

	// Auto-link devices to SPUs after sync (also auto-creates SPUs for new devices).
	// Linking is non-fatal to the sync itself, but its errors must NOT be swallowed —
	// this path writes to a sacred collection, so a silent failure is unacceptable.
	let created: string[] = [];
	try {
		const linkResult = await linkDevicesToSpus(actor);
		created = linkResult.created;
		errors.push(...linkResult.errors);
	} catch (err) {
		errors.push(`Linking failed: ${err instanceof Error ? err.message : String(err)}`);
	}

	// Service-flag reconcile (SPU-INV-08): resend the yellow-LED bit to any
	// linked, ONLINE device whose stored flag doesn't match its SPU's status —
	// closes the "status changed while the device was unplugged" gap. Dynamic
	// import because service-flag.ts imports callFunction from this module.
	try {
		const { syncServiceFlag, desiredServiceFlag } = await import('$lib/server/service-flag');
		const { Spu } = await import('$lib/server/db');
		// Field devices are skipped: set_service is a command, and BIMS does not command them.
		const onlineIds = devices.filter((d) => d.online && d.product_role !== 'field').map((d) => d.id);
		const linked = await Spu.find({ 'particleLink.particleDeviceId': { $in: onlineIds } })
			.select('status particleLink')
			.lean() as any[];
		for (const s of linked) {
			const want = Number(desiredServiceFlag(s.status ?? 'draft'));
			const pl = s.particleLink ?? {};
			if (pl.serviceFlag !== want || pl.serviceFlagState !== 'synced') {
				await syncServiceFlag(s._id);
			}
		}
	} catch (err) {
		errors.push(`Service-flag reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
	}

	return { synced, created, errors };
}
