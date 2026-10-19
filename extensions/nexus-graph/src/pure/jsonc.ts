/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// JSON with comments and trailing commas, as tsconfig.json and jsconfig.json are written.

/** Parses JSONC. Returns undefined for text that is not an object even with its comments gone. */
export function parseJsonc(text: string): Record<string, unknown> | undefined {
	let output = '';
	let index = 0;
	const length = text.length;
	while (index < length) {
		const char = text[index];
		if (char === '"') {
			let end = index + 1;
			while (end < length && text[end] !== '"') {
				end += text[end] === '\\' ? 2 : 1;
			}
			output += text.slice(index, end + 1);
			index = end + 1;
			continue;
		}
		if (char === '/' && text[index + 1] === '/') {
			const end = text.indexOf('\n', index);
			index = end < 0 ? length : end;
			continue;
		}
		if (char === '/' && text[index + 1] === '*') {
			const end = text.indexOf('*/', index + 2);
			index = end < 0 ? length : end + 2;
			continue;
		}
		if (char === ',') {
			// A comma is dropped when only whitespace and comments stand between it and a closer.
			let ahead = index + 1;
			while (ahead < length) {
				if (/\s/.test(text[ahead])) {
					ahead++;
				} else if (text[ahead] === '/' && text[ahead + 1] === '/') {
					const end = text.indexOf('\n', ahead);
					ahead = end < 0 ? length : end;
				} else if (text[ahead] === '/' && text[ahead + 1] === '*') {
					const end = text.indexOf('*/', ahead + 2);
					ahead = end < 0 ? length : end + 2;
				} else {
					break;
				}
			}
			if (text[ahead] === '}' || text[ahead] === ']') {
				index++;
				continue;
			}
		}
		output += char;
		index++;
	}
	try {
		const parsed: unknown = JSON.parse(output);
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}
