/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The files a question is about.
//
// "In src/checkout.ts, return a reason instead of null" names the file it means, and the panel used
// to ignore that and hand over whatever happened to be open instead. Naming a file is the plainest
// way to say which one you mean, so it is read as such.
//
// Only the reading of the text is here. Whether such a file exists is a question for the workspace,
// and it is asked there - so a name that matches nothing is simply a name that matches nothing,
// which is the same shape of failure everything else in this extension has.

/**
 * Extensions worth taking a bare `name.ext` for. Kept to what a person edits, because without this
 * every sentence ending in a word and a full stop is a file: `... in the loop. Then` is not `loop.T`.
 *
 * Exported because `picked.ts` needs the same answer about a folder's files: one list of what
 * somebody edits, not two that drift.
 */
export const SOURCE = new Set([
	'bash', 'c', 'cc', 'cfg', 'cjs', 'conf', 'cpp', 'cs', 'css', 'csv', 'dart', 'go', 'gradle', 'graphql',
	'h', 'hpp', 'htm', 'html', 'ini', 'java', 'js', 'json', 'jsonc', 'jsx', 'kt', 'less', 'lock', 'lua',
	'md', 'mjs', 'php', 'pl', 'proto', 'ps1', 'py', 'rb', 'rs', 'sass', 'scss', 'sh', 'sql', 'svelte',
	'swift', 'toml', 'ts', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml', 'zsh',
]);

/** More than this in one question is a list of files, not a reference to one. */
const MOST = 4;

/** Anything that could be a path: word characters, dots, dashes and separators. */
const CANDIDATE = /[\w@.+-]*[\w@+-](?:[/\\][\w@.+-]+)*\.[A-Za-z][\w]{0,7}/g;

/**
 * The files this question names, in the order it names them, without repeats. A path with a
 * separator counts whatever its extension; a bare name only counts where the extension is one
 * somebody edits.
 */
export function mentionsIn(text: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(CANDIDATE)) {
		const written = clean(match[0]);
		if (!written) {
			continue;
		}
		const extension = written.slice(written.lastIndexOf('.') + 1).toLowerCase();
		const nested = /[/\\]/.test(written);
		if (!nested && !SOURCE.has(extension)) {
			continue;
		}
		// A version, a size or a number with a dot in it: `1.5b`, `v2.1`, `0.35`.
		if (/^[\d.]+$/.test(written.replace(/^v/i, ''))) {
			continue;
		}
		const normal = written.replace(/\\/g, '/').replace(/^\.\//, '');
		if (!found.includes(normal)) {
			found.push(normal);
		}
		if (found.length === MOST) {
			break;
		}
	}
	return found;
}

/** A path as this module compares them: one separator, no leading `./`, no surrounding space. */
export function normalName(one: string): string {
	return one.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function namesToRead(question: string, picked: readonly string[] = []): string[] {
	const found: string[] = [];
	for (const one of picked) {
		const normal = normalName(one);
		if (normal && !found.includes(normal)) {
			found.push(normal);
		}
	}
	for (const one of mentionsIn(question)) {
		if (!found.includes(one) && !found.some(already => already.endsWith(`/${one}`))) {
			found.push(one);
		}
	}
	return found.slice(0, MOST + picked.length);
}

/** Trims what a sentence puts around a path: quotes, brackets, and the full stop that ended it. */
function clean(written: string): string | undefined {
	let out = written.replace(/^[`'"([{<]+/, '').replace(/[`'"),.\]}>;:]+$/, '');
	// `src/checkout.ts:42` points at a line. The file is the part that can be opened.
	out = out.replace(/:\d+(?::\d+)?$/, '');
	return /\.[A-Za-z]/.test(out) ? out : undefined;
}
