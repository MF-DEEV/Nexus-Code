/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What each embedding model needs said to it, which is not the same for any two of them.
//
// This is the quietest way to get retrieval wrong. These models are asymmetric: they were trained
// with one instruction in front of a stored passage and a different one in front of a question, and
// the whole point of that training is that the two land near each other in the space. Send both
// halves unprefixed and nothing errors, nothing logs, and the results are simply worse than they
// should be by a margin nobody can see without a benchmark. Ollama applies none of these - `/api/embed`
// embeds exactly the string it is given.
//
// Which model is in use is read from the name here rather than asked of the server, because unlike
// "can this model fill in a hole" - which Ollama answers, and which nexus-ai therefore asks - there
// is no endpoint that reports a model's prompt template for embedding. A name match is the only
// thing available, so an unknown model gets no prefix at all: nothing is a safe default, and a
// wrong prefix is worse than none.
//
// `dims` is deliberately absent. The width of a vector is read from the first response, because
// that is the number the server will actually keep sending, and a table that disagrees with it
// produces an index whose rows are silently misaligned.

export interface EmbedProfile {
	/** What to put in front of a question. */
	readonly queryPrefix?: string;
	/** What to put in front of a stored passage. */
	readonly documentPrefix?: string;
	/**
	 * Where the model was trained so its leading dimensions stand alone, the number worth keeping.
	 * Absent means the vector must be stored whole - truncating one that was not trained for it
	 * throws away meaning rather than redundancy.
	 */
	readonly matryoshka?: number;
	/** How much text it will read before the server truncates. */
	readonly contextTokens: number;
}

/**
 * Keyed by the name before the tag. Ordered longest-first at lookup so `nomic-embed-code` is not
 * answered by `nomic-embed-text`'s entry, and `snowflake-arctic-embed2` not by `snowflake-arctic-embed`.
 */
const PROFILES: ReadonlyMap<string, EmbedProfile> = new Map<string, EmbedProfile>([
	// Google's card gives a purpose-built code-retrieval instruction, which is the reason this is
	// the quality recommendation: MTEB(Code) 68.76 from a 300M model.
	['embeddinggemma', {
		queryPrefix: 'task: code retrieval | query: ',
		documentPrefix: 'title: none | text: ',
		matryoshka: 256,
		contextTokens: 2048,
	}],
	// Ollama's Modelfile pins this one to 2048 tokens although the model trains to 8192, so a long
	// passage is truncated by the server rather than refused. Chunks here are far below either.
	['nomic-embed-text', {
		queryPrefix: 'search_query: ',
		documentPrefix: 'search_document: ',
		matryoshka: 256,
		contextTokens: 2048,
	}],
	['nomic-embed-code', {
		queryPrefix: 'Represent this query for searching relevant code: ',
		contextTokens: 2048,
	}],
	['mxbai-embed-large', {
		queryPrefix: 'Represent this sentence for searching relevant passages: ',
		contextTokens: 512,
	}],
	['qwen3-embedding', {
		queryPrefix: 'Instruct: Given a question about a codebase, retrieve the code that answers it\nQuery:',
		matryoshka: 256,
		contextTokens: 32768,
	}],
	// Symmetric by design: the card asks for no instruction on either side.
	['bge-m3', { contextTokens: 8192 }],
	['bge-large', { contextTokens: 512 }],
	['all-minilm', { contextTokens: 512 }],
	['granite-embedding', { contextTokens: 512 }],
	// The v1 family wants a query instruction and v2's card does not say. Unverified either way
	// here, so it gets none - see the note at the top about a wrong prefix being worse than none.
	['snowflake-arctic-embed2', { matryoshka: 256, contextTokens: 8192 }],
]);

const UNKNOWN: EmbedProfile = { contextTokens: 512 };

/**
 * What the picker offers to install when nothing on the machine can embed.
 *
 * Measured here rather than taken from anybody's recommendation, and the measurement changed the
 * answer. Over thirty questions about this repository's own code (`src/eval`), against a corpus of
 * 199 files and 2132 passages:
 *
 *   nomic-embed-text   recall@5 53%  recall@10 67%  MRR 0.344   274 MB
 *   embeddinggemma     recall@5 73%  recall@10 87%  MRR 0.467   622 MB
 *
 * Continue and Roo Code both recommend `nomic-embed-text` for Ollama, and on this corpus it does not
 * beat searching the words alone (MRR 0.384). `embeddinggemma` does, comfortably, and it is also the
 * only one of these with an instruction written for retrieving code rather than prose. Twice the
 * download for two thirds again the answers found is not a close call.
 */
export const SUGGESTED_EMBED_MODEL = 'embeddinggemma';

/** The profile for a model name, tag and registry host and all. */
export function profileFor(model: string): EmbedProfile {
	const bare = model.split(':')[0].split('/').pop()?.toLowerCase() ?? '';
	let best: EmbedProfile | undefined;
	let bestLength = 0;
	for (const [name, profile] of PROFILES) {
		if ((bare === name || bare.startsWith(name)) && name.length > bestLength) {
			best = profile;
			bestLength = name.length;
		}
	}
	return best ?? UNKNOWN;
}

/** Adds a prefix unless it is already there - a retry must not prefix a prefixed string twice. */
function prefixed(prefix: string | undefined, text: string): string {
	if (!prefix || text.startsWith(prefix)) {
		return text;
	}
	return prefix + text;
}

/** A question, as this model wants to be asked. */
export function queryText(model: string, question: string): string {
	return prefixed(profileFor(model).queryPrefix, question);
}

/** A passage, as this model wants to be told. The path goes in: it is part of what a chunk means. */
export function documentText(model: string, path: string, content: string): string {
	return prefixed(profileFor(model).documentPrefix, `${path}\n${content}`);
}

/** How wide to store a vector this model produced, given how wide it came back. */
export function storedDims(model: string, reported: number): number {
	const matryoshka = profileFor(model).matryoshka;
	return matryoshka && reported > matryoshka ? matryoshka : reported;
}
