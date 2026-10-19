/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The languages the graph reads, and the one place that says which files belong to which.

import { globMatcher } from '../glob';
import { extractJavaScript } from './javascript';
import { createJavaScriptResolver } from './javascriptResolve';
import { createGoResolver, extractGo, goPackageOf } from './go';
import { createJavaResolver, extractJava } from './java';
import { createPythonResolver, extractPython } from './python';
import { createRustResolver, extractRust } from './rust';
import { baseOf, LanguageSupport } from './types';

const javascript: LanguageSupport = {
	id: 'javascript',
	extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
	configFiles: ['package.json', 'pnpm-workspace.yaml', 'tsconfig*.json', 'jsconfig.json'],
	extract: content => extractJavaScript(content),
	createResolver: createJavaScriptResolver,
};

const python: LanguageSupport = {
	id: 'python',
	extensions: ['.py', '.pyi'],
	configFiles: ['pyproject.toml', 'setup.py', 'setup.cfg'],
	extract: content => extractPython(content),
	createResolver: createPythonResolver,
};

const go: LanguageSupport = {
	id: 'go',
	extensions: ['.go'],
	configFiles: ['go.mod'],
	extract: content => extractGo(content),
	createResolver: createGoResolver,
	nodeOf: goPackageOf,
};

const rust: LanguageSupport = {
	id: 'rust',
	extensions: ['.rs'],
	configFiles: ['Cargo.toml'],
	extract: content => extractRust(content),
	createResolver: createRustResolver,
};

const java: LanguageSupport = {
	id: 'java',
	extensions: ['.java'],
	configFiles: [],
	extract: content => extractJava(content),
	createResolver: createJavaResolver,
};

export const LANGUAGES: readonly LanguageSupport[] = [javascript, python, go, rust, java];

const languageByExtension = new Map<string, LanguageSupport>();
for (const language of LANGUAGES) {
	for (const extension of language.extensions) {
		languageByExtension.set(extension, language);
	}
}

/** The language a source file is written in, by its extension. */
export function languageOf(path: string): LanguageSupport | undefined {
	const base = baseOf(path);
	const dot = base.lastIndexOf('.');
	return dot <= 0 ? undefined : languageByExtension.get(base.slice(dot)); // as case-sensitive as the scan's glob
}

/** The names of every language the graph reads, for telling the reader what an empty graph means. */
export const LANGUAGE_NAMES: readonly string[] = ['JavaScript', 'TypeScript', 'Python', 'Go', 'Rust', 'Java'];

/** One glob for every source file of every language. */
export const SOURCE_GLOB = `**/*.{${[...languageByExtension.keys()].map(extension => extension.slice(1)).join(',')}}`;

const configNames = [...new Set(LANGUAGES.flatMap(language => language.configFiles))];

/** One glob for every configuration file of every language. */
export const CONFIG_GLOB = `**/{${configNames.join(',')}}`;

const isConfigName = globMatcher(`{${configNames.join(',')}}`);

/** Whether a file of this path configures how some language resolves. */
export function isConfigFile(path: string): boolean {
	return isConfigName(baseOf(path));
}
