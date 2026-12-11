/**
 * Floor Write API wave 3: every file in the wave 3 areas that writes with Mongoose
 * must sit behind the floor switch (on the floor the write goes through the Floor
 * Write API; off the floor it stays as it is).
 *
 * A static scan. A file is flagged when its code (comments stripped) has a write call
 *   .create( .insertOne( .updateOne( .save( .deleteOne( .bulkWrite( .findOneAndUpdate(
 *   .findByIdAndUpdate( .replaceOne( .insertMany( .updateMany( .deleteMany(
 * and never names a floor switch or floor write helper (FLOOR_SWITCH below).
 *
 * What it cannot see:
 *   - writes made through helpers in other folders (a route calling a lib function
 *     that writes is judged by the lib file only if that file is in an area here)
 *   - writes via dynamic property access (model[op](...), a method name in a variable),
 *     raw driver handles passed around, or a mongoose plugin / middleware
 *   - whether the switch actually guards each write: one floorEnabled() anywhere in a
 *     file clears the whole file
 *   - .svelte files and anything outside the listed areas
 * It can also flag a call that is not a database write (`.create(` on something else);
 * such a file goes in ALLOWED with the reason.
 *
 * ALLOWED: file -> reason. Seeded (2026-12-11) with the files the area agents were
 * converting at the time, "wave 3 pending: <area>"; the coordinator prunes them after
 * the merges. A stale entry (the file passes now, or is gone) fails the last test, so
 * the list only ever shrinks to what is really left.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = join(__dirname, '../../../..');

/** The wave 3 areas: directories walked in full, and the top-level lib files by name. */
const AREAS: { dir: string; only?: RegExp; deep: boolean }[] = [
	// Opentron
	{ dir: 'src/routes', only: /^opentrons/, deep: true },
	{ dir: 'src/routes/api', only: /^opentrons/, deep: true },
	{ dir: 'src/lib/server/opentrons', deep: true },
	// Deck calibration / scanner
	{ dir: 'src/routes/manufacturing/cart-mfg/deck-calibration', deep: true },
	{ dir: 'src/routes/api', only: /^scanner/, deep: true },
	{ dir: 'src/routes/equipment/decks-trays', deep: true },
	// Robot arm
	{ dir: 'src/routes/manufacturing/cart-mfg/robot-arm', deep: true },
	{ dir: 'src/routes/api/robot-arm', deep: true },
	{ dir: 'src/routes/api/agent/robot-arm', deep: true },
	{ dir: 'src/lib/server', only: /^robot-arm.*\.ts$/, deep: false }
];

const WRITE_CALL = /\.(create|insertOne|updateOne|save|deleteOne|bulkWrite|findOneAndUpdate|findByIdAndUpdate|replaceOne|insertMany|updateMany|deleteMany)\(/;
/** The floor switch and the floor write helpers (floor/config, api-write, api-client, motion-writes, record-writes, log-writer, route-gate). */
const FLOOR_SWITCH =
	/\b(floorEnabled|floorRunsEnabled|isFloorServer|onFloor|floorApi|floorWrite|floorWriteNow|floorWritesOn|floorAudit|floorAuditRow|floorRecord|floorRecordLater|createRecord|updateRecord|saveRecord|floorLog|floorAppendMoves|floorDeviceEvent|floorChuteScan|floorCloseChuteWarning|floorRuntimeRef)\b/;

const ALLOWED: Record<string, string> = Object.fromEntries([
	['src/lib/server/opentrons/lpc-offsets.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/protocol-freshness.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/proxy.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/relay.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/run-lifecycle-records.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/run-lifecycle.ts', 'wave 3 pending: opentron'],
	['src/lib/server/opentrons/tip-cursor.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/labware/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/protocols/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/protocols/[protocolId]/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/protocols/[protocolId]/deploy/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/bridge-token/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/direct-calls/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/info/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/protocols/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/restart-server/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/opentrons-lab/robots/[id]/verb/+server.ts', 'wave 3 pending: opentron'],
	['src/routes/api/robot-arm/ot2-commands/+server.ts', 'wave 3 pending: robot arm'],
	['src/routes/api/robot-arm/tunnel/+server.ts', 'wave 3 pending: robot arm'],
	['src/routes/api/robot-arm/webhook/+server.ts', 'wave 3 pending: robot arm'],
	['src/routes/api/scanner-position-sets/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/api/scanner-position-sets/[id]/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/api/scanner-position-sets/[id]/deck-position/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/api/scanner-position-sets/[id]/positions/[slotIndex]/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/api/scanner/calibrate-tip/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/api/scanner/sweep/[id]/+server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/equipment/decks-trays/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/equipment/decks-trays/deck/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/equipment/decks-trays/tray/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/manufacturing/cart-mfg/deck-calibration/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/manufacturing/cart-mfg/deck-calibration/barcode-positions/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/manufacturing/cart-mfg/deck-calibration/scanner-positions/[setId]/+page.server.ts', 'wave 3 pending: deck calibration/scanner'],
	['src/routes/opentrons/devices/[robotId]/edit/+page.server.ts', 'wave 3 pending: opentron']
] as [string, string][]);

const isCode = (name: string) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts');

function walk(dir: string, deep: boolean, only: RegExp | undefined, out: string[]): void {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		if (only && !only.test(name)) continue;
		const p = join(dir, name);
		if (statSync(p).isDirectory()) {
			if (deep && name !== '__tests__') walk(p, true, undefined, out);
		} else if (isCode(name)) out.push(p);
	}
}

function areaFiles(): string[] {
	const out: string[] = [];
	for (const a of AREAS) walk(join(ROOT, a.dir), a.deep, a.only, out);
	return [...new Set(out.map((f) => relative(ROOT, f).split(sep).join('/')))].sort();
}

/** Code without comments (block, then line comments not inside a URL). */
function stripComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function unguardedWrites(src: string): string[] {
	const code = stripComments(src);
	if (FLOOR_SWITCH.test(code)) return [];
	return [...new Set([...code.matchAll(new RegExp(WRITE_CALL.source, 'g'))].map((m) => m[1]))].sort();
}

describe('direct Mongoose writes in the wave 3 areas sit behind the floor switch', () => {
	const files = areaFiles();
	const found: Record<string, string[]> = Object.fromEntries(files.map((f) => [f, unguardedWrites(readFileSync(join(ROOT, f), 'utf8'))]).filter(([, w]) => w.length));

	it('the scan sees the areas and catches each kind of write', () => {
		expect(files.length).toBeGreaterThan(50);
		expect(files.some((f) => f.startsWith('src/lib/server/opentrons/'))).toBe(true);
		expect(files.some((f) => /^src\/lib\/server\/robot-arm[^/]*\.ts$/.test(f))).toBe(true);
		for (const w of ['create', 'insertOne', 'updateOne', 'save', 'deleteOne', 'bulkWrite', 'findOneAndUpdate', 'findByIdAndUpdate', 'replaceOne', 'insertMany', 'updateMany', 'deleteMany']) {
			expect(unguardedWrites(`await Thing.${w}({ a: 1 });`), w).toEqual([w]);
		}
		expect(unguardedWrites(`if (floorEnabled()) await floorWrite('x', {}); else await Thing.updateOne({}, {});`)).toEqual([]);
		expect(unguardedWrites(`// Thing.updateOne() is gone\n/* Thing.create() */ const a = 1;`)).toEqual([]);
		expect(unguardedWrites(`const u = 'https://x.test/a'; await Thing.create({});`)).toEqual(['create']);
	});

	it('every file with a write call references the floor switch, or is allowed with a reason', () => {
		const unexplained = Object.entries(found)
			.filter(([f]) => !ALLOWED[f])
			.map(([f, w]) => `${f}: ${w.join(', ')}`);
		expect(unexplained, 'route these writes through floorApi() on the floor (floorEnabled()), or add the file to ALLOWED with a reason').toEqual([]);
	});

	it('every allowed entry has a reason, and none is stale', () => {
		for (const [f, why] of Object.entries(ALLOWED)) expect(why.trim().length, f).toBeGreaterThan(5);
		const stale = Object.keys(ALLOWED).filter((f) => !found[f]);
		expect(stale, 'these files pass the scan now (or are gone): remove them from ALLOWED').toEqual([]);
	});
});
