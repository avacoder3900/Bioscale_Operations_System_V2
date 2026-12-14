import Anthropic from '@anthropic-ai/sdk';

// Reads the serial number and every other printed number off a photo of a part
// (Build SPUs → a step's "Serial Numbers For The DHR"). The read is a suggestion:
// the operator checks it against the part and records it themselves, so nothing
// here writes a serial number.
//
// No $env import: the same code runs from routes, tsx scripts and unit tests.

export const PART_PHOTO_MODEL = process.env.PART_PHOTO_MODEL ?? 'claude-opus-5-5';
export const PART_PHOTO_MAX_BYTES = 4 * 1024 * 1024; // under Vercel's 4.5 MB request body limit
export const PART_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type PartPhotoType = (typeof PART_PHOTO_TYPES)[number];

const SERIAL_MAX = 64;
const NUMBERS_MAX = 40;

export type PartPhotoNumber = { label: string; value: string };

export type PartPhotoRead = {
	readable: boolean;
	serialNumber: string | null;
	serialConfidence: 'high' | 'medium' | 'low' | null;
	numbers: PartPhotoNumber[];
	notes: string;
};

export class PartPhotoReadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PartPhotoReadError';
	}
}

const READ_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['readable', 'serialNumber', 'serialConfidence', 'numbers', 'notes'],
	properties: {
		readable: { type: 'boolean', description: 'False when no printed text on the part can be read from this photo.' },
		serialNumber: { type: ['string', 'null'], description: 'The serial number exactly as printed, or null when none is visible.' },
		serialConfidence: { type: ['string', 'null'], enum: ['high', 'medium', 'low', null] },
		numbers: {
			type: 'array',
			description: 'Every other number or code printed on the part, in reading order.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['label', 'value'],
				properties: {
					label: { type: 'string', description: 'The label printed next to it (e.g. "P/N", "Model", "Lot", "Date Code"), or "Unlabeled".' },
					value: { type: 'string', description: 'The value exactly as printed.' }
				}
			}
		},
		notes: { type: 'string', description: 'One short sentence on anything the operator should double-check, or "".' }
	}
} as const;

const SYSTEM = `You read identification markings off photos of electromechanical parts (stepper motors, circuit boards, sensors, heaters, power supplies) for a medical device's Device History Record. A person will check your reading against the physical part before it is recorded.

Transcribe only what is printed, engraved or on a label in the photo. Never guess, complete or correct a value: a wrong serial number in the record is worse than a missing one.

serialNumber: the part's serial number, exactly as printed, without its prefix label ("S/N", "SN", "Serial No."). Use it only when the marking is labelled as a serial number or is unmistakably the unit's unique identifier. If nothing qualifies, return null and put the candidates in numbers.

serialConfidence: "high" when every character is sharp and unambiguous; "medium" when the value is legible but contains look-alike characters (0/O, 1/I/l, 5/S, 8/B, 2/Z) or slight blur; "low" when any character is partly hidden, glared or out of focus. null when serialNumber is null.

numbers: every other number or code on the part, one entry each: part number, model, revision, lot or batch, date code, ratings such as voltage, current or step angle, and the text of any barcode caption. Use the label printed next to the value; "Unlabeled" when there is none. Do not repeat the serial number here. Skip brand names and prose with no number or code in it.

notes: one short sentence naming exactly which characters or values to double-check and why, or an empty string.

If the photo shows no readable markings, set readable to false, serialNumber and serialConfidence to null, numbers to an empty list, and say why in notes.`;

function clip(v: unknown, max: number): string {
	return (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Coerce the model's JSON into a PartPhotoRead; anything malformed is dropped rather than trusted. */
export function normalizePartPhotoRead(raw: unknown): PartPhotoRead {
	const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const serial = clip(o.serialNumber, SERIAL_MAX + 1);
	// a serial too long to record is not offered as one: it goes to the list instead
	const serialNumber = serial && serial.length <= SERIAL_MAX ? serial : null;
	const conf = o.serialConfidence;
	const seen = new Set<string>();
	const numbers: PartPhotoNumber[] = [];
	if (serial && !serialNumber) numbers.push({ label: 'Serial Number', value: serial.slice(0, 120) });
	for (const n of Array.isArray(o.numbers) ? o.numbers : []) {
		const value = clip((n as any)?.value, 120);
		if (!value || value === serialNumber) continue;
		const label = clip((n as any)?.label, 60) || 'Unlabeled';
		const key = `${label}|${value}`;
		if (seen.has(key)) continue;
		seen.add(key);
		numbers.push({ label, value });
		if (numbers.length >= NUMBERS_MAX) break;
	}
	return {
		readable: Boolean(o.readable) || Boolean(serialNumber) || numbers.length > 0,
		serialNumber,
		serialConfidence: serialNumber ? (conf === 'high' || conf === 'medium' || conf === 'low' ? conf : 'low') : null,
		numbers,
		notes: clip(o.notes, 300)
	};
}

export async function readPartPhoto(
	image: Buffer,
	mediaType: PartPhotoType,
	context: { field: string; partName?: string | null; partNumber?: string | null }
): Promise<PartPhotoRead & { model: string }> {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new PartPhotoReadError('Photo reading is not set up on this server (ANTHROPIC_API_KEY).');

	const about = [
		`The operator is recording the "${context.field}" serial number.`,
		context.partName ? `The part is: ${context.partName}${context.partNumber ? ` (${context.partNumber})` : ''}.` : ''
	].filter(Boolean).join(' ');

	const client = new Anthropic({ apiKey, timeout: 40_000, maxRetries: 0 });
	let response: Anthropic.Message;
	try {
		response = await client.messages.create({
			model: PART_PHOTO_MODEL,
			max_tokens: 8000,
			system: SYSTEM,
			output_config: { effort: 'medium', format: { type: 'json_schema', schema: READ_SCHEMA as unknown as Record<string, unknown> } },
			messages: [{
				role: 'user',
				content: [
					{ type: 'image', source: { type: 'base64', media_type: mediaType, data: image.toString('base64') } },
					{ type: 'text', text: `${about} Read the markings on the part in this photo.` }
				]
			}]
		});
	} catch (e) {
		if (e instanceof Anthropic.AuthenticationError) throw new PartPhotoReadError('Photo reading is not set up on this server (ANTHROPIC_API_KEY is invalid).');
		if (e instanceof Anthropic.RateLimitError) throw new PartPhotoReadError('Photo reading is busy. Try again in a minute.');
		if (e instanceof Anthropic.BadRequestError) throw new PartPhotoReadError(`The photo could not be read: ${e.message}`);
		if (e instanceof Anthropic.APIConnectionError) throw new PartPhotoReadError('Photo reading did not answer in time. Try again.');
		if (e instanceof Anthropic.APIError) throw new PartPhotoReadError(`Photo reading failed (${e.status ?? 'error'}). Try again.`);
		throw e;
	}

	if (response.stop_reason === 'refusal') throw new PartPhotoReadError('The photo could not be read. Retake it showing only the part.');
	if (response.stop_reason === 'max_tokens') throw new PartPhotoReadError('The photo has too much text to read at once. Retake it closer to the label.');
	const text = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new PartPhotoReadError('The photo could not be read. Try again.');
	}
	return { ...normalizePartPhotoRead(parsed), model: response.model };
}
