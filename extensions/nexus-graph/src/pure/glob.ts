/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The glob subset the graph's settings are written in (`**`, `*`, `?`, `{a,b}`), so the file
// watcher can drop what `nexusGraph.exclude` excludes before anything is read.

/** A matcher for forward-slash paths relative to their workspace folder. */
export function globMatcher(glob: string): (path: string) => boolean {
	const pattern = new RegExp(`^${globSource(glob)}$`);
	return path => pattern.test(path);
}

function globSource(glob: string): string {
	let source = '';
	let index = 0;
	while (index < glob.length) {
		const char = glob[index];
		if (char === '*' && glob[index + 1] === '*') {
			const slashAfter = glob[index + 2] === '/';
			// `**/` is any number of whole directories, none included; a trailing `**` is anything.
			source += slashAfter ? '(?:.*/)?' : '.*';
			index += slashAfter ? 3 : 2;
			continue;
		}
		if (char === '*') {
			source += '[^/]*';
		} else if (char === '?') {
			source += '[^/]';
		} else if (char === '{') {
			const alternatives = splitBraces(glob, index);
			if (!alternatives) {
				source += '\\{';
			} else {
				source += `(?:${alternatives.parts.map(globSource).join('|')})`;
				index = alternatives.end + 1;
				continue;
			}
		} else {
			source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
		}
		index++;
	}
	return source;
}

/** The comma-separated alternatives of the `{` at `open`, braces nested inside kept whole; undefined when it never closes. */
function splitBraces(glob: string, open: number): { parts: string[]; end: number } | undefined {
	const parts: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let index = open + 1; index < glob.length; index++) {
		const char = glob[index];
		if (char === '{') {
			depth++;
		} else if (char === '}' && depth > 0) {
			depth--;
		} else if (char === '}') {
			parts.push(glob.slice(start, index));
			return { parts, end: index };
		} else if (char === ',' && depth === 0) {
			parts.push(glob.slice(start, index));
			start = index + 1;
		}
	}
	return undefined;
}
