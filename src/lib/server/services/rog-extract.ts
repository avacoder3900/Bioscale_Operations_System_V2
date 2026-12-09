/**
 * Read a purchase order or packing slip from a photo or PDF (ROG spec §4 step 2).
 *
 * One Claude call with a fixed JSON shape. The model only transcribes what is
 * printed; matching lines to BIMS parts happens afterwards in the ROG service,
 * and the receiver reviews every line before a lot can be issued.
 */
import Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import { RogError } from '$lib/server/services/rog-error';

export interface ExtractedPoLine {
	supplierPartNumber: string | null;
	buyerPartNumber: string | null;
	description: string | null;
	quantity: number | null;
	unit: string | null;
	unitsPerPack: number | null;
	/** Names of the fields above the reader could read but was not sure of. */
	uncertain?: string[];
	/** Why any field of this line is unsure or could not be read. */
	readNote?: string | null;
}

export interface ExtractedPo {
	poNumber: string | null;
	supplierName: string | null;
	lines: ExtractedPoLine[];
	unreadable: string | null;
}

export interface PoFile {
	data: Buffer;
	mediaType: string;
	fileName: string;
}

export const PO_READ_MODEL = 'claude-opus-5-5';

const nullable = (type: string) => ({ type: [type, 'null'] });

const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['poNumber', 'supplierName', 'lines', 'unreadable'],
	properties: {
		poNumber: { ...nullable('string'), description: 'The purchase order number as printed.' },
		supplierName: { ...nullable('string'), description: 'The company the goods were ordered from (the seller), not the buyer.' },
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['supplierPartNumber', 'buyerPartNumber', 'description', 'quantity', 'unit', 'unitsPerPack', 'uncertain', 'readNote'],
				properties: {
					supplierPartNumber: { ...nullable('string'), description: "The supplier's own part or catalogue number for the line." },
					buyerPartNumber: { ...nullable('string'), description: "The buyer's own part number for the line if one is printed, for example PT-SPU-016." },
					description: nullable('string'),
					quantity: { ...nullable('number'), description: 'Quantity ordered (or shipped, on a packing slip), in the unit printed.' },
					unit: { ...nullable('string'), description: 'Unit of the quantity as printed: ea, pack, box, roll and so on.' },
					unitsPerPack: { ...nullable('number'), description: 'Pieces in one unit when the line says so (a pack of 100 is 100). Null when not stated.' },
					uncertain: {
						type: 'array',
						description: 'The fields of this line you gave a value for but are not fully sure you read correctly. Empty when you are sure of all of them.',
						items: { type: 'string', enum: ['supplierPartNumber', 'buyerPartNumber', 'description', 'quantity', 'unit', 'unitsPerPack'] }
					},
					readNote: {
						...nullable('string'),
						description: 'Null when every field of this line was read cleanly. Otherwise one or two plain sentences for the clerk: which field, what is physically wrong with the paper or image at that spot, and the readings it could be.'
					}
				}
			}
		},
		unreadable: { ...nullable('string'), description: 'Short note on anything that could not be read. Null when everything was legible.' }
	}
};

const SYSTEM = `You transcribe purchase orders and packing slips for a receiving clerk at a medical device company.

The clerk checks every line you return against the physical paper and the parts, and a wrong value that looks plausible is far worse than a flagged or blank one. So copy part numbers, PO numbers and quantities exactly as printed, character for character. Do not infer a value from context and do not correct what looks like a typo.

For each field of a line, one of three things is true. You can read it clearly: give the value. You can make out a reading but a character or digit could be something else (a smudge, a fold, glare, handwriting, an O that might be a 0, a 1 that might be a 7): give your best reading and name the field in that line's "uncertain" list, so the clerk knows exactly where to look. It is missing, cut off, or unreadable: return null. Be honest in the uncertain list in both directions: listing a field you read clearly wastes the clerk's time, and leaving out one you half-guessed hides a risk.

Whenever a line has a field in its uncertain list, or a field you returned as null because you could not read it (not because the document simply has no such column), explain it in that line's readNote. This note is logged and is how the clerk and the people maintaining this system learn why a read failed, so say what you actually see: for example "Quantity: the digit is under a fold and could be 5 or 6", "Supplier P/N: last three characters cut off by the edge of the photo", "Whole line blurred by glare from the lamp; only the description is legible". Name the cause (glare, blur, fold, crease, stain, handwriting over print, low resolution, cropped edge, stamp or sticker covering text, faint print). If a line is printed on the paper but you can read almost none of it, still return it with nulls and a readNote, so the clerk knows a line is there.

Return one entry per line item, in the order printed. Leave out totals, tax, freight and other charges that are not goods. If several pages are supplied they belong to the same document.`;

let client: Anthropic | null = null;
function getClient(): Anthropic {
	if (client) return client;
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new RogError('PO reading is not set up on this server (no ANTHROPIC_API_KEY). Enter the PO by hand.');
	client = new Anthropic({ apiKey });
	return client;
}

/** Tablet photos are large; the API takes images up to a few MB. Upright, 2000 px, JPEG. */
async function toImageBlock(file: PoFile): Promise<Anthropic.ImageBlockParam> {
	try {
		const jpeg = await sharp(file.data).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
			.jpeg({ quality: 85 }).toBuffer();
		return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } };
	} catch {
		throw new RogError(`Could not open ${file.fileName} as an image. Use a JPEG or PNG photo, or a PDF.`);
	}
}

export async function extractPurchaseOrder(files: PoFile[]): Promise<ExtractedPo> {
	if (files.length === 0) throw new RogError('Choose a photo or PDF of the PO');
	const anthropic = getClient();

	const content: Anthropic.ContentBlockParam[] = [];
	for (const file of files) {
		if (file.mediaType === 'application/pdf' || file.fileName.toLowerCase().endsWith('.pdf')) {
			content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data.toString('base64') } });
		} else {
			content.push(await toImageBlock(file));
		}
	}
	content.push({ type: 'text', text: 'Transcribe this purchase order or packing slip.' });

	let response: Anthropic.Message;
	try {
		response = await anthropic.messages.create({
			model: PO_READ_MODEL,
			max_tokens: 16000,
			system: SYSTEM,
			output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
			messages: [{ role: 'user', content }]
		});
	} catch (err) {
		if (err instanceof Anthropic.AuthenticationError) throw new RogError('PO reading failed: the server API key was rejected. Enter the PO by hand.');
		if (err instanceof Anthropic.RateLimitError) throw new RogError('PO reading is busy. Try again in a minute, or enter the PO by hand.');
		if (err instanceof Anthropic.BadRequestError) throw new RogError(`PO reading could not use this file: ${err.message}`);
		if (err instanceof Anthropic.APIError) throw new RogError(`PO reading failed (${err.status ?? 'network'}). Try again, or enter the PO by hand.`);
		throw err;
	}

	if (response.stop_reason === 'refusal') throw new RogError('PO reading declined this document. Enter the PO by hand.');
	if (response.stop_reason === 'max_tokens') throw new RogError('This document is too long to read in one go. Upload fewer pages at a time.');

	const text = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
	try {
		const parsed = JSON.parse(text) as ExtractedPo;
		return { ...parsed, lines: Array.isArray(parsed.lines) ? parsed.lines : [] };
	} catch {
		throw new RogError('PO reading returned nothing usable. Try a clearer photo, or enter the PO by hand.');
	}
}
