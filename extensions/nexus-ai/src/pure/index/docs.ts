/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The documentation of what a project depends on, as it is already on disk.
//
// Nothing is fetched. A package that is installed carries its own documentation in two places: the
// prose its authors ship (a README, sometimes a `docs/` folder) and the declarations its types are
// written in, whose doc comments are the API reference - which for a library like zod is where the
// documentation actually is, its README being six kilobytes that point at a website. So a package's
// documentation is its README, its docs, and the declaration files reachable from its types entry,
// followed through their relative re-exports the way the compiler would follow them. Everything in
// here decides; nothing in here reads, which is what lets every rule be a test.

/** More than this many packages and the index is of the lock file, not of what the project uses. */
export const MOST_PACKAGES = 60;
/** Per package: enough for the public surface of a large library, not for all of `typescript`. */
export const MOST_PACKAGE_FILES = 40;
export const MOST_PACKAGE_BYTES = 1024 * 1024;

/** One package as its manifest describes it, as much of it as this file reads. */
export interface PackageManifest {
	readonly name?: unknown;
	readonly version?: unknown;
	readonly types?: unknown;
	readonly typings?: unknown;
	readonly main?: unknown;
	readonly exports?: unknown;
	readonly dependencies?: unknown;
	readonly devDependencies?: unknown;
}

/**
 * What the project depends on, the runtime dependencies first: those are what its code calls, where
 * a dev dependency is as often a linter as a library. A name that could not be a package name is
 * dropped rather than joined onto a path.
 */
export function dependencyNames(manifest: PackageManifest | undefined): string[] {
	const names: string[] = [];
	for (const field of [manifest?.dependencies, manifest?.devDependencies]) {
		if (!field || typeof field !== 'object' || Array.isArray(field)) {
			continue;
		}
		for (const name of Object.keys(field).sort()) {
			if (/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name) && !names.includes(name)) {
				names.push(name);
			}
		}
	}
	return names;
}

/** What an installed package is called in the index: its name and its version, as npm says them. */
export function packageIdentity(name: string, manifest: PackageManifest | undefined): string {
	return `${name}@${typeof manifest?.version === 'string' ? manifest.version : '?'}`;
}

/**
 * Where a package's types start, relative to the package.
 *
 * `types`, then `typings`, then the `types` condition of its `.` export (however deeply it is
 * nested under `import`/`require`), then the declaration beside its `main`, then an `index.d.ts`
 * beside the manifest if there is one.
 */
export function typesEntry(manifest: PackageManifest | undefined, has: (path: string) => boolean): string | undefined {
	// `main` last: a package that declares no types at all but ships `out/index.d.ts` beside its
	// `out/index.js` is read by the compiler through exactly that.
	for (const written of [manifest?.types, manifest?.typings, exportedTypes(manifest?.exports), manifest?.main]) {
		if (typeof written !== 'string' || !written.trim()) {
			continue;
		}
		// Written as the compiler reads it, extension or none: `"types": "index"` and
		// `"typings": "./lib/umd/index"` both mean a declaration beside that name. One that names
		// nothing the package has gives way to the next, rather than ending the search.
		const path = clean(written);
		const found = has(path) ? path : resolveDeclaration('', `./${path}`, has);
		if (found) {
			return found;
		}
	}
	return has('index.d.ts') ? 'index.d.ts' : undefined;
}

function exportedTypes(exports: unknown): string | undefined {
	const root = exports && typeof exports === 'object' ? (exports as { readonly [key: string]: unknown })['.'] ?? exports : undefined;
	const walk = (node: unknown, depth: number): string | undefined => {
		if (!node || typeof node !== 'object' || depth > 4) {
			return undefined;
		}
		const entries = node as { readonly [key: string]: unknown };
		if (typeof entries['types'] === 'string') {
			return entries['types'];
		}
		for (const key of ['import', 'require', 'default', 'node']) {
			const found = walk(entries[key], depth + 1);
			if (found) {
				return found;
			}
		}
		return undefined;
	};
	return walk(root, 0);
}

/** A declaration file, whichever module flavour it declares. */
export function isDeclaration(path: string): boolean {
	return /\.d\.[cm]?ts$/i.test(path);
}

/** The README at the top of a package, whatever its case. Never one buried in a fixture. */
export function isReadme(path: string): boolean {
	return /^readme(?:\.(?:md|markdown))?$/i.test(path);
}

/** Prose the authors put in `docs/`. */
export function isDocsPage(path: string): boolean {
	return /^docs?\/.+\.(?:md|markdown)$/i.test(path);
}

/**
 * The relative modules a declaration file hands on: `export * from './x'`, `export { a } from '../y'`,
 * `import * as z from './z'`, `import('./w')` and a triple-slash reference path. Only relative ones - another package's declarations are that
 * package's documentation, and it is in the list in its own right if the project depends on it.
 */
export function relativeImportsOf(text: string): string[] {
	const found: string[] = [];
	const add = (spec: string | undefined) => {
		if (spec && !found.includes(spec)) {
			found.push(spec);
		}
	};
	for (const match of text.matchAll(/\b(?:from\s+|import\s*\(\s*)(?<quote>["'])(?<spec>\.{1,2}\/[^"']+)\k<quote>/g)) {
		add(match.groups?.spec);
	}
	// `/// <reference path="assert.d.ts" />` is how `@types/node` is put together - its index is
	// nothing but these - and the path is relative whether or not it says so.
	for (const match of text.matchAll(/^\/\/\/\s*<reference\s+path\s*=\s*(?<quote>["'])(?<path>[^"']+)\k<quote>/gm)) {
		const path = match.groups?.path;
		add(path && (path.startsWith('.') ? path : `./${path}`));
	}
	return found;
}

/**
 * Which declaration file a relative specifier means, from the file it is written in, among the
 * files the package has. `./external.cjs` from a `.d.cts` is `./external.d.cts` (or `.d.ts`), a bare
 * `./types` is `./types.d.ts` or `./types/index.d.ts` - the compiler's own lookup, as far as a
 * declaration needs it.
 */
export function resolveDeclaration(from: string, spec: string, has: (path: string) => boolean): string | undefined {
	const joined = join(dirname(from), spec);
	const stem = joined.replace(/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i, '');
	const flavour = /\.cjs$/i.test(spec) ? ['.d.cts', '.d.ts'] : /\.mjs$/i.test(spec) ? ['.d.mts', '.d.ts'] : ['.d.ts', '.d.cts', '.d.mts'];
	const candidates = [
		...(isDeclaration(joined) ? [joined] : []),
		...flavour.map(ext => `${stem}${ext}`),
		...flavour.map(ext => `${joined}/index${ext}`),
	];
	return candidates.find(has);
}

/**
 * The files of one package worth indexing, in the order they are worth having, before sizes.
 *
 * The README first, then the `docs/` pages nearest the top, then the declarations reachable from the
 * types entry, breadth first - the entry's own re-exports before theirs, which is the order a
 * reader of the API would meet them in. `read` hands back a declaration file's text, so its imports
 * can be followed; a file that cannot be read ends that branch and nothing else.
 */
export async function packageDocs(listing: readonly string[], manifest: PackageManifest | undefined, read: (path: string) => Promise<string | undefined>, most = MOST_PACKAGE_FILES): Promise<string[]> {
	const has = new Set(listing);
	const chosen: string[] = [];
	const add = (path: string) => {
		if (chosen.length < most && !chosen.includes(path)) {
			chosen.push(path);
		}
	};
	listing.filter(isReadme).sort((a, b) => a.length - b.length).slice(0, 1).forEach(add);
	// At most half the files: a package with a big `docs/` folder would otherwise spend its whole
	// share on prose and never reach the declarations, which are the API.
	listing.filter(isDocsPage)
		.sort((a, b) => depth(a) - depth(b) || a.length - b.length || a.localeCompare(b))
		.slice(0, Math.floor(most / 2))
		.forEach(add);
	const entry = typesEntry(manifest, path => has.has(path));
	const queue = entry && has.has(entry) ? [entry] : [];
	const seen = new Set(queue);
	while (queue.length && chosen.length < most) {
		const path = queue.shift()!;
		add(path);
		const text = await read(path);
		if (text === undefined) {
			continue;
		}
		for (const spec of relativeImportsOf(text)) {
			const next = resolveDeclaration(path, spec, one => has.has(one));
			if (next && !seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return chosen;
}

/** Which package an index path belongs to: the longest name it starts with. */
export function packageOf(path: string, names: readonly string[]): string | undefined {
	let best: string | undefined;
	for (const name of names) {
		if (path.startsWith(`${name}/`) && (!best || name.length > best.length)) {
			best = name;
		}
	}
	return best;
}

/** Why `@docs` had nothing to read. Only some of the four are the reader's to fix. */
export type NothingToRead = 'no-manifest' | 'no-dependencies' | 'not-installed' | 'nothing-documented';

/**
 * Which of the four it was. A reason rather than a sentence, because the sentence is shown to the
 * reader and is written - and translated - where the editor is.
 */
export function nothingToRead(state: { readonly manifests: number; readonly dependencies: number; readonly installed: number }): NothingToRead {
	if (state.manifests === 0) {
		return 'no-manifest';
	}
	if (state.dependencies === 0) {
		return 'no-dependencies';
	}
	return state.installed === 0 ? 'not-installed' : 'nothing-documented';
}

function clean(path: string): string {
	return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function dirname(path: string): string {
	const at = path.lastIndexOf('/');
	return at < 0 ? '' : path.slice(0, at);
}

/** Joins a relative specifier onto a folder, resolving `.` and `..`, never climbing out of the package. */
function join(folder: string, spec: string): string {
	const parts = folder ? folder.split('/') : [];
	for (const part of spec.split('/')) {
		if (part === '..') {
			parts.pop();
		} else if (part && part !== '.') {
			parts.push(part);
		}
	}
	return parts.join('/');
}

function depth(path: string): number {
	return (path.match(/\//g) ?? []).length;
}
