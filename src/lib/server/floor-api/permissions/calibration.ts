/**
 * Floor write API permissions for calibration and the gantry scanner (wave 3, 2026-12-11).
 * Filed under the 'settings' and 'opentron' groups; permissions/index.ts appends them
 * to those groups' lists, so this file is the only one Area 2 edits.
 *
 *   settings.applyDeckEdits              Deck Calibration Studio Apply / Align: hole nudges on one
 *                                        labware definition, plus one deck_calibration_edits row per hole
 *   settings.publishDeckVersion          freeze a deck's live geometry as a new deck_versions row
 *   settings.rollbackDeckVersion         copy an old deck version forward as a new one
 *   settings.recordDeckSync              Sync: the robot's protocols[] entry and the deck versions' publishedToRobots
 *   settings.resolveWellIssues           mark (or reopen) a reagent run's well-tracker entries as addressed
 *   settings.setDefaultScannerPositionSet  the one default scanner position set of a robot
 *   settings.archiveScannerPositionSet   Delete of a scanner position set: archived, never removed
 *   opentron.tipCalibrationJob           a calibrate_tip bridge job (queue line), or its expiry
 *   opentron.sweepControl                Pause / Resume / Cancel / Abandon of a scanner sweep, its stranded close,
 *                                        a log line, and the expiry of its bridge jobs
 *
 * Values the robot depends on are computed here from the stored record, never taken
 * from the floor: the new hole coordinates (from the deltas), the frozen definition, the
 * tip rack definition. The floor names records by id; it never sends a filter.
 * Writes go only through ctx.helpers. Ids come from the request so a retry inserts once.
 */
import { z } from 'zod';
import { definePermission, FloorApiError, type FloorApiCtx, type FloorPermission } from '../define';
import { RECORD_ID_RE, type ModelLike } from '../helpers';
import { LabwareDefinition } from '../../db/models/labware-definition';
import { DeckCalibrationEdit } from '../../db/models/deck-calibration-edit';
import { DeckVersion } from '../../db/models/deck-version';
import { OpentronsRobot } from '../../db/models/opentrons-robot';
import { OpentronsScannerPositionSet } from '../../db/models/opentrons-scanner-position-set';
import { OpentronsScannerSweepRun } from '../../db/models/opentrons-scanner-sweep-run';
import { Ot2BridgeCommand } from '../../db/models/ot2-bridge-command';
import { ReagentBatchRecord } from '../../db/models/reagent-batch-record';
import { definitionHash } from '../../services/deck-calibration/definition-hash';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The models these permissions write (tests pass fakes). */
export interface CalibrationModels {
	LabwareDefinition: ModelLike;
	DeckCalibrationEdit: ModelLike;
	DeckVersion: ModelLike;
	OpentronsRobot: ModelLike;
	ScannerPositionSet: ModelLike;
	SweepRun: ModelLike;
	BridgeCommand: ModelLike;
	ReagentBatchRecord: ModelLike;
}

const num = z.number().finite();
const text = (max: number) => z.string().max(max);
const recordId = z.string().regex(RECORD_ID_RE);
const vec = z.strictObject({ x: num, y: num, z: num });
/** A labware well name: A1, M14. */
const wellName = z.string().regex(/^[A-Za-z]{1,3}[0-9]{1,3}$/);
/** A bridge daemon's device id: ot2-<slot>-bridge (opentron.ts). */
const bridgeDevice = z.string().regex(/^ot2-[a-z0-9]{2,8}-bridge$/);

// ── shared rules (kept equal to the services they stand in for) ─────────────

/** resolve.ts isDeckLoadName: only cartridge decks are versioned. */
export const DECK_RE = /(gen4deck|cartridge_deck)/i;
/** tip-calibrator.ts TIP_PROFILE loadNames. */
export const TIP_RACK_FOR_PROFILE = { wax: 'cosmasanddamian_96_tiprack_20ul', reagent: 'cosmas_and_damian_biotix_96_200ul_tiprack' } as const;
/** api/scanner/calibrate-tip COMMAND_TTL_MS. */
export const TIP_CAL_TTL_MS = 270_000;
/** Most holes one Apply may move (a whole deck is a few hundred). */
export const MAX_DECK_EDITS = 400;

const vecOf = (v: any) => ({ x: Number(v?.x) || 0, y: Number(v?.y) || 0, z: Number(v?.z) || 0 });

/** apply-edit.ts belowDeckFloor: x/y below 0 or z below the deck bottom is refused, never clamped. */
export function holeRefusal(after: { x: number; y: number; z: number }, def: any): string | null {
	for (const k of ['x', 'y'] as const) if (after[k] < 0) return `${k} ${after[k].toFixed(2)}mm is below 0 — the robot rejects the whole labware definition at upload.`;
	if (!(after.z < 0)) return null;
	const h = Number(def?.definition?.dimensions?.zDimension);
	return `z ${after.z.toFixed(2)}mm is below the ${Number.isFinite(h) && h > 0 ? `${h}mm-tall deck` : 'deck'}'s floor (0mm).`;
}

const by = (ctx: FloorApiCtx<unknown>) => ({ _id: ctx.actor.userId, username: ctx.actor.username });

async function mustFind(ctx: FloorApiCtx<unknown>, model: ModelLike, id: string, fields: string[], what = 'Record Not Found') {
	const doc = await ctx.helpers.findById(model, id, fields);
	if (!doc) throw new FloorApiError(404, what);
	return doc;
}

export function calibrationPermissions(m: CalibrationModels): { settings: FloorPermission[]; opentron: FloorPermission[] } {
	// ── settings.applyDeckEdits ─────────────────────────────────────────────

	const applyDeckEdits = definePermission({
		name: 'settings.applyDeckEdits',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 60 },
		target: 'required',
		schema: z.strictObject({
			deckLoadName: text(200).min(1),
			/** 'batch': all or nothing (one delta for a group); 'per-well': the holes that fit are applied. */
			mode: z.enum(['batch', 'per-well']),
			edits: z.array(z.strictObject({ wellName, delta: vec })).min(1).max(MAX_DECK_EDITS),
			robotId: text(100).nullable(),
			deckEquipmentId: text(100).nullable()
		}),
		handler: async (ctx) => {
			const id = ctx.target!.id;
			const d = ctx.data;
			const def = await mustFind(ctx, m.LabwareDefinition, id, ['loadName', 'definition']);
			if (def.loadName !== d.deckLoadName) throw new FloorApiError(409, 'Not That Labware');
			const wells: Record<string, any> = { ...(def.definition?.wells ?? {}) };
			// Last edit wins if a hole is listed twice (apply-edit.ts).
			const edits = new Map(d.edits.map((e) => [e.wellName, e.delta]));
			const failed: { wellName: string; reason: string }[] = [];
			const results: { wellName: string; before: ReturnType<typeof vecOf>; after: ReturnType<typeof vecOf> }[] = [];
			for (const [name, delta] of edits) {
				const well = wells[name];
				if (!well) {
					failed.push({ wellName: name, reason: 'well not found' });
					continue;
				}
				const before = vecOf(well);
				const after = { x: before.x + delta.x, y: before.y + delta.y, z: before.z + delta.z };
				const why = holeRefusal(after, def);
				if (why) {
					failed.push({ wellName: name, reason: why });
					continue;
				}
				results.push({ wellName: name, before, after });
			}
			if ((d.mode === 'batch' && failed.length) || !results.length) return { applied: 0, failed, results: [] };
			for (const r of results) wells[r.wellName] = { ...wells[r.wellName], ...r.after };
			// One field: the holes map (a deck has more holes than one update may name).
			await ctx.helpers.updateById(m.LabwareDefinition, id, { $set: { 'definition.wells': wells, ...(DECK_RE.test(d.deckLoadName) ? { hasUnpublishedEdits: true } : {}) } });
			let i = 0;
			for (const r of results) {
				await ctx.helpers.insertOne(m.DeckCalibrationEdit, {
					_id: `floor-api:${ctx.requestId}:${i++}`,
					deckLoadName: d.deckLoadName,
					deckEquipmentId: d.deckEquipmentId,
					wellName: r.wellName,
					delta: edits.get(r.wellName),
					before: r.before,
					after: r.after,
					robotId: d.robotId,
					createdBy: ctx.actor.username,
					createdAt: ctx.now
				});
			}
			await ctx.helpers.audit('deck_calibration_edit_batch', {
				tableName: 'labware_definitions',
				recordId: d.deckLoadName,
				newData: { ...(d.mode === 'per-well' ? { mode: 'per-well' } : { delta: d.edits[0].delta }), wellCount: results.length, wells: results.map((r) => r.wellName), robotId: d.robotId }
			});
			return { applied: results.length, failed, results };
		}
	});

	// ── settings.publishDeckVersion / settings.rollbackDeckVersion ──────────

	/** The newest deck_versions row the floor read, checked to be this deck's. */
	async function latestOf(ctx: FloorApiCtx<any>, latestVersionId: string | null, deckLoadName: string) {
		if (!latestVersionId) return null;
		const latest = await mustFind(ctx, m.DeckVersion, latestVersionId, ['deckLoadName', 'version', 'definitionHash'], 'Version Not Found');
		if (latest.deckLoadName !== deckLoadName) throw new FloorApiError(409, 'Version Is For Another Deck');
		return latest;
	}

	async function deckOf(ctx: FloorApiCtx<any>, deckLoadName: string) {
		if (!DECK_RE.test(deckLoadName)) throw new FloorApiError(400, 'Not A Cartridge Deck');
		const def = await mustFind(ctx, m.LabwareDefinition, ctx.target!.id, ['loadName', 'namespace', 'version', 'definition']);
		if (def.loadName !== deckLoadName) throw new FloorApiError(409, 'Not That Labware');
		return def;
	}

	const publishDeckVersion = definePermission({
		name: 'settings.publishDeckVersion',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 30 },
		target: 'required',
		schema: z.strictObject({
			deckLoadName: text(200).min(1),
			/** The deck's newest deck_versions row, as the floor read it; null for the first. */
			latestVersionId: recordId.nullable(),
			editsSincePrevious: z.number().int().min(0).max(1_000_000),
			note: text(500).optional(),
			force: z.boolean().optional()
		}),
		handler: async (ctx) => {
			const d = ctx.data;
			const def = await deckOf(ctx, d.deckLoadName);
			const latest = await latestOf(ctx, d.latestVersionId, d.deckLoadName);
			const currentHash = definitionHash(def.definition);
			const wellCountNow = Object.keys(def.definition?.wells ?? {}).length;
			if (latest && latest.definitionHash === currentHash && !d.force) {
				return { published: false, version: latest.version, previousVersion: latest.version, definitionHash: currentHash, wellCount: wellCountNow, detail: `already published as v${latest.version} — geometry unchanged` };
			}
			const nextVersion = Math.max(Number(latest?.version ?? 0), Number(def.version ?? 0)) + 1;
			const definition = { ...def.definition, version: nextVersion };
			const dims = definition.dimensions ?? {};
			const frozenHash = definitionHash(definition);
			const dimensions = Object.fromEntries(
				Object.entries({ x: Number(dims.xDimension) || undefined, y: Number(dims.yDimension) || undefined, z: Number(dims.zDimension) || undefined }).filter(([, v]) => v !== undefined)
			);
			const ins = await ctx.helpers.insertOne(m.DeckVersion, {
				_id: `floor-api:${ctx.requestId}`,
				deckLoadName: d.deckLoadName,
				namespace: def.namespace,
				version: nextVersion,
				definition,
				definitionHash: frozenHash,
				wellCount: wellCountNow,
				dimensions,
				publishedAt: ctx.now,
				publishedBy: ctx.actor.username,
				...(d.note ? { note: d.note } : {}),
				rolledBackFrom: null,
				editsSincePrevious: d.editsSincePrevious,
				publishedToRobots: []
			});
			await ctx.helpers.updateById(m.LabwareDefinition, ctx.target!.id, { version: nextVersion, 'definition.version': nextVersion, lastPublishedVersion: nextVersion, hasUnpublishedEdits: false });
			await ctx.helpers.audit('deck_version_publish', {
				tableName: 'deck_versions',
				recordId: d.deckLoadName,
				newData: { deckLoadName: d.deckLoadName, version: nextVersion, previousVersion: latest?.version ?? null, definitionHash: frozenHash, wellCount: wellCountNow, editsSincePrevious: d.editsSincePrevious, note: d.note ?? null }
			});
			return {
				published: true,
				id: ins.id,
				version: nextVersion,
				previousVersion: latest?.version ?? null,
				definitionHash: frozenHash,
				wellCount: wellCountNow,
				detail: `published v${nextVersion} (${wellCountNow} wells, ${d.editsSincePrevious} edits since previous)`
			};
		}
	});

	const rollbackDeckVersion = definePermission({
		name: 'settings.rollbackDeckVersion',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 10 },
		target: 'required',
		schema: z.strictObject({
			deckLoadName: text(200).min(1),
			/** The deck_versions row whose geometry becomes live again. */
			sourceVersionId: recordId,
			latestVersionId: recordId.nullable(),
			note: text(500).optional()
		}),
		handler: async (ctx) => {
			const d = ctx.data;
			const source = await mustFind(ctx, m.DeckVersion, d.sourceVersionId, ['deckLoadName', 'namespace', 'version', 'definition', 'dimensions'], 'Version Not Found');
			if (source.deckLoadName !== d.deckLoadName) throw new FloorApiError(409, 'Version Is For Another Deck');
			const def = await deckOf(ctx, d.deckLoadName);
			const latest = await latestOf(ctx, d.latestVersionId, d.deckLoadName);
			const nextVersion = Math.max(Number(latest?.version ?? 0), Number(def.version ?? 0)) + 1;
			const definition = { ...source.definition, version: nextVersion };
			const wellCount = Object.keys(definition.wells ?? {}).length;
			const frozenHash = definitionHash(definition);
			const note = d.note ?? `rollback to v${source.version}`;
			const ins = await ctx.helpers.insertOne(m.DeckVersion, {
				_id: `floor-api:${ctx.requestId}`,
				deckLoadName: d.deckLoadName,
				namespace: source.namespace,
				version: nextVersion,
				definition,
				definitionHash: frozenHash,
				wellCount,
				...(source.dimensions ? { dimensions: source.dimensions } : {}),
				publishedAt: ctx.now,
				publishedBy: ctx.actor.username,
				note,
				rolledBackFrom: source.version,
				editsSincePrevious: 0,
				publishedToRobots: []
			});
			await ctx.helpers.updateById(m.LabwareDefinition, ctx.target!.id, { version: nextVersion, definition, lastPublishedVersion: nextVersion, hasUnpublishedEdits: false });
			await ctx.helpers.audit('deck_version_rollback', {
				tableName: 'deck_versions',
				recordId: d.deckLoadName,
				oldData: { version: def.version, definitionHash: definitionHash(def.definition) },
				newData: { deckLoadName: d.deckLoadName, version: nextVersion, rolledBackFrom: source.version, definitionHash: frozenHash, wellCount, note: d.note ?? null }
			});
			return { published: true, id: ins.id, version: nextVersion, previousVersion: latest?.version ?? null, definitionHash: frozenHash, wellCount, detail: `rolled back to v${source.version}, republished as v${nextVersion}` };
		}
	});

	// ── settings.recordDeckSync ─────────────────────────────────────────────

	const recordDeckSync = definePermission({
		name: 'settings.recordDeckSync',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 30 },
		// Large labware definitions, protocol files and analysis results.
		maxBodyBytes: 1024 * 1024,
		target: 'required',
		schema: z.strictObject({
			processType: z.enum(['wax-filling', 'reagent-filling']),
			fileName: text(255).min(1),
			uploaded: z.strictObject({
				opentronsProtocolId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
				analysisStatus: text(40),
				// The robot's analysis, as the model keeps it (Mixed).
				parametersSchema: z.unknown(),
				labwareDefinitions: z.unknown(),
				pipettesRequired: z.unknown()
			}),
			/** The deck versions frozen for this Sync, by id. */
			deckVersionIds: z.array(recordId).max(50)
		}),
		handler: async (ctx) => {
			const robotId = ctx.target!.id;
			const d = ctx.data;
			const robot = await mustFind(ctx, m.OpentronsRobot, robotId, ['name', 'protocols'], 'Robot Not Found');
			const entry = {
				_id: `floor-api:${ctx.requestId}`,
				opentronsProtocolId: d.uploaded.opentronsProtocolId,
				protocolName: d.fileName,
				protocolType: d.processType,
				parametersSchema: d.uploaded.parametersSchema ?? null,
				analysisStatus: d.uploaded.analysisStatus,
				labwareDefinitions: d.uploaded.labwareDefinitions ?? null,
				pipettesRequired: d.uploaded.pipettesRequired ?? null,
				uploadedBy: ctx.actor.username,
				createdAt: ctx.now,
				updatedAt: ctx.now
			};
			// The page's $pull of this process's entry, then $push of the new one, as one write.
			const kept = ((robot.protocols ?? []) as any[]).filter((p) => p?.protocolType !== d.processType);
			await ctx.helpers.updateById(m.OpentronsRobot, robotId, { $set: { protocols: [...kept, entry] } });
			for (const vid of d.deckVersionIds) {
				await mustFind(ctx, m.DeckVersion, vid, ['_id'], 'Version Not Found');
				await ctx.helpers.updateById(m.DeckVersion, vid, {
					$push: { publishedToRobots: { robotId, robotName: robot.name ?? null, opentronsProtocolId: d.uploaded.opentronsProtocolId, at: ctx.now } }
				});
			}
			return { robotId, protocolType: d.processType, versions: d.deckVersionIds.length };
		}
	});

	// ── settings.resolveWellIssues ──────────────────────────────────────────

	const resolveWellIssues = definePermission({
		name: 'settings.resolveWellIssues',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 60 },
		target: 'required',
		schema: z.strictObject({
			issueIds: z.array(recordId).min(1).max(500),
			reopen: z.boolean(),
			note: text(300).optional(),
			deckLoadName: text(200),
			robotId: text(100)
		}),
		handler: async (ctx) => {
			const runId = ctx.target!.id;
			const d = ctx.data;
			const run = await mustFind(ctx, m.ReagentBatchRecord, runId, ['wellIssues', 'finalizedAt'], 'Run Not Found');
			// Only the resolved stamp changes, so a finalized run takes it with the sacred opt-in,
			// as the page does off the floor; the audit row below is that opt-in's required record.
			const ids = new Set(d.issueIds);
			let touched = 0;
			const wellIssues = ((run.wellIssues ?? []) as any[]).map((w) => {
				if (!ids.has(String(w?._id))) return w;
				touched++;
				return d.reopen
					? { ...w, resolvedAt: null, resolvedBy: null, resolvedNote: null }
					: { ...w, resolvedAt: ctx.now, resolvedBy: by(ctx), ...(d.note ? { resolvedNote: d.note } : {}) };
			});
			if (touched) await ctx.helpers.updateById(m.ReagentBatchRecord, runId, { $set: { wellIssues } }, { allowFinalized: true });
			await ctx.helpers.audit(d.reopen ? 'reagent_well_issues_reopened' : 'reagent_well_issues_resolved', {
				tableName: 'reagent_batch_records',
				recordId: runId,
				newData: { issueIds: d.issueIds, deckLoadName: d.deckLoadName, robotId: d.robotId, note: d.note || null }
			});
			return { touched };
		}
	});

	// ── scanner position sets ───────────────────────────────────────────────

	const setDefaultScannerPositionSet = definePermission({
		name: 'settings.setDefaultScannerPositionSet',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 30 },
		target: 'required',
		schema: z
			.strictObject({
				isDefault: z.boolean(),
				/** The robot's other default sets, as the floor read them: cleared in the same write. */
				clearIds: z.array(recordId).max(50)
			})
			.refine((v) => v.isDefault || v.clearIds.length === 0, 'Nothing To Clear'),
		handler: async (ctx) => {
			const id = ctx.target!.id;
			const set = await mustFind(ctx, m.ScannerPositionSet, id, ['robotId', 'archivedAt'], 'Position Set Not Found');
			if (set.archivedAt) throw new FloorApiError(409, 'Record Archived');
			let cleared = 0;
			for (const other of ctx.data.clearIds) {
				if (other === id) continue;
				const o = await ctx.helpers.findById(m.ScannerPositionSet, other, ['robotId', 'isDefault', 'archivedAt']);
				if (!o || o.archivedAt || !o.isDefault) continue;
				if (o.robotId !== set.robotId) throw new FloorApiError(409, 'Set Is For Another Robot');
				await ctx.helpers.updateById(m.ScannerPositionSet, other, { isDefault: false });
				cleared++;
			}
			const r = await ctx.helpers.updateById(m.ScannerPositionSet, id, { isDefault: ctx.data.isDefault, updatedBy: by(ctx) });
			return { ...r, cleared };
		}
	});

	const archiveScannerPositionSet = definePermission({
		name: 'settings.archiveScannerPositionSet',
		group: 'settings',
		queueable: false,
		rateLimit: { perMin: 30 },
		target: 'required',
		schema: z.strictObject({}),
		handler: async (ctx) => {
			const id = ctx.target!.id;
			const set = await mustFind(ctx, m.ScannerPositionSet, id, ['title', 'archivedAt'], 'Position Set Not Found');
			if (set.archivedAt) return { id, archived: false };
			// The title is unique per robot: the archived one gives its name up. It stops being
			// the default so no run picks it.
			await ctx.helpers.updateById(m.ScannerPositionSet, id, { title: `${String(set.title ?? '').slice(0, 150)} (Archived ${id})`, isDefault: false, updatedBy: by(ctx) });
			return ctx.helpers.archiveById(m.ScannerPositionSet, id);
		}
	});

	// ── opentron.tipCalibrationJob ──────────────────────────────────────────

	const tipCalibrationJob = definePermission({
		name: 'opentron.tipCalibrationJob',
		group: 'opentron',
		queueable: false,
		rateLimit: { perMin: 20 },
		target: 'required',
		schema: z
			.strictObject({
				/** Queue the calibrate_tip job; target.id is the new command's id. */
				enqueue: z
					.strictObject({
						robotId: recordId,
						deviceId: bridgeDevice,
						/** The tip rack's labware_definitions row; its definition goes in the job from here. */
						tiprackId: recordId,
						payload: z.strictObject({
							pipetteMount: z.enum(['left', 'right']),
							profile: z.enum(['wax', 'reagent']),
							calibrator: vec,
							tipWell: z.string().regex(/^[A-H](?:[1-9]|1[0-2])$/),
							runId: text(128).min(1).optional(),
							pipetteId: text(128).min(1).optional()
						})
					})
					.optional(),
				/** Nobody answered in time: target.id's job is expired so a dead daemon never runs it later. */
				expire: z.strictObject({ reason: text(200) }).optional()
			})
			.refine((v) => (v.enqueue ? 1 : 0) + (v.expire ? 1 : 0) === 1, 'Enqueue Or Expire'),
		handler: async (ctx) => {
			const id = ctx.target!.id;
			if (ctx.data.enqueue) {
				const e = ctx.data.enqueue;
				const rack = await mustFind(ctx, m.LabwareDefinition, e.tiprackId, ['loadName', 'namespace', 'version', 'definition'], 'Tip Rack Not Found');
				if (rack.loadName !== TIP_RACK_FOR_PROFILE[e.payload.profile]) throw new FloorApiError(409, 'Not The Tip Rack For That Profile');
				const { tipWell, runId, pipetteId, ...rest } = e.payload;
				return ctx.helpers.insertOne(m.BridgeCommand, {
					_id: id,
					robotId: e.robotId,
					deviceId: e.deviceId,
					kind: 'calibrate_tip',
					payload: {
						...rest,
						tiprack: { definition: rack.definition, namespace: rack.namespace ?? '', loadName: rack.loadName, version: rack.version ?? 1, slot: '11', tipWell },
						...(runId && pipetteId ? { runId, pipetteId } : {})
					},
					ttlMs: TIP_CAL_TTL_MS,
					requestedBy: ctx.actor.username,
					createdAt: ctx.now
				});
			}
			const cmd = await mustFind(ctx, m.BridgeCommand, id, ['kind', 'status']);
			if (cmd.kind !== 'calibrate_tip') throw new FloorApiError(409, 'Not A Tip Calibration');
			if (cmd.status !== 'pending' && cmd.status !== 'claimed') return { id, changed: false, status: cmd.status };
			return ctx.helpers.updateById(m.BridgeCommand, id, { $set: { status: 'expired', error: ctx.data.expire!.reason, completedAt: ctx.now } });
		}
	});

	// ── opentron.sweepControl ───────────────────────────────────────────────

	const logLine = z.strictObject({ level: z.enum(['info', 'warn', 'error']), message: text(1000).min(1) });
	const TERMINAL = ['completed', 'cancelled', 'errored'];

	const sweepControl = definePermission({
		name: 'opentron.sweepControl',
		group: 'opentron',
		queueable: false,
		rateLimit: { perMin: 120 },
		target: 'required',
		schema: z
			.strictObject({
				action: z.enum(['pause', 'resume', 'cancel', 'abandon', 'stranded', 'log']),
				/** abandon: the tailnet job the browser could not submit, and why. */
				jobId: recordId.optional(),
				reason: text(500).optional(),
				/** cancel / stranded: the sweep's live bridge jobs, as the floor read them, expired in the same write. */
				commandIds: z.array(recordId).max(20).optional(),
				/** log: one more line on the sweep. */
				log: logLine.optional()
			})
			.refine((v) => (v.action === 'log') === !!v.log, 'Log Line Only With Log')
			.refine((v) => v.action !== 'abandon' || !!v.jobId, 'Job Id Required'),
		handler: async (ctx) => {
			const id = ctx.target!.id;
			const d = ctx.data;
			const now = ctx.now;
			const line = (level: 'info' | 'warn' | 'error', message: string) => ({ ts: now, level, message });
			if (d.action === 'log') return ctx.helpers.updateById(m.SweepRun, id, { $push: { log: line(d.log!.level, d.log!.message) } });

			const run = await mustFind(ctx, m.SweepRun, id, ['status', 'line', 'bridgeJobId', 'bridgeLastReportAt', 'abortReason', 'robotId', 'positionSetId', 'source', 'contextRef'], 'Sweep run not found');
			if (TERMINAL.includes(run.status)) {
				if (d.action === 'stranded') return { id, changed: false, status: run.status };
				throw new FloorApiError(409, `Sweep is already ${run.status} — no control action accepted.`);
			}
			const tailnet = run.line === 'tailnet';

			/** Expires this sweep's queue jobs named by the floor (checked to be this sweep's). */
			const expireJobs = async (error: string, onlyPending = false) => {
				let n = 0;
				for (const cid of d.commandIds ?? []) {
					const cmd = await ctx.helpers.findById(m.BridgeCommand, cid, ['kind', 'status', 'payload']);
					if (!cmd || cmd.kind !== 'sweep' || String(cmd.payload?.sweepRunId ?? '') !== id) continue;
					if (!(onlyPending ? ['pending'] : ['pending', 'claimed']).includes(cmd.status)) continue;
					await ctx.helpers.updateById(m.BridgeCommand, cid, { $set: { status: 'expired', error, completedAt: now } });
					n++;
				}
				return n;
			};

			if (d.action === 'pause' || d.action === 'resume') {
				const pause = d.action === 'pause';
				return ctx.helpers.updateById(m.SweepRun, id, {
					$set: { pauseRequested: pause },
					$push: { log: line('info', `${pause ? 'Pause' : 'Resume'} requested by ${ctx.actor.username}.`) }
				});
			}

			if (d.action === 'cancel') {
				const lines = [line('warn', `Cancel requested by ${ctx.actor.username}.`)];
				if (tailnet) lines.push(line('info', `Tailnet sweep (job ${run.bridgeJobId}): the robot's bridge daemon stops the walk and closes its maintenance run.`));
				await ctx.helpers.updateById(m.SweepRun, id, {
					$set: { cancelRequested: true, pauseRequested: false, status: 'cancelled', completedAt: now, abortReason: run.abortReason ?? 'cancelled by operator' },
					$push: { log: { $each: lines } }
				});
				const expired = tailnet ? 0 : await expireJobs(`Sweep cancelled by ${ctx.actor.username}`);
				return { id, changed: true, status: 'cancelled', expired };
			}

			if (d.action === 'abandon') {
				if (!tailnet) throw new FloorApiError(400, "action must be one of 'cancel', 'pause', 'resume'");
				if (d.jobId !== run.bridgeJobId) throw new FloorApiError(400, 'jobId does not match this sweep run');
				if (run.bridgeLastReportAt) throw new FloorApiError(409, 'The robot is already running this sweep — cancel it instead.');
				const reason = (d.reason?.trim() || 'bridge submit failed').slice(0, 500);
				await ctx.helpers.updateById(m.SweepRun, id, {
					$set: { status: 'errored', completedAt: now, abortReason: reason },
					$push: { log: line('error', `Not started: ${reason}`) }
				});
				await ctx.helpers.audit('sweep_submit_failed', {
					tableName: 'opentrons_scanner_sweeps',
					recordId: run.positionSetId,
					newData: { sweepRunId: id, robotId: run.robotId, bridgeJobId: d.jobId, line: 'tailnet', source: run.source, contextRef: run.contextRef, error: reason }
				});
				return { id, changed: true, status: 'errored' };
			}

			// stranded: the floor's poll found no daemon behind a running sweep (api/scanner/sweep/[id] GET).
			if (run.status !== 'running') return { id, changed: false, status: run.status };
			if (tailnet) {
				if (run.bridgeLastReportAt) return { id, changed: false, status: run.status };
				await ctx.helpers.updateById(m.SweepRun, id, {
					$set: { status: 'errored', completedAt: now, abortReason: "The robot's bridge never reported on this sweep — was it submitted over Tailscale?" },
					$push: { log: line('error', `No report from the bridge daemon for tailnet job ${run.bridgeJobId} within 30 min`) }
				});
				return { id, changed: true, status: 'errored' };
			}
			const expired = await expireJobs('Never claimed by bridge daemon', true);
			await ctx.helpers.updateById(m.SweepRun, id, {
				$set: { status: 'errored', completedAt: now, abortReason: "Bridge daemon did not pick up the sweep — is the robot's bridge online?" },
				$push: { log: line('error', 'Sweep command was never claimed by the bridge daemon') }
			});
			return { id, changed: true, status: 'errored', expired };
		}
	});

	return {
		settings: [applyDeckEdits, publishDeckVersion, rollbackDeckVersion, recordDeckSync, resolveWellIssues, setDefaultScannerPositionSet, archiveScannerPositionSet],
		opentron: [tipCalibrationJob, sweepControl]
	};
}

const live = calibrationPermissions({
	LabwareDefinition,
	DeckCalibrationEdit,
	DeckVersion,
	OpentronsRobot,
	ScannerPositionSet: OpentronsScannerPositionSet,
	SweepRun: OpentronsScannerSweepRun,
	BridgeCommand: Ot2BridgeCommand,
	ReagentBatchRecord
});

/** Appended to the 'settings' group by permissions/index.ts. */
export const calibrationSettings: FloorPermission[] = live.settings;
/** Appended to the 'opentron' group by permissions/index.ts. */
export const calibrationOpentron: FloorPermission[] = live.opentron;
