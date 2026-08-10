/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning a sentence into filter terms without a model. This is the fallback when no model is
// reachable, and it is also the only path that handles negation: measured against a 1.5B model,
// "hide the git extension" produced an empty filter every time.

const STOPWORDS = new Set([
	'a', 'all', 'and', 'any', 'but', 'code', 'file', 'files', 'filter', 'folder', 'for', 'from',
	'in', 'just', 'me', 'my', 'of', 'on', 'only', 'or', 'out', 'please', 'show', 'stuff', 'the',
	'their', 'them', 'these', 'this', 'those', 'to', 'with',
	// Polish equivalents — the panel is used in Polish as often as in English.
	'i', 'w', 'we', 'na', 'do', 'od', 'tylko', 'wszystkie', 'pokaz', 'plik', 'pliki',
	'mi', 'ten', 'te', 'ta', 'to', 'oraz', 'lub', 'zostaw',
	// allow-any-unicode-next-line
	'pokaż',
]);

const NEGATIONS = new Set([
	'hide', 'without', 'except', 'excluding', 'exclude', 'not', 'no',
	'ukryj', 'bez', 'oprocz', 'poza', 'nie',
	// allow-any-unicode-next-line
	'oprócz',
]);

export interface LiteralFilterTerms {
	readonly include: string[];
	readonly exclude: string[];
}

/**
 * Splits a sentence into include and exclude terms. A negation word applies to the rest of the
 * clause, so "show the graph but hide tests" keeps `graph` and drops `tests`.
 */
export function extractFilterTerms(sentence: string): LiteralFilterTerms {
	const include: string[] = [];
	const exclude: string[] = [];
	let negating = false;

	for (const rawWord of sentence.toLowerCase().split(/[^\p{L}\p{N}._/-]+/u)) {
		const word = rawWord.replace(/^[-_.]+|[-_.]+$/g, '');
		if (!word) {
			continue;
		}
		if (NEGATIONS.has(word)) {
			negating = true;
			continue;
		}
		if (word === 'and' || word === 'or' || word === ',') {
			continue;
		}
		if (STOPWORDS.has(word) || word.length < 3) {
			continue;
		}
		(negating ? exclude : include).push(word);
	}

	return { include, exclude };
}
