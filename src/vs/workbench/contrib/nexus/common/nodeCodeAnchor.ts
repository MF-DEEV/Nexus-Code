/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Finding a node's code again after the file changed under it. Line numbers are only a hint: a
// checkout, a formatter or an agent writing the file moves code without the editor seeing which
// line went where, so a node keeps the text it covers and looks for that text.

/** How much of a node's code must still be there, in order, for it to count as found. */
const MIN_MATCH = 0.5;

/** Past this many lines a node is only found where its code is unchanged. */
const MAX_FUZZY_LINES = 2000;

export interface ILineRange {
	readonly startLineNumber: number;
	readonly endLineNumber: number;
}

function normalize(line: string): string {
	return line.trim();
}

/** A line that says something: braces, blank lines and the like match everywhere. */
function isSignificant(line: string): boolean {
	return /[\p{L}\p{N}]/u.test(line) && line.length >= 3;
}

/**
 * Where the code `snapshot` (the node's lines when it was last seen) is in `file` now. The same
 * lines at `hint` win; then the same lines anywhere, nearest first; then the place most of them
 * survived, with whatever was edited in between counted in. Undefined when the code is gone.
 */
export function locateLines(file: readonly string[], snapshot: readonly string[], hint: number): ILineRange | undefined {
	if (snapshot.length === 0 || file.length === 0) {
		return undefined;
	}
	const wanted = snapshot.map(normalize);
	const lines = file.map(normalize);

	const matchesAt = (start: number) => start >= 0 && start + wanted.length <= lines.length && wanted.every((line, index) => lines[start + index] === line);
	const toRange = (start: number, end: number): ILineRange => ({ startLineNumber: start + 1, endLineNumber: end + 1 });

	const hinted = hint - 1;
	if (matchesAt(hinted)) {
		return toRange(hinted, hinted + wanted.length - 1);
	}

	let exact: number | undefined;
	for (let start = 0; start + wanted.length <= lines.length; start++) {
		if (matchesAt(start) && (exact === undefined || Math.abs(start - hinted) < Math.abs(exact - hinted))) {
			exact = start;
		}
	}
	if (exact !== undefined) {
		return toRange(exact, exact + wanted.length - 1);
	}

	if (wanted.length > MAX_FUZZY_LINES) {
		return undefined;
	}
	const significant = wanted.filter(isSignificant).length;
	if (significant === 0) {
		return undefined;
	}

	// Every significant line found in the file votes for where the node would start if that
	// line had not moved within it; the most-voted start is where to look closely.
	const where = new Map<string, number[]>();
	lines.forEach((line, index) => {
		if (isSignificant(line)) {
			const list = where.get(line);
			if (list) {
				list.push(index);
			} else {
				where.set(line, [index]);
			}
		}
	});
	const votes = new Map<number, number>();
	wanted.forEach((line, index) => {
		for (const found of where.get(line) ?? []) {
			votes.set(found - index, (votes.get(found - index) ?? 0) + 1);
		}
	});
	let offset: number | undefined;
	for (const [candidate, count] of votes) {
		const best = offset === undefined ? 0 : votes.get(offset)!;
		if (count > best || (count === best && Math.abs(candidate - hinted) < Math.abs(offset! - hinted))) {
			offset = candidate;
		}
	}
	if (offset === undefined) {
		return undefined;
	}

	// Align the snapshot's significant lines with those around that start, allowing for lines
	// added or removed inside the node, and keep the stretch between the first and last that
	// line up; lines past them at either end are taken to be where they were relative to them.
	const from = Math.max(0, offset - wanted.length);
	const to = Math.min(lines.length, offset + 2 * wanted.length);
	const ours = wanted.map((line, index) => ({ line, index })).filter(entry => isSignificant(entry.line));
	const theirs: { line: string; index: number }[] = [];
	for (let index = from; index < to; index++) {
		if (isSignificant(lines[index])) {
			theirs.push({ line: lines[index], index });
		}
	}
	const pairs = longestCommonSubsequence(ours.map(entry => entry.line), theirs.map(entry => entry.line));
	if (pairs.length === 0 || pairs.length / significant < MIN_MATCH) {
		return undefined;
	}

	const first = { inSnapshot: ours[pairs[0][0]].index, inFile: theirs[pairs[0][1]].index };
	const last = { inSnapshot: ours[pairs[pairs.length - 1][0]].index, inFile: theirs[pairs[pairs.length - 1][1]].index };

	// The lines outside the first and last match - typically a closing brace - are looked for
	// close by, so a line added or removed among them is counted; when none of them is found
	// they are taken to sit as far from the matched line as they did. Of the lines found, the one
	// nearest the match places them: blank lines and braces match far away too.
	const head = wanted.slice(0, first.inSnapshot);
	const headFrom = Math.max(0, first.inFile - 2 * head.length - 4);
	// Matched from the far end, so that of equal alignments the one ending nearest the match wins.
	const headWindow = lines.slice(headFrom, first.inFile);
	const [nearestHead] = longestCommonSubsequence([...head].reverse(), [...headWindow].reverse());
	const start = nearestHead
		? headFrom + (headWindow.length - 1 - nearestHead[1]) - (head.length - 1 - nearestHead[0])
		: first.inFile - first.inSnapshot;

	const tail = wanted.slice(last.inSnapshot + 1);
	const tailFrom = last.inFile + 1;
	const tailPairs = longestCommonSubsequence(tail, lines.slice(tailFrom, tailFrom + 2 * tail.length + 4));
	const nearestTail = tailPairs[0];
	const end = nearestTail
		? tailFrom + nearestTail[1] + (tail.length - 1 - nearestTail[0])
		: last.inFile + tail.length;

	const clampedStart = Math.max(0, start);
	const clampedEnd = Math.min(lines.length - 1, end);
	return clampedEnd > clampedStart ? toRange(clampedStart, clampedEnd) : undefined;
}

/** The pairs of indices `[inA, inB]` of a longest common subsequence of `a` and `b`. */
function longestCommonSubsequence(a: readonly string[], b: readonly string[]): [number, number][] {
	const width = b.length + 1;
	const table = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i * width + j] = a[i] === b[j]
				? table[(i + 1) * width + j + 1] + 1
				: Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
		}
	}
	const pairs: [number, number][] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			pairs.push([i, j]);
			i++;
			j++;
		} else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return pairs;
}
