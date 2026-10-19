/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Rust: `mod x;` declares the module tree, file by file, from each crate root a Cargo.toml implies;
// `use` paths and `crate::`/`super::` paths in code are then walked down that tree to the file of
// the deepest module they name.

import { normalizePath } from '../resolve';
import { baseOf, dirOf, ExtractedFile, joinPath, Project, RawImport, Resolver } from './types';

interface Token {
	readonly type: 'name' | 'punct';
	readonly value: string;
}

/** Names and punctuation (`::` as one), without comments, strings, characters or lifetimes. */
function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	const length = source.length;
	const skipString = (start: number): number => {
		let end = start;
		while (end < length && source[end] !== '"') {
			end += source[end] === '\\' ? 2 : 1;
		}
		return end + 1;
	};
	while (index < length) {
		const char = source[index];
		if (char === '/' && source[index + 1] === '/') {
			const end = source.indexOf('\n', index);
			index = end < 0 ? length : end;
			continue;
		}
		if (char === '/' && source[index + 1] === '*') {
			// block comments nest in Rust
			let depth = 1;
			index += 2;
			while (index < length && depth > 0) {
				if (source[index] === '/' && source[index + 1] === '*') {
					depth++;
					index += 2;
				} else if (source[index] === '*' && source[index + 1] === '/') {
					depth--;
					index += 2;
				} else {
					index++;
				}
			}
			continue;
		}
		const raw = /^b?r(#*)"/.exec(source.slice(index, index + 260));
		if (raw && (index === 0 || !/\w/.test(source[index - 1]))) {
			const closer = `"${raw[1]}`;
			const end = source.indexOf(closer, index + raw[0].length);
			index = end < 0 ? length : end + closer.length;
			continue;
		}
		if (char === '"') {
			index = skipString(index + 1);
			continue;
		}
		if (char === '\'') {
			if (source[index + 1] === '\\') {
				const end = source.indexOf('\'', index + 3);
				index = end < 0 ? length : end + 1;
			} else if (source[index + 2] === '\'') {
				index += 3; // 'a'
			} else if (source.codePointAt(index + 1)! > 0xffff && source[index + 3] === '\'') {
				index += 4; // a character outside the BMP
			} else {
				index++; // a lifetime: its name follows as an ordinary word
			}
			continue;
		}
		if (char === 'r' && source[index + 1] === '#' && /[A-Za-z_]/.test(source[index + 2] ?? '') && (index === 0 || !/\w/.test(source[index - 1]))) {
			// a raw identifier, `r#type`: the name is `type`
			let end = index + 3;
			while (end < length && /\w/.test(source[end])) {
				end++;
			}
			tokens.push({ type: 'name', value: source.slice(index + 2, end) });
			index = end;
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
		if (char === ':' && source[index + 1] === ':') {
			tokens.push({ type: 'punct', value: '::' });
			index += 2;
			continue;
		}
		if (!/\s/.test(char)) {
			tokens.push({ type: 'punct', value: char });
		}
		index++;
	}
	return tokens;
}

function isPunct(token: Token | undefined, value: string): boolean {
	return token?.type === 'punct' && token.value === value;
}

/**
 * The paths a `use` tree names, `{ }` expanded: `a::{b, c::d as e, self, *}` is `a::b`, `a::c::d`,
 * `a`, `a`. Returns the paths and the index just past the tree.
 */
function readUseTree(tokens: readonly Token[], start: number, prefix: readonly string[]): { paths: string[][]; end: number } {
	const paths: string[][] = [];
	const path = [...prefix];
	let index = start;
	if (isPunct(tokens[index], '::')) {
		index++; // a leading `::` means the extern prelude
	}
	while (index < tokens.length) {
		const token = tokens[index];
		if (token.type === 'name') {
			if (token.value !== 'self' || path.length === 0) {
				path.push(token.value);
			}
			index++;
			if (isPunct(tokens[index], '::')) {
				index++;
				continue;
			}
			if (tokens[index]?.value === 'as') {
				index += 2; // the alias
			}
			break;
		}
		if (isPunct(token, '*')) {
			index++;
			break;
		}
		if (isPunct(token, '{')) {
			index++;
			while (index < tokens.length && !isPunct(tokens[index], '}')) {
				const inner = readUseTree(tokens, index, path);
				paths.push(...inner.paths);
				index = inner.end;
				if (isPunct(tokens[index], ',')) {
					index++;
				}
			}
			return { paths, end: index + 1 };
		}
		break;
	}
	if (path.length > 0) {
		paths.push(path);
	}
	return { paths, end: index };
}

/** Reads `name(::name)*` from `start`. */
function readPath(tokens: readonly Token[], start: number): string[] {
	const path: string[] = [];
	let index = start;
	while (tokens[index]?.type === 'name') {
		path.push(tokens[index].value);
		if (!isPunct(tokens[index + 1], '::')) {
			break;
		}
		index += 2;
	}
	return path;
}

/** `mod x;` declarations, `use` trees, `extern crate`, and `crate::`/`super::` paths written in code. */
export function extractRust(source: string): ExtractedFile {
	const tokens = tokenize(source);
	const imports: RawImport[] = [];
	const seen = new Set<string>();
	const add = (kind: 'mod' | 'use', specifier: string) => {
		const key = `${kind} ${specifier}`;
		if (!seen.has(key)) {
			seen.add(key);
			imports.push({ specifier, kind, typeOnly: false });
		}
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'name' || isPunct(tokens[index - 1], '::')) {
			continue;
		}
		if (token.value === 'mod' && tokens[index + 1]?.type === 'name' && isPunct(tokens[index + 2], ';')) {
			add('mod', tokens[index + 1].value);
			index += 2;
			continue;
		}
		if (token.value === 'use' && !isPunct(tokens[index - 1], '.')) {
			const tree = readUseTree(tokens, index + 1, []);
			for (const path of tree.paths) {
				add('use', path.join('::'));
			}
			index = Math.max(index, tree.end - 1);
			continue;
		}
		if (token.value === 'extern' && tokens[index + 1]?.value === 'crate' && tokens[index + 2]?.type === 'name') {
			add('use', tokens[index + 2].value);
			index += 2;
			continue;
		}
		if ((token.value === 'crate' || token.value === 'super') && isPunct(tokens[index + 1], '::')) {
			const path = readPath(tokens, index);
			add('use', path.join('::'));
			index += path.length * 2 - 2;
		}
	}
	return { imports };
}

interface Crate {
	/** The name `use` reaches it by: the lib name, else the package name with `-` as `_`. */
	readonly name: string;
	readonly dir: string;
	readonly lib?: string;
	readonly roots: readonly string[];
}

interface CargoToml {
	name?: string;
	libName?: string;
	libPath?: string;
	/** `path` of each `[[bin]]`, `[[test]]`, `[[example]]` and `[[bench]]`: crate roots outside the usual places. */
	targetPaths: string[];
}

const TARGET_SECTIONS = new Set(['bin', 'test', 'example', 'bench']);

/** `[package] name`, `[lib] name`/`path` and the targets' paths out of a Cargo.toml, read line by line. */
export function readCargoToml(text: string): CargoToml {
	const result: CargoToml = { targetPaths: [] };
	let section = '';
	for (const line of text.split(/\r?\n/)) {
		const header = /^\s*\[\[?([^\]]+)\]\]?/.exec(line);
		if (header) {
			section = header[1].trim();
			continue;
		}
		const entry = /^\s*(name|path)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
		if (!entry) {
			continue;
		}
		const value = entry[2] ?? entry[3]; // a basic string or a literal one
		if (section === 'package' && entry[1] === 'name') {
			result.name = value;
		} else if (section === 'lib' && entry[1] === 'name') {
			result.libName = value;
		} else if (section === 'lib' && entry[1] === 'path') {
			result.libPath = value;
		} else if (TARGET_SECTIONS.has(section) && entry[1] === 'path') {
			result.targetPaths.push(value);
		}
	}
	return result;
}

/** Where the modules a file declares live: beside it for a crate root or a mod.rs, else in a folder named after it. */
function childDir(file: string, isRoot: boolean): string {
	const base = baseOf(file);
	if (isRoot || base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') {
		return dirOf(file);
	}
	return joinPath(dirOf(file), base.replace(/\.rs$/, ''));
}

export function createRustResolver(project: Project): Resolver {
	const files = project.files;
	const crates: Crate[] = [];
	for (const [id, text] of project.configs) {
		if (baseOf(id) !== 'Cargo.toml') {
			continue;
		}
		const cargo = readCargoToml(text);
		if (!cargo.name) {
			continue; // a virtual workspace manifest
		}
		const dir = dirOf(id);
		const lib = cargo.libPath ? normalizePath(joinPath(dir, cargo.libPath)) : joinPath(dir, 'src/lib.rs');
		const roots: string[] = [];
		if (lib && files.has(lib)) {
			roots.push(lib);
		}
		const main = joinPath(dir, 'src/main.rs');
		if (files.has(main)) {
			roots.push(main);
		}
		for (const target of cargo.targetPaths) {
			const path = normalizePath(joinPath(dir, target));
			if (path && files.has(path)) {
				roots.push(path);
			}
		}
		for (const file of files) {
			if (!file.endsWith('.rs') || !file.startsWith(dir === '' ? '' : `${dir}/`)) {
				continue;
			}
			const relative = dir === '' ? file : file.slice(dir.length + 1);
			// each of these is a crate of its own: binaries, integration tests, examples, benchmarks, the build script
			if (/^(?:src\/bin|tests|examples|benches)\/[^/]+\.rs$/.test(relative) || /^(?:src\/bin|examples)\/[^/]+\/main\.rs$/.test(relative) || relative === 'build.rs') {
				roots.push(file);
			}
		}
		crates.push({ name: (cargo.libName ?? cargo.name).replace(/-/g, '_'), dir, lib: lib && files.has(lib) ? lib : undefined, roots });
	}

	// The module tree: for each file reached from a crate root, which root and which module path.
	const moduleOf = new Map<string, { root: string; path: readonly string[] }>();
	const fileOf = new Map<string, string>(); // `${root}|a::b` -> file
	const childFile = (parent: string, name: string): string | undefined => {
		const dir = childDir(parent, moduleOf.get(parent)?.path.length === 0);
		return [joinPath(dir, `${name}.rs`), joinPath(dir, `${name}/mod.rs`)].find(candidate => files.has(candidate));
	};
	for (const crate of crates) {
		for (const root of crate.roots) {
			if (moduleOf.has(root)) {
				continue;
			}
			moduleOf.set(root, { root, path: [] });
			fileOf.set(`${root}|`, root);
			const queue = [root];
			while (queue.length > 0) {
				const parent = queue.shift()!;
				const parentPath = moduleOf.get(parent)!.path;
				for (const raw of project.extracted.get(parent)?.imports ?? []) {
					if (raw.kind !== 'mod') {
						continue;
					}
					const child = childFile(parent, raw.specifier);
					if (child && !moduleOf.has(child)) {
						const path = [...parentPath, raw.specifier];
						moduleOf.set(child, { root, path });
						fileOf.set(`${root}|${path.join('::')}`, child);
						queue.push(child);
					}
				}
			}
		}
	}
	const crateByName = new Map(crates.filter(crate => crate.lib).map(crate => [crate.name, crate.lib!]));

	/** The file of the deepest module `path` names under `root`, walking down from `base`. */
	const deepest = (root: string, base: readonly string[], rest: readonly string[]): string | undefined => {
		for (let take = rest.length; take >= 0; take--) {
			const file = fileOf.get(`${root}|${[...base, ...rest.slice(0, take)].join('::')}`);
			if (file) {
				return file;
			}
		}
		return undefined;
	};

	return (fromPath: string, raw: RawImport): readonly string[] => {
		if (raw.kind === 'mod') {
			const child = childFile(fromPath, raw.specifier);
			return child ? [child] : [];
		}
		const segments = raw.specifier.split('::');
		const here = moduleOf.get(fromPath);
		const first = segments[0];
		if (first === 'crate' || first === 'self' || first === 'super') {
			if (!here) {
				return [];
			}
			let base: readonly string[] = first === 'crate' ? [] : here.path;
			let index = first === 'crate' || first === 'self' ? 1 : 0;
			while (segments[index] === 'super') {
				if (base.length === 0) {
					return [];
				}
				base = base.slice(0, -1);
				index++;
			}
			const found = deepest(here.root, base, segments.slice(index));
			return found ? [found] : [];
		}
		const otherCrate = crateByName.get(first);
		if (otherCrate) {
			const found = deepest(otherCrate, [], segments.slice(1));
			return found ? [found] : [];
		}
		// Since the 2018 edition a `use` may start from a child of the current module.
		if (here && fileOf.has(`${here.root}|${[...here.path, first].join('::')}`)) {
			const found = deepest(here.root, here.path, segments);
			return found ? [found] : [];
		}
		return [];
	};
}
