/**
 * The robot-arm line's Tube Rack and Tip Rack pages (2026-11-24): a copy of the
 * Deck Calibration Studio's load and its two rack-offset actions, made so these
 * pages can change without touching Deck Calibration. Everything is the arm
 * line: rack offsets go to arm_line_labware_offsets and reach only the arm
 * stage protocol's runs. The deck, calibrator, well-issue and Sync actions of
 * the original are not here. The rack page is chosen by the URL (tube / tip).
 *
 * Rack offsets are already per robot (robotId). The page opens on the Opentron
 * of the Robot Arm Set picked on the Robot Arm pages (`setRobotId`); the robot
 * menu still lists every robot.
 */
import { storedProtocolForRobot } from '$lib/server/opentrons/protocol-freshness';
import type { ProcessType } from '$lib/opentrons/ot2-protocol';
import { fail, redirect } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import {
	connectDB,
	LabwareDefinition,
	ArmLineLabwarePin,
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
import { selectedRobotArmSet } from '$lib/server/robot-arm-set';
import type { PageServerLoad, Actions } from './tube-rack/$types';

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
function rackLineFor(_url: URL): RackLine {
	return 'arm';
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

export const load: PageServerLoad = async ({ locals, url, cookies }) => {
	if (!locals.user) redirect(302, '/login');
	requirePermission(locals.user, 'manufacturing:read');
	await connectDB();
	// The picked Robot Arm Set's Opentron: the robot the page opens on (null with no Set row).
	const setRobotId = (await selectedRobotArmSet(cookies))?.opentron?.robotId ?? null;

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

	// ARM-LINE-PIN (2026-12-08): a robot's frozen copy of this rack, by robot. The rack tabs move to and
	// teach against the selected robot's pin when it has one, the same geometry its runs use.
	const pinnedByRobot: Record<string, { wells: typeof wells; dimensions: typeof dimensions; pinnedAt: string | null }> = {};
	if (armKind && selected) {
		const pins = (await ArmLineLabwarePin.find({ loadName: selected }).lean()) as any[];
		for (const p of pins) {
			const wmap = p.definition?.wells ?? {};
			const dim = p.definition?.dimensions ?? {};
			pinnedByRobot[String(p.robotId)] = {
				wells: Object.keys(wmap).map((name) => ({
					name,
					x: Number(wmap[name]?.x ?? 0),
					y: Number(wmap[name]?.y ?? 0),
					z: Number(wmap[name]?.z ?? 0),
					depth: Number(wmap[name]?.depth ?? 0)
				})),
				dimensions: { x: Number(dim.xDimension ?? 0), y: Number(dim.yDimension ?? 0), z: Number(dim.zDimension ?? 0) },
				pinnedAt: p.pinnedAt ? new Date(p.pinnedAt).toISOString() : null
			};
		}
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
		setRobotId,
		selected,
		slot,
		wells: JSON.parse(JSON.stringify(wells)),
		dimensions,
		pinnedByRobot: JSON.parse(JSON.stringify(pinnedByRobot)),
		editedWells,
		history: JSON.parse(JSON.stringify(history)),
		calibrators: JSON.parse(JSON.stringify(calibrators)),
		wellIssueMarks
	};
};

export const actions: Actions = {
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

};
