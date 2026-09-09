/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What is not indexed, and why each of those is not indexed.
//
// Three separate reasons, deliberately kept separate because they fail differently.
//
// The first is *cost*: a lockfile, a minified bundle, a source map, a font. Indexing them is a large
// number of postings that will never be the answer to anything, and on a laptop that is minutes of
// somebody's time. The editor's own exclude glob already removes most of it; this is the rest.
//
// The second is *the reader's own list*. `.gitignore` is where a project already wrote down what is
// not its source, and not reading it means indexing `dist/` twice over. Only the root file is read,
// and negations are skipped - a nested ignore file changes the meaning of patterns above it, and
// half-implementing that is worse than not implementing it, because it would be quietly wrong on
// exactly the repositories that bothered to write one.
//
// The third is *secrets*, and it is the only one worth being aggressive about. A `.env` or an
// `id_rsa` that gets chunked ends up quoted into a prompt by a search that thought it was being
// helpful. Continue keeps a list of these for the same reason and this is close to theirs, minus
// their `config.json` and `settings.json` entries - those are ordinary source in most projects and
// silently dropping them would be its own surprise.
//
// None of this is a security boundary and it should not be described as one. Cursor says as much in
// their own docs about `.cursorignore`: an agent with a terminal can read anything the user can. It
// is a list of things not worth indexing, which happens to include things not worth sending.

/** Whole directory names, at any depth. */
const DENIED_DIRECTORIES: readonly string[] = [
	'.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', 'out', 'dist', 'build',
	'.build', 'coverage', '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', 'target',
	'.gradle', '.idea', '.vscode-test', '.yarn',
	// Secrets, keys and cloud credentials.
	'.ssh', '.gnupg', '.gpg', '.aws', '.gcp', '.azure', '.kube', '.docker',
	'secrets', '.secrets', 'certs', 'certificates', 'keys',
];

/** File names, matched whole and case-insensitively. */
const DENIED_NAMES: readonly string[] = [
	'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'cargo.lock', 'poetry.lock',
	'composer.lock', 'gemfile.lock', 'go.sum', '.ds_store',
	'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'auth.json',
];

/** Extensions, without the dot. Everything binary, generated, or enormous by nature. */
const DENIED_EXTENSIONS: readonly string[] = [
	// Keys and credentials.
	'key', 'pem', 'p12', 'pfx', 'crt', 'cer', 'jks', 'keystore', 'truststore', 'ppk', 'gpg',
	'token', 'secret', 'secrets',
	// Databases.
	'db', 'sqlite', 'sqlite3', 'mdb', 'accdb',
	// Generated and compiled.
	'map', 'min.js', 'min.css', 'lock', 'log', 'tsbuildinfo', 'pyc', 'pyo', 'class', 'o', 'obj',
	'a', 'out', 'lib', 'so', 'dylib', 'dll', 'exe', 'wasm', 'node', 'bin', 'pdb',
	// Media, fonts and archives.
	'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'icns', 'svg', 'webp', 'avif', 'tiff', 'psd',
	'mp3', 'mp4', 'wav', 'ogg', 'webm', 'mov', 'avi', 'mkv', 'flac',
	'woff', 'woff2', 'ttf', 'otf', 'eot',
	'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'asar', 'pdf',
	// Model weights, which are the one thing on a machine bigger than a media file.
	'gguf', 'safetensors', 'onnx', 'pt', 'pth', 'bin',
];

/** Anything whose name says it holds an environment. `.env`, `.env.local`, `local.env`. */
const ENVIRONMENT = /(^|[./])env(\.|$)/i;

/** How big a file may be before it is skipped whatever it is called. */
export const MAX_FILE_BYTES = 262144;

/** A workspace-relative path, always with forward slashes, as everything here expects. */
export function normalisePath(path: string): string {
	return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Turn one `.gitignore` line into something that can be tested against a path.
 *
 * Supports what the ordinary file uses: a leading `/` anchors to the root, a trailing `/` means a
 * directory, `*` stops at a separator, `**` does not, `?` is one character. `!` is skipped
 * outright rather than half-honoured, and so is anything with a `[` class in it.
 */
export function gitignorePattern(line: string): RegExp | undefined {
	const trimmed = line.trim();
	if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('!') || trimmed.includes('[')) {
		return undefined;
	}

	let pattern = trimmed;
	const directoryOnly = pattern.endsWith('/');
	if (directoryOnly) {
		pattern = pattern.slice(0, -1);
	}
	const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/');
	if (pattern.startsWith('/')) {
		pattern = pattern.slice(1);
	}
	if (pattern === '') {
		return undefined;
	}

	// Unanchored patterns match at any depth, which is what `node_modules` in a gitignore means.
	const head = anchored ? '^' : '(?:^|.*/)';
	// A directory pattern also covers everything under it.
	const tail = directoryOnly ? '/' : '(?:/|$)';
	return new RegExp(`${head}${expressionOf(pattern)}${tail}`);
}

/**
 * The wildcards of one glob as a regular expression, and everything else escaped.
 *
 * A `[…]` class is carried across with its `!` turned into the `^` a regular expression wants;
 * a gitignore line never gets this far with one (it is refused above), so only `globMatcher`
 * ever reaches that branch. A `[` with nothing to close it is a bracket in a file name.
 */
function expressionOf(pattern: string): string {
	let expression = '';
	for (let at = 0; at < pattern.length; at++) {
		const character = pattern[at];
		if (character === '*') {
			if (pattern[at + 1] === '*') {
				expression += '.*';
				at++;
				if (pattern[at + 1] === '/') {
					at++;
				}
			} else {
				expression += '[^/]*';
			}
		} else if (character === '?') {
			expression += '[^/]';
		} else if (character === '[' && pattern.indexOf(']', at + 2) > at) {
			const close = pattern.indexOf(']', at + 2);
			const members = pattern.slice(at + 1, close).replace(/\\/g, '\\\\');
			expression += `[${members.startsWith('!') ? `^${members.slice(1)}` : members}]`;
			at = close;
		} else {
			expression += character.replace(/[.+^${}()|[\\]/g, '\\$&');
		}
	}
	return expression;
}

/**
 * A glob a person or a model wrote to pick files, as something to test a whole relative path with.
 *
 * The same wildcards as a gitignore line, read the same way - a glob without a slash matches at
 * any depth, one with a slash is anchored at the root, a trailing slash means everything under a
 * folder - but anchored at both ends, because this is asked "is this file one of them" and not
 * "is this path, or something above it, ignored". Two things a gitignore line never has are read
 * here because a search glob has them all the time: `{ts,tsx}` is each of its alternatives in
 * turn, and `[!x]` is the character class it is in every glob library. The path tested must use
 * forward slashes, as everything here does.
 */
export function globMatcher(glob: string): RegExp {
	let pattern = glob.trim();
	const directoryOnly = pattern.endsWith('/');
	if (directoryOnly) {
		pattern = pattern.slice(0, -1);
	}
	const anchored = pattern.startsWith('/') || pattern.includes('/');
	if (pattern.startsWith('/')) {
		pattern = pattern.slice(1);
	}
	const head = anchored ? '^' : '(?:^|.*/)';
	const tail = directoryOnly ? '/.*$' : '$';
	const alternatives = expandBraces(pattern).map(expressionOf);
	const body = alternatives.length === 1 ? alternatives[0] : `(?:${alternatives.join('|')})`;
	return new RegExp(`${head}${body}${tail}`);
}

/** `a.{ts,tsx}` → `a.ts`, `a.tsx`; nested groups are expanded from the inside out. */
function expandBraces(pattern: string): string[] {
	const group = /\{([^{}]*)\}/.exec(pattern);
	if (!group) {
		return [pattern];
	}
	const before = pattern.slice(0, group.index);
	const after = pattern.slice(group.index + group[0].length);
	const expanded: string[] = [];
	for (const choice of group[1].split(',')) {
		expanded.push(...expandBraces(`${before}${choice}${after}`));
	}
	return expanded;
}

export function parseGitignore(text: string): RegExp[] {
	const patterns: RegExp[] = [];
	for (const line of text.split(/\r?\n/)) {
		const pattern = gitignorePattern(line);
		if (pattern) {
			patterns.push(pattern);
		}
	}
	return patterns;
}

function extensionsOf(name: string): string[] {
	const lower = name.toLowerCase();
	const parts = lower.split('.');
	const extensions: string[] = [];
	for (let at = 1; at < parts.length; at++) {
		extensions.push(parts.slice(at).join('.'));
	}
	return extensions;
}

/**
 * Whether one file is worth indexing.
 *
 * A path is tested with a trailing slash appended so that a directory pattern like `out/` matches
 * the directories on the way down as well as the file itself.
 */
export function shouldIndex(path: string, sizeBytes: number, ignored: readonly RegExp[] = [], maxBytes = MAX_FILE_BYTES): boolean {
	const relative = normalisePath(path);
	if (relative === '' || sizeBytes <= 0 || sizeBytes > maxBytes) {
		return false;
	}

	const segments = relative.split('/');
	const name = segments[segments.length - 1];
	for (let at = 0; at < segments.length - 1; at++) {
		if (DENIED_DIRECTORIES.includes(segments[at].toLowerCase())) {
			return false;
		}
	}
	if (DENIED_NAMES.includes(name.toLowerCase())) {
		return false;
	}
	if (ENVIRONMENT.test(name)) {
		return false;
	}
	for (const extension of extensionsOf(name)) {
		if (DENIED_EXTENSIONS.includes(extension)) {
			return false;
		}
	}
	// A file with no extension at all is as likely to be a binary as a script, and the ones that
	// matter (Makefile, Dockerfile, LICENSE) are few enough to name.
	if (!name.includes('.') && !['makefile', 'dockerfile', 'license', 'readme', 'notice', 'codeowners'].includes(name.toLowerCase())) {
		return false;
	}

	for (const pattern of ignored) {
		if (pattern.test(relative)) {
			return false;
		}
	}
	return true;
}
