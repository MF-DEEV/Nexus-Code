/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Telling the model its block missed.
//
// A search that does not match is refused, and a refusal is safe - but on its own it is also a
// dead end, and the reason is almost always the same: the model wrote from memory a few lines it
// had been shown. It quoted `onZoomIn = ()` where the file says `const onZoomIn = ()`, or retyped
// seventeen lines to change one of them and got the ninth wrong.
//
// A model cannot fix that without being told. So it is told, once, with the part of the file it
// was aiming at written out in front of it. This is not a second guess at the edit - the reply is
// held to exactly the same rules as the first one, and if the new block does not match either then
// the answer is still no.
//
// Finding what it was aiming at is done here because it is a decision about text, and decisions
// about text belong where they can be tested.

/** How many lines either side of the region are shown, so the model can see where it begins. */
const AROUND = 3;

export interface Region {
	/** 1-based, as a person and a model both count lines. */
	readonly firstLine: number;
	readonly text: string;
	/** How much of the search was found there, 0 to 1. Low means it was aiming at nothing. */
	readonly likeness: number;
}

/**
 * The part of the file the search was most nearly describing. Scanned by how many of its lines
 * appear, ignoring whitespace, in a window of the same height - which is enough to find a region
 * the model half-remembered, and returns nothing where it invented the whole thing.
 */
export function nearestRegion(fileText: string, search: string): Region | undefined {
	const lines = fileText.split('\n');
	const wanted = search.split('\n').map(one => one.trim()).filter(one => one.length > 0);
	if (wanted.length === 0 || lines.length === 0) {
		return undefined;
	}

	const height = Math.max(wanted.length, 1);
	let bestAt = -1;
	let best = 0;
	for (let at = 0; at + 1 <= lines.length; at++) {
		const window = new Set(lines.slice(at, at + height).map(one => one.trim()));
		let hits = 0;
		for (const one of wanted) {
			if (window.has(one)) {
				hits++;
			}
		}
		if (hits > best) {
			best = hits;
			bestAt = at;
		}
	}

	// Nothing recognisable. Showing an arbitrary part of the file would only invite another guess.
	if (bestAt < 0 || best / wanted.length < 0.34) {
		return undefined;
	}

	const from = Math.max(0, bestAt - AROUND);
	const to = Math.min(lines.length, bestAt + height + AROUND);
	return {
		firstLine: from + 1,
		text: lines.slice(from, to).join('\n'),
		likeness: best / wanted.length,
	};
}

/**
 * What to say to the model. Short, concrete, and ending in the one instruction that matters: copy
 * these lines. Measured against a 1.5B model, adding anything else to this - an apology, a
 * restatement of the task - made it rewrite the whole file again instead of the block.
 */
export function retryPrompt(path: string, search: string, region: Region | undefined): string {
	const missed = [
		`That edit was refused: the SEARCH lines are not in ${path}.`,
		'',
		'You wrote:',
		'',
		search,
		'',
	];
	if (!region) {
		return [
			...missed,
			`Nothing in ${path} looks like that. Look at the file again and write one nexus-edit block for a place that is really in it, or say plainly that you cannot find what you were looking for.`,
		].join('\n');
	}
	return [
		...missed,
		`Here is that part of ${path}, from line ${region.firstLine}, exactly as it is:`,
		'',
		region.text,
		'',
		'Write the nexus-edit block again. Copy the SEARCH lines from what is written above, character for character, and keep it to the few lines that change.',
	].join('\n');
}
