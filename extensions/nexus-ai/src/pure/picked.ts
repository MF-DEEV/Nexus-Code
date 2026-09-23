/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The things the reader pointed at.
//
// A name typed in a sentence and a thing pointed at are not the same act, and this file exists
// because they cannot travel the same way. A name is resolved by searching the workspace
// (`mentions.ts`, then `findFiles`), which is the only thing that can be done with a word somebody
// wrote - and that search gives up on a name matching nothing, and on a name matching more than
// two files, and it never looks inside `node_modules`, `out`, `dist` or `.build`. All three are
// right for a word in a sentence and all three are wrong for a file somebody right-clicked: the
// reader pointed at *that* file, and a feature that silently reads nothing because the file lives
// in `dist` is worse than no feature.
//
// So a pinned thing carries its own resource and is read by opening it. Nothing here knows what a
// `vscode.Uri` is - the resource travels as the string it serialises to - so this file stays pure
// and the draft the composer saves can hold one without the webview importing anything either.

import { SOURCE } from './mentions';

/** One thing the reader pointed at: a file, a range of lines in one, a folder, or a declaration. */
export interface Pinned {
	/** The resource itself. A string, so this file needs nothing from `vscode`. */
	readonly uri: string;
	/** What it is called where the reader can see it - workspace-relative where there is one. */
	readonly path: string;
	/** 1-based and inclusive, both or neither. Absent on a whole file, a folder and a declaration. */
	readonly start?: number;
	readonly end?: number;
	readonly folder?: true;
	/**
	 * A function, a class, a method - named by `@` - and what it is declared inside, if anything.
	 * Found again by its name in the file as it is when the message is sent, never by its lines.
	 */
	readonly symbol?: string;
	readonly container?: string;
	/**
	 * Where the declaration was when it was chosen. Only a tie-break between two of the same name,
	 * and deliberately not `start`: everything that reads `start` reads it as lines to send.
	 */
	readonly line?: number;
}

/**
 * What it is called on the trail afterwards, and what the context block it becomes is titled.
 *
 * The same string in both places on purpose: "sent with src/cart.ts:12-48" is only worth reading
 * if the block the model was handed says the same thing.
 */
export function pinnedLabel(one: Pinned): string {
	if (one.folder) {
		return `${trimEnd(one.path)}/`;
	}
	if (one.symbol) {
		return `${one.symbol} in ${one.path}`;
	}
	return one.start === undefined ? one.path : `${one.path}:${range(one)}`;
}

/**
 * What the pill reads, and so what the model reads where the sentence names it.
 *
 * The bare name rather than the path, because a pill sits in the middle of a sentence and a path
 * there stops it reading like one - the same choice the file pill has always made. Which file it
 * is travels beside the message.
 */
export function pinnedName(one: Pinned): string {
	if (one.symbol) {
		return one.symbol;
	}
	const name = baseName(one.path);
	if (one.folder) {
		return `${name}/`;
	}
	return one.start === undefined ? name : `${name}:${range(one)}`;
}

/** `12-48`, or `12` where the range is a single line. */
function range(one: Pinned): string {
	return one.end === undefined || one.end === one.start ? `${one.start}` : `${one.start}-${one.end}`;
}

/** The last segment of a path, whichever separator it was written with. */
export function baseName(path: string): string {
	return trimEnd(path).split(/[\\/]/).pop() ?? path;
}

function trimEnd(path: string): string {
	return path.replace(/[\\/]+$/, '');
}

/**
 * The lines a selection covers, 1-based and inclusive.
 *
 * An empty selection is the line the cursor is on. A selection ending in the first column of a line
 * did not reach that line - dragging down to a line start selects the newline before it, not the
 * text after - so counting it would put a stray line on the end of every pill made by dragging.
 *
 * Here rather than beside the editor, because the gatherer has to work out the same answer to know
 * whether what it is about to offer is the lines somebody has already pinned, and two copies of this
 * rule would disagree on exactly the selections it exists for.
 */
export function linesOfSelection(startLine: number, endLine: number, endCharacter: number): { start: number; end: number } {
	const last = endLine > startLine && endCharacter === 0 ? endLine - 1 : endLine;
	return { start: startLine + 1, end: last + 1 };
}

/**
 * Whether these are the same thing pointed at twice.
 *
 * Pressing the key again on the same selection must not leave two pills, and the resource is what
 * decides it rather than the path: two roots of a workspace can hold the same relative path.
 */
export function samePinned(a: Pinned, b: Pinned): boolean {
	return a.uri === b.uri && a.start === b.start && a.end === b.end && !!a.folder === !!b.folder
		&& a.symbol === b.symbol && a.container === b.container;
}

/**
 * Whether something pinned already covers a name the sentence used.
 *
 * Only the *sentence* is filtered by this. A question that says `cart.ts:12-48` - which is what a
 * pinned range reads as - would otherwise have `cart.ts` scraped back out of it by `mentionsIn`
 * and the whole file read alongside the range. A path the reader picked from the `@` list is left
 * alone: somebody who pins a range and also picks the file wants both.
 */
export function coversName(pinned: readonly Pinned[], name: string): boolean {
	const written = name.replace(/\\/g, '/');
	return pinned.some(one => {
		// A declaration is part of a file and never the whole of it, as a folder is more than one.
		if (one.folder || one.symbol) {
			return false;
		}
		const path = one.path.replace(/\\/g, '/');
		return path === written || path.endsWith(`/${written}`);
	});
}

/** The sentence "Explain This" puts in the transcript. The lines themselves travel as context. */
export function explainQuestion(one: Pinned): string {
	if (one.folder) {
		return `Explain what is in \`${pinnedLabel(one)}\` and how it fits together.`;
	}
	if (one.symbol) {
		return `Explain what \`${one.symbol}\` in \`${one.path}\` does.`;
	}
	if (one.start === undefined) {
		return `Explain what \`${one.path}\` does.`;
	}
	return one.end === undefined || one.end === one.start
		? `Explain line ${one.start} of \`${one.path}\`, and what it is for.`
		: `Explain lines ${one.start} to ${one.end} of \`${one.path}\`, and what they are for.`;
}

/**
 * Which of a folder's files are worth reading, and in which order.
 *
 * Shortest path first, because the files at the top of a folder are the ones it is named after -
 * `src/cart/index.ts` says more about `src/cart/` than `src/cart/test/fixtures/big.json` does.
 * Filtered to what somebody edits, so a folder holding one minified bundle does not spend the whole
 * budget on it, and capped, because a folder is context for a question and not the subject of one.
 */
export function chooseFolderFiles(paths: readonly string[], most: number): string[] {
	return [...new Set(paths.map(one => one.replace(/\\/g, '/')))]
		.filter(isSourcePath)
		.sort((a, b) => depth(a) - depth(b) || a.length - b.length || a.localeCompare(b))
		.slice(0, Math.max(0, most));
}

/**
 * The folders worth offering for what was typed after `@`, worked out from the files under them.
 *
 * A workspace search answers with files and never with folders, so a folder is found as the parent
 * of a file: every folder on a file's path whose own name holds what was typed. Its own name, not
 * its path - `@cart` means `src/cart/` and not every folder under it. One whose name starts with
 * the query first, then the one nearest the root, which is the one people mean when a name repeats
 * (`src/cart/` before `test/fixtures/cart/`).
 */
export function foldersMatching(paths: readonly string[], query: string, most: number): string[] {
	const asked = trimEnd(query.trim()).toLowerCase();
	if (!asked) {
		return [];
	}
	const found = new Set<string>();
	for (const path of paths) {
		const segments = path.replace(/\\/g, '/').split('/');
		// The last segment is the file itself.
		for (let at = 0; at < segments.length - 1; at++) {
			const folder = segments.slice(0, at + 1).join('/');
			if (matchesFolder(folder, segments[at], asked)) {
				found.add(folder);
			}
		}
	}
	const first = (folder: string) => baseName(folder).toLowerCase().startsWith(asked) ? 0 : 1;
	return [...found]
		.sort((a, b) => first(a) - first(b) || depth(a) - depth(b) || a.length - b.length || a.localeCompare(b))
		.slice(0, Math.max(0, most));
}

/**
 * Whether a folder is one somebody typing this meant. Its own name holds it - or, where what was
 * typed has a slash in it (`src/cart`, to tell two `cart/` folders apart), its path holds it and the
 * match reaches into its own name, so `src/cart` offers `src/cart/` and not everything under it.
 */
function matchesFolder(folder: string, name: string, asked: string): boolean {
	if (!asked.includes('/')) {
		return name.toLowerCase().includes(asked);
	}
	const path = folder.toLowerCase();
	const at = path.lastIndexOf(asked);
	return at >= 0 && at + asked.length > path.length - name.length;
}

/** Whether this is a file whose text is worth handing to a model at all. */
export function isSourcePath(path: string): boolean {
	const name = baseName(path);
	const at = name.lastIndexOf('.');
	return at > 0 && SOURCE.has(name.slice(at + 1).toLowerCase());
}

function depth(path: string): number {
	return (path.match(/\//g) ?? []).length;
}
