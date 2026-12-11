/**
 * Floor Write API (2026-12-11): a floor device's signing key and its row in the
 * cloud's `floor_devices`. No Vercel setting is involved.
 *
 * On the floor machine (the iMac), make the key file once:
 *
 *   npx tsx --tsconfig tsconfig.json scripts/floor-device-key.ts --device imac
 *
 *   Writes FLOOR_DEVICE_KEY_FILE (default ~/bims-floor/floor-device.key), mode 0600,
 *   never over an existing file. Prints only the key id and the PUBLIC key. Run again:
 *   prints the existing file's public key.
 *
 * Anywhere with a write login to Atlas (MONGODB_URI), register it; report first, then --apply:
 *
 *   ... scripts/floor-device-key.ts --register --device imac --public <b64> [--name "Lab iMac"] [--permissions a,b|*] [--apply]
 *   ... scripts/floor-device-key.ts --permissions logs.appendAudit,runs.start --device imac [--apply]
 *   ... scripts/floor-device-key.ts --disable --device imac [--apply]     (revoke: every call refused at once)
 *   ... scripts/floor-device-key.ts --enable --device imac [--apply]
 *
 * A new device starts with no permissions unless --permissions is given. Every
 * applied change writes one AuditLog row. The private key is never printed.
 */
import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import mongoose from 'mongoose';
import { FLOOR_DEVICE_ID_RE, floorKeyIdOf, generateFloorDeviceKey, parseFloorDeviceKey } from '../src/lib/server/floor-api/signing.js';
import { PERMISSION_NAME_RE } from '../src/lib/server/floor-api/define.js';
import { FloorDevice } from '../src/lib/server/floor-api/models.js';

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (f: string): string | null => {
	const i = args.indexOf(f);
	return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};

const APPLY = has('--apply');
const SCRIPT = 'scripts/floor-device-key.ts';

function fail(msg: string): never {
	console.error(msg);
	process.exit(1);
}

function keyPath(): string {
	return (process.env.FLOOR_DEVICE_KEY_FILE ?? '').trim() || join(homedir(), 'bims-floor', 'floor-device.key');
}

function printPublic(k: { device: string; keyId: string; publicKey: string }) {
	console.log(`device:     ${k.device}`);
	console.log(`key id:     ${k.keyId}`);
	console.log(`public key: ${k.publicKey}`);
	console.log('');
	console.log('Register it (from a machine with an Atlas write login):');
	console.log(`  npx tsx --tsconfig tsconfig.json ${SCRIPT} --register --device ${k.device} --public ${k.publicKey} --permissions <names|*> --apply`);
}

function generate(device: string) {
	const path = keyPath();
	if (existsSync(path)) {
		const k = parseFloorDeviceKey(readFileSync(path, 'utf8'));
		console.log(`${path} exists; nothing written.`);
		printPublic(k);
		return;
	}
	const k = generateFloorDeviceKey(device);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// 'wx': never over a file made meanwhile.
	writeFileSync(path, JSON.stringify(k) + '\n', { mode: 0o600, flag: 'wx' });
	console.log(`wrote ${path} (0600)`);
	printPublic(k);
}

function parsePermissions(raw: string | null): string[] | null {
	if (raw === null) return null;
	const list = raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.includes('*')) return ['*'];
	for (const p of list) if (!PERMISSION_NAME_RE.test(p)) fail(`not a permission name: ${p}`);
	return [...new Set(list)].sort();
}

async function audit(action: string, device: string, oldData: unknown, newData: unknown) {
	const { AuditLog } = await import('../src/lib/server/db/models/index.js');
	const { generateId } = await import('../src/lib/server/db/utils.js');
	await AuditLog.create({
		_id: generateId(),
		tableName: 'floor_devices',
		recordId: device,
		action,
		oldData,
		newData,
		changedAt: new Date(),
		changedBy: SCRIPT,
		reason: 'Floor Write API device registry'
	});
}

type Row = { _id: string; name?: string; publicKey: string; keyId: string; permissions?: string[]; disabledAt?: Date | null };
const pub = (r: Row | null) => (r ? { name: r.name ?? '', publicKey: r.publicKey, keyId: r.keyId, permissions: r.permissions ?? [], disabledAt: r.disabledAt ?? null } : null);

async function registry(device: string) {
	const uri = process.env.MONGODB_URI;
	if (!uri) fail('MONGODB_URI not set');
	await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
	try {
		const existing = (await FloorDevice.findById(device).lean()) as Row | null;
		const perms = parsePermissions(val('--permissions'));
		const now = new Date();
		let change: { action: string; set: Record<string, unknown> } | null = null;

		if (has('--register')) {
			const publicKey = (val('--public') ?? '').trim();
			const keyId = floorKeyIdOf(publicKey);
			if (!keyId) fail('--public must be a base64 Ed25519 public key');
			change = {
				action: existing ? 'floor_device.rekey' : 'floor_device.register',
				set: { publicKey, keyId, updatedAt: now, ...(val('--name') !== null ? { name: val('--name') } : {}), ...(perms ? { permissions: perms } : {}) }
			};
		} else if (has('--disable')) {
			change = { action: 'floor_device.disable', set: { disabledAt: now, updatedAt: now } };
		} else if (has('--enable')) {
			change = { action: 'floor_device.enable', set: { disabledAt: null, updatedAt: now } };
		} else if (perms) {
			change = { action: 'floor_device.permissions', set: { permissions: perms, updatedAt: now } };
		}

		console.log(`floor_devices/${device}:`, existing ? JSON.stringify(pub(existing)) : 'not registered');
		if (!change) return;
		if (!existing && change.action !== 'floor_device.register') fail(`floor_devices/${device} does not exist; --register it first`);
		console.log(`${change.action}:`, JSON.stringify(change.set));
		if (!APPLY) {
			console.log('Report only. Re-run with --apply to write it.');
			return;
		}
		if (existing) {
			await FloorDevice.updateOne({ _id: device }, { $set: change.set });
		} else {
			await FloorDevice.create({ _id: device, name: '', permissions: [], disabledAt: null, createdAt: now, ...change.set });
		}
		const after = (await FloorDevice.findById(device).lean()) as Row | null;
		await audit(change.action, device, pub(existing), pub(after));
		console.log(`applied: ${JSON.stringify(pub(after))}`);
	} finally {
		await mongoose.disconnect();
	}
}

async function main() {
	const device = (val('--device') ?? '').trim().toLowerCase();
	if (!FLOOR_DEVICE_ID_RE.test(device)) fail('--device <id> is required: a short lower-case name, e.g. imac');
	const touchesRegistry = has('--register') || has('--disable') || has('--enable') || val('--permissions') !== null;
	if (touchesRegistry) await registry(device);
	else generate(device);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
