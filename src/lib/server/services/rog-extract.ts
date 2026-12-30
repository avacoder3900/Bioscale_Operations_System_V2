/**
 * Read a purchase order, sales order, order confirmation, invoice or packing slip
 * from a photo or PDF (ROG spec §4 step 2). Suppliers send their own paperwork, so
 * the order number is taken under whatever wording it is printed with.
 *
 * A Claude call with a fixed JSON shape. The model transcribes what is printed
 * and, separately, may name the BIMS part a half-legible line most likely is,
 * using the parts list it is given. Transcription and guess are kept apart: the
 * guess never rewrites what was read, and BIMS flags every guessed line for the
 * receiver to check before a lot can be issued.
 *
 * If the model reports the photo is sideways or upside down, the image is
 * turned upright and read once more, since small print reads far better upright.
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
	/** The part from the parts list this line most likely is, when it could not be read outright. */
	likelyPartNumber?: string | null;
}

export interface ExtractedPo {
	poNumber: string | null;
	/** The wording printed beside the number that was taken, for example "Sales Order No.". */
	poNumberLabel?: string | null;
	supplierName: string | null;
	lines: ExtractedPoLine[];
	unreadable: string | null;
	/** Degrees clockwise the image must be turned to be upright: 0, 90, 180 or 270. */
	rotation?: number;
}

export interface PoFile {
	data: Buffer;
	mediaType: string;
	fileName: string;
}

/** A row of the BIMS parts list, given to the reader so it can resolve half-legible lines. */
export interface PartHint {
	partNumber: string;
	name: string;
	supplierPartNumber?: string;
	vendorPartNumber?: string;
}

export interface PoReadResult {
	extracted: ExtractedPo;
	/** Degrees the images were turned before the final read (0 when they were upright). */
	rotated: number;
	/** The files as finally read; images are upright JPEGs. */
	files: PoFile[];
}

export const PO_READ_MODEL = 'claude-opus-5-5';
/** Long edge sent to the model. Small print on a full page needs the pixels. */
const READ_EDGE_PX = 2576;

const nullable = (type: string) => ({ type: [type, 'null'] });

const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['rotation', 'poNumber', 'poNumberLabel', 'supplierName', 'lines', 'unreadable'],
	properties: {
		rotation: {
			type: 'integer', enum: [0, 90, 180, 270],
			description: 'Degrees the image must be turned clockwise for the text to read upright. 0 when it is already upright. 180 when it is upside down.'
		},
		poNumber: {
			...nullable('string'),
			description: "The order number as printed. The buyer's purchase order number when one is printed anywhere on the paper (PO, P.O. No., Purchase Order, Customer PO, Your Order No., Your Reference). Otherwise the document's own order number under whatever wording it has (Sales Order, SO No., Order No., Order Confirmation, Invoice No., Packing Slip No., Delivery Note No.). Null only when no such number is printed or it cannot be read."
		},
		poNumberLabel: { ...nullable('string'), description: 'The wording printed beside the number you gave in poNumber, copied as printed, for example "Sales Order No." or "Customer PO". Null when poNumber is null.' },
		supplierName: { ...nullable('string'), description: 'The company the goods were ordered from (the seller), not the buyer.' },
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['supplierPartNumber', 'buyerPartNumber', 'description', 'quantity', 'unit', 'unitsPerPack', 'uncertain', 'readNote', 'likelyPartNumber'],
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
						description: 'Null when every field of this line was read cleanly. Otherwise one or two plain sentences for the clerk: which field, what is physically wrong with the paper or image at that spot, and the readings it could be. If you gave a likelyPartNumber, say what it rests on.'
					},
					likelyPartNumber: {
						...nullable('string'),
						description: 'Only when a part number on this line could not be read in full: the one part number from the parts list this line most likely is, copied exactly from the list. Null when the part numbers were read cleanly, and null when no single part in the list stands out.'
					}
				}
			}
		},
		unreadable: { ...nullable('string'), description: 'Short note on anything about the document as a whole that the clerk should know. Null when there is nothing to say.' }
	}
};

const SYSTEM = `You transcribe the paperwork that arrives with goods for a receiving clerk at a medical device company. It may be the company's own purchase order, or the supplier's document for the same order: a sales order, order confirmation, order acknowledgement, invoice, packing slip or delivery note. All of them are accepted and read the same way.

Every such paper carries an order number, under different wording from one supplier to the next. Look for it under any of these and anything similar: Purchase Order, PO, P.O. No., Customer PO, Your Order, Your Reference, Sales Order, SO, Order No., Order Number, Order Confirmation, Acknowledgement No., Invoice No., Packing Slip No., Delivery Note No. If the buyer's purchase order number is printed anywhere, give that one, even on a supplier's sales order, because it is the number the buyer's records use. If it is not, give the supplier's own order number (sales order first, then order, invoice, packing slip or delivery note number). Never return null for the order number just because the paper is not titled Purchase Order. Report in poNumberLabel the wording printed beside the number you took.

The clerk checks every line you return against the physical paper and the parts, and a wrong value that looks plausible is far worse than a flagged or blank one. So copy part numbers, PO numbers and quantities exactly as printed, character for character. Do not correct what looks like a typo, and never change a transcribed value to make it agree with the parts list: the transcription fields record what the paper says.

The photo may be sideways or upside down. Read it whichever way it lies, and report in "rotation" how far it must be turned clockwise to be upright, so it can be straightened.

For each field of a line, one of three things is true. You can read it clearly: give the value. You can make out a reading but a character or digit could be something else (a smudge, a fold, glare, handwriting, an O that might be a 0, a 1 that might be a 7): give your best reading and name the field in that line's "uncertain" list, so the clerk knows exactly where to look. It is missing, cut off, or unreadable: return null. Be honest in the uncertain list in both directions: listing a field you read clearly wastes the clerk's time, and leaving out one you half-guessed hides a risk.

The description is the least important field: the clerk uses it only to confirm which part a line is. If you read a part number on the line clearly, do not list the description as uncertain and do not write a readNote about it, however rough the description text is; just give your best reading of it. Treat the description as a concern only on a line where no part number could be read clearly, because there it is what identifies the part.

Below is the company's current parts list. Use it in one way only. When the part number on a line cannot be read (it is missing from the photo, unreadable, or you could only make out an uncertain reading), work out which single part in the list the line most likely is, mainly from the description and from whatever characters you can read, and give that part's number in "likelyPartNumber", copied exactly from the list. When you did read a part number clearly, leave likelyPartNumber null even if that number is not in the list: a clearly printed number that matches nothing is a records problem the clerk must be told about, not something to guess around. This is a best guess that the clerk will be told to double-check, so offer it whenever one part clearly stands out, and say in readNote what it rests on (for example "Brevitest P/N reads PT-SPU-0?6 with the fourth digit under glare; description 'Stepper Motor' matches PT-SPU-016"). Also leave it null when two or more parts fit about equally, because a coin-flip guess is worse than none: name the candidates in readNote instead.

Whenever a line has a field in its uncertain list, or a field you returned as null because you could not read it (not because the document simply has no such column), explain it in that line's readNote. This note is logged and is how the clerk and the people maintaining this system learn why a read failed, so say what you actually see: for example "Quantity: the digit is under a fold and could be 5 or 6", "Supplier P/N: last three characters cut off by the edge of the photo", "Whole line blurred by glare from the lamp; only the description is legible". Name the cause (glare, blur, fold, crease, stain, handwriting over print, low resolution, cropped edge, stamp or sticker covering text, faint print). If a line is printed on the paper but you can read almost none of it, still return it with nulls and a readNote, so the clerk knows a line is there.

Return one entry per line item, in the order printed. Leave out totals, tax, freight and other charges that are not goods. If several pages are supplied they belong to the same document. Keep the document-level note for things about the whole document, such as a handwritten remark about a shipment; do not repeat per-line problems there.`;

function partsListText(parts: PartHint[]): string {
	if (parts.length === 0) return 'PARTS LIST\n(none available; leave likelyPartNumber null)';
	const rows = parts.map((p) => {
		const others = [p.supplierPartNumber, p.vendorPartNumber].filter(Boolean).join(', ');
		return `${p.partNumber} | ${p.name}${others ? ` | supplier numbers: ${others}` : ''}`;
	});
	return `PARTS LIST (part number | name | supplier numbers on file)\n${rows.join('\n')}`;
}

let client: Anthropic | null = null;
function getClient(): Anthropic {
	if (client) return client;
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new RogError('PO reading is not set up on this server (no ANTHROPIC_API_KEY). Enter the PO by hand.');
	client = new Anthropic({ apiKey });
	return client;
}

const isPdf = (file: PoFile) => file.mediaType === 'application/pdf' || file.fileName.toLowerCase().endsWith('.pdf');

/** Upright (per the camera's own orientation tag), sized for reading, JPEG. Optionally turned further. */
async function prepareImage(file: PoFile, turn = 0): Promise<PoFile> {
	try {
		let data = await sharp(file.data).rotate()
			.resize({ width: READ_EDGE_PX, height: READ_EDGE_PX, fit: 'inside', withoutEnlargement: true })
			.jpeg({ quality: 88 }).toBuffer();
		if (turn) data = await sharp(data).rotate(turn).jpeg({ quality: 88 }).toBuffer();
		return { data, mediaType: 'image/jpeg', fileName: file.fileName.replace(/\.[^.]+$/, '') + '.jpg' };
	} catch {
		throw new RogError(`Could not open ${file.fileName} as an image. Use a JPEG or PNG photo, or a PDF.`);
	}
}

async function readOnce(anthropic: Anthropic, files: PoFile[], parts: PartHint[]): Promise<ExtractedPo> {
	const content: Anthropic.ContentBlockParam[] = files.map((file) => isPdf(file)
		? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data.toString('base64') } }
		: { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: file.data.toString('base64') } });
	content.push({ type: 'text', text: 'Transcribe this order paperwork.' });

	let response: Anthropic.Message;
	try {
		response = await anthropic.messages.create({
			model: PO_READ_MODEL,
			max_tokens: 16000,
			// The parts list is the same from one read to the next, so it is cached.
			system: [
				{ type: 'text', text: SYSTEM },
				{ type: 'text', text: partsListText(parts), cache_control: { type: 'ephemeral' } }
			],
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

export async function extractPurchaseOrder(files: PoFile[], parts: PartHint[] = []): Promise<PoReadResult> {
	if (files.length === 0) throw new RogError('Choose a photo or PDF of the PO');
	const anthropic = getClient();

	let prepared = await Promise.all(files.map((f) => (isPdf(f) ? f : prepareImage(f))));
	let extracted = await readOnce(anthropic, prepared, parts);

	// Sideways or upside down: straighten the photos and read again, once. A PDF
	// cannot be turned here, so a document of only PDFs keeps its first reading.
	const turn = [90, 180, 270].includes(Number(extracted.rotation)) ? Number(extracted.rotation) : 0;
	if (turn && files.some((f) => !isPdf(f))) {
		prepared = await Promise.all(files.map((f) => (isPdf(f) ? f : prepareImage(f, turn))));
		extracted = await readOnce(anthropic, prepared, parts);
		return { extracted, rotated: turn, files: prepared };
	}
	return { extracted, rotated: 0, files: prepared };
}
