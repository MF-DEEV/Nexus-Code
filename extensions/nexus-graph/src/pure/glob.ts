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
			const close = glob.indexOf('}', index);
			if (close < 0) {
				source += '\\{';
			} else {
				source += `(?:${glob.slice(index + 1, close).split(',').map(globSource).join('|')})`;
				index = close + 1;
				continue;
			}
		} else {
			source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
		}
		index++;
	}
	return source;
}
