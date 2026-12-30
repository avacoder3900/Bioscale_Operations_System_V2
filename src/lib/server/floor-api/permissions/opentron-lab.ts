/**
 * Floor write API permissions, group 'opentron', wave 3 (2026-12-11): Opentron
 * maintenance and labware. Registered in permissions/index.ts beside opentron.ts.
 *
 *   opentron.saveLabware        one labware definition (the library upload), by id         NOT queueable
 *   opentron.registerRobot      a new robot record                                         NOT queueable
 *   opentron.updateRobot        a robot's fields, its line (audited), or deactivate        NOT queueable
 *   opentron.robotProtocol      a robot's protocols[] entry after an upload or re-sync     NOT queueable
 *   opentron.createProtocol     a stored protocol .py                                      NOT queueable
 *   opentron.updateProtocol     a stored protocol's metadata, or deactivate                NOT queueable
 *   opentron.recordDeployment   a deploy's requirements and deployments[] entry            NOT queueable
 *   opentron.restartServer      a restart_robot_server bridge job and its audit row         NOT queueable (it restarts the robot)
 *   opentron.runRecordStatus    one run record's status after a run action                 queueable
 *   opentron.appendDirectCalls  the browser's tailnet call trace, up to 50 new rows         queueable
 *
 * The robot halves (an upload, an action) happen on the floor before the call; these
 * are the records. Strict schemas all the way down; ids come from the request.
 * The acting user is the signed request's, never `data`.
 */
import { z } from 'zod';
import { LabwareDefinition, OpentronProtocol, OpentronsRobot, OpentronsRunRecord, Ot2BridgeCommand, Ot2DirectCall } from '../../db/models';
import { FloorApiError, definePermission, type FloorPermission } from '../define';
import { RECORD_ID_RE } from '../helpers';

const recordId = z.string().regex(RECORD_ID_RE);
const text = (max: number) => z.string().max(max);
const json = z.record(z.string(), z.unknown());
const anyJson = z.unknown();
const bridgeDevice = z.string().regex(/^ot2-[a-z0-9]{2,8}-bridge$/);
const PROCESS_TYPES = ['wax-filling', 'reagent-filling', 'diluent-filling', 'other'] as const;
const line = z.enum(['queue', 'tailnet']);

// ── opentron.saveLabware ────────────────────────────────────────────────────

export const saveLabware = definePermission({
	name: 'opentron.saveLabware',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	// Large labware definitions, protocol files and analysis results.
	maxBodyBytes: 1024 * 1024,
	target: 'required',
	schema: z.strictObject({
		namespace: text(100).min(1),
		loadName: text(200).min(1),
		version: z.number().int().min(1).max(10_000),
		displayName: text(300),
		category: text(100),
		fileName: text(255),
		definition: json
	}),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const d = ctx.data;
		const def = d.definition as Record<string, any>;
		if (def.namespace !== d.namespace || def.parameters?.loadName !== d.loadName || Number(def.version ?? 1) !== d.version) throw new FloorApiError(400, 'Definition Does Not Match');
		const set = { displayName: d.displayName, category: d.category, fileName: d.fileName, definition: d.definition, uploadedBy: ctx.actor.username };
		const cur = await ctx.helpers.findById(LabwareDefinition, id, ['namespace', 'loadName', 'version']);
		let result: { id: string; changed?: boolean; inserted?: boolean };
		if (cur) {
			if (cur.namespace !== d.namespace || cur.loadName !== d.loadName || Number(cur.version) !== d.version) throw new FloorApiError(409, 'Another Labware Has This Id');
			result = await ctx.helpers.updateById(LabwareDefinition, id, { $set: set });
		} else {
			result = await ctx.helpers.insertOne(LabwareDefinition, { _id: id, namespace: d.namespace, loadName: d.loadName, version: d.version, ...set });
		}
		await ctx.helpers.audit('upload', { tableName: 'labware_definitions', recordId: id, newData: { namespace: d.namespace, loadName: d.loadName, version: d.version, displayName: d.displayName } });
		return result;
	}
});

// ── robots ──────────────────────────────────────────────────────────────────

const robotFields = {
	name: text(100).min(1),
	ip: text(255).min(1),
	port: z.number().int().min(1).max(65535),
	robotSide: text(100).nullable(),
	legacyRobotId: text(100).nullable()
};

export const registerRobot = definePermission({
	name: 'opentron.registerRobot',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 10 },
	target: 'none',
	schema: z.strictObject({ id: recordId, ...robotFields }),
	handler: async (ctx) => {
		const { id, ...f } = ctx.data;
		return ctx.helpers.insertOne(OpentronsRobot, { _id: id, ...f, isActive: true, source: ctx.actor.username });
	}
});

export const updateRobot = definePermission({
	name: 'opentron.updateRobot',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	target: 'required',
	schema: z
		.strictObject({
			set: z
				.strictObject({
					...Object.fromEntries(Object.entries(robotFields).map(([k, v]) => [k, v.optional()])),
					robotModel: text(100).optional(),
					robotSerial: text(100).optional(),
					firmwareVersion: text(100).optional(),
					apiVersion: text(100).optional(),
					isActive: z.boolean().optional()
				} as Record<string, z.ZodType>)
				.optional(),
			/** The robot's line (OT2-TAILNET-4); a change is stamped and audited here. */
			connection: z.strictObject({ mode: line, directUrl: text(300), tailnetHostname: text(100) }).optional()
		})
		.refine((d) => !!d.connection || Object.keys(d.set ?? {}).length > 0, 'Empty Update'),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const cur = await ctx.helpers.findById(OpentronsRobot, id, ['connection']);
		if (!cur) throw new FloorApiError(404, 'Robot Not Found');
		const $set: Record<string, unknown> = { ...(ctx.data.set ?? {}) };
		const after = ctx.data.connection;
		let audit: { before: Record<string, string>; after: Record<string, string> } | null = null;
		if (after) {
			const before = { mode: cur.connection?.mode ?? 'queue', directUrl: cur.connection?.directUrl ?? '', tailnetHostname: cur.connection?.tailnetHostname ?? '' };
			const changed = (Object.keys(after) as (keyof typeof after)[]).filter((k) => before[k] !== after[k]);
			if (changed.length) {
				$set.connection = { ...after, updatedAt: ctx.now, updatedBy: ctx.actor.username };
				audit = { before, after };
			}
		}
		if (!Object.keys($set).length) return { id, changed: false };
		const r = await ctx.helpers.updateById(OpentronsRobot, id, { $set });
		if (audit) {
			const changedFields = Object.keys(audit.after).filter((k) => audit!.before[k] !== (audit!.after as Record<string, string>)[k]);
			await ctx.helpers.audit('connection_update', { tableName: 'opentrons_robots', recordId: id, oldData: audit.before, newData: { ...audit.after, changedFields } });
		}
		return r;
	}
});

// ── opentron.robotProtocol ──────────────────────────────────────────────────

export const robotProtocol = definePermission({
	name: 'opentron.robotProtocol',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	// Large labware definitions, protocol files and analysis results.
	maxBodyBytes: 1024 * 1024,
	target: 'required',
	operators: ['$pull'],
	schema: z.strictObject({
		/** Which earlier entry the new one replaces: the same robot protocol id (an upload) or the same process (a re-sync). */
		replace: z.enum(['sameProtocolId', 'sameType']),
		entryId: recordId,
		entry: z.strictObject({
			opentronsProtocolId: text(100).min(1),
			protocolName: text(255).min(1),
			protocolType: z.enum(PROCESS_TYPES),
			parametersSchema: anyJson,
			analysisStatus: text(50),
			labwareDefinitions: anyJson,
			pipettesRequired: anyJson,
			uploadedBy: text(200).optional()
		}),
		/** An upload from the Protocols tab: its AuditLog row ('upload'). A re-sync is audited on its own after the verify. */
		audit: z.strictObject({ line }).optional()
	}),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		const { entry, replace } = ctx.data;
		if (!(await ctx.helpers.findById(OpentronsRobot, id, ['_id']))) throw new FloorApiError(404, 'Robot Not Found');
		const pull = replace === 'sameProtocolId' ? { opentronsProtocolId: entry.opentronsProtocolId } : { protocolType: entry.protocolType };
		await ctx.helpers.updateById(OpentronsRobot, id, { $pull: { protocols: pull } });
		const r = await ctx.helpers.updateById(OpentronsRobot, id, {
			$push: {
				protocols: {
					_id: ctx.data.entryId,
					...entry,
					parametersSchema: entry.parametersSchema ?? null,
					labwareDefinitions: entry.labwareDefinitions ?? null,
					pipettesRequired: entry.pipettesRequired ?? null,
					uploadedBy: entry.uploadedBy ?? ctx.actor.username,
					createdAt: ctx.now,
					updatedAt: ctx.now
				}
			}
		});
		if (ctx.data.audit) {
			await ctx.helpers.audit('upload', {
				tableName: 'opentrons_robots',
				recordId: id,
				newData: { opentronsProtocolId: entry.opentronsProtocolId, protocolName: entry.protocolName, protocolType: entry.protocolType, analysisStatus: entry.analysisStatus, line: ctx.data.audit.line }
			});
		}
		return r;
	}
});

// ── stored protocols ────────────────────────────────────────────────────────

export const createProtocol = definePermission({
	name: 'opentron.createProtocol',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 20 },
	// Large labware definitions, protocol files and analysis results.
	maxBodyBytes: 1024 * 1024,
	target: 'none',
	schema: z.strictObject({
		id: recordId,
		protocolName: text(300).min(1),
		description: text(5000),
		processType: z.enum(PROCESS_TYPES),
		fileName: text(255),
		fileHash: z.string().regex(/^[0-9a-f]{64}$/),
		fileContent: z.string().min(1),
		tags: z.array(text(100)).max(50)
	}),
	handler: async (ctx) => {
		const { id, ...doc } = ctx.data;
		return ctx.helpers.insertOne(OpentronProtocol, { _id: id, ...doc, uploadedBy: ctx.actor.username });
	}
});

export const updateProtocol = definePermission({
	name: 'opentron.updateProtocol',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z
		.strictObject({
			protocolName: text(300).min(1).optional(),
			description: text(5000).optional(),
			processType: z.enum(PROCESS_TYPES).optional(),
			tags: z.array(text(100)).max(50).optional(),
			/** Delete in the library is a soft delete: isActive false. */
			isActive: z.literal(false).optional()
		})
		.refine((d) => Object.values(d).some((v) => v !== undefined), 'Empty Update'),
	handler: async (ctx) => ctx.helpers.updateById(OpentronProtocol, ctx.target!.id, { $set: { ...ctx.data, lastModifiedBy: ctx.actor.username } })
});

export const recordDeployment = definePermission({
	name: 'opentron.recordDeployment',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 30 },
	// Large labware definitions, protocol files and analysis results.
	maxBodyBytes: 1024 * 1024,
	target: 'required',
	schema: z.strictObject({
		/** From a completed analysis only. */
		requirements: z
			.strictObject({
				labwareRequired: z.array(z.strictObject({ loadName: text(200).nullish(), displayName: text(300).nullish(), slot: z.union([z.number(), text(10)]).nullish(), isCustom: z.boolean() })).max(50),
				pipettesRequired: z.array(z.strictObject({ pipetteName: text(100).nullish(), mount: text(10).nullish() })).max(4),
				parametersSchema: anyJson
			})
			.optional(),
		deployment: z.strictObject({
			_id: recordId,
			robotId: recordId,
			robotName: text(200).nullish(),
			opentronsProtocolId: text(100).min(1),
			analysisStatus: z.enum(['pending', 'completed', 'failed']),
			analysisErrors: z.array(text(2000)).max(50),
			line: z.literal('tailnet').optional()
		}),
		/** The line for the AuditLog row (the deployment carries it only for tailnet). */
		line
	}),
	handler: async (ctx) => {
		const id = ctx.target!.id;
		if (!(await ctx.helpers.findById(OpentronProtocol, id, ['_id']))) throw new FloorApiError(404, 'Protocol Not Found');
		const { requirements: req, deployment: dep } = ctx.data;
		if (req) await ctx.helpers.updateById(OpentronProtocol, id, { $set: { labwareRequired: req.labwareRequired, pipettesRequired: req.pipettesRequired, parametersSchema: req.parametersSchema ?? null } });
		const r = await ctx.helpers.updateById(OpentronProtocol, id, { $push: { deployments: { ...dep, deployedAt: ctx.now, deployedBy: ctx.actor.username } } });
		await ctx.helpers.audit('deploy', {
			tableName: 'opentrons_protocols',
			recordId: id,
			newData: { robotId: dep.robotId, opentronsProtocolId: dep.opentronsProtocolId, analysisStatus: dep.analysisStatus, line: ctx.data.line }
		});
		return { ...r, deploymentId: dep._id };
	}
});

// ── opentron.restartServer ──────────────────────────────────────────────────

/** The route's own value (restart-server COMMAND_TTL_MS). */
export const RESTART_COMMAND_TTL_MS = 150_000;

export const restartServer = definePermission({
	name: 'opentron.restartServer',
	group: 'opentron',
	queueable: false,
	rateLimit: { perMin: 6 },
	target: 'required',
	schema: z.strictObject({ commandId: recordId, deviceId: bridgeDevice }),
	handler: async (ctx) => {
		const robotId = ctx.target!.id;
		if (!(await ctx.helpers.findById(OpentronsRobot, robotId, ['_id']))) throw new FloorApiError(404, 'Robot Not Found');
		const { commandId, deviceId } = ctx.data;
		const r = await ctx.helpers.insertOne(Ot2BridgeCommand, {
			_id: commandId,
			robotId,
			deviceId,
			kind: 'restart_robot_server',
			ttlMs: RESTART_COMMAND_TTL_MS,
			requestedBy: ctx.actor.username,
			createdAt: ctx.now
		});
		if (r.inserted) await ctx.helpers.audit('restart_robot_server', { tableName: 'opentrons_robots', recordId: robotId, newData: { deviceId, commandId } });
		return { commandId, inserted: r.inserted };
	}
});

// ── opentron.runRecordStatus ────────────────────────────────────────────────

export const runRecordStatus = definePermission({
	name: 'opentron.runRecordStatus',
	group: 'opentron',
	queueable: true,
	rateLimit: { perMin: 60 },
	target: 'required',
	schema: z.strictObject({ status: z.enum(['running', 'paused', 'stopped']) }),
	handler: async (ctx) => ctx.helpers.updateById(OpentronsRunRecord, ctx.target!.id, { $set: { status: ctx.data.status } })
});

// ── opentron.appendDirectCalls ──────────────────────────────────────────────

export const MAX_DIRECT_CALLS = 50;
const DAY_MS = 86_400_000;

export const appendDirectCalls = definePermission({
	name: 'opentron.appendDirectCalls',
	group: 'opentron',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'required',
	schema: z.strictObject({
		rows: z
			.array(
				z.strictObject({
					_id: recordId,
					sessionId: text(64).optional(),
					verb: text(40).optional(),
					method: text(10).optional(),
					path: text(300).optional(),
					status: z.number().finite(),
					ok: z.boolean(),
					latencyMs: z.number().finite().optional(),
					error: text(500).optional(),
					at: z.iso.datetime({ offset: true })
				})
			)
			.min(1)
			.max(MAX_DIRECT_CALLS)
	}),
	handler: async (ctx) => {
		const robotId = ctx.target!.id;
		const now = ctx.now.getTime();
		let inserted = 0;
		for (const row of ctx.data.rows) {
			// The route's clamp: never in the future, never older than a day.
			const t = Date.parse(row.at);
			const at = t > now || now - t > DAY_MS ? ctx.now : new Date(t);
			const r = await ctx.helpers.insertOne(Ot2DirectCall, { ...row, robotId, at, username: ctx.actor.username, userId: ctx.actor.userId });
			if (r.inserted) inserted++;
		}
		return { inserted };
	}
});

export const opentronLab: FloorPermission[] = [
	saveLabware,
	registerRobot,
	updateRobot,
	robotProtocol,
	createProtocol,
	updateProtocol,
	recordDeployment,
	restartServer,
	runRecordStatus,
	appendDirectCalls
];
