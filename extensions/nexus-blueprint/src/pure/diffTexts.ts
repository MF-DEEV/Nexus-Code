/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Whether two versions of a file can be shown as a difference between two drawings, and of which
// function.
//
// A Blueprint is of one function. So the question a caller is really asking - here is the file and
// here is what it would say instead, show me the difference - only has an answer when everything
// that differs between the two is written inside one function. Anything else gets a refusal, and
// the refusal is the point: a change spread over three functions drawn as a change to one of them
// is a picture that is wrong in a way nobody can see, and the caller still has a perfectly good
// diff of the text to fall back on.

import { BlueprintDiffOutcome } from '../api/nexusBlueprint';
import { BlueprintDiff, diffBlueprints } from './diff';
import { blueprintsFromSource } from './fromSource';
import { blueprintKey } from './identity';
import { Blueprint } from './model';
import { syntaxErrors } from './toEdits';

export type DiffTextsOutcome =
	| { readonly ok: true; readonly diff: BlueprintDiff; readonly fn: string; readonly name: string }
	| { readonly ok: false; readonly reason: Exclude<BlueprintDiffOutcome, 'shown'> };

/**
 * The stretch the two texts disagree about: everything after the last character they start the same
 * with, and before the first they end the same with. Not a diff - it is the smallest window holding
 * every difference, which is all that is needed to ask whether they are all in one place.
 */
export function changedRegion(before: string, after: string): { start: number; beforeEnd: number; afterEnd: number } {
	const shortest = Math.min(before.length, after.length);
	let start = 0;
	while (start < shortest && before[start] === after[start]) {
		start++;
	}
	let tail = 0;
	while (tail < shortest - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
		tail++;
	}
	return { start, beforeEnd: before.length - tail, afterEnd: after.length - tail };
}

/**
 * The function the change is written inside - the innermost, callbacks included.
 *
 * Innermost on purpose. A change inside a `.map(...)` shown as a change to the method holding it is
 * a drawing where the whole edit is one box marked as different, which says less than the text did;
 * drawn as itself it is a graph of exactly what changed. Those have no name of their own, and the
 * one the parser gives them - `charge callback` - is what the bar says.
 */
function holding(blueprints: readonly Blueprint[], start: number, end: number): Blueprint | undefined {
	return blueprints
		.filter(one => one.span.start <= start && end <= one.span.end)
		.sort((one, other) => (one.span.end - one.span.start) - (other.span.end - other.span.start))[0];
}

export function diffTexts(fileName: string, before: string, after: string): DiffTextsOutcome {
	if (before === after) {
		return { ok: false, reason: 'noChange' };
	}
	const region = changedRegion(before, after);

	// The `after` is whatever the caller has: for a change proposed as text it is raw model output
	// spliced into the file, and nothing has asked whether it still parses. TypeScript recovers from a
	// missing brace rather than throwing, so a `try` here catches nothing at all - measured, a dropped
	// `}` came back as "1 change: moved return", a dropped `)` as "nothing would be different", and a
	// conflict marker left in the body as "added code <<<<<<< HEAD". Every one of those is a confident
	// drawing of a file that does not compile, which is the thing this module exists to refuse.
	if (syntaxErrors(after, fileName) > syntaxErrors(before, fileName)) {
		return { ok: false, reason: 'notDrawable' };
	}

	let readBefore: Blueprint[];
	let readAfter: Blueprint[];
	try {
		readBefore = blueprintsFromSource(fileName, before);
		readAfter = blueprintsFromSource(fileName, after);
	} catch {
		return { ok: false, reason: 'notDrawable' };
	}

	const one = holding(readBefore, region.start, region.beforeEnd);
	if (!one) {
		// Nothing holds the whole of it. Which of the two refusals that is depends on whether any
		// function is involved at all: a change running from inside one function to inside the next
		// has no single drawing, and a change to an import has no drawing of any kind. The two need
		// different sentences, and telling them apart is the only way to write either.
		const touching = readBefore.some(candidate =>
			candidate.span.start < region.beforeEnd && region.start < candidate.span.end);
		return { ok: false, reason: touching ? 'severalFunctions' : 'noFunction' };
	}
	const fn = blueprintKey(readBefore, one);
	const other = readAfter.find(candidate => blueprintKey(readAfter, candidate) === fn);
	// The same function has to be findable on the other side and has to hold the whole change there
	// too. Where it does not, the edit has moved code across a boundary - which is a real change and
	// simply not one drawing.
	if (!other) {
		return { ok: false, reason: 'notDrawable' };
	}
	if (!(other.span.start <= region.start && region.afterEnd <= other.span.end)) {
		return { ok: false, reason: 'severalFunctions' };
	}

	const diff = diffBlueprints(one, other);
	if (!diff.changes.length) {
		// The text differs and the drawing does not: whitespace, a comment the graph does not carry,
		// a rename the parser reads the same way. Saying "here is a difference" over a drawing with
		// nothing marked on it is worse than saying there is nothing to show.
		return { ok: false, reason: 'noChange' };
	}
	return { ok: true, diff, fn, name: one.name };
}

/**
 * Why a change cannot be shown as a difference, in words meant for a person.
 *
 * Here rather than at the surfaces, because there are two of them and a refusal a reader cannot act
 * on is worse than no refusal at all: each of these says what would have to be different.
 */
export function describeDiffRefusal(reason: Exclude<BlueprintDiffOutcome, 'shown'>): string {
	switch (reason) {
		case 'severalFunctions':
			return 'This change reaches into more than one function, and a Blueprint is of one.';
		case 'noFunction':
			return 'This change is not inside a function, so there is no graph of it to compare.';
		case 'notDrawable':
			return 'This change does not leave the file readable, so there is no graph of the result.';
		case 'noChange':
			return 'Nothing in the graph of that function would be different.';
	}
}
