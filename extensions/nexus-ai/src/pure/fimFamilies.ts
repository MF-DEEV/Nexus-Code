/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a model that fills holes needs said to it, and what it means when it says something back.
//
// Nothing here builds a prompt. Ollama owns the prompt: handed two halves of a file it applies the
// model's own template, which is the only place that knows whether this family writes
// `<|fim_prefix|>` or `<PRE>` or DeepSeek's fullwidth-bar spelling of the same. What Ollama does
// *not* do is stop - and that is what this file is for.
//
// Stop strings matter more than they look. A completion runs on past the hole into whatever the
// model thinks comes next, and only these strings end it early. Measured here against
// `qwen2.5-coder:1.5b`, a completion asked to fill a three-line function body ran to the full 128
// tokens and carried on into the following function's doc comment.

/** How Ollama describes a model when asked. Only the parts anything here reads. */
export interface IOllamaShowResponse {
	readonly capabilities?: readonly string[];
	readonly template?: string;
	readonly details?: { readonly family?: string; readonly parameter_size?: string };
	readonly model_info?: Record<string, unknown>;
}

/**
 * The families whose stop strings differ, and the strings themselves.
 *
 * Byte-exactness is the whole point of the table. DeepSeek's markers are not ASCII: the bars are
 * U+FF5C FULLWIDTH VERTICAL LINE and the separators U+2581 LOWER ONE EIGHTH BLOCK. Written with an
 * ASCII `|` or a plain space they are simply different strings, they never match, and the
 * completion runs to its token limit every time with nobody able to see why. That is a real bug in
 * a shipped extension, not a hypothetical.
 */
const FAMILIES: readonly { readonly family: string; readonly pattern: RegExp; readonly stop: readonly string[] }[] = [
	{
		family: 'qwen',
		pattern: /(qwen|codeqwen)/,
		stop: ['<|endoftext|>', '<|fim_prefix|>', '<|fim_suffix|>', '<|fim_middle|>', '<|fim_pad|>',
			'<|repo_name|>', '<|file_sep|>', '<|im_start|>', '<|im_end|>'],
	},
	{
		// Before `llama`, or `codellama` reads as the wrong family and loses its own markers.
		family: 'codellama',
		pattern: /code-?llama/,
		stop: ['<EOT>', '<PRE>', '<SUF>', '<MID>', '\u2581<EOT>', '\u2581<PRE>', '\u2581<SUF>', '\u2581<MID>'],
	},
	{
		family: 'deepseek',
		pattern: /deepseek/,
		stop: ['<\uff5cfim\u2581begin\uff5c>', '<\uff5cfim\u2581hole\uff5c>', '<\uff5cfim\u2581end\uff5c>',
			'<\uff5cend\u2581of\u2581sentence\uff5c>', '<|EOT|>'],
	},
	{
		family: 'starcoder',
		pattern: /(starcoder|bigcode)/,
		stop: ['<fim_prefix>', '<fim_suffix>', '<fim_middle>', '<fim_pad>', '<file_sep>', '<repo_name>', '<|endoftext|>'],
	},
	{
		family: 'codegemma',
		pattern: /gemma/,
		stop: ['<|fim_prefix|>', '<|fim_suffix|>', '<|fim_middle|>', '<|file_separator|>', '<end_of_turn>', '<eos>'],
	},
	{
		family: 'codestral',
		pattern: /(codestral|mistral|mixtral)/,
		stop: ['[PREFIX]', '[SUFFIX]', '[MIDDLE]', '[INST]', '[/INST]'],
	},
	{
		family: 'stablecode',
		pattern: /stable-?code/,
		stop: ['<fim_prefix>', '<fim_suffix>', '<fim_middle>', '<fim_pad>', '<|endoftext|>'],
	},
	{
		family: 'granite',
		pattern: /granite/,
		stop: ['<fim_prefix>', '<fim_suffix>', '<fim_middle>', '<fim_pad>', '<|endoftext|>'],
	},
];

/**
 * Strings no family owns but every model produces sooner or later.
 *
 * `Path:` is here because a snippet handed over as a comment gets imitated: shown three files that
 * way, the model writes a fourth `// Path: ...` header and then invents the file under it.
 *
 * `<|cursor|>` is here because it is **not a token**. It is not in any of these models' vocabularies
 * - Qwen's own maintainers say so - and a model that writes it is writing eleven ordinary
 * characters, which is why no list of special tokens catches it. Seen here on
 * `qwen2.5-coder:1.5b-base` completing a function signature: the suggestion was
 * `}(items: Item[]): number {<|cursor|>`, offered in grey text, ready to be accepted into the file.
 */
const COMMON_STOP: readonly string[] = ['\n```', '\n// Path:', '\n# Path:', '\ndiff --git',
	'\n#- coding: utf-8', '<|cursor|>', '<cursor>'];

/** An unfamiliar model still gets the markers every FIM family in circulation uses. */
const UNKNOWN_STOP: readonly string[] = ['<|endoftext|>', '<|fim_prefix|>', '<|fim_suffix|>', '<|fim_middle|>',
	'<fim_prefix>', '<fim_suffix>', '<fim_middle>', '<file_sep>', '<EOT>'];

/** The family a model name belongs to, or undefined where nothing here recognises it. */
export function fimFamilyOf(model: string): string | undefined {
	const name = model.toLowerCase();
	return FAMILIES.find(one => one.pattern.test(name))?.family;
}

/** Everything that should end a completion from this model. */
export function stopTokensFor(model: string): string[] {
	const name = model.toLowerCase();
	const known = FAMILIES.find(one => one.pattern.test(name));
	return [...(known?.stop ?? UNKNOWN_STOP), ...COMMON_STOP];
}

/**
 * Whether a model can fill a hole, read from what the server said about it.
 *
 * Two sources because both have been true at different versions. `capabilities` is the modern
 * answer and lists `insert` when the loaded template takes a suffix; older servers answer with no
 * capabilities at all, and there the template itself is the evidence - Ollama derives the
 * capability from exactly that string, so reading it is reading the same fact one step earlier.
 */
export function canInfillFromShow(show: IOllamaShowResponse | undefined): boolean {
	if (!show) {
		return false;
	}
	if (show.capabilities?.includes('insert')) {
		return true;
	}
	return show.capabilities === undefined && (show.template ?? '').includes('.Suffix');
}

/**
 * Whether a model produces vectors, read from what the server said about it.
 *
 * The same shape as `canInfillFromShow` and for the same reason: which models embed is not
 * something a name says. `nomic-embed-text` does and `nomic-embed-code` is not in the library at
 * all; `bge-m3` does and `bge-reranker` does not, and they are one letter apart in a list.
 *
 * Older servers report no capabilities, and there the evidence is the pooling type in the model's
 * own metadata - an embedding model pools its token vectors into one, and a generative model has
 * no reason to say how it would.
 */
export function canEmbedFromShow(show: IOllamaShowResponse | undefined): boolean {
	if (!show) {
		return false;
	}
	if (show.capabilities?.includes('embedding')) {
		return true;
	}
	if (show.capabilities !== undefined) {
		return false;
	}
	return Object.keys(show.model_info ?? {}).some(key => key.endsWith('.pooling_type'));
}

/**
 * Whether the model can be handed tools, from what the server says about it.
 *
 * Only `capabilities` answers this. There is no template fallback of the kind `canInfillFromShow`
 * keeps: a chat template mentioning `.Tools` is present on models whose weights were never trained
 * to use them, and offering tools to one of those produces a turn of invented JSON rather than a
 * call - so a server too old to report capabilities is treated as unable, and the prompted floor
 * covers it instead.
 */
export function toolsFromShow(show: IOllamaShowResponse | undefined): boolean {
	return show?.capabilities?.includes('tools') === true;
}

/**
 * Whether the model can look at a picture, from what the server says about it.
 *
 * Asked rather than read off a name, for the same reason `canInfillFromShow` is - and here the
 * names are worse, not better. `gemma3` sees and `gemma2` does not, one character apart and with
 * neither of them saying so; `llava` sees; `qwen2.5vl` sees and `qwen2.5-coder` does not. Ollama
 * knows because it knows whether it loaded a vision projector alongside the weights.
 *
 * Only `capabilities` answers this, exactly as with tools, and there is no older-server fallback:
 * a server too old to report capabilities is treated as unable. That costs a reader on an old
 * Ollama a refusal they can act on, and buys the reader on a current one a sentence naming a model
 * that would work - where the server's own answer (measured on 0.32.15) is HTTP 400 "Multimodal
 * data provided, but model does not support multimodal requests", which names nothing to do next.
 */
export function visionFromShow(show: IOllamaShowResponse | undefined): boolean {
	return show?.capabilities?.includes('vision') === true;
}

/**
 * How many tokens the model holds, from the architecture-prefixed key the server reports
 * (`qwen2.context_length`, `llama.context_length`, ...). The prefix is the architecture's, so it
 * is matched by suffix rather than listed.
 */
export function contextLimitFromShow(show: IOllamaShowResponse | undefined): number | undefined {
	const info = show?.model_info;
	if (!info) {
		return undefined;
	}
	for (const [key, value] of Object.entries(info)) {
		if (key.endsWith('.context_length') && typeof value === 'number' && value > 0) {
			return value;
		}
	}
	return undefined;
}

/**
 * Whether a tag is a base model rather than an instruction-tuned one.
 *
 * It decides which of two installed models answers, and the difference is not cosmetic. An
 * instruct tag accepts a suffix - its template has the branch - but its end-of-sequence token is
 * the chat one, so a filled hole never terminates on its own and only the stop list above ends it.
 * Qwen's own maintainers answer the question "can I use the chat model for FIM" with "for 2.5, not
 * yet". So where both are installed, the base tag wins.
 */
export function isBaseTag(model: string): boolean {
	return /(^|[-:])base($|[-:])/.test(model.toLowerCase());
}
