/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Go: a package is a directory, so that is the node, and an import path names a directory under
// the module a go.mod declares.

import { baseOf, dirOf, ExtractedFile, joinPath, Project, RawImport, Resolver } from './types';

/** What a Go package at the workspace's root is called, since it has no directory name. */
export const GO_ROOT_PACKAGE = '(root)';

interface Token {
	readonly type: 'name' | 'string' | 'punct';
	readonly value: string;
}

/** Names, strings and punctuation, without comments, runes or whitespace. */
function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	const length = source.length;
	while (index < length) {
		const char = source[index];
		if (char === '/' && source[index + 1] === '/') {
			const end = source.indexOf('\n', index);
			index = end < 0 ? length : end;
			continue;
		}
		if (char === '/' && source[index + 1] === '*') {
			const end = source.indexOf('*/', index + 2);
			index = end < 0 ? length : end + 2;
			continue;
		}
		if (char === '`') {
			const end = source.indexOf('`', index + 1);
			tokens.push({ type: 'string', value: source.slice(index + 1, end < 0 ? length : end) });
			index = end < 0 ? length : end + 1;
			continue;
		}
		if (char === '"' || char === '\'') {
			let end = index + 1;
			let value = '';
			while (end < length && source[end] !== char && source[end] !== '\n') {
				if (source[end] === '\\') {
					value += source[end + 1] ?? '';
					end += 2;
					continue;
				}
				value += source[end];
				end++;
			}
			if (char === '"') {
				tokens.push({ type: 'string', value });
			}
			index = end + 1;
			continue;
		}
		if (/[A-Za-z_]/.test(char)) {
			let end = index + 1;
			while (end < length && /\w/.test(source[end])) {
				end++;
			}
			tokens.push({ type: 'name', value: source.slice(index, end) });
			index = end;
			continue;
		}
		if (!/\s/.test(char)) {
			tokens.push({ type: 'punct', value: char });
		}
		index++;
	}
	return tokens;
}

/** The import paths of a Go file: `import "x"`, `import alias "x"` and `import ( ... )` blocks. */
export function extractGo(source: string): ExtractedFile {
	const tokens = tokenize(source);
	const imports: RawImport[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'name' || token.value !== 'import') {
			continue;
		}
		if (tokens[index + 1]?.type === 'punct' && tokens[index + 1].value === '(') {
			let end = index + 2;
			for (; end < tokens.length && !(tokens[end].type === 'punct' && tokens[end].value === ')'); end++) {
				if (tokens[end].type === 'string') {
					imports.push({ specifier: tokens[end].value, kind: 'import', typeOnly: false });
				}
			}
			index = end;
			continue;
		}
		// an alias, a dot or a blank identifier may stand before the path
		for (let ahead = index + 1; ahead <= index + 2 && ahead < tokens.length; ahead++) {
			if (tokens[ahead].type === 'string') {
				imports.push({ specifier: tokens[ahead].value, kind: 'import', typeOnly: false });
				index = ahead;
				break;
			}
		}
	}
	return { imports };
}

/** The package a Go file belongs to: its directory. */
export function goPackageOf(path: string): string {
	return dirOf(path) || GO_ROOT_PACKAGE;
}

/** The `module` line of a go.mod. */
export function goModulePath(text: string): string | undefined {
	return /^\s*module\s+"?([^\s"]+)"?/m.exec(text)?.[1];
}

/** An import path under a module some go.mod in the workspace declares names that directory's package. */
export function createGoResolver(project: Project): Resolver {
	const modules: { path: string; dir: string }[] = [];
	for (const [id, text] of project.configs) {
		if (baseOf(id) === 'go.mod') {
			const path = goModulePath(text);
			if (path) {
				modules.push({ path, dir: dirOf(id) });
			}
		}
	}
	// The longest module path first, so a nested module wins over the one around it.
	modules.sort((a, b) => b.path.length - a.path.length);

	const fileInDir = new Map<string, string>();
	for (const file of project.files) {
		if (file.endsWith('.go')) {
			const dir = dirOf(file);
			if (!fileInDir.has(dir)) {
				fileInDir.set(dir, file);
			}
		}
	}

	return (_fromPath: string, raw: RawImport): readonly string[] => {
		for (const module of modules) {
			if (raw.specifier === module.path || raw.specifier.startsWith(`${module.path}/`)) {
				const rest = raw.specifier.slice(module.path.length + 1);
				const file = fileInDir.get(rest ? joinPath(module.dir, rest) : module.dir);
				return file ? [file] : [];
			}
		}
		return [];
	};
}
