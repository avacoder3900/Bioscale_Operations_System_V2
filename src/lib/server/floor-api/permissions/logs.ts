/**
 * Floor write API permissions, group 'logs'. Only this group's own agent edits
 * this file; permissions/index.ts already includes it.
 *
 * logs.appendAudit is the worked example for every later permission:
 * a strict schema, writes only through ctx.helpers, a fixed _id taken from the
 * requestId (so a request sent twice inserts once), and a small result.
 */
import { z } from 'zod';
import { AuditLog } from '../../db/models/audit-log';
import { definePermission, type FloorPermission } from '../define';
import { RECORD_ID_RE } from '../helpers';

/** At most this much JSON in an appended row's details. */
const MAX_DETAILS = 16_384;

export const appendAudit = definePermission({
	name: 'logs.appendAudit',
	group: 'logs',
	queueable: true,
	rateLimit: { perMin: 120 },
	target: 'none',
	schema: z.strictObject({
		tableName: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
		recordId: z.string().regex(RECORD_ID_RE).optional(),
		action: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/),
		details: z
			.record(z.string(), z.unknown())
			.refine((d) => JSON.stringify(d).length <= MAX_DETAILS, 'Details Too Large')
			.optional(),
		reason: z.string().max(500).optional()
	}),
	handler: async (ctx) => {
		const { tableName, recordId, action, details, reason } = ctx.data;
		return ctx.helpers.insertOne(AuditLog, {
			_id: `floor-api:${ctx.requestId}`,
			tableName,
			recordId,
			action,
			newData: details,
			changedAt: ctx.now,
			changedBy: ctx.actor.username,
			reason,
			// The AuditLog schema has no origin field; userAgent carries where the row came from.
			userAgent: `floor:${ctx.device.id}`
		});
	}
});

export const logs: FloorPermission[] = [appendAudit];
