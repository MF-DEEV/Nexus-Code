/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reading what a local model is from what it is called.
//
// Ollama names a model `family-variant:tag`, and everything a person needs in order to choose one
// is in there: `qwen2.5-coder:7b` is Qwen, tuned for code, seven billion parameters; `nomic-embed-
// text` cannot hold a conversation at all. A picker that shows the raw string makes the reader do
// this parsing in their head every time they open it.
//
// Nothing here is load-bearing: it decides which glyph is drawn and how a row is worded. A name
// this file has never seen comes back as a general-purpose model with the name it was given, which
// is exactly what the old picker showed.

import { ModelInfo } from '../providers/modelProvider';
import { agentInTerminal, taskRefused } from './cloud';
import { isNextEditModel } from './nextEditPrompt';

/** What a model is for. It decides the glyph, and whether it is offered for chat at all. */
export type ModelPurpose = 'code' | 'reasoning' | 'vision' | 'embedding' | 'general';

export interface ModelFace {
	/** Exactly what the backend calls it. Everything else here is for reading. */
	readonly name: string;
	/** The part before the tag: `qwen2.5-coder`. */
	readonly title: string;
	/** The part after it: `7b`, `latest`, `q4_K_M`. Empty where there is none. */
	readonly tag: string;
	/** The maker, lowercased and normalised: qwen, llama, deepseek, gemma, mistral, phi... */
	readonly family: string;
	readonly purpose: ModelPurpose;
	/** `7B`, `1.5B`, or absent where the name does not say and the backend did not either. */
	readonly parameters?: string;
	/** `Q4_K_M`, `FP16`. From the backend where it says, otherwise from the name. */
	readonly quantisation?: string;
	/** `4.7 GB`. Absent where the backend did not say. */
	readonly size?: string;
	/** `32k`. How much it can hold at once, which is why it forgets the file halfway down. */
	readonly context?: string;
	/** False for anything that cannot answer a question, which is offered but never selected. */
	readonly chats: boolean;
	/** True where the question leaves this machine to be answered. */
	readonly remote: boolean;
	/** Who answers it, where that is not this machine: `Anthropic`, `Claude Code CLI`. */
	readonly via?: string;
	/** Whether that service is a signed-in CLI or an API key, where it said. */
	readonly kind?: 'cli' | 'key';
	/** Agent mode hands this model's questions to its own agent in a terminal (`agentInTerminal`). */
	readonly away?: true;
	/** Set where no background task can run on it (`taskRefused`). */
	readonly noTask?: true;
	/** `5.5`: the release an alias such as `opus` stands for today, where the service said. */
	readonly version?: string;
}

const PURPOSE_MARKERS: readonly { readonly purpose: ModelPurpose; readonly pattern: RegExp }[] = [
	// Embeddings first: `nomic-embed-text` is not a coder because it is not anything you can talk to.
	{ purpose: 'embedding', pattern: /(^|[-/])(embed|embedding|bge|gte|e5|minilm|arctic-embed)/ },
	{ purpose: 'vision', pattern: /(llava|vision|-vl\b|-vl[-:]|moondream|bakllava)/ },
	{ purpose: 'reasoning', pattern: /(^|[-/])(r1|qwq|marco-o1|deepseek-r1|reason|thinking)/ },
	{ purpose: 'code', pattern: /(coder|code[-]?llama|codegemma|codestral|starcoder|codeqwen|deepseek-coder|sqlcoder|granite-code)/ },
];

/**
 * The makers worth naming, each with a mark of its own on the canvas. Both the model's name and
 * whatever the backend calls its family go through this: Ollama answers `qwen2` for a Qwen model,
 * `nomic-bert` for Nomic and `gemma3` for Gemma, so taking that string as-is would give three
 * families nobody has drawn a mark for and one generic shape for everything.
 */
const FAMILIES: readonly { readonly family: string; readonly pattern: RegExp }[] = [
	{ family: 'qwen', pattern: /^(qwen|codeqwen|qwq)/ },
	{ family: 'llama', pattern: /^(llama|codellama|tinyllama|bakllava|llava)/ },
	{ family: 'deepseek', pattern: /^deepseek/ },
	{ family: 'gemma', pattern: /^(gemma|codegemma)/ },
	{ family: 'mistral', pattern: /^(mistral|mixtral|codestral|mathstral)/ },
	{ family: 'phi', pattern: /^phi/ },
	{ family: 'granite', pattern: /^granite/ },
	{ family: 'starcoder', pattern: /^(starcoder|bigcode)/ },
	{ family: 'nomic', pattern: /^nomic/ },
	{ family: 'smollm', pattern: /^smol/ },
	// The makers reached over the network. A model from one of these is named `service/model`, and
	// `faceOf` takes the last segment, so a Claude model borrowed through OpenRouter still reads as
	// Anthropic's - which is whose it is. The last two make nothing themselves and are here only so
	// the card offering the connection has a mark.
	{ family: 'anthropic', pattern: /^(claude|anthropic)/ },
	{ family: 'openai', pattern: /^(gpt|chatgpt|openai|codex|o[1-9](\.\d+)?(-|$))/ },
	{ family: 'google', pattern: /^(gemini|google|palm)/ },
	{ family: 'xai', pattern: /^(grok|xai)/ },
	{ family: 'groq', pattern: /^groq/ },
	{ family: 'openrouter', pattern: /^openrouter/ },
];

/**
 * The makers this file can name. `media/logos.js` is keyed by these, so a maker added here without
 * a mark added there quietly loses its logo and falls back to the shape that means "a model".
 */
export const MAKERS: readonly string[] = FAMILIES.map(known => known.family);

const QUANTISATION = /\b(q\d[_a-z0-9]*|iq\d[_a-z0-9]*|fp16|f16|bf16|fp32)\b/i;
const PARAMETERS = /\b(\d+(?:\.\d+)?)\s*([bm])\b/i;

/**
 * A name with anything in square brackets taken out, before it is read for a parameter count.
 *
 * Claude Code names the larger-window run of a model `opus[1m]`, and that `1m` is a context
 * window rather than a million parameters - which is exactly what the pattern above reads it
 * as, drawing a `1M` size chip on a model whose size nobody has published. Nothing in an Ollama
 * name uses brackets, so no real parameter count is lost by this.
 */
function unbracketed(text: string): string {
	return text.replace(/\[[^\]]*\]/g, ' ');
}

/** Bytes as a person reads them. Ollama reports a model's weight on disk, which is what matters. */
export function sizeLabel(bytes: number | undefined): string | undefined {
	if (!bytes || bytes <= 0) {
		return undefined;
	}
	if (bytes >= 1e9) {
		return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
	}
	return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/**
 * A context window as a person says it: 32k, not 32768.
 *
 * Which thousand is meant depends on who is counting. A local model's window is a power of two and
 * reads in binary thousands - 32768 is 32k to everyone. A hosted one's is a decimal round number,
 * and 200000 divided by 1024 is 195k, which is a window nobody has ever advertised or asked for.
 * So the divisor that comes out whole wins, and only where neither does is one assumed.
 */
export function contextLabel(tokens: number | undefined): string | undefined {
	if (!tokens || tokens <= 0) {
		return undefined;
	}
	if (tokens < 1000) {
		return String(tokens);
	}
	if (tokens % (1024 * 1024) === 0) {
		return `${tokens / (1024 * 1024)}M`;
	}
	if (tokens % 1e6 === 0) {
		return `${tokens / 1e6}M`;
	}
	const thousand = tokens % 1024 === 0 || tokens % 1000 !== 0 ? 1024 : 1000;
	return `${Math.round(tokens / thousand)}k`;
}

function purposeOf(name: string): ModelPurpose {
	for (const marker of PURPOSE_MARKERS) {
		if (marker.pattern.test(name)) {
			return marker.purpose;
		}
	}
	return 'general';
}

function familyOf(...candidates: readonly (string | undefined)[]): string {
	for (const candidate of candidates) {
		const lowered = candidate?.trim().toLowerCase();
		if (!lowered) {
			continue;
		}
		for (const known of FAMILIES) {
			if (known.pattern.test(lowered)) {
				return known.family;
			}
		}
	}
	// Whatever the name leads with, up to the first digit or separator: `hermes3` is Hermes.
	const title = candidates.find(one => one)?.toLowerCase() ?? '';
	return /^[a-z]+/.exec(title)?.[0] ?? title;
}

/**
 * Everything a picker needs to show one model. A registry path (`hf.co/user/repo:tag`) is named by
 * its last segment, because the path is where it came from and the name is what it is.
 */
export function faceOf(model: ModelInfo): ModelFace {
	const full = model.name;
	const colon = full.lastIndexOf(':');
	const beforeTag = colon > 0 ? full.slice(0, colon) : full;
	const tag = colon > 0 ? full.slice(colon + 1) : '';
	const title = beforeTag.slice(beforeTag.lastIndexOf('/') + 1);
	const lowered = full.toLowerCase();

	const quantisation = model.quantisation?.trim() || QUANTISATION.exec(tag)?.[1];
	const declared = model.parameterSize?.trim();
	const parsed = PARAMETERS.exec(unbracketed(tag)) ?? PARAMETERS.exec(unbracketed(title));
	const parameters = declared && declared !== ''
		? declared.toUpperCase().replace(/\s+/g, '')
		: parsed ? `${Number(parsed[1])}${parsed[2].toUpperCase()}` : undefined;

	const purpose = purposeOf(lowered);
	return {
		name: full,
		title,
		tag,
		// The name first: `codellama` is a Llama whatever the backend files it under, and the name
		// is what the reader is looking at.
		family: familyOf(title, model.family),
		purpose,
		parameters,
		quantisation: quantisation ? quantisation.toUpperCase() : undefined,
		size: sizeLabel(model.sizeBytes),
		context: contextLabel(model.contextTokens),
		// A next-edit model answers nothing: it rewrites a window of code in a format of its own.
		// Offered as the chat model it would echo the question back as a file.
		chats: purpose !== 'embedding' && !isNextEditModel(full),
		remote: model.remote === true,
		via: model.via,
		kind: model.kind,
		...(agentInTerminal(full) ? { away: true } : {}),
		...(taskRefused(full) ? { noTask: true } : {}),
		...(model.version ? { version: model.version } : {}),
	};
}

/**
 * The list in the order a person would want to pick from it: what you can talk to first, and
 * within that the smaller and faster ones first, since a local machine feels every parameter.
 * Models that cannot chat stay in the list - seeing that they are installed is worth something -
 * but they sink to the bottom and are never chosen for you.
 *
 * What is on this machine comes before what is not. Connecting an account must not quietly move
 * somebody off the model they have been using: `defaultModel` takes the first that can answer, and
 * with the remote ones interleaved by name that would be whichever one sorts earliest.
 */
export function facesOf(models: readonly ModelInfo[]): ModelFace[] {
	return models.map(faceOf).sort((left, right) => {
		if (left.chats !== right.chats) {
			return left.chats ? -1 : 1;
		}
		if (left.remote !== right.remote) {
			return left.remote ? 1 : -1;
		}
		const byName = left.title.localeCompare(right.title);
		return byName !== 0 ? byName : parametersOf(left) - parametersOf(right);
	});
}

/** A model's parameter count in billions, for ordering. Unknown sorts last within its family. */
function parametersOf(face: ModelFace): number {
	const match = PARAMETERS.exec(face.parameters ?? '');
	if (!match) {
		return Number.MAX_SAFE_INTEGER;
	}
	return match[2].toLowerCase() === 'm' ? Number(match[1]) / 1000 : Number(match[1]);
}

/**
 * Which model to start on. The one the reader used last if it is still installed and can answer,
 * otherwise the first that can. Never an embedding model, even when it is the only one installed:
 * choosing it for someone means every question they ask comes back as an error, and no answer at
 * all is a better starting point than one that cannot work.
 */
export function defaultModel(faces: readonly ModelFace[], remembered: string | undefined): string | undefined {
	if (remembered && faces.some(face => face.name === remembered && face.chats)) {
		return remembered;
	}
	return faces.find(face => face.chats)?.name;
}
