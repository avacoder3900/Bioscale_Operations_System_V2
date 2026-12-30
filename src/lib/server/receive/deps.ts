/**
 * Hub PRD 20: the real storage, reader and ROG service behind ./capture.ts.
 *
 * The phone follows the ROG gate: while ROG_LIVE_ENABLED is false it works on
 * the test collections only (rogCtx(true)); nothing here can reach
 * receiving_lots, inventory or the audit log.
 */
import { uploadToR2 } from '$lib/server/services/r2';
import { getSignedDownloadUrl } from '$lib/server/r2';
import {
	ROG_LIVE_ENABLED, rogCtx, loadSession, addPurchaseOrder, addDocument, createPoFromExtraction, partHints,
	type RogCtx
} from '$lib/server/services/rog';
import { extractPurchaseOrder, PO_READ_MODEL } from '$lib/server/services/rog-extract';
import type { CaptureDeps } from './capture';

/** The context the phone writes to: test while live sessions are off. */
export function phoneRogCtx(): RogCtx {
	return rogCtx(!ROG_LIVE_ENABLED);
}

/** The paperwork reader needs a server key; without one the phone offers no Read choice (PRD 20 R16). */
export function readerAvailable(): boolean {
	return !!process.env.ANTHROPIC_API_KEY;
}

export function captureDeps(ctx: RogCtx): CaptureDeps {
	return {
		test: ctx.test,
		sessionStatus: async (sessionId) => {
			const loaded = await loadSession(ctx, sessionId);
			return loaded ? { status: String(loaded.session.status), sessionNumber: String(loaded.session.sessionNumber) } : null;
		},
		upload: (data, key, contentType) => uploadToR2(data, key, contentType),
		download: async (key) => {
			const res = await fetch(await getSignedDownloadUrl(key, 300));
			if (!res.ok) throw new Error(`R2 download failed (${res.status})`);
			return Buffer.from(await res.arrayBuffer());
		},
		read: async (files) => extractPurchaseOrder(files, await partHints()),
		readModel: PO_READ_MODEL,
		addPurchaseOrder: (sessionId, input, user) => addPurchaseOrder(ctx, sessionId, input, user),
		// The photos are attached afterwards, once each, so a repeated save cannot double them.
		createPoFromExtraction: (sessionId, extracted, user, read) => createPoFromExtraction(ctx, sessionId, extracted as any, [], user, read),
		poInSession: async (sessionId, poId) => {
			const po = await ctx.Po.findOne({ _id: poId, rogSessionIds: sessionId }).select('poNumber documents.r2Key').lean() as any;
			return po ? { poNumber: String(po.poNumber), documentKeys: (po.documents ?? []).map((d: any) => String(d.r2Key ?? '')) } : null;
		},
		addDocument: (sessionId, poId, doc, user) => addDocument(ctx, sessionId, poId, doc, user)
	};
}
