/**
 * Send a unit to servicing (hub PRD 15 R14). One function for the desktop unit
 * page (/spu/[spuId], action openService) and the phone app (/app/spu, action service),
 * so a service intake is recorded the same way wherever it is made.
 */
import { Spu, AuditLog, generateId } from '$lib/server/db';
import { byId } from '$lib/server/db/native-helpers';
import { syncServiceFlag } from '$lib/server/service-flag';
import { validationCycleResetFields } from '$lib/server/spu-validation-cycle';

export class SpuServiceError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

export async function openServiceRecord(
	spuId: string,
	input: { issue?: string | null; initialTestPlan?: string | null },
	user: { _id: string; username: string }
): Promise<{ cycle: number }> {
	const issue = input.issue?.toString().trim();
	const initialTestPlan = input.initialTestPlan?.toString().trim() || '';
	if (!issue) throw new SpuServiceError(400, 'Issue is required');

	const spu = (await Spu.findById(spuId).lean()) as any;
	if (!spu) throw new SpuServiceError(404, 'SPU not found');
	const records: any[] = spu.serviceRecords ?? [];
	if (records.some((r) => r.status === 'open')) {
		throw new SpuServiceError(400, 'This unit already has an open service record');
	}

	const cycle = records.length + 1;
	const operator = { _id: user._id, username: user.username };
	const now = new Date();
	const record = {
		_id: generateId(), cycle, issue, initialTestPlan, fix: null, status: 'open',
		openedBy: operator, openedAt: now, returnedBy: null, returnedAt: null
	};
	const oldStatus = spu.status ?? 'draft';

	// Native write bypasses sacred middleware so finalized/deployed units can be serviced.
	await (Spu.collection as any).updateOne(byId(spuId), {
		$push: {
			serviceRecords: record,
			statusTransitions: { _id: generateId(), from: oldStatus, to: 'servicing', changedBy: operator, changedAt: now, reason: `Service #${cycle}: ${issue}` }
		},
		// Entering servicing starts a new validation cycle (0/3).
		$set: { status: 'servicing', updatedAt: now, ...validationCycleResetFields(now) }
	});

	await AuditLog.create({
		_id: generateId(), tableName: 'spus', recordId: spuId, action: 'UPDATE',
		oldData: { status: oldStatus }, newData: { serviceCycle: cycle, issue },
		reason: `Service #${cycle} opened: ${issue}`,
		changedBy: user.username ?? user._id
	});
	await syncServiceFlag(spuId);
	return { cycle };
}
