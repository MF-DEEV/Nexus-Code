/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What every language the analyzer reads has to provide. Free of vscode so each language's
// lexer and resolver can be unit tested on strings and sets of paths.

import { EdgeKind } from '../graph';

/** One import as the source wrote it, before anything is resolved. */
export interface RawImport {
	readonly specifier: string;
	readonly kind: EdgeKind;
	/** Only types cross this import, so nothing of it exists at run time. */
	readonly typeOnly: boolean;
	/** Python's `from a import b, c`: the names, each of which may be a submodule of `a`. */
	readonly names?: readonly string[];
}

/** What reading one file gave. Kept per file between analyses, so a change re-reads only that file. */
export interface ExtractedFile {
	readonly imports: readonly RawImport[];
	/** The file's own declared namespace where the language has one: Java's `package`. */
	readonly namespace?: string;
}

/** Everything a resolver may look at. Paths are node-style ids: workspace-relative, forward slashes. */
export interface Project {
	/** Every source file found, in every language. */
	readonly files: ReadonlySet<string>;
	/** The text of every configuration file found (tsconfig, package.json, go.mod, Cargo.toml...). */
	readonly configs: ReadonlyMap<string, string>;
	/** What was read out of each source file. */
	readonly extracted: ReadonlyMap<string, ExtractedFile>;
}

/** Turns one import of one file into the files it names. Empty when it names nothing in the workspace. */
export type Resolver = (fromPath: string, raw: RawImport) => readonly string[];

export interface LanguageSupport {
	readonly id: string;
	/** Lower-case, with the dot. */
	readonly extensions: readonly string[];
	/** Basename globs of the files that configure how this language resolves (`tsconfig*.json`, `go.mod`). */
	readonly configFiles: readonly string[];
	extract(content: string, path: string): ExtractedFile;
	createResolver(project: Project): Resolver;
	/** The node a file belongs to, when that is not the file itself (a Go file belongs to its package). */
	nodeOf?(path: string): string;
}

/** The directory part of a node-style path; '' at the root. */
export function dirOf(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash < 0 ? '' : path.slice(0, slash);
}

/** `dir/name`, or `name` at the root. */
export function joinPath(dir: string, name: string): string {
	return dir === '' ? name : `${dir}/${name}`;
}

/** The last segment of a node-style path. */
export function baseOf(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

/** The directories from `dir` up to the root, nearest first, ending with ''. */
export function ancestors(dir: string): string[] {
	const result: string[] = [];
	let current = dir;
	while (current !== '') {
		result.push(current);
		current = dirOf(current);
	}
	result.push('');
	return result;
}

/** Of several paths a name could mean, the one sharing the most folders with the importer. */
export function closest(paths: readonly string[] | undefined, fromPath: string): string | undefined {
	if (!paths || paths.length <= 1) {
		return paths?.[0];
	}
	const shared = (path: string) => {
		const a = path.split('/');
		const b = fromPath.split('/');
		let count = 0;
		while (count < a.length && count < b.length && a[count] === b[count]) {
			count++;
		}
		return count;
	};
	return [...paths].sort((x, y) => shared(y) - shared(x))[0];
}
