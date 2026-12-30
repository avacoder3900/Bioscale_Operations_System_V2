/**
 * Nightly synthesis (hub PRD 18 R11): the one model call a night. Same call
 * shape as voice-memos/llm.ts and newsletter/llm.ts (Anthropic SDK, structured
 * output), and the same model unless SYNTHESIS_MODEL names another. Only
 * reached when ANTHROPIC_API_KEY is set; the service falls back to the plain
 * summary when this throws.
 *
 * The day's records are data: they are fenced in labelled blocks, and
 * everything the model returns goes through checkSynthesis.
 */
import Anthropic from '@anthropic-ai/sdk';
import { checkSynthesis, MalformedSynthesis, type Proposal } from './check.js';
import { renderInput, type DayInput, type DaySummary, type Known } from './gather.js';
import { nightlySystemPrompt, SYNTHESIS_SCHEMA_V2 } from './prompt.js';

export const synthesisModel = () => process.env.SYNTHESIS_MODEL || process.env.VOICE_SPIKE_MODEL || process.env.KANBAN_MEMO_MODEL || 'claude-opus-5-5';

export type Tokens = { input: number; output: number };
export type ModelAnswer = { text: string; model: string; tokens: Tokens };
export type ModelCall = (system: string, user: string) => Promise<ModelAnswer>;

let _client: Anthropic | null = null;

/** One request for an answer in `schema`. Throws on a missing key, a refusal or a cut-off answer. */
export const callModelFor = (schema: unknown, maxTokens = 16000): ModelCall => async (system, user) => {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
	_client ??= new Anthropic({ apiKey });
	const model = synthesisModel();
	const response = await _client.messages.create({
		model,
		max_tokens: maxTokens,
		system: [{ type: 'text', text: system }],
		output_config: { format: { type: 'json_schema', schema: schema as any } },
		messages: [{ role: 'user', content: user }]
	});
	if ((response.stop_reason as string) === 'refusal') throw new Error('The model declined to write the synthesis.');
	if (response.stop_reason === 'max_tokens') throw new Error('The synthesis was too long to return at once.');
	const text = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
	return { text, model, tokens: { input: response.usage?.input_tokens ?? 0, output: response.usage?.output_tokens ?? 0 } };
};

/** The nightly call (nightly-v2's schema). */
export const callModel: ModelCall = callModelFor(SYNTHESIS_SCHEMA_V2);

/**
 * Dollars for a run, when the prices are configured (SYNTHESIS_USD_PER_MTOK_IN /
 * _OUT, dollars per million tokens). No price is built in: null means "not
 * configured", and the token counts are stored either way.
 */
export function costUsd(tokens: Tokens, env: Record<string, string | undefined> = process.env): number | null {
	const inPrice = Number(env.SYNTHESIS_USD_PER_MTOK_IN);
	const outPrice = Number(env.SYNTHESIS_USD_PER_MTOK_OUT);
	if (!(inPrice > 0) || !(outPrice > 0)) return null;
	return Math.round(((tokens.input * inPrice + tokens.output * outPrice) / 1_000_000) * 10000) / 10000;
}

export type Written = { summary: DaySummary; proposals: Proposal[]; dropped: number; model: string; tokens: Tokens };

/**
 * Ask for the synthesis and check it. An answer that is not the JSON asked for
 * is asked for once more; a second one throws (the caller falls back). Tokens
 * of both tries are counted.
 */
export async function writeSynthesis(input: DayInput, known: Known, call: ModelCall = callModel): Promise<Written> {
	const system = nightlySystemPrompt();
	const user = renderInput(input);
	const tokens: Tokens = { input: 0, output: 0 };
	let last: unknown;
	for (let attempt = 0; attempt < 2; attempt++) {
		const answer = await call(system, user);
		tokens.input += answer.tokens.input;
		tokens.output += answer.tokens.output;
		try {
			return { ...checkSynthesis(JSON.parse(answer.text), known), model: answer.model, tokens };
		} catch (e) {
			if (!(e instanceof SyntaxError) && !(e instanceof MalformedSynthesis)) throw e;
			last = e;
		}
	}
	throw new Error(`The model's answer could not be read (${(last as Error)?.message ?? 'malformed'}).`);
}
