/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Python: logical lines with comments and strings taken out, the `import` and `from ... import`
// statements read off them, and module paths resolved the way sys.path would find them.

import { normalizePath } from '../resolve';
import { ancestors, baseOf, dirOf, ExtractedFile, folderOf, isWithin, joinPath, Project, RawImport, Resolver } from './types';

interface LogicalLine {
	readonly indent: number;
	readonly text: string;
}

/**
 * The source as logical lines: what is inside brackets or after a backslash joins its line, a
 * comment is gone and a string is left as `""`, so nothing in either can look like an import.
 */
function logicalLines(source: string): LogicalLine[] {
	const lines: LogicalLine[] = [];
	let text = '';
	let indent = -1;
	let depth = 0;
	let index = 0;
	const length = source.length;
	const finish = () => {
		if (text.trim() !== '') {
			lines.push({ indent: Math.max(0, indent), text: text.trim() });
		}
		text = '';
		indent = -1;
	};
	while (index < length) {
		const char = source[index];
		if (indent < 0 && (char === ' ' || char === '\t')) {
			let end = index;
			while (end < length && (source[end] === ' ' || source[end] === '\t')) {
				end++;
			}
			if (source[end] !== '\n' && source[end] !== '\r' && source[end] !== '#') {
				indent = end - index;
			}
			index = end;
			continue;
		}
		if (indent < 0 && char !== '\n' && char !== '\r' && char !== '#') {
			indent = 0;
		}
		if (char === '#') {
			const end = source.indexOf('\n', index);
			index = end < 0 ? length : end;
			continue;
		}
		if (char === '\'' || char === '"') {
			const triple = source[index + 1] === char && source[index + 2] === char;
			const quote = triple ? char.repeat(3) : char;
			let end = index + quote.length;
			while (end < length) {
				if (source[end] === '\\') {
					end += 2;
					continue;
				}
				if (source.startsWith(quote, end)) {
					end += quote.length;
					break;
				}
				if (!triple && source[end] === '\n') {
					break; // an unclosed string ends with its line
				}
				end++;
			}
			text += '""';
			index = end;
			continue;
		}
		if (char === '\\' && (source[index + 1] === '\n' || (source[index + 1] === '\r' && source[index + 2] === '\n'))) {
			index += source[index + 1] === '\r' ? 3 : 2;
			text += ' ';
			continue;
		}
		if (char === '(' || char === '[' || char === '{') {
			depth++;
		} else if ((char === ')' || char === ']' || char === '}') && depth > 0) {
			depth--;
		}
		if (char === '\n' || char === '\r') {
			if (depth === 0) {
				finish();
			} else {
				text += ' ';
			}
			index++;
			continue;
		}
		text += char;
		index++;
	}
	finish();
	return lines;
}

const IMPORT = /^import\s+(.+)$/;
const FROM_IMPORT = /^from(?:\s+|(?=\.))(\.*[\w.]*)\s+import\s+(.+)$/; // `from.x import y` needs no space
const TYPE_CHECKING = /^if\s+(?:[\w.]+\.)?TYPE_CHECKING\s*:/;

/** Every import statement in the source, in order. Inside `if TYPE_CHECKING:` they are for types alone. */
export function extractPython(source: string): ExtractedFile {
	const imports: RawImport[] = [];
	let typeBlockIndent: number | undefined;
	for (const line of logicalLines(source)) {
		if (typeBlockIndent !== undefined && line.indent <= typeBlockIndent) {
			typeBlockIndent = undefined;
		}
		if (TYPE_CHECKING.test(line.text)) {
			typeBlockIndent = line.indent;
			// `if TYPE_CHECKING: import x` on one line
			const rest = line.text.slice(line.text.indexOf(':') + 1).trim();
			if (rest) {
				readStatements(rest, true, imports);
			}
			continue;
		}
		readStatements(line.text, typeBlockIndent !== undefined, imports);
	}
	return { imports };
}

function readStatements(text: string, typeOnly: boolean, imports: RawImport[]): void {
	for (const statement of text.split(';')) {
		const trimmed = statement.trim();
		const from = FROM_IMPORT.exec(trimmed);
		if (from) {
			const names = from[2].replace(/[()]/g, '').split(',')
				.map(name => name.trim().split(/\s+as\s+/)[0].trim())
				.filter(name => /^\w+$/.test(name));
			imports.push({ specifier: from[1], kind: 'import', typeOnly, names });
			continue;
		}
		const plain = IMPORT.exec(trimmed);
		if (plain) {
			for (const part of plain[1].split(',')) {
				const module = part.trim().split(/\s+as\s+/)[0].trim();
				if (/^[\w.]+$/.test(module)) {
					imports.push({ specifier: module, kind: 'import', typeOnly });
				}
			}
		}
	}
}

/** The file a module path names under a directory: `a/b.py`, `a/b.pyi` or `a/b/__init__.py`. */
function moduleFile(files: ReadonlySet<string>, dir: string, segments: readonly string[]): string | undefined {
	const path = segments.length === 0 ? dir : normalizePath(joinPath(dir, segments.join('/')));
	if (path === undefined) {
		return undefined;
	}
	const candidates = segments.length === 0
		? [joinPath(path, '__init__.py'), joinPath(path, '__init__.pyi')]
		: [`${path}.py`, `${path}.pyi`, joinPath(path, '__init__.py'), joinPath(path, '__init__.pyi')];
	return candidates.find(candidate => files.has(candidate));
}

const PROJECT_FILES = new Set(['pyproject.toml', 'setup.py', 'setup.cfg']);

/**
 * Resolves the way `python` run from somewhere above the file would: from each directory above the
 * importing file, nearest first (the script's own folder, the project root), then from every
 * project root a pyproject.toml, setup.py or setup.cfg marks, and its `src`.
 */
export function createPythonResolver(project: Project): Resolver {
	const files = project.files;
	const projectRoots: string[] = [];
	for (const id of project.configs.keys()) {
		if (PROJECT_FILES.has(baseOf(id))) {
			const dir = dirOf(id);
			projectRoots.push(joinPath(dir, 'src'), dir);
		}
	}
	const uniqueRoots = [...new Set(projectRoots)];

	const absolute = (fromPath: string, dotted: string): string | undefined => {
		const segments = dotted.split('.');
		// never above the importer's own workspace folder: the folders of a multi-root workspace share no sys.path
		const folder = folderOf(project, fromPath);
		const roots = [...ancestors(dirOf(fromPath)), ...uniqueRoots].filter(dir => isWithin(folder, dir));
		for (const root of roots) {
			const found = moduleFile(files, root, segments);
			if (found) {
				return found;
			}
		}
		return undefined;
	};

	return (fromPath: string, raw: RawImport): readonly string[] => {
		const dots = /^\.*/.exec(raw.specifier)![0].length;
		const dotted = raw.specifier.slice(dots);
		const found: string[] = [];
		if (dots > 0) {
			let base = dirOf(fromPath);
			const folder = folderOf(project, fromPath);
			for (let level = 1; level < dots; level++) {
				if (base === '' || base === folder) {
					return [];
				}
				base = dirOf(base);
			}
			const segments = dotted === '' ? [] : dotted.split('.');
			for (const name of raw.names ?? []) {
				const submodule = moduleFile(files, base, [...segments, name]);
				if (submodule) {
					found.push(submodule);
				}
			}
			if (!raw.names || raw.names.length === 0 || found.length < raw.names.length) {
				const module = moduleFile(files, base, segments);
				if (module) {
					found.push(module);
				}
			}
			return found;
		}
		for (const name of raw.names ?? []) {
			const submodule = absolute(fromPath, `${dotted}.${name}`);
			if (submodule) {
				found.push(submodule);
			}
		}
		// A name that is not a submodule is something the module itself defines; `*` names none, and is the module.
		if (!raw.names || raw.names.length === 0 || found.length < raw.names.length) {
			const module = absolute(fromPath, dotted);
			if (module) {
				found.push(module);
			}
		}
		return found;
	};
}
