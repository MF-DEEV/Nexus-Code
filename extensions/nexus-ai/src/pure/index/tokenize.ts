/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning code into the words a search can match.
//
// Prose tokenisers are wrong here for one reason: the thing somebody is looking for is usually
// written as one word. `getUserById` never appears in a question as `getUserById` - it appears as
// "get user by id" - and a tokeniser that keeps only the whole identifier answers neither. So every
// identifier contributes **both** its whole self and its parts, and the field weighting downstream
// is what stops the parts drowning out an exact hit.
//
// There is deliberately no stopword list. `if`, `for`, `in`, `is`, `class`, `return` are all
// identifiers or keywords that a code question genuinely means, and BM25's own IDF already discounts
// a term that occurs in every document - which is exactly what a stopword list is trying to do, only
// without knowing anything about this corpus.
//
// Single characters are dropped. A one-letter posting matches a large fraction of the index and
// carries no information, and `i`, `x`, `_` between them would be a tenth of the postings.

/** Everything that can start or continue a word. Punctuation between them is a separator. */
const WORDS = /[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+/g;

/**
 * The parts of one identifier, in order, lowercased.
 *
 * Splits on `_`, `-`, `$`, `.` and at case boundaries. The acronym rule is the one worth stating:
 * where a run of capitals is followed by a lower-case letter, the *last* capital of the run belongs
 * to the word that letter starts, so `HTTPServerError` is `http server error` and not
 * `https erver error`. A digit continues the word it sits in, so `qwen2` and `utf8` stay whole.
 *
 * It is a splitter, not a dictionary, and it makes the mistakes a splitter makes: `IPv6Addr` comes
 * apart as `i pv6 addr`, since nothing in the shape of the word says the `v6` belongs to the `IP`.
 * That costs nothing here because the whole identifier is always kept alongside its parts, so the
 * word somebody actually typed is still in the index.
 *
 * Returns an empty array where there is nothing to split: the caller already has the whole word.
 */
export function splitIdentifier(identifier: string): string[] {
	const parts: string[] = [];
	let current = '';
	let upperRun = 0;

	const flush = () => {
		if (current) {
			parts.push(current.toLowerCase());
			current = '';
		}
	};

	for (let at = 0; at < identifier.length; at++) {
		const character = identifier[at];
		if (character === '_' || character === '-' || character === '$' || character === '.') {
			flush();
			upperRun = 0;
			continue;
		}

		const upper = character >= 'A' && character <= 'Z';
		const lower = character >= 'a' && character <= 'z';
		const previous = at > 0 ? identifier[at - 1] : '';
		const previousLower = previous >= 'a' && previous <= 'z';
		const previousDigit = previous >= '0' && previous <= '9';

		if (upper && (previousLower || previousDigit)) {
			flush();
		} else if (lower && upperRun >= 2) {
			// The tail of a run of capitals belongs to the word this letter starts: the last capital
			// is that word's first letter, not the acronym's last.
			const carried = current.slice(-1);
			current = current.slice(0, -1);
			flush();
			current = carried;
		}

		current += character;
		upperRun = upper ? upperRun + 1 : 0;
	}
	flush();

	return parts.length > 1 ? parts : [];
}

/** One identifier's contribution: itself, lowercased, and its parts where it has more than one. */
function expand(word: string, into: string[]): void {
	const whole = word.toLowerCase();
	if (whole.length > 1) {
		into.push(whole);
	}
	for (const part of splitIdentifier(word)) {
		if (part.length > 1 && part !== whole) {
			into.push(part);
		}
	}
}

/** Every word in a piece of source, whole identifiers and their parts alike. */
export function tokenizeCode(text: string): string[] {
	const tokens: string[] = [];
	const words = text.match(WORDS);
	if (!words) {
		return tokens;
	}
	for (const word of words) {
		expand(word, tokens);
	}
	return tokens;
}

/**
 * A path, as the words somebody would use to ask for it.
 *
 * Directory separators and dots are separators like any other, so `src/pure/fimFamilies.ts` offers
 * `src`, `pure`, `fimfamilies`, `fim`, `families` and `ts`. The extension is kept: "the ts file" is
 * a real thing to say.
 */
export function tokenizePath(path: string): string[] {
	const tokens: string[] = [];
	for (const segment of path.split(/[\\/]/)) {
		for (const word of segment.match(WORDS) ?? []) {
			expand(word, tokens);
		}
	}
	return tokens;
}
