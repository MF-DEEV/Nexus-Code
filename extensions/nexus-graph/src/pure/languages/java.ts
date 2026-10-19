/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Java: a class is found by its package and name, whatever folder the source root is, because
// every file says its package. Imports name classes or whole packages; a class of the same package
// needs no import at all, so the type names a file uses are kept too.

import { baseOf, closest, ExtractedFile, Project, RawImport, Resolver } from './types';

interface Token {
	readonly type: 'name' | 'punct';
	readonly value: string;
}

/** Names and punctuation, without comments, strings, text blocks or characters. */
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
		if (char === '"' && source.startsWith('"""', index)) {
			let end = index + 3;
			while (end < length && !source.startsWith('"""', end)) {
				end += source[end] === '\\' ? 2 : 1;
			}
			index = end + 3;
			continue;
		}
		if (char === '"' || char === '\'') {
			let end = index + 1;
			while (end < length && source[end] !== char && source[end] !== '\n') {
				end += source[end] === '\\' ? 2 : 1;
			}
			index = end + 1;
			continue;
		}
		if (/[A-Za-z_$]/.test(char)) {
			let end = index + 1;
			while (end < length && /[\w$]/.test(source[end])) {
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

/** Reads `a.b.C` or `a.b.*` from `start`; returns it and the index after it. */
function readQualified(tokens: readonly Token[], start: number): { name: string; end: number } {
	const parts: string[] = [];
	let index = start;
	while (index < tokens.length) {
		const token = tokens[index];
		if (token.type === 'name' || token.value === '*') {
			parts.push(token.value);
			index++;
			if (tokens[index]?.value === '.') {
				index++;
				continue;
			}
		}
		break;
	}
	return { name: parts.join('.'), end: index };
}

/**
 * The file's package, its imports, and, as one import with an empty specifier, every type-like
 * name it uses (capitalised), for the classes of its own package that need no import.
 */
export function extractJava(source: string): ExtractedFile {
	const tokens = tokenize(source);
	const imports: RawImport[] = [];
	let namespace: string | undefined;
	const used = new Set<string>();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'name') {
			continue;
		}
		if (token.value === 'package' && namespace === undefined && tokens[index - 1]?.value !== '.') {
			const qualified = readQualified(tokens, index + 1);
			namespace = qualified.name;
			index = qualified.end;
			continue;
		}
		if (token.value === 'import' && tokens[index - 1]?.value !== '.') {
			const isStatic = tokens[index + 1]?.value === 'static';
			const qualified = readQualified(tokens, index + (isStatic ? 2 : 1));
			if (qualified.name) {
				// a static import names a member: what holds it is the class before the member
				imports.push({ specifier: isStatic ? qualified.name.replace(/\.[^.]+$/, '') : qualified.name, kind: 'import', typeOnly: false });
			}
			index = qualified.end;
			continue;
		}
		if (/^[A-Z]/.test(token.value) && tokens[index - 1]?.value !== '.') {
			used.add(token.value);
		}
	}
	if (used.size > 0) {
		imports.push({ specifier: '', kind: 'import', typeOnly: false, names: [...used] });
	}
	return { imports, namespace };
}

export function createJavaResolver(project: Project): Resolver {
	/** More than one file per class where a repository holds copies (modules, samples, worktrees). */
	const filesByClass = new Map<string, string[]>();
	const filesByPackage = new Map<string, string[]>();
	for (const [path, extracted] of project.extracted) {
		if (!path.endsWith('.java') || !project.files.has(path)) {
			continue;
		}
		const pkg = extracted.namespace ?? '';
		const name = baseOf(path).replace(/\.java$/, '');
		const qualified = pkg ? `${pkg}.${name}` : name;
		filesByClass.set(qualified, [...filesByClass.get(qualified) ?? [], path]);
		const files = filesByPackage.get(pkg) ?? [];
		files.push(path);
		filesByPackage.set(pkg, files);
	}

	return (fromPath: string, raw: RawImport): readonly string[] => {
		const classFile = (qualified: string) => closest(filesByClass.get(qualified), fromPath);
		if (raw.specifier === '') {
			const pkg = project.extracted.get(fromPath)?.namespace ?? '';
			const found: string[] = [];
			for (const name of raw.names ?? []) {
				const file = classFile(pkg ? `${pkg}.${name}` : name);
				if (file && file !== fromPath) {
					found.push(file);
				}
			}
			return found;
		}
		if (raw.specifier.endsWith('.*')) {
			const owner = raw.specifier.slice(0, -2);
			// `a.b.*` is a package's classes; a static `a.b.C.*` is one class's members
			const ownerFile = classFile(owner);
			return filesByPackage.get(owner) ?? (ownerFile ? [ownerFile] : []);
		}
		// `a.b.C.Inner`: the file is the outermost class that exists
		const parts = raw.specifier.split('.');
		for (let take = parts.length; take > 0; take--) {
			const file = classFile(parts.slice(0, take).join('.'));
			if (file) {
				return [file];
			}
		}
		return [];
	};
}
