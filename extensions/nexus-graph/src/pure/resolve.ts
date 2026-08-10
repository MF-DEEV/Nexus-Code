/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Module resolution for the dependency analyzer. Deliberately free of any vscode import so it
// can be unit tested outside the extension host.

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

const IMPORT_PATTERNS = [
	/\bimport\s+(?:[^'"()]*?from\s+)?['"]([^'"\n]+)['"]/g,   // import x from '...'; import '...'
	/\bexport\s+[^'"()\n]*?from\s+['"]([^'"\n]+)['"]/g,      // export { x } from '...'
	/\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g,                 // require('...')
	/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g,                  // import('...')
];

/** Every relative module specifier mentioned by the source, in first-seen order. */
export function extractSpecifiers(content: string): string[] {
	const specifiers: string[] = [];
	for (const pattern of IMPORT_PATTERNS) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(content)) !== null) {
			if (match[1].startsWith('.')) { // only relative specifiers resolve to workspace files
				specifiers.push(match[1]);
			}
		}
	}
	return specifiers;
}

/** Resolves a relative specifier against the set of known files. Returns undefined when unresolved. */
export function resolveRelative(fromPath: string, specifier: string, knownFiles: ReadonlySet<string>): string | undefined {
	const fromDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
	const base = normalizePath(fromDir === '' ? specifier : `${fromDir}/${specifier}`);
	if (base === undefined) {
		return undefined;
	}

	const candidates: string[] = [base];
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(base + extension);
	}
	// ESM-style '.js' specifiers frequently point at '.ts'/'.tsx' sources
	if (/\.(js|mjs|cjs)$/.test(base)) {
		const stem = base.replace(/\.(js|mjs|cjs)$/, '');
		candidates.push(`${stem}.ts`, `${stem}.tsx`);
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		candidates.push(`${base}/index${extension}`);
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
