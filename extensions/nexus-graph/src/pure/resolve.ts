/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Module resolution for the dependency analyzer. Deliberately free of any vscode import so it
// can be unit tested outside the extension host.

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

/** Resolves a relative specifier against the set of known files. Returns undefined when unresolved. */
export function resolveRelative(fromPath: string, specifier: string, knownFiles: ReadonlySet<string>): string | undefined {
	const fromDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
	const base = normalizePath(fromDir === '' ? specifier : `${fromDir}/${specifier}`);
	return base === undefined ? undefined : probeFile(base, knownFiles);
}

/**
 * The file a module path names, the way TypeScript and bundlers look for it: as written, with each
 * extension added, an ESM `.js` meaning its `.ts` source, then the directory's index file.
 */
export function probeFile(base: string, knownFiles: ReadonlySet<string>): string | undefined {
	const candidates: string[] = [base];
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(base + extension);
	}
	// ESM-style '.js' specifiers frequently point at '.ts'/'.tsx' sources
	const esm = /\.(js|mjs|cjs|jsx)$/.exec(base);
	if (esm) {
		const stem = base.slice(0, -esm[0].length);
		candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.d.ts`);
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(base === '' ? `index${extension}` : `${base}/index${extension}`);
	}

	for (const candidate of candidates) {
		if (knownFiles.has(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

/** Collapses './' and '../' segments in a posix-style path. Returns undefined when escaping the workspace root. */
export function normalizePath(rawPath: string): string | undefined {
	const output: string[] = [];
	for (const segment of rawPath.split('/')) {
		if (segment === '' || segment === '.') {
			continue;
		}
		if (segment === '..') {
			if (output.length === 0) {
				return undefined;
			}
			output.pop();
		} else {
			output.push(segment);
		}
	}
	return output.join('/');
}
