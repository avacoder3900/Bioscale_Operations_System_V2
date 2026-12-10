import { error } from '@sveltejs/kit';
import { requirePermission } from '$lib/server/permissions';
import { connectDB, ValidationSession } from '$lib/server/db';
import { pickRange, readRecordingRange } from '$lib/server/sonic/r2-range';
import type { RequestHandler } from './$types';

/**
 * GET /validation/sonic/[sessionId]/audio — the recording's audio for the page's player,
 * read from R2 (the only cloud copy since 2026-12-10). Always a 206 of at most 4 MB, so
 * 30 MB WAVs pass under Vercel's response cap; the player asks for the next range itself,
 * and seeking (trim handles, anomaly clips) asks for the range it needs.
 */
export const GET: RequestHandler = async ({ params, locals, request }) => {
	requirePermission(locals.user, 'spu:read');
	await connectDB();

	const s = (await ValidationSession.findById(params.sessionId).select('type results.rawData').lean()) as any;
	if (!s || s.type !== 'sonic') throw error(404, 'Sonic recording not found');
	const raw = s.results?.[0]?.rawData ?? {};
	if (!raw.r2Key) throw error(404, 'This session has no stored recording');
	const total = Number(raw.size);
	if (!Number.isFinite(total) || total <= 0) throw error(404, 'This session has no recording size');

	const headers = {
		'Content-Type': raw.mimeType || 'audio/mp4',
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'private, max-age=3600'
	};
	const range = pickRange(request.headers.get('range'), total);
	if (!range) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${total}` } });

	let piece: Awaited<ReturnType<typeof readRecordingRange>>;
	try {
		piece = await readRecordingRange(raw.r2Key, range);
	} catch (err) {
		throw error(502, `Could not read the recording from R2: ${err instanceof Error ? err.message : String(err)}`);
	}
	return new Response(piece.body, {
		status: 206,
		headers: {
			...headers,
			'Content-Range': `bytes ${range.start}-${piece.end}/${total}`,
			'Content-Length': String(piece.end - range.start + 1)
		}
	});
};

/** A piece near the end of a 30 MB file is cut from a whole-file Worker read (a few seconds). */
export const config = { maxDuration: 60 };
