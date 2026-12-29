import { json, error } from '@sveltejs/kit';
import { requireAgentApiKey, identifyAgentKey, INTERNAL_HEADER } from '$lib/server/api-auth';
import { requireHuman, resolveActor, ActorError } from '$lib/server/machine-actor';
import { isAdmin } from '$lib/server/permissions';
import { connectDB, ApprovalRequest, AuditLog, generateId } from '$lib/server/db';
import type { RequestHandler } from './$types';

const VALID_ACTIONS = ['requested', 'reviewed', 'approved', 'rejected', 'escalated', 'cancelled', 'commented'] as const;
const TERMINAL_STATUSES = ['approved', 'rejected', 'cancelled', 'expired'] as const;

export const GET: RequestHandler = async ({ request, url }) => {
	requireAgentApiKey(request);
	await connectDB();

	const status = url.searchParams.get('status') || null;
	const page = parseInt(url.searchParams.get('page') || '1');
	const limit = 50;

	const filter: Record<string, unknown> = {};
	if (status) filter.status = status;

	const [approvals, total] = await Promise.all([
		ApprovalRequest.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
		ApprovalRequest.countDocuments(filter)
	]);

	return json({
		success: true,
		data: {
			approvals: approvals.map((a: any) => ({
				id: a._id,
				requesterId: a.requesterId,
				changeTitle: a.changeTitle,
				changeDescription: a.changeDescription,
				changeType: a.changeType,
				priority: a.priority,
				status: a.status,
				affectedSystems: a.affectedSystems,
				impactAnalysis: a.impactAnalysis,
				dueDate: a.dueDate,
				approvedAt: a.approvedAt,
				approvedBy: a.approvedBy,
				historyCount: a.history?.length ?? 0,
				createdAt: a.createdAt
			})),
			pagination: { page, limit, total, hasNext: page * limit < total }
		}
	});
};

export const POST: RequestHandler = async ({ request }) => {
	requireAgentApiKey(request);
	await connectDB();

	const body = await request.json();
	const { requesterId, changeTitle, changeDescription, changeType, priority, affectedSystems, impactAnalysis, dueDate } = body;

	if (!changeTitle || !changeType) {
		return json({ success: false, error: 'changeTitle and changeType required' }, { status: 400 });
	}

	const approval = await ApprovalRequest.create({
		requesterId: requesterId || 'agent',
		changeTitle,
		changeDescription: changeDescription || undefined,
		changeType,
		priority: priority || 'normal',
		affectedSystems: affectedSystems || [],
		impactAnalysis: impactAnalysis || {},
		status: 'pending',
		dueDate: dueDate ? new Date(dueDate) : undefined,
		history: [{
			stakeholderId: requesterId || 'agent',
			action: 'requested',
			comments: changeDescription || 'Approval requested',
			timestamp: new Date()
		}]
	});

	await AuditLog.create({
		_id: generateId(),
		tableName: 'approval_requests',
		recordId: approval._id,
		action: 'INSERT',
		newData: { changeTitle, changeType, priority: priority || 'normal', requesterId: requesterId || 'agent' },
		changedAt: new Date(),
		changedBy: 'agent-api'
	});

	return json({ success: true, data: { id: approval._id, status: 'pending' } }, { status: 201 });
};

/** Decisions: only a signed-in person may make them (PRD 01 R2). */
const DECISION_ACTIONS = ['approved', 'rejected', 'cancelled', 'escalated'] as const;

/**
 * PATCH — two kinds of caller (PRD 01 R1–R3):
 *
 *   decisions (approved | rejected | cancelled | escalated): a signed-in admin only. A key
 *     caller gets 403 HUMAN_ONLY and a MACHINE_REFUSED audit row; nothing is written.
 *     `approvedBy` and the history entry carry the session username — `stakeholderId`
 *     in the body is ignored.
 *   requested | reviewed | commented: a key caller or a signed-in person. A key caller's
 *     `reviewed` moves the request to in_review only when it names a valid `actor`.
 */
export const PATCH: RequestHandler = async (event) => {
	const { request, locals } = event;
	// A call that names itself internal is a machine call, whatever cookie rode along.
	const sessionUser = request.headers.has(INTERNAL_HEADER) ? null : locals.user;
	const keyIdentity = sessionUser ? null : identifyAgentKey(request);

	const body = await request.json().catch(() => null);
	if (!body || typeof body !== 'object') {
		if (!sessionUser && !keyIdentity) throw error(401, 'Invalid or missing API key');
		return json({ success: false, error: 'A JSON body is required' }, { status: 400 });
	}
	const { approvalId, action, stakeholderId, comments, decisionRationale, actor } = body;
	const isDecision = (DECISION_ACTIONS as readonly string[]).includes(action);

	let decider: { _id: string; username: string } | null = null;
	if (isDecision) {
		const gate = await requireHuman(event, 'decide_approval_request', { reportedActor: actor ?? stakeholderId ?? null });
		if (!gate.ok) return gate.response;
		if (!isAdmin(gate.user)) {
			return json({ success: false, error: 'Deciding an approval request needs admin rights', code: 'FORBIDDEN' }, { status: 403 });
		}
		decider = { _id: String(gate.user._id), username: gate.user.username };
	} else if (!sessionUser && !keyIdentity) {
		throw error(401, 'Invalid or missing API key');
	}

	if (!approvalId || !action) {
		return json({ success: false, error: 'approvalId and action required' }, { status: 400 });
	}

	if (!VALID_ACTIONS.includes(action)) {
		return json({
			success: false,
			error: `Invalid action. Must be one of: ${VALID_ACTIONS.join(', ')}`
		}, { status: 400 });
	}

	await connectDB();

	// Who the history entry names. A person: always their own username. A key caller:
	// what it reports (self-attested), never usable for a decision.
	let who: string;
	let reviewerResolved = false;
	if (sessionUser) {
		who = sessionUser.username;
		reviewerResolved = true;
	} else if (action === 'reviewed') {
		try {
			who = (await resolveActor(actor)).username;
			reviewerResolved = true;
		} catch (e) {
			if (!(e instanceof ActorError)) throw e;
			who = typeof stakeholderId === 'string' && stakeholderId ? stakeholderId : 'agent';
		}
	} else {
		who = typeof stakeholderId === 'string' && stakeholderId ? stakeholderId : 'agent';
	}

	const existing = await ApprovalRequest.findById(approvalId).lean() as any;
	if (!existing) throw error(404, 'Approval not found');

	if (TERMINAL_STATUSES.includes(existing.status) && action !== 'commented') {
		return json({
			success: false,
			error: `Cannot modify approval in terminal state: ${existing.status}`
		}, { status: 400 });
	}

	const update: any = {
		$push: {
			history: {
				stakeholderId: decider ? decider.username : who,
				action,
				comments: comments || undefined,
				decisionRationale: decisionRationale || undefined,
				timestamp: new Date()
			}
		}
	};

	if (action === 'approved') {
		update.$set = { status: 'approved', approvedAt: new Date(), approvedBy: decider!.username };
	} else if (action === 'rejected') {
		update.$set = { status: 'rejected' };
	} else if (action === 'reviewed' && reviewerResolved) {
		update.$set = { status: 'in_review' };
	} else if (action === 'cancelled') {
		update.$set = { status: 'cancelled' };
	}

	const doc = await ApprovalRequest.findByIdAndUpdate(approvalId, update, { new: true }).lean() as any;

	await AuditLog.create({
		_id: generateId(),
		tableName: 'approval_requests',
		recordId: approvalId,
		action: 'UPDATE',
		oldData: { status: existing.status },
		newData: {
			status: doc.status,
			action,
			...(keyIdentity ? { keyIdentity, reportedActor: who, attribution: 'self-reported' } : {})
		},
		changedAt: new Date(),
		changedBy: decider?.username ?? sessionUser?.username ?? keyIdentity ?? 'agent-api'
	});

	return json({
		success: true,
		data: {
			id: doc._id,
			status: doc.status,
			...(action === 'approved' ? { approvedBy: doc.approvedBy } : {}),
			...(action === 'reviewed' && !reviewerResolved
				? { note: 'Recorded, but the status was not changed: name a valid BIMS username in `actor` to move a request to in_review.' }
				: {})
		}
	});
};
