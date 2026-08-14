/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning what a model wrote into a change to a file.
//
// The same rule the rest of this extension follows: the model names text, and code resolves it
// against what is really there. It never gives a line number, an offset or a range, because those
// are three things it would be happy to invent and nobody could check. It quotes the lines it wants
// to change, and either those lines are in the file exactly once or the edit is refused and said to
// have been refused.
//
// That is the whole safety story of the parser: a hallucinated search matches nothing, and nothing
// is what happens. The rest - which files may be touched at all, and which need a person to look -
// is in safety.ts, because it is a different question and deserves to be read on its own.
//
// The markers are the ones every coding model has seen: a conflict block. Measured against a 1.5B
// model, asking for JSON with the code inside it produced unparseable replies more often than not,
// while this shape came back well-formed almost every time - it is close enough to the diffs and
// merge conflicts the weights already hold.

export interface EditBlock {
	/** As the model wrote it on the fence line, relative to the workspace root. */
	readonly path: string;
	/** The lines as they are supposed to be in the file now. Empty means the file is being created. */
	readonly search: string;
	readonly replace: string;
}

export type Placement =
	| { readonly ok: true; readonly start: number; readonly end: number; readonly replacement: string; readonly exact: boolean }
	| { readonly ok: false; readonly reason: PlacementProblem };

export type PlacementProblem = 'notFound' | 'ambiguous' | 'alreadyThere' | 'missingFile' | 'nothingToDo';

/** Said the way it would be said to the person whose file it is. */
export const PROBLEMS: Readonly<Record<PlacementProblem, string>> = {
	notFound: 'the lines it asked to change are not in the file',
	ambiguous: 'those lines appear more than once, so there is no telling which was meant',
	alreadyThere: 'it tried to create a file that already exists',
	missingFile: 'that file is not in the workspace',
	nothingToDo: 'the change would leave the file exactly as it is',
};

const OPEN = /^<{5,}\s*SEARCH\s*$/;
const DIVIDE = /^={5,}\s*$/;
const CLOSE = /^>{5,}\s*REPLACE\s*$/;

/**
 * The two halves of one edit, or nothing where the block is not one. Nothing is the right answer
 * while a fence is still being written, which is most of the time it is on screen.
 */
export function parseEditBody(body: string): { readonly search: string; readonly replace: string } | undefined {
	const lines = body.split('\n');
	const open = lines.findIndex(line => OPEN.test(line.trim()));
	if (open < 0) {
		return undefined;
	}
	const divide = lines.findIndex((line, at) => at > open && DIVIDE.test(line.trim()));
	if (divide < 0) {
		return undefined;
	}
	const close = lines.findIndex((line, at) => at > divide && CLOSE.test(line.trim()));
	if (close < 0) {
		return undefined;
	}
	return {
		search: lines.slice(open + 1, divide).join('\n'),
		replace: lines.slice(divide + 1, close).join('\n'),
	};
}

/**
 * Where the edit goes in the text as it is right now. Called again at the moment of applying rather
 * than once when the reply arrives: between the two the person may have typed, and an edit placed
 * against a file that has since moved is the one way this could quietly do the wrong thing.
 *
 * `text` is undefined for a file that is not there, which is how a file gets created.
 */
export function placeEdit(text: string | undefined, edit: EditBlock): Placement {
	const search = trimOneNewline(edit.search);
	const replace = trimOneNewline(edit.replace);

	if (text === undefined) {
		return search.length === 0
			? { ok: true, start: 0, end: 0, replacement: replace, exact: true }
			: { ok: false, reason: 'missingFile' };
	}
	if (search.length === 0) {
		return { ok: false, reason: 'alreadyThere' };
	}
	if (search === replace) {
		return { ok: false, reason: 'nothingToDo' };
	}

	// Three passes, each forgiving one more thing, and each stopping the moment it is not sure.
	//
	// Every one of them matches whole lines. A search matched anywhere in a line would let
	// `sum` land inside `sumTotal`, and would let a line the person has since added a comment to
	// still count as the line the model quoted - which is the one way this could quietly edit
	// something nobody asked it to.
	const passes: readonly { readonly same: (line: string, wanted: string) => boolean; readonly exact: boolean }[] = [
		{ same: (line, wanted) => line === wanted, exact: true },
		// An editor that strips trailing whitespace on save disagrees with the copy the model was
		// shown. Neither is wrong, and refusing over it would be.
		{ same: (line, wanted) => line.trimEnd() === wanted.trimEnd(), exact: false },
		// Models are careless about indentation above all else. Matching without it is safe as long
		// as what goes back in is indented the way the file is, which is what reindent does.
		{ same: (line, wanted) => line.trim() === wanted.trim(), exact: false },
	];

	for (const pass of passes) {
		const found = matches(text, search, pass.same);
		if (found.length > 1) {
			return { ok: false, reason: 'ambiguous' };
		}
		if (found.length === 1) {
			const put = pass.exact ? replace : reindent(replace, found[0].indent, leadingSpace(search));
			return { ok: true, ...widenForDeletion(text, found[0], put), replacement: put, exact: pass.exact };
		}
	}
	return { ok: false, reason: 'notFound' };
}

/** What the card says it will do: lines taken out, lines put in. */
export function sizeOf(edit: EditBlock): { readonly removed: number; readonly added: number } {
	const search = trimOneNewline(edit.search);
	const replace = trimOneNewline(edit.replace);
	return {
		removed: search.length === 0 ? 0 : search.split('\n').length,
		added: replace.length === 0 ? 0 : replace.split('\n').length,
	};
}

function trimOneNewline(text: string): string {
	return text.endsWith('\n') ? text.slice(0, -1) : text;
}

interface Match {
	readonly start: number;
	readonly end: number;
	/** The indentation the file itself uses on the first matched line. */
	readonly indent: string;
}

/** Every run of whole lines the search matches under this comparison. Stops counting after two. */
function matches(text: string, search: string, same: (line: string, wanted: string) => boolean): Match[] {
	const wanted = search.split('\n');
	const lines = text.split('\n');
	const offsets: number[] = [];
	let running = 0;
	for (const line of lines) {
		offsets.push(running);
		running += line.length + 1;
	}

	const found: Match[] = [];
	for (let at = 0; at + wanted.length <= lines.length; at++) {
		let all = true;
		for (let k = 0; k < wanted.length; k++) {
			if (!same(lines[at + k], wanted[k])) {
				all = false;
				break;
			}
		}
		if (all) {
			const last = at + wanted.length - 1;
			found.push({ start: offsets[at], end: offsets[last] + lines[last].length, indent: leadingSpace(lines[at]) });
			// Two is already too many; counting the rest of a large file proves nothing.
			if (found.length > 1) {
				break;
			}
		}
	}
	return found;
}

/**
 * Taking lines out means taking a line ending with them. Left as it is, deleting the contents of a
 * line leaves the empty line behind, which is not what "remove these lines" means to anyone.
 */
function widenForDeletion(text: string, match: Match, replacement: string): { start: number; end: number } {
	if (replacement.length > 0) {
		return { start: match.start, end: match.end };
	}
	if (text[match.end] === '\n') {
		return { start: match.start, end: match.end + 1 };
	}
	if (match.start > 0 && text[match.start - 1] === '\n') {
		return { start: match.start - 1, end: match.end };
	}
	return { start: match.start, end: match.end };
}

function leadingSpace(text: string): string {
	return /^[ \t]*/.exec(text.split('\n')[0])?.[0] ?? '';
}

/**
 * The replacement, indented the way the file is rather than the way the model wrote it. Only ever
 * reached when the match itself ignored indentation, so the file is the authority on it. A blank
 * line stays blank: trailing whitespace on an empty line is what a formatter removes again.
 */
function reindent(replacement: string, fileIndent: string, searchIndent: string): string {
	if (fileIndent === searchIndent) {
		return replacement;
	}
	return replacement.split('\n').map(line => {
		if (line.trim().length === 0) {
			return '';
		}
		return line.startsWith(searchIndent) ? fileIndent + line.slice(searchIndent.length) : fileIndent + line;
	}).join('\n');
}
