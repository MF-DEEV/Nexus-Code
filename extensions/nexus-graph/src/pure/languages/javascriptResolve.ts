/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where a JavaScript or TypeScript import points inside the workspace. In order: a relative path,
// a `#name` from package.json `imports`, a tsconfig/jsconfig `paths` alias or `baseUrl`, a package
// a workspace declares (npm, yarn and pnpm workspaces). Anything else is a package from outside and
// makes no edge, even when a folder of the same name happens to be in the workspace.

import { globMatcher } from '../glob';
import { parseJsonc } from '../jsonc';
import { normalizePath, probeFile, resolveRelative } from '../resolve';
import { ancestors, baseOf, dirOf, joinPath, Project, RawImport, Resolver } from './types';

const TSCONFIG_NAME = /^(?:tsconfig(?:\..+)?|jsconfig)\.json$/;

/**
 * Export conditions, most wanted first. `source` points at the code itself where a package says so;
 * `types` comes last because it usually names a declaration file in `dist`.
 */
const CONDITIONS = ['source', 'import', 'module', 'default', 'require', 'node', 'browser', 'types'];

/** Folders a package builds into. A target inside one is looked for again in `src`, where the code is. */
const OUTPUT_DIRS = new Set(['dist', 'lib', 'build', 'out', 'esm', 'cjs', 'es', 'types', 'dts']);

const OUTPUT_EXTENSION = /\.(?:d\.[mc]?ts|[mc]?js|jsx)$/;

interface CompilerPaths {
	/** Where `paths` targets resolve from. */
	readonly pathsBase?: string;
	readonly paths?: readonly (readonly [string, readonly string[]])[];
	readonly baseUrl?: string;
}

interface PackageJson {
	readonly dir: string;
	readonly json: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The tsconfig's `baseUrl` and `paths`, following `extends` within the workspace. */
function readCompilerPaths(id: string, configs: ReadonlyMap<string, string>, seen: Set<string>): CompilerPaths {
	const text = configs.get(id);
	if (text === undefined || seen.has(id)) {
		return {};
	}
	seen.add(id);
	const json = parseJsonc(text);
	if (!json) {
		return {};
	}
	const dir = dirOf(id);
	let baseUrl: string | undefined;
	let paths: CompilerPaths['paths'];
	let pathsDir: string | undefined;

	const parents = typeof json.extends === 'string' ? [json.extends] : Array.isArray(json.extends) ? json.extends.filter((value): value is string => typeof value === 'string') : [];
	for (const parent of parents) {
		if (!parent.startsWith('.')) {
			continue; // a published base config such as @tsconfig/node20: no paths of this workspace in it
		}
		const target = normalizePath(joinPath(dir, parent));
		if (target === undefined) {
			continue;
		}
		const inherited = readCompilerPaths(configs.has(target) ? target : `${target}.json`, configs, seen);
		baseUrl = inherited.baseUrl ?? baseUrl;
		if (inherited.paths) {
			paths = inherited.paths;
			pathsDir = inherited.pathsBase;
		}
	}

	const options = isRecord(json.compilerOptions) ? json.compilerOptions : {};
	if (typeof options.baseUrl === 'string') {
		baseUrl = normalizePath(joinPath(dir, options.baseUrl)) ?? baseUrl;
	}
	if (isRecord(options.paths)) {
		paths = Object.entries(options.paths).map(([pattern, targets]) => [pattern, Array.isArray(targets) ? targets.filter((value): value is string => typeof value === 'string') : []] as const);
		pathsDir = dir;
	}
	// TypeScript resolves `paths` against `baseUrl` when there is one, else against the file declaring them.
	return { baseUrl, paths, pathsBase: baseUrl ?? pathsDir };
}

/** The part of `specifier` a pattern's `*` stands for, or undefined when it does not match. */
function matchStar(pattern: string, specifier: string): string | undefined {
	const star = pattern.indexOf('*');
	if (star < 0) {
		return pattern === specifier ? '' : undefined;
	}
	const prefix = pattern.slice(0, star);
	const suffix = pattern.slice(star + 1);
	if (specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
		return specifier.slice(prefix.length, specifier.length - suffix.length);
	}
	return undefined;
}

/** The patterns of a map that match, best first: an exact key, then the longest prefix before `*`. */
function bestMatches<T>(entries: readonly (readonly [string, T])[], specifier: string): { value: T; star: string }[] {
	const matches: { value: T; star: string; rank: number }[] = [];
	for (const [pattern, value] of entries) {
		const star = matchStar(pattern, specifier);
		if (star !== undefined) {
			matches.push({ value, star, rank: pattern.includes('*') ? pattern.indexOf('*') : Number.MAX_SAFE_INTEGER });
		}
	}
	return matches.sort((a, b) => b.rank - a.rank);
}

/** Every path an export or import target can mean, by condition preference. */
function targetsOf(value: unknown): string[] {
	if (typeof value === 'string') {
		return [value];
	}
	if (Array.isArray(value)) {
		return value.flatMap(targetsOf);
	}
	if (!isRecord(value)) {
		return [];
	}
	const ordered = [...CONDITIONS.filter(condition => Object.hasOwn(value, condition)), ...Object.keys(value).filter(key => !CONDITIONS.includes(key))];
	return ordered.flatMap(condition => targetsOf(value[condition]));
}

/** Of the folders a name is declared in, the one sharing the longest path with the importer. */
function closest(dirs: readonly string[] | undefined, fromPath: string): string | undefined {
	if (!dirs || dirs.length <= 1) {
		return dirs?.[0];
	}
	const shared = (dir: string) => {
		const a = dir.split('/');
		const b = fromPath.split('/');
		let count = 0;
		while (count < a.length && count < b.length && a[count] === b[count]) {
			count++;
		}
		return count;
	};
	return [...dirs].sort((x, y) => shared(y) - shared(x))[0];
}

/** The member globs of a pnpm-workspace.yaml: the items of its `packages:` list. */
export function pnpmWorkspacePackages(text: string): string[] {
	const globs: string[] = [];
	let inPackages = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^packages\s*:/.test(line)) {
			inPackages = true;
			continue;
		}
		if (inPackages && /^\S/.test(line)) {
			break;
		}
		const item = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line);
		if (inPackages && item) {
			globs.push(item[1]);
		}
	}
	return globs;
}

/**
 * Whether a folder is a member of a workspace some package.json `workspaces` or pnpm-workspace.yaml
 * declares. A `!` glob takes members back out, as both tools have it.
 */
function workspaceMembers(configs: ReadonlyMap<string, string>, packageByDir: ReadonlyMap<string, PackageJson>): (dir: string) => boolean {
	const declarations: { root: string; include: ((path: string) => boolean)[]; exclude: ((path: string) => boolean)[] }[] = [];
	const declare = (root: string, globs: readonly unknown[]) => {
		const include: ((path: string) => boolean)[] = [];
		const exclude: ((path: string) => boolean)[] = [];
		for (const glob of globs) {
			if (typeof glob === 'string' && glob !== '') {
				const negated = glob.startsWith('!');
				const pattern = glob.replace(/^!/, '').replace(/^\.\//, '').replace(/\/$/, '');
				(negated ? exclude : include).push(globMatcher(pattern));
			}
		}
		declarations.push({ root, include, exclude });
	};
	for (const { dir, json } of packageByDir.values()) {
		const workspaces = Array.isArray(json.workspaces) ? json.workspaces : isRecord(json.workspaces) && Array.isArray(json.workspaces.packages) ? json.workspaces.packages : undefined;
		if (workspaces) {
			declare(dir, workspaces);
		}
	}
	for (const [id, text] of configs) {
		if (baseOf(id) === 'pnpm-workspace.yaml') {
			declare(dirOf(id), pnpmWorkspacePackages(text));
		}
	}
	return dir => declarations.some(({ root, include, exclude }) => {
		if (root !== '' && dir !== root && !dir.startsWith(`${root}/`)) {
			return false;
		}
		const relative = root === '' ? dir : dir.slice(root.length + 1);
		return include.some(matches => matches(relative)) && !exclude.some(matches => matches(relative));
	});
}

export function createJavaScriptResolver(project: Project): Resolver {
	const files = project.files;
	const compilerPathsByDir = new Map<string, CompilerPaths[]>();
	const packageByDir = new Map<string, PackageJson>();
	/** Every declared member of a workspace with that name; more than one in copies of a repository. */
	const packageDirsByName = new Map<string, string[]>();

	const tsconfigIds = [...project.configs.keys()].filter(id => TSCONFIG_NAME.test(baseOf(id))).sort((a, b) => {
		// tsconfig.json speaks for its folder before tsconfig.app.json does
		const rank = (id: string) => baseOf(id) === 'tsconfig.json' ? 0 : baseOf(id) === 'jsconfig.json' ? 1 : 2;
		return rank(a) - rank(b) || a.localeCompare(b);
	});
	for (const id of tsconfigIds) {
		const paths = readCompilerPaths(id, project.configs, new Set());
		const dir = dirOf(id);
		const list = compilerPathsByDir.get(dir) ?? [];
		list.push(paths);
		compilerPathsByDir.set(dir, list);
	}
	for (const [id, text] of project.configs) {
		if (baseOf(id) !== 'package.json') {
			continue;
		}
		const json = parseJsonc(text);
		if (!json) {
			continue;
		}
		const dir = dirOf(id);
		packageByDir.set(dir, { dir, json });
	}
	const members = workspaceMembers(project.configs, packageByDir);
	for (const { dir, json } of packageByDir.values()) {
		if (typeof json.name === 'string' && json.name !== '' && members(dir)) {
			const dirs = packageDirsByName.get(json.name) ?? [];
			dirs.push(dir);
			packageDirsByName.set(json.name, dirs);
		}
	}

	const nearest = <T>(map: ReadonlyMap<string, T>, fromPath: string): T | undefined => {
		for (const dir of ancestors(dirOf(fromPath))) {
			const found = map.get(dir);
			if (found !== undefined) {
				return found;
			}
		}
		return undefined;
	};

	const probe = (path: string | undefined): string | undefined => path === undefined ? undefined : probeFile(path, files);

	// A target as a package declares it, else the source it was built from.
	const sourceFor = (dir: string, target: string): string | undefined => {
		const direct = probe(normalizePath(joinPath(dir, target)));
		if (direct) {
			return direct;
		}
		const segments = target.replace(/^\.\//, '').split('/');
		while (segments.length > 1 && OUTPUT_DIRS.has(segments[0])) {
			segments.shift();
		}
		const rest = segments.join('/').replace(OUTPUT_EXTENSION, '');
		return probe(normalizePath(joinPath(dir, `src/${rest}`))) ?? probe(normalizePath(joinPath(dir, rest)));
	};

	const resolvePackage = (fromPath: string, specifier: string): string | undefined => {
		const segments = specifier.split('/');
		const nameLength = specifier.startsWith('@') ? 2 : 1;
		const name = segments.slice(0, nameLength).join('/');
		const subpath = segments.slice(nameLength).join('/');
		const dir = closest(packageDirsByName.get(name), fromPath);
		if (dir === undefined) {
			return undefined;
		}
		const json = packageByDir.get(dir)!.json;
		if (json.exports !== undefined) {
			const exportsMap = isRecord(json.exports) && Object.keys(json.exports).some(key => key.startsWith('.')) ? json.exports : { '.': json.exports };
			for (const match of bestMatches(Object.entries(exportsMap), subpath ? `./${subpath}` : '.')) {
				for (const target of targetsOf(match.value)) {
					const found = sourceFor(dir, target.replace(/\*/g, match.star));
					if (found) {
						return found;
					}
				}
			}
		}
		if (subpath) {
			return probe(normalizePath(joinPath(dir, subpath))) ?? probe(normalizePath(joinPath(dir, `src/${subpath}`))) ?? sourceFor(dir, subpath);
		}
		for (const field of ['source', 'module', 'main', 'types', 'typings']) {
			const target = json[field];
			const found = typeof target === 'string' ? sourceFor(dir, target) : undefined;
			if (found) {
				return found;
			}
		}
		return probe(joinPath(dir, 'src')) ?? probe(dir);
	};

	const resolveHashImport = (fromPath: string, specifier: string): string | undefined => {
		const owner = nearest(packageByDir, fromPath);
		if (!owner || !isRecord(owner.json.imports)) {
			return undefined;
		}
		for (const match of bestMatches(Object.entries(owner.json.imports), specifier)) {
			for (const target of targetsOf(match.value)) {
				const expanded = target.replace(/\*/g, match.star);
				const found = expanded.startsWith('.') ? sourceFor(owner.dir, expanded) : resolvePackage(fromPath, expanded);
				if (found) {
					return found;
				}
			}
		}
		return undefined;
	};

	const resolveAlias = (fromPath: string, specifier: string): string | undefined => {
		for (const config of nearest(compilerPathsByDir, fromPath) ?? []) {
			if (config.paths && config.pathsBase !== undefined) {
				for (const match of bestMatches(config.paths, specifier)) {
					for (const target of match.value) {
						const found = probe(normalizePath(joinPath(config.pathsBase, target.replace(/\*/g, match.star))));
						if (found) {
							return found;
						}
					}
				}
			}
			if (config.baseUrl !== undefined) {
				const found = probe(normalizePath(joinPath(config.baseUrl, specifier)));
				if (found) {
					return found;
				}
			}
		}
		return undefined;
	};

	// Everything but a relative import resolves the same from anywhere in one folder.
	const memo = new Map<string, string | undefined>();
	return (fromPath: string, raw: RawImport): readonly string[] => {
		const specifier = raw.specifier;
		if (specifier.startsWith('.')) {
			const found = resolveRelative(fromPath, specifier, files);
			return found ? [found] : [];
		}
		if (specifier === '' || specifier.startsWith('/') || specifier.includes(':')) {
			return []; // an absolute path, or node:fs, https://...
		}
		const key = `${dirOf(fromPath)}\u0000${specifier}`;
		let found = memo.get(key);
		if (!memo.has(key)) {
			found = specifier.startsWith('#')
				? resolveHashImport(fromPath, specifier)
				: resolveAlias(fromPath, specifier) ?? resolvePackage(fromPath, specifier);
			memo.set(key, found);
		}
		return found ? [found] : [];
	};
}
