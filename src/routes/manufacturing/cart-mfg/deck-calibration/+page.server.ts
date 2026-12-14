/**
 * Deck Calibration Studio (DECK-CALIBRATION-STUDIO).
 *
 * Graphical deck + jog-to-teach + group apply. Pick a deck (one native Opentrons
 * labware def = all fill holes) and a robot; see every hole at its real x/y;
 * box/click-select a group; jog the OT-2 pipette to a reference hole (maintenance
 * run, same flow as scanner-position teaching) to CAPTURE the real offset; apply
 * that offset to the whole selection. Corrections persist via the apply-edit
 * engine (Mongo source of truth + per-hole history + best-effort lab-Mac mirror)
 * and reach the robot by re-uploading the protocol (corrected labware auto-bundles).
 *
 * Jog itself is driven client-side against the existing maintenance API
 * (/api/opentrons-lab/robots/[id]/maintenance/...). This file owns load + the
 * batch-apply and sync server actions.
 */
import { storedProtocolForRobot } from '$lib/server/opentrons/protocol-freshness';
import type { ProcessType } from '$lib/opentrons/ot2-protocol';
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import {
	connectDB,
	LabwareDefinition,
	OpentronsRobot,
	OpentronProtocol,
	TipCalibratorFixture,
	AuditLog,
	generateId,
	Equipment,
	ReagentBatchRecord
} from '$lib/server/db';
import { labwareWellsFor } from '$lib/manufacturing/reagent-well-issues';

/** One run-page well-tracker entry, resolved onto this deck's labware wells. */
type StudioIssueMark = {
	runId: string; issueId: string; runAt: string | null;
	resolvedAt: string | null; resolvedBy: string | null; resolvedNote: string | null;
	deckPosition: number; well: number; reagentName: string | null;
	issue: string; note: string | null; loggedBy: string | null; loggedAt: string | null;
	labwareWells: string[];
};
import {
	applyDeckEditBatch,
	applyDeckEditsPerWell,
	deckEditHistory
} from '$lib/server/services/deck-calibration/apply-edit';
import { getRobot, robotUploadProtocol, assembleProtocolUpload } from '$lib/server/opentrons/proxy';
import { validUploadedResult, type UploadedProtocolResult } from '$lib/opentrons/ot2-protocol';
// The single source of truth for "is this Z a height a pipette may be sent to".
// Shared with the probe path (resolveCalibratorPoint) so the studio cannot save a
// value the robot would then refuse to use — one window, one definition.
import { CAL_Z_LIMITS, plausibleZ } from '$lib/server/services/deck-calibration/tip-calibrator';
import {
	publishDeckVersion,
	rollbackDeckVersion,
	listDeckVersions
} from '$lib/server/services/deck-calibration/deck-versions';
import { isDeckLoadName, resolveLabwareDefinition } from '$lib/server/services/deck-calibration/resolve';
// CALIB-5: the tip rack (slot 11) and tube rack (slot 10) are shared definitions
// offset PER ROBOT; the Studio writes those rows and never the shared document.
import {
	rackSlotFor,
	listRackOffsets,
	saveRackOffset,
	revertRackOffset,
	type RackOffsetRow,
	type RackLine
} from '$lib/server/services/deck-calibration/rack-offsets';
import { isHardenedRobot } from '$lib/server/services/deck-calibration/rollout';
import { nextStudioTipWell } from '$lib/server/opentrons/tip-cursor';
import { DeckVersion } from '$lib/server/db';
import { floorAuditRow, floorWrite, FloorWriteError, onFloor } from '$lib/server/floor/api-write';
import { createRecord, updateRecord } from '$lib/server/floor/record-writes';
import { floorRecordId } from '$lib/server/services/deck-calibration/scanner-sets-floor';
import type { PageServerLoad, Actions } from './$types';

/**
 * One AuditLog row. On the floor (Floor Write API wave 3, 2026-12-11) logs.appendAudit
 * as the signed-in user; elsewhere AuditLog.create as before.
 */
async function audit(row: { tableName: string; recordId: string; action: string; newData?: Record<string, unknown>; changedAt: Date; changedBy?: string }): Promise<void> {
	if (onFloor()) return floorAuditRow(row);
	await AuditLog.create({ _id: generateId(), ...row });
}

/** A refused or unsent floor write, as the page's action answer. */
function floorFail(e: unknown) {
	return fail(e instanceof FloorWriteError ? e.status : 500, { error: e instanceof Error ? e.message : 'Not Saved' });
}

const DECK_RE = /(gen4deck|cartridge_deck)/i;
// The two tube racks + two tip racks used by the wax/reagent protocols (slots 10/11).
const TUBE_RACKS = ['cosmas_and_damian_drybath_tuberack', 'custom_2ml_24_tube_rack'];
const TIP_RACKS = ['cosmasanddamian_96_tiprack_20ul', 'cosmas_and_damian_biotix_96_200ul_tiprack'];
// Default OT-2 slot per labware kind (deck/carriage spans 1-9 from slot 1).
const SLOT_FOR_KIND: Record<string, string> = { deck: '1', tube: '10', tip: '11' };

/**
 * The robot-arm line's own rack pages (2026-11-19) render this Studio from
 * /manufacturing/cart-mfg/robot-arm/calibrate/{tube-rack,tip-rack} and re-export
 * this load + these actions. The PATH decides the line (never a form field), so
 * an arm page can only read and write the arm line's offsets, and this page only
 * the normal line's.
 */
const ARM_RACK_PAGES: Record<string, 'tube' | 'tip'> = {
	'/manufacturing/cart-mfg/robot-arm/calibrate/tube-rack': 'tube',
	'/manufacturing/cart-mfg/robot-arm/calibrate/tip-rack': 'tip'
};
function armRackKind(url: URL): 'tube' | 'tip' | null {
	return ARM_RACK_PAGES[url.pathname.replace(/\/+$/, '')] ?? null;
}
function rackLineFor(url: URL): RackLine {
	return armRackKind(url) ? 'arm' : 'standard';
}

/**
 * CALIB-5: the message the shared-write actions answer with when the labware is
 * a rack. One definition serves every robot, so the Studio keeps it read-only
 * and routes the operator to the per-robot offset instead. Null = not a rack.
 */
function refuseSharedRackWrite(loadName: string): string | null {
	const slot = rackSlotFor(loadName);
	if (slot === null) return null;
	return (
		`${loadName} is the shared ${slot === '11' ? 'tip' : 'tube'}-rack definition (slot ${slot}) — every robot loads it, so editing it would ` +
		`move all of them at once. Nothing was written. On the ${slot === '11' ? 'Tip rack' : 'Tube rack'} tab, Apply / Set position / Shift whole grid ` +
		`save the SELECTED robot's own offset for this rack instead (the whole rack moves together).`
	);
}

/**
 * The calibrator point baked into the .py before it was BIMS-tunable. Used when a
 * robot has no saved fixture yet, so the wizard always shows a real starting point
 * instead of 0,0,0 (which would drive the pipette into the corner of the deck).
 */
const CAL_DEFAULTS = { x: 125.181, y: 173.247, z: 34.491, zCalWax: 34.491, zCalReagent: 40.8 };
/** Keep the undo list short — operators only ever reach for the last few teaches. */
const CAL_HISTORY_MAX = 10;

/** One taught calibrator point, serialised for the client (dates → ISO strings). */
type CalHistoryEntry = {
	position: { x: number; y: number; z: number };
	zCalWax: number;
	zCalReagent: number;
	capturedBy: string | null;
	capturedAt: string | null;
	source: string;
	note: string | null;
};
type CalEntry = {
	robotId: string;
	/** Deck this fixture belongs to (2026-08-28 rekey); null on legacy rows. */
	deckLoadName: string | null;
	deckKey: string | null;
	position: { x: number; y: number; z: number };
	zCalWax: number;
	zCalReagent: number;
	capturedBy: string | null;
	capturedAt: string | null;
	history: CalHistoryEntry[];
	/**
	 * True when this robot has no fixture row of its own and these numbers came
	 * from the shared 'global' row (loadCalibratorFixture's precedence: own row →
	 * 'global' → the .py default). It matters because the first Save forks the
	 * robot off 'global' permanently — from then on a change to the shared fixture
	 * stops reaching it — so the page has to be able to say so before the operator
	 * commits.
	 */
	inheritedFromGlobal: boolean;
};

/** Shape one raw history subdoc for the client, filling any gap with the defaults. */
function toCalHistoryEntry(h: any): CalHistoryEntry {
	return {
		position: {
			x: Number(h?.position?.x ?? CAL_DEFAULTS.x),
			y: Number(h?.position?.y ?? CAL_DEFAULTS.y),
			z: Number(h?.position?.z ?? CAL_DEFAULTS.z)
		},
		zCalWax: Number(h?.zCalWax ?? CAL_DEFAULTS.zCalWax),
		zCalReagent: Number(h?.zCalReagent ?? CAL_DEFAULTS.zCalReagent),
		capturedBy: h?.capturedBy?.username ?? null,
		capturedAt: h?.capturedAt?.toISOString?.() ?? null,
		source: h?.source ?? 'manual',
		note: h?.note ?? null
	};
}

/**
 * Turn the fixture doc we are about to overwrite into a history subdoc. Unlike
 * toCalHistoryEntry this stays in Mongo types (Date, operator object) because the
 * result is written straight back into history[]. `source`/`note` are supplied by
 * the caller and describe the write that is replacing this value.
 */
function toPrevSnapshot(prev: any) {
	return {
		position: {
			x: Number(prev?.position?.x ?? CAL_DEFAULTS.x),
			y: Number(prev?.position?.y ?? CAL_DEFAULTS.y),
			z: Number(prev?.position?.z ?? CAL_DEFAULTS.z)
		},
		zCalWax: Number(prev?.zCalWax ?? CAL_DEFAULTS.zCalWax),
		zCalReagent: Number(prev?.zCalReagent ?? CAL_DEFAULTS.zCalReagent),
		// Who captured the value being replaced, and when — not the person replacing it.
		capturedBy: prev?.capturedBy ?? null,
		capturedAt: prev?.capturedAt ?? null
	};
}

/**
 * Shape one raw TipCalibratorFixture doc for the client. Every read of a
 * calibrator (load + both actions) goes through here so the UI always gets the
 * same object, including for robots whose fixture predates the history array.
 *
 * `opts` exists because one doc can be surfaced under two identities: its own
 * row, and — for every robot that has no row — the shared 'global' fixture
 * standing in for that robot. In the second case the entry is keyed by the
 * borrowing robot, not by 'global', because the page looks calibrators up by
 * robotId.
 */
function toCalEntry(c: any, opts?: { robotId?: string; inheritedFromGlobal?: boolean }): CalEntry {
	const inheritedFromGlobal = opts?.inheritedFromGlobal === true;
	return {
		robotId: String(opts?.robotId ?? c?.robotId ?? ''),
		// Deck identity (2026-08-28): fixtures are keyed by deck, so the page must
		// pick the row for the DECK it is teaching, not for the robot. Without
		// these the client fell back to robot matching and loaded B14's robot-arm
		// row while deck-003 was selected — then sent it as a jogged override.
		deckLoadName: c?.deckLoadName ?? null,
		deckKey: c?.deckKey ?? null,
		position: {
			x: Number(c?.position?.x ?? CAL_DEFAULTS.x),
			y: Number(c?.position?.y ?? CAL_DEFAULTS.y),
			z: Number(c?.position?.z ?? CAL_DEFAULTS.z)
		},
		zCalWax: Number(c?.zCalWax ?? CAL_DEFAULTS.zCalWax),
		zCalReagent: Number(c?.zCalReagent ?? CAL_DEFAULTS.zCalReagent),
		capturedBy: c?.capturedBy?.username ?? null,
		capturedAt: c?.capturedAt?.toISOString?.() ?? null,
		// An inherited entry deliberately carries NO history: the undo list drives
		// revertCalibrator, which only ever writes the robot's own row. Handing the
		// operator 'global' teaches as this robot's undo points would offer a revert
		// that either 404s or forks the robot off 'global' by accident.
		history: inheritedFromGlobal || !Array.isArray(c?.history) ? [] : c.history.map(toCalHistoryEntry),
		inheritedFromGlobal
	};
}

export const load: PageServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();

	const defs = (await LabwareDefinition.find({}, { loadName: 1, namespace: 1, version: 1 }).lean()) as any[];
	const toOpt = (d: any) => ({ loadName: d.loadName, namespace: d.namespace ?? '', version: d.version ?? 1 });
	const decks = defs.filter((d) => DECK_RE.test(d.loadName)).map(toOpt).sort((a, b) => a.loadName.localeCompare(b.loadName));
	const tubeRacks = defs.filter((d) => TUBE_RACKS.includes(d.loadName)).map(toOpt).sort((a, b) => a.loadName.localeCompare(b.loadName));
	const tipRacks = defs.filter((d) => TIP_RACKS.includes(d.loadName)).map(toOpt).sort((a, b) => a.loadName.localeCompare(b.loadName));

	const robotsRaw = (await OpentronsRobot.find({}, { name: 1, robotSide: 1, isActive: 1 }).lean()) as any[];
	const robots = robotsRaw
		.map((r) => ({ _id: String(r._id), name: r.name ?? String(r._id), robotSide: r.robotSide ?? null, isActive: r.isActive !== false }))
		.sort((a, b) => a.name.localeCompare(b.name));

	// What kind of labware are we calibrating: deck | tube | tip | calibrator.
	// The calibrator is a fixed fixture (not labware) — no options, no wells.
	const armKind = armRackKind(url);
	const rackLine = rackLineFor(url);
	const kind = (armKind ?? (url.searchParams.get('kind')?.trim() || 'deck')) as 'deck' | 'tube' | 'tip' | 'calibrator';
	const optionsForKind = kind === 'tube' ? tubeRacks : kind === 'tip' ? tipRacks : kind === 'calibrator' ? [] : decks;
	const selected = kind === 'calibrator' ? '' : (url.searchParams.get('deck')?.trim() || (optionsForKind[0]?.loadName ?? ''));
	const slot = SLOT_FOR_KIND[kind] ?? '1';

	let wells: { name: string; x: number; y: number; z: number; depth: number }[] = [];
	let dimensions = { x: 0, y: 0, z: 0 };
	let history: any[] = [];
	let editedWells: string[] = [];

	if (selected && optionsForKind.some((d) => d.loadName === selected)) {
		const def = (await LabwareDefinition.findOne({ loadName: selected }).lean()) as any;
		const wmap = def?.definition?.wells ?? {};
		const dim = def?.definition?.dimensions ?? {};
		dimensions = { x: Number(dim.xDimension ?? 0), y: Number(dim.yDimension ?? 0), z: Number(dim.zDimension ?? 0) };
		wells = Object.keys(wmap).map((name) => ({
			name,
			x: Number(wmap[name]?.x ?? 0),
			y: Number(wmap[name]?.y ?? 0),
			z: Number(wmap[name]?.z ?? 0),
			// Rack tabs park Move To Hole above the hole by a height that clears the rim.
			depth: Number(wmap[name]?.depth ?? 0)
		}));
		const hist = await deckEditHistory(selected, 200);
		editedWells = Array.from(new Set(hist.map((h: any) => h.wellName)));
		history = hist.slice(0, 100).map((h: any) => ({
			wellName: h.wellName, delta: h.delta, before: h.before, after: h.after,
			createdBy: h.createdBy ?? '', createdAt: h.createdAt?.toISOString?.() ?? ''
		}));
	}

	// Per-robot calibration: all global offsets + tip-calibrator fixtures (client picks by robot).
	// Includes the per-robot undo history (newest first) so the wizard can show the
	// previous value and offer one-click revert without a second round-trip.
	const calRows = (await TipCalibratorFixture.find({}).lean()) as any[];
	// A robot with no row of its own silently runs on the shared 'global' fixture
	// (loadCalibratorFixture's precedence). Looking calibrators up by robotId would
	// find nothing for those robots, so the page would show the .py defaults and
	// give no hint that the numbers actually in force belong to another document.
	// Synthesise one entry per such robot, keyed by that robot and flagged, so the
	// page can warn that the first Save forks it off 'global' for good. When there
	// is no 'global' row there is nothing to inherit — the robot really is on the
	// .py defaults, and the page's existing no-entry path already says so.
	const globalRow = calRows.find((c) => String(c?.robotId ?? '') === 'global') ?? null;
	const taughtRobotIds = new Set(calRows.map((c) => String(c?.robotId ?? '')));
	const calibrators = [
		...calRows.map((c) => toCalEntry(c)),
		...(globalRow
			? robots
					.filter((r) => !taughtRobotIds.has(r._id))
					.map((r) => toCalEntry(globalRow, { robotId: r._id, inheritedFromGlobal: true }))
			: [])
	];

	// Version history for the selected deck (empty for racks — only decks are versioned).
	const versions = selected && isDeckLoadName(selected) ? await listDeckVersions(selected, 50) : [];
	const selectedDef = selected
		? ((await LabwareDefinition.findOne({ loadName: selected })
				.select('version lastPublishedVersion hasUnpublishedEdits')
				.lean()) as any)
		: null;

	// Fill-mistake marks from the reagent run-page well tracker (2026-10-08), for
	// THIS deck, keyed by robot: the operator opens the Studio to fix the deck a
	// run just misbehaved on, so the tracker entries are drawn on the holes they
	// were logged against (deckPosition+well → the cartridge's three labware
	// wells, see labwareWellsFor) and listed per cartridge position. Last 60 days
	// — long enough to see a repeat, short enough that a fixed deck goes quiet.
	const wellIssueMarks: Record<string, StudioIssueMark[]> = {};
	if (kind === 'deck' && selected) {
		try {
			const deckEq = (await Equipment.find({ deckLoadName: selected }).select('_id').lean()) as any[];
			const deckIds = deckEq.map((d) => String(d._id));
			if (deckIds.length) {
				const since = new Date(Date.now() - 60 * 86_400_000);
				const runs = (await ReagentBatchRecord.find({
					deckId: { $in: deckIds },
					createdAt: { $gte: since },
					'wellIssues.0': { $exists: true }
				})
					.select('_id robot runStartTime createdAt wellIssues')
					.sort({ createdAt: -1 })
					.lean()) as any[];
				for (const r of runs) {
					const rid = String(r.robot?._id ?? '');
					if (!rid) continue;
					const list = (wellIssueMarks[rid] ??= []);
					for (const w of (r.wellIssues ?? []) as any[]) {
						list.push({
							runId: String(r._id),
							issueId: String(w._id),
							resolvedAt: w.resolvedAt ? new Date(w.resolvedAt).toISOString() : null,
							resolvedBy: w.resolvedBy?.username ?? null,
							resolvedNote: w.resolvedNote ?? null,
							runAt: (r.runStartTime ?? r.createdAt) ? new Date(r.runStartTime ?? r.createdAt).toISOString() : null,
							deckPosition: Number(w.deckPosition),
							well: Number(w.well),
							reagentName: w.reagentName ?? null,
							issue: String(w.issue ?? 'other'),
							note: w.note ?? null,
							loggedBy: w.loggedBy?.username ?? null,
							loggedAt: w.loggedAt ? new Date(w.loggedAt).toISOString() : null,
							labwareWells: labwareWellsFor(Number(w.deckPosition), Number(w.well))
						});
					}
				}
			}
		} catch (e) {
			console.error('[deck-calibration] well-issue marks failed:', e instanceof Error ? e.message : e);
		}
	}

	// Where the next fresh tip is on each robot's rack, per tip type — so a Studio
	// pick-up aims at a position that still has a tip in it (see tip-cursor.ts).
	const nextTipWells: Record<string, Record<'wax' | 'reagent', { well: string; source: string }>> = {};
	for (const r of robots) {
		try {
			const [wax, reagent] = await Promise.all([nextStudioTipWell(r._id, 'wax'), nextStudioTipWell(r._id, 'reagent')]);
			nextTipWells[r._id] = { wax: { well: wax.well, source: wax.source }, reagent: { well: reagent.well, source: reagent.source } };
		} catch { /* display only */ }
	}

	// CALIB-5: for a rack, every robot's offset rows (the page picks the selected
	// robot's row for THIS rack by definition URI + slot and shows the others
	// beside it, so an operator can see "B07: (x, y, z)" next to "R04: (x, y, z)").
	// The URI is what the rows are keyed on — the shared definition's current
	// namespace/loadName/version — so a re-versioned rack reads as "never taught".
	const rackSlot = kind === 'tube' || kind === 'tip' ? rackSlotFor(selected) : null;
	let selectedDefinitionUri: string | null = null;
	const rackOffsets: Record<string, RackOffsetRow[]> = {};
	if (rackSlot && selected) {
		try {
			selectedDefinitionUri = (await resolveLabwareDefinition(selected, { strict: true })).uri;
		} catch (e) {
			console.warn('[deck-calibration] rack definition URI unavailable:', e instanceof Error ? e.message : e);
		}
		await Promise.all(
			robots.map(async (r) => {
				try {
					rackOffsets[r._id] = await listRackOffsets(r._id, rackLine);
				} catch (e) {
					console.warn(`[deck-calibration] rack offsets for ${r._id} unavailable:`, e instanceof Error ? e.message : e);
					rackOffsets[r._id] = [];
				}
			})
		);
	}

	return {
		kind,
		rackLine,
		rackSlot,
		selectedDefinitionUri,
		rackOffsets: JSON.parse(JSON.stringify(rackOffsets)),
		nextTipWells,
		versions: JSON.parse(JSON.stringify(versions)),
		liveVersion: selectedDef?.version ?? null,
		lastPublishedVersion: selectedDef?.lastPublishedVersion ?? null,
		hasUnpublishedEdits: !!selectedDef?.hasUnpublishedEdits,
		decks, tubeRacks, tipRacks,
		robots,
		selected,
		slot,
		wells: JSON.parse(JSON.stringify(wells)),
		dimensions,
		editedWells,
		history: JSON.parse(JSON.stringify(history)),
		calibrators: JSON.parse(JSON.stringify(calibrators)),
		wellIssueMarks
	};
};

export const actions: Actions = {
	/**
	 * Mark run-page well-tracker entries as addressed in the deck (2026-10-09).
	 * `entries` is JSON [{runId, issueId}] — the Studio sends one hole group or
	 * every open entry for the selected deck+robot. Stamps resolvedAt/By/Note on
	 * each entry (kept, never deleted) so the open list goes blank for the next
	 * run while the history stays. `reopen=true` clears the stamp (mis-click).
	 */
	resolveWellIssues: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const reopen = data.get('reopen')?.toString() === 'true';
		const note = (data.get('note')?.toString() ?? '').trim().slice(0, 300);
		let entries: { runId: string; issueId: string }[] = [];
		try { entries = JSON.parse((data.get('entries') as string) || '[]'); } catch { /* fallthrough */ }
		entries = entries.filter((e) => e && typeof e.runId === 'string' && typeof e.issueId === 'string');
		if (!entries.length) return fail(400, { error: 'Nothing to resolve' });
		await connectDB();
		const now = new Date();
		const byRun = new Map<string, string[]>();
		for (const e of entries) (byRun.get(e.runId) ?? byRun.set(e.runId, []).get(e.runId)!).push(e.issueId);
		let touched = 0;
		// The floor: one settings.resolveWellIssues per run (the stamp and its audit row in one call).
		if (onFloor()) {
			try {
				for (const [runId, ids] of byRun) {
					const r = await floorWrite<{ touched: number }>('settings.resolveWellIssues', {
						target: { id: runId },
						data: { issueIds: ids, reopen, ...(note ? { note } : {}), deckLoadName, robotId }
					});
					touched += r?.touched ?? 0;
				}
			} catch (e) {
				return floorFail(e);
			}
			return { success: true, action: 'resolveWellIssues', touched, reopen };
		}
		for (const [runId, ids] of byRun) {
			const res = await ReagentBatchRecord.updateOne(
				{ _id: runId },
				reopen
					? { $unset: { 'wellIssues.$[w].resolvedAt': '', 'wellIssues.$[w].resolvedBy': '', 'wellIssues.$[w].resolvedNote': '' } }
					: { $set: {
						'wellIssues.$[w].resolvedAt': now,
						'wellIssues.$[w].resolvedBy': { _id: locals.user._id, username: locals.user.username },
						...(note ? { 'wellIssues.$[w].resolvedNote': note } : {})
					} },
				// The run is finalized (issues are logged during the run; it finalizes
				// at completion), so the sacred middleware would refuse this write and
				// the button could never work. The stamp annotates the entry — who
				// addressed it in the deck and when — and changes no fact of the run,
				// so it opts in explicitly (sacred.ts ALLOW_FINALIZED_OPTION); the
				// AuditLog row below is the record of that.
				{ arrayFilters: [{ 'w._id': { $in: ids } }], allowFinalized: true } as any
			);
			touched += res.modifiedCount ?? 0;
			await AuditLog.create({
				_id: generateId(),
				tableName: 'reagent_batch_records',
				recordId: runId,
				action: reopen ? 'reagent_well_issues_reopened' : 'reagent_well_issues_resolved',
				newData: { issueIds: ids, deckLoadName, robotId, note: note || null },
				changedAt: now,
				changedBy: locals.user.username
			});
		}
		return { success: true, action: 'resolveWellIssues', touched, reopen };
	},

	/** Apply one delta to a group of wells (the core group-calibration write). */
	applyBatch: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');

		const data = await request.formData();
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const dx = Number(data.get('dx') || 0);
		const dy = Number(data.get('dy') || 0);
		const dz = Number(data.get('dz') || 0);
		const robotId = (data.get('robotId') as string)?.trim() || null;
		let wellNames: string[] = [];
		try {
			wellNames = JSON.parse((data.get('wellNames') as string) || '[]');
		} catch {
			return fail(400, { error: 'wellNames must be a JSON array' });
		}

		if (!deckLoadName) return fail(400, { error: 'Pick a deck' });
		// CALIB-5: a rack's definition is shared by every robot — a Studio edit to it
		// moved all three (2026-10-26: +2/+5 taught for R04 reached B07 by auto-resync
		// and broke its pick-ups). Racks are offset per robot instead; refuse here so
		// no client path can write the shared geometry. Cartridge decks are per-deck
		// documents and keep today's behaviour.
		const rackRefusal = refuseSharedRackWrite(deckLoadName);
		if (rackRefusal) return fail(400, { error: rackRefusal });
		if (!Array.isArray(wellNames) || wellNames.length === 0) return fail(400, { error: 'Select at least one hole' });
		if (![dx, dy, dz].every((n) => Number.isFinite(n))) return fail(400, { error: 'Offset values must be numbers' });
		if (dx === 0 && dy === 0 && dz === 0) return fail(400, { error: 'Enter a non-zero offset' });

		try {
			const res = await applyDeckEditBatch({
				deckLoadName,
				wellNames,
				delta: { x: dx, y: dy, z: dz },
				user: { _id: locals.user._id, username: locals.user.username },
				robotId
			});
			// Batch applies are all-or-nothing (partial application tears the group
			// geometry apart) — surface a full rejection as a loud error, not a
			// success with applied=0.
			if (res.applied === 0 && res.failed.length) {
				const head = res.failed.slice(0, 3).map((f) => `${f.wellName}: ${f.reason}`).join('; ');
				const more = res.failed.length > 3 ? ` (+${res.failed.length - 3} more)` : '';
				return fail(400, {
					error: `Nothing applied — the whole batch was rejected so the group keeps its geometry. ${head}${more}. Re-capture with a delta that fits every selected well.`
				});
			}
			return { success: true, action: 'applyBatch', ...res };
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Batch apply failed' });
		}
	},

	/**
	 * Apply a DIFFERENT delta per well in one write (grid alignment — "Align to
	 * anchor hole"). Body: edits = JSON [{ wellName, dx, dy, dz }].
	 */
	applyPerWell: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');

		const data = await request.formData();
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const robotId = (data.get('robotId') as string)?.trim() || null;
		let rawEdits: { wellName: string; dx: number; dy: number; dz: number }[] = [];
		try {
			rawEdits = JSON.parse((data.get('edits') as string) || '[]');
		} catch {
			return fail(400, { error: 'edits must be a JSON array' });
		}

		if (!deckLoadName) return fail(400, { error: 'Pick a deck' });
		// CALIB-5: same guard as applyBatch — a rack moves as one piece, per robot.
		const rackRefusal = refuseSharedRackWrite(deckLoadName);
		if (rackRefusal) return fail(400, { error: rackRefusal });
		if (!Array.isArray(rawEdits) || rawEdits.length === 0) return fail(400, { error: 'No edits to apply' });
		const edits = rawEdits
			.filter((e) => e?.wellName && [e.dx, e.dy, e.dz].every((v) => Number.isFinite(Number(v))))
			.map((e) => ({ wellName: String(e.wellName), delta: { x: Number(e.dx), y: Number(e.dy), z: Number(e.dz) } }));
		if (edits.length === 0) return fail(400, { error: 'No valid edits to apply' });

		try {
			const res = await applyDeckEditsPerWell({
				deckLoadName,
				edits,
				user: { _id: locals.user._id, username: locals.user.username },
				robotId
			});
			return { success: true, action: 'applyPerWell', ...res };
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Per-well apply failed' });
		}
	},

	/**
	 * CALIB-5: save the selected robot's offset for a rack (slot 10 tube rack /
	 * slot 11 tip rack). This is what "Apply", "Set position" and "Shift whole
	 * grid" call on the Tip rack / Tube rack tabs — the whole rack moves as one
	 * piece, so there is no well list.
	 *
	 * Fields: robotId, deckLoadName (the rack's load name), dx/dy/dz, note
	 * (optional), mode — 'delta' (default: the captured jog, ADDED to the stored
	 * vector) or 'absolute' (dx/dy/dz IS the new vector: "Set position" types
	 * where the anchor should land, so the vector is typed − shared definition).
	 *
	 * The service validates the result against ±RACK_OFFSET_LIMIT_MM (reject,
	 * never clamp), snapshots the replaced vector onto history, and writes the
	 * AuditLog row. The shared labware definition is never touched.
	 */
	saveRackOffset: async ({ request, locals, url }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const mode = data.get('mode')?.toString() === 'absolute' ? 'absolute' : 'delta';
		const dx = Number(data.get('dx') || 0);
		const dy = Number(data.get('dy') || 0);
		const dz = Number(data.get('dz') || 0);
		const note = (data.get('note')?.toString() ?? '').trim().slice(0, 300) || null;

		if (!robotId) return fail(400, { error: 'Pick a robot' });
		if (!deckLoadName) return fail(400, { error: 'Pick a rack' });
		if (rackSlotFor(deckLoadName) === null) {
			return fail(400, { error: `${deckLoadName} is not a per-robot rack — only the slot 10 tube racks and slot 11 tip racks carry a robot offset. Cartridge decks are edited directly.` });
		}
		if (![dx, dy, dz].every((n) => Number.isFinite(n))) return fail(400, { error: 'Offset values must be numbers' });
		if (mode === 'delta' && dx === 0 && dy === 0 && dz === 0) return fail(400, { error: 'Enter a non-zero offset' });

		try {
			const v = { x: dx, y: dy, z: dz };
			const res = await saveRackOffset({
				robotId,
				loadName: deckLoadName,
				...(mode === 'absolute' ? { vector: v } : { delta: v }),
				user: { _id: locals.user._id, username: locals.user.username },
				source: 'studio',
				note,
				line: rackLineFor(url)
			});
			return { success: true, action: 'saveRackOffset', mode, rackOffset: JSON.parse(JSON.stringify(res)) };
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Saving the rack offset failed' });
		}
	},

	/**
	 * CALIB-5: put back the vector this robot's rack had before the last save
	 * (the service pops the newest history entry; with no history it goes to zero).
	 * Fields: robotId, deckLoadName.
	 */
	revertRackOffset: async ({ request, locals, url }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		if (!robotId) return fail(400, { error: 'Pick a robot' });
		if (!deckLoadName || rackSlotFor(deckLoadName) === null) return fail(400, { error: 'Pick a rack (slot 10 tube rack or slot 11 tip rack)' });
		try {
			const res = await revertRackOffset({ robotId, loadName: deckLoadName, user: { _id: locals.user._id, username: locals.user.username }, line: rackLineFor(url) });
			return { success: true, action: 'revertRackOffset', rackOffset: JSON.parse(JSON.stringify(res)) };
		} catch (e) {
			return fail(400, { error: e instanceof Error ? e.message : 'Reverting the rack offset failed' });
		}
	},

	/**
	 * PRD 2/3: save the tip-calibrator fixture (jog → probe → save) per robot.
	 *
	 * Step 4/5 of the teach wizard. Also persists the two probe Z heights, which
	 * the old version silently dropped, and snapshots the point being replaced
	 * onto history[] so step 5 can offer "revert to previous".
	 *
	 * Fields: robotId, x, y, z (required); zCalWax, zCalReagent (optional — the
	 * robot's current value is kept if omitted); source ('manual' | 'probe');
	 * note (optional free text, e.g. the probe adjustment that produced this).
	 *
	 * Every Z here ends up commanded on a real pipette — the probe reads the two
	 * zCal* fields and calibration-rtps injects them as production z_cal — so all
	 * three Z values are range-checked against CAL_Z_LIMITS before anything is
	 * written, and a failed check writes nothing at all.
	 */
	saveCalibrator: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();
		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim();
		const x = Number(data.get('x')), y = Number(data.get('y')), z = Number(data.get('z'));
		if (!robotId) return fail(400, { error: 'Pick a robot' });
		if (![x, y].every(Number.isFinite)) return fail(400, { error: 'x/y must be numbers' });
		// DECK-KEYED (2026-08-28). The calibrator is bolted to the carriage, so a
		// teach belongs to the deck that is mounted — writing it against the robot
		// is what let the robot-arm session overwrite B14's reagent calibrator.
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || null;
		if (!deckLoadName) {
			return fail(400, {
				error:
					'Pick the deck this calibrator belongs to. The fixture rides on the carriage, ' +
					'so its position is saved per deck — swapping decks must not overwrite another ' +
					"deck's point."
			});
		}
		const deckEquip = (await Equipment.findOne({ equipmentType: 'deck', deckLoadName }).lean()) as any;
		const deckKey: string | null = deckEquip?.particleDeviceId ?? null;
		const selector = deckKey ? { deckKey } : { deckLoadName };
		// Save is the only write path into production z_cal, so this is the last
		// place a bad height can be caught by a human-readable message instead of by
		// the pipette hitting the fixture. Every rejection names its field, and we
		// reject rather than clamp (PRD §5.4) — a clamp would quietly send the tip
		// somewhere the operator never asked for.
		const zRange = `between ${CAL_Z_LIMITS.min} and ${CAL_Z_LIMITS.max} mm`;
		if (plausibleZ(z) === undefined) return fail(400, { error: `z (approach) must be a number ${zRange}` });

		const source = (data.get('source') as string)?.trim() === 'probe' ? 'probe' : 'manual';
		const note = (data.get('note') as string)?.trim() || null;

		// The doc we are about to overwrite — both the undo snapshot and the
		// fallback for any Z the caller did not send.
		const prev = (await TipCalibratorFixture.findOne(selector).lean()) as any;

		// A blank/absent Z field means "leave it alone"; a present-but-junk one is an error.
		// The client only ever sends the key for the tip profile it is editing, so the
		// other one is always carried forward here — which is why this write has to
		// re-validate the carried value too, not just the submitted one.
		const rawWax = data.get('zCalWax');
		const rawReagent = data.get('zCalReagent');
		const hasWax = rawWax !== null && String(rawWax).trim() !== '';
		const hasReagent = rawReagent !== null && String(rawReagent).trim() !== '';

		let zCalWax: number;
		if (hasWax) {
			// Submitted by the operator: an implausible value is their mistake to fix,
			// so refuse the whole save rather than silently storing a different number.
			const v = plausibleZ(Number(rawWax));
			if (v === undefined) return fail(400, { error: `zCalWax (probe Z) must be a number ${zRange}` });
			zCalWax = v;
		} else {
			// Not submitted: carry the stored value forward. If what is stored is not a
			// usable height — most often a partial write that materialised as a real 0
			// (PRD §5.5) — fall back to the .py default instead of failing. The operator
			// is not editing this field, and blocking them on damage they did not cause
			// would make the bad value unfixable through the studio.
			zCalWax = plausibleZ(Number(prev?.zCalWax)) ?? CAL_DEFAULTS.zCalWax;
		}

		let zCalReagent: number;
		if (hasReagent) {
			const v = plausibleZ(Number(rawReagent));
			if (v === undefined) return fail(400, { error: `zCalReagent (probe Z) must be a number ${zRange}` });
			zCalReagent = v;
		} else {
			zCalReagent = plausibleZ(Number(prev?.zCalReagent)) ?? CAL_DEFAULTS.zCalReagent;
		}

		const capturedBy = { _id: locals.user._id, username: locals.user.username };
		const update: Record<string, any> = {
			$set: {
				position: { x, y, z },
				zCalWax,
				zCalReagent,
				capturedBy,
				capturedAt: new Date(),
				deckKey,
				deckLoadName,
				// Kept as "last robot this deck was taught on" — no longer the key.
				robotId
			},
			$setOnInsert: { _id: generateId() }
		};
		// Only push a snapshot if there was something to replace (a first teach has no history).
		if (prev) {
			update.$push = {
				history: {
					$each: [{ ...toPrevSnapshot(prev), source, note }],
					$position: 0, // newest first
					$slice: CAL_HISTORY_MAX
				}
			};
		}
		if (onFloor()) {
			// The floor: the same one-record write through settings.update/createTipCalibratorFixture.
			try {
				if (prev) await updateRecord('settings.updateTipCalibratorFixture', TipCalibratorFixture, String(prev._id), { set: update.$set, ...(update.$push ? { push: { history: { each: update.$push.history.$each, position: 0, slice: CAL_HISTORY_MAX } } } : {}) });
				else await createRecord('settings.createTipCalibratorFixture', TipCalibratorFixture, { _id: floorRecordId(), ...update.$set, history: [] });
			} catch (e) {
				return floorFail(e);
			}
		} else await TipCalibratorFixture.updateOne(selector, update, { upsert: true });

		await audit({ tableName: 'tip_calibrator_fixtures', recordId: deckKey ?? deckLoadName, action: 'save_calibrator', newData: { x, y, z, zCalWax, zCalReagent, source, note, deckLoadName, deckKey, robotId }, changedAt: new Date(), changedBy: locals.user?.username });

		const saved = (await TipCalibratorFixture.findOne(selector).lean()) as any;
		// inheritedFromGlobal is false by construction: the upsert just gave this
		// robot a row of its own, which is exactly the fork the page warned about.
		return { success: true, action: 'saveCalibrator', calibrator: JSON.parse(JSON.stringify(toCalEntry(saved))) };
	},

	/**
	 * PRD 2/3: put an earlier calibrator point back (the "undo my last teach"
	 * button). historyIndex is an index into the history array the page was
	 * loaded with — 0 is the most recently replaced point.
	 *
	 * The value being undone is itself pushed onto history (source 'revert'), so a
	 * mis-click is recoverable too; nothing is ever destroyed except by falling off
	 * the end of the 10-deep list.
	 */
	revertCalibrator: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();
		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim();
		const historyIndex = Number(data.get('historyIndex'));
		if (!robotId) return fail(400, { error: 'Pick a robot' });
		if (!Number.isInteger(historyIndex) || historyIndex < 0) {
			return fail(400, { error: 'historyIndex must be a whole number' });
		}

		// Deck-keyed like saveCalibrator (2026-08-28): revert the point of the deck
		// that is mounted, never "this robot's" row.
		const deckLoadNameR = (data.get('deckLoadName') as string)?.trim() || null;
		const deckEquipR = deckLoadNameR
			? ((await Equipment.findOne({ equipmentType: 'deck', deckLoadName: deckLoadNameR }).lean()) as any)
			: null;
		const selectorR = deckEquipR?.particleDeviceId
			? { deckKey: deckEquipR.particleDeviceId }
			: deckLoadNameR
				? { deckLoadName: deckLoadNameR }
				: { robotId, deckKey: null };

		const prev = (await TipCalibratorFixture.findOne(selectorR).lean()) as any;
		if (!prev) return fail(404, { error: 'This deck has no saved calibrator to revert' });
		const entry = Array.isArray(prev.history) ? prev.history[historyIndex] : undefined;
		if (!entry) return fail(400, { error: 'That calibrator history entry no longer exists — reload the page' });

		const restored = toCalHistoryEntry(entry); // fills any gaps with the defaults
		const capturedBy = { _id: locals.user._id, username: locals.user.username };
		if (onFloor()) {
			// The floor: settings.updateTipCalibratorFixture on the row found above.
			try {
				await updateRecord('settings.updateTipCalibratorFixture', TipCalibratorFixture, String(prev._id), {
					set: { position: restored.position, zCalWax: restored.zCalWax, zCalReagent: restored.zCalReagent, capturedBy, capturedAt: new Date() },
					push: { history: { each: [{ ...toPrevSnapshot(prev), source: 'revert', note: `Replaced by revert to history #${historyIndex + 1}` }], position: 0, slice: CAL_HISTORY_MAX } }
				});
			} catch (e) {
				return floorFail(e);
			}
		} else await TipCalibratorFixture.updateOne(
			selectorR,
			{
				$set: {
					position: restored.position,
					zCalWax: restored.zCalWax,
					zCalReagent: restored.zCalReagent,
					capturedBy,
					capturedAt: new Date()
				},
				$push: {
					history: {
						$each: [{ ...toPrevSnapshot(prev), source: 'revert', note: `Replaced by revert to history #${historyIndex + 1}` }],
						$position: 0,
						$slice: CAL_HISTORY_MAX
					}
				}
			}
		);

		await audit({ tableName: 'tip_calibrator_fixtures', recordId: robotId, action: 'revert_calibrator', newData: { historyIndex, ...restored.position, zCalWax: restored.zCalWax, zCalReagent: restored.zCalReagent }, changedAt: new Date(), changedBy: locals.user?.username });

		const saved = (await TipCalibratorFixture.findOne(selectorR).lean()) as any;
		// Revert only ever runs against a robot's own row (it 404s above otherwise),
		// so this entry is never an inherited one.
		return { success: true, action: 'revertCalibrator', calibrator: JSON.parse(JSON.stringify(toCalEntry(saved))) };
	},

	// saveRobotOffset action DELETED 2026-08-28 with its UI panel. Global offsets
	// were retired 08-19 (calibration-rtps forces 0,0,0 at fill time) so the action
	// could only ever store zeros. RobotDeckOffset rows are left untouched.
	// To revisit deck/robot interchange, restore from git history — but note the
	// measured frame difference between robots is not a pure translation
	// (R04 vs B07: ~1.6mm x / 2.4mm y at the same commanded point).

	/**
	 * Freeze the selected deck's current geometry as a new immutable version.
	 *
	 * Separate from Sync so a deck can be snapshotted at a known-good moment
	 * without also pushing it to a robot. No-ops when nothing changed since the
	 * last version, so pressing it twice cannot litter the history.
	 */
	publishDeck: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();

		const data = await request.formData();
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const note = (data.get('note') as string)?.trim() || '';
		if (!deckLoadName) return fail(400, { error: 'deckLoadName is required' });
		if (!isDeckLoadName(deckLoadName)) {
			return fail(400, { error: `"${deckLoadName}" is not a cartridge deck — only decks are versioned.` });
		}

		try {
			const r = await publishDeckVersion({ deckLoadName, user: locals.user, note: note || undefined });
			return { success: true, action: 'publishDeck', ...r };
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : 'Publish failed' });
		}
	},

	/**
	 * Restore an earlier version of a deck.
	 *
	 * The old snapshot is never mutated — its geometry is republished as a NEW
	 * higher version, so a version number always means exactly one geometry.
	 * Requires the deck's loadName typed back as confirmation, because this
	 * rewrites every hole on the deck at once.
	 */
	rollbackDeck: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();

		const data = await request.formData();
		const deckLoadName = (data.get('deckLoadName') as string)?.trim() || '';
		const toVersion = Number(data.get('toVersion'));
		const confirm = (data.get('confirm') as string)?.trim() || '';
		const note = (data.get('note') as string)?.trim() || '';

		if (!deckLoadName) return fail(400, { error: 'deckLoadName is required' });
		if (!Number.isInteger(toVersion) || toVersion < 1) {
			return fail(400, { error: 'toVersion must be a published version number' });
		}
		if (confirm !== deckLoadName) {
			return fail(400, {
				error: `Type the deck's loadName (${deckLoadName}) to confirm — rollback rewrites every hole on the deck.`
			});
		}

		try {
			const r = await rollbackDeckVersion({
				deckLoadName,
				toVersion,
				user: locals.user,
				note: note || undefined
			});
			return {
				success: true,
				action: 'rollbackDeck',
				...r,
				detail: `${r.detail}. Sync to the robot to put it on the deck.`
			};
		} catch (e) {
			return fail(500, { error: e instanceof Error ? e.message : 'Rollback failed' });
		}
	},

	/**
	 * Push the corrected deck to a robot by re-uploading the protocol — robotUploadProtocol
	 * bundles the now-corrected labware defs from Mongo. Needs the protocol .py bytes,
	 * which BIMS only has if a protocol was stored (OpentronProtocol.fileContent). If
	 * none is stored, the corrected deck is still in Mongo + the lab-Mac mirror; the
	 * operator just re-uploads the .py via Robots → Protocols and the deck rides along.
	 *
	 * The queue line's single action. The tailnet line (OT2-TAILNET-5 S4) runs the
	 * same halves as ?/syncPrepare → 'run.uploadProtocol' in the browser → ?/syncConfirm.
	 */
	sync: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();

		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const which = (data.get('which') as string)?.trim() || 'both'; // wax | reagent | both
		if (!robotId) return fail(400, { error: 'Pick a robot to sync to' });

		const robot = await getRobot(robotId);
		if (!robot) return fail(404, { error: 'Robot not found' });

		const { types, results, publishedVersions } = await syncFreeze(robot, robotId, which, locals.user);

		for (const pt of types) {
			const proto = await storedSyncProtocol(pt, robotId);
			if (!proto) {
				results.push(noStoredProtocol(pt));
				continue;
			}
			try {
				const bytes = new TextEncoder().encode(proto.fileContent);
				const uploaded = await robotUploadProtocol(robot, proto.fileName ?? `${pt}.py`, bytes);
				await recordSyncUpload(robot, robotId, pt, proto.fileName ?? `${pt}.py`, uploaded, publishedVersions, locals.user.username);
				results.push({ processType: pt, ok: true, detail: `Re-uploaded — analysis ${uploaded.analysisStatus}` });
			} catch (e) {
				results.push({ processType: pt, ok: false, detail: e instanceof Error ? e.message : 'Upload failed' });
			}
		}

		await auditSync(robotId, which, results, locals.user.username, 'queue');
		return { success: true, action: 'sync', results };
	},

	/**
	 * Sync, tailnet line, part 1 (DB only): freeze dirty decks (as Sync does) and
	 * return one upload bundle per stored protocol. The browser uploads each with
	 * 'run.uploadProtocol' over its robot session, then calls ?/syncConfirm.
	 */
	syncPrepare: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();

		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const which = (data.get('which') as string)?.trim() || 'both';
		if (!robotId) return fail(400, { error: 'Pick a robot to sync to' });
		const robot = await getRobot(robotId);
		if (!robot) return fail(404, { error: 'Robot not found' });

		const { types, results, publishedVersions } = await syncFreeze(robot, robotId, which, locals.user);
		const uploads: { processType: string; fileName: string; bundle: unknown }[] = [];
		for (const pt of types) {
			const proto = await storedSyncProtocol(pt, robotId);
			if (!proto) {
				results.push(noStoredProtocol(pt));
				continue;
			}
			const fileName = proto.fileName ?? `${pt}.py`;
			try {
				uploads.push({ processType: pt, fileName, bundle: await assembleProtocolUpload(robot, fileName, proto.fileContent) });
			} catch (e) {
				results.push({ processType: pt, ok: false, detail: e instanceof Error ? e.message : 'Upload failed' });
			}
		}
		return { success: true, action: 'syncPrepare', which, results, publishedVersions, uploads };
	},

	/**
	 * Sync, tailnet line, part 2: record each upload the browser made (the robot's
	 * protocols[] entry + the deck version's publishedToRobots) and the Sync AuditLog.
	 * Only the upload results' shape is trusted from the browser.
	 */
	syncConfirm: async ({ request, locals }) => {
		if (!locals.user) redirect(302, '/login');
		requirePermission(locals.user, 'manufacturing:write');
		await connectDB();

		const data = await request.formData();
		const robotId = (data.get('robotId') as string)?.trim() || '';
		const which = (data.get('which') as string)?.trim() || 'both';
		if (!robotId) return fail(400, { error: 'Pick a robot to sync to' });
		const robot = await getRobot(robotId);
		if (!robot) return fail(404, { error: 'Robot not found' });

		const parse = (k: string): any => {
			try {
				return JSON.parse((data.get(k) as string) ?? 'null');
			} catch {
				return null;
			}
		};
		const priorRaw = parse('results');
		const versionsRaw = parse('publishedVersions');
		const uploadsRaw = parse('uploads');
		if (!Array.isArray(priorRaw) || !Array.isArray(versionsRaw) || !Array.isArray(uploadsRaw)) {
			return fail(400, { error: 'sync confirmation is malformed' });
		}
		const results: SyncResult[] = priorRaw
			.filter((r: any) => r && typeof r.processType === 'string')
			.slice(0, 50)
			.map((r: any) => ({ processType: String(r.processType).slice(0, 200), ok: r.ok === true, detail: String(r.detail ?? '').slice(0, 2000) }));
		const publishedVersions = versionsRaw
			.filter((v: any) => v && typeof v.deckLoadName === 'string' && Number.isInteger(v.version))
			.slice(0, 50)
			.map((v: any) => ({ deckLoadName: String(v.deckLoadName), version: Number(v.version) }));
		const allowed = syncTypes(which);

		for (const u of uploadsRaw.slice(0, 4)) {
			const pt = String(u?.processType ?? '');
			if (!allowed.includes(pt)) continue;
			const fileName = typeof u?.fileName === 'string' && u.fileName ? u.fileName.slice(0, 255) : `${pt}.py`;
			if (typeof u?.error === 'string') {
				results.push({ processType: pt, ok: false, detail: u.error.slice(0, 2000) });
				continue;
			}
			const uploaded = validUploadedResult(u?.uploaded);
			if (!uploaded) {
				results.push({ processType: pt, ok: false, detail: 'upload result is malformed' });
				continue;
			}
			try {
				await recordSyncUpload(robot, robotId, pt, fileName, uploaded, publishedVersions, locals.user.username);
				results.push({ processType: pt, ok: true, detail: `Re-uploaded — analysis ${uploaded.analysisStatus}` });
			} catch (e) {
				results.push({ processType: pt, ok: false, detail: e instanceof Error ? e.message : 'Upload failed' });
			}
		}

		await auditSync(robotId, which, results, locals.user.username, 'tailnet');
		return { success: true, action: 'sync', results };
	}
};

// ── Sync halves (shared by the queue action and the tailnet prepare/confirm) ──

type SyncResult = { processType: string; ok: boolean; detail: string };

function syncTypes(which: string): string[] {
	return which === 'wax' ? ['wax-filling'] : which === 'reagent' ? ['reagent-filling'] : ['wax-filling', 'reagent-filling'];
}

function noStoredProtocol(pt: string): SyncResult {
	return {
		processType: pt,
		ok: false,
		detail: 'No stored protocol .py in BIMS — re-upload it via Robots → Protocols to push the corrected deck.'
	};
}

// Robot-aware (2026-10-28): the row last DEPLOYED to this robot, else the newest.
// The robot-arm's OT-2 runs the stage variant as its wax-filling protocol; a
// Sync must not replace it with the carriage .py (or the reverse).
async function storedSyncProtocol(pt: string, robotId: string): Promise<{ fileName?: string; fileContent: string } | null> {
	return storedProtocolForRobot(pt as ProcessType, robotId);
}

/**
 * Freeze every deck carrying unpublished jog edits BEFORE uploading, so the
 * bundle the robot receives is a numbered version we can name later, and so
 * the definition arrives under a NEW namespace/loadName/version URI. That
 * fresh identity is what stops a robot reusing a definition it already
 * holds — Opentrons keys registered definitions to that triple, so pushing
 * changed geometry at an unchanged version is how stale coordinates survive
 * a "successful" sync.
 * Gated per robot: bumping a deck's version changes the identity every robot
 * resolves it by, so it only happens when syncing to an opted-in robot.
 */
async function syncFreeze(robot: any, robotId: string, which: string, user: any) {
	const types = syncTypes(which);
	const results: SyncResult[] = [];
	const dirty = isHardenedRobot(robot)
		? ((await LabwareDefinition.find({ hasUnpublishedEdits: true })
				.select('loadName')
				.lean()) as any[])
		: [];
	const publishedVersions: { deckLoadName: string; version: number }[] = [];
	for (const d of dirty.filter((x) => isDeckLoadName(String(x.loadName)))) {
		try {
			const r = await publishDeckVersion({
				deckLoadName: String(d.loadName),
				user,
				note: `sync to ${robot.name ?? robotId}`
			});
			if (r.published) publishedVersions.push({ deckLoadName: String(d.loadName), version: r.version });
			results.push({ processType: String(d.loadName), ok: true, detail: r.detail });
		} catch (e) {
			results.push({
				processType: String(d.loadName),
				ok: false,
				detail: `Could not freeze a version: ${e instanceof Error ? e.message : 'unknown'}`
			});
		}
	}
	return { types, results, publishedVersions };
}

/** Repoint the robot's entry for this process to the fresh upload + stamp the deck versions. */
async function recordSyncUpload(
	robot: any,
	robotId: string,
	pt: string,
	fileName: string,
	uploaded: UploadedProtocolResult,
	publishedVersions: { deckLoadName: string; version: number }[],
	username: string
) {
	// The floor (Floor Write API wave 3): settings.recordDeckSync makes both changes in one call.
	if (onFloor()) {
		const deckVersionIds: string[] = [];
		for (const pv of publishedVersions) {
			const v = (await DeckVersion.findOne({ deckLoadName: pv.deckLoadName, version: pv.version }).select('_id').lean()) as any;
			if (v?._id) deckVersionIds.push(String(v._id));
		}
		await floorWrite('settings.recordDeckSync', {
			target: { id: robotId },
			data: {
				processType: pt,
				fileName: fileName.slice(0, 255),
				uploaded: {
					opentronsProtocolId: uploaded.opentronsProtocolId,
					analysisStatus: uploaded.analysisStatus,
					parametersSchema: uploaded.parametersSchema ?? null,
					labwareDefinitions: uploaded.labwareDefinitions ?? null,
					pipettesRequired: uploaded.pipettesRequired ?? null
				},
				deckVersionIds
			}
		});
		return;
	}
	await OpentronsRobot.updateOne({ _id: robotId }, { $pull: { protocols: { protocolType: pt } } });
	await OpentronsRobot.updateOne(
		{ _id: robotId },
		{ $push: { protocols: {
			_id: generateId(),
			opentronsProtocolId: uploaded.opentronsProtocolId,
			protocolName: fileName,
			protocolType: pt,
			parametersSchema: uploaded.parametersSchema ?? null,
			analysisStatus: uploaded.analysisStatus,
			labwareDefinitions: uploaded.labwareDefinitions ?? null,
			pipettesRequired: uploaded.pipettesRequired ?? null,
			uploadedBy: username,
			createdAt: new Date(),
			updatedAt: new Date()
		} } }
	);
	for (const pv of publishedVersions) {
		await DeckVersion.updateOne(
			{ deckLoadName: pv.deckLoadName, version: pv.version },
			{
				$push: {
					publishedToRobots: {
						robotId: String(robotId),
						robotName: robot.name ?? null,
						opentronsProtocolId: uploaded.opentronsProtocolId,
						at: new Date()
					}
				}
			}
		);
	}
}

async function auditSync(robotId: string, which: string, results: SyncResult[], username: string, line: 'queue' | 'tailnet') {
	await audit({
		tableName: 'opentrons_robots',
		recordId: robotId,
		action: 'deck_calibration_sync',
		newData: { which, results, line },
		changedAt: new Date(),
		changedBy: username
	});
}
