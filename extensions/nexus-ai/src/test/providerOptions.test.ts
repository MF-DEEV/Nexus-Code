/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// An option somebody passes and nothing reads is worse than no option at all.
//
// `timeoutMs` sat on `CompletionOptions` with five callers passing it, each written as though it set
// a deadline, and not one backend ever read it. `nexusAi.changeFunction` asked for a schema with a
// 90 second limit and waited on a model that was still writing two minutes later, until somebody
// pressed Cancel - and the graph filter, which has no Cancel, waited for as long as the model wrote.
// The type said the request had a deadline; the wire had none.
//
// So both halves are held here, the way the settings are held against the manifest: every option
// the provider layer declares is read by some part of it, and every request that asks for JSON also
// says how long the answer may run - a schema that allows a list of any length is one a small model
// can keep satisfying for as long as nobody stops it.

import * as assert from 'assert';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const ROOT = join(__dirname, '../../../..');
const SOURCE = join(ROOT, 'extensions/nexus-ai/src');
const PROVIDERS = join(SOURCE, 'providers');

/** Every `.ts` file under a folder, tests left out. */
function sources(directory: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(directory)) {
		const full = join(directory, entry);
		if (statSync(full).isDirectory()) {
			if (entry !== 'test') {
				found.push(...sources(full));
			}
		} else if (entry.endsWith('.ts')) {
			found.push(full);
		}
	}
	return found;
}

/** A source file as text with Unix line ends, so a Windows checkout reads the same. */
function read(file: string): string {
	return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

/** The fields an interface in `modelProvider.ts` declares, read off its source. */
function fieldsOf(source: string, name: string): string[] {
	const body = new RegExp(`export interface ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(source)?.[1];
	assert.ok(body, `${name} is not declared in modelProvider.ts`);
	return [...body.matchAll(/^\t(?:readonly )?(\w+)\??[:(]/gm)].map(match => match[1]);
}

/** The code of a file without its comment lines, so a read that is only described does not count. */
function code(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * An options object that asks for JSON - `json: true` or `json: SOME_SCHEMA` - written in one piece.
 * A literal holding braces of its own, or options assembled in a variable, are not seen; every
 * request that asks for JSON today is written this way.
 */
const ASKS_FOR_JSON = /\{[^{}]*\bjson:\s*(?:true\b|[A-Z][A-Z0-9_]*_SCHEMA\b)[^{}]*\}/g;

suite('Nexus AI - provider options', () => {

	test('every option the provider layer declares is read by some part of it', () => {
		const declared = read(join(PROVIDERS, 'modelProvider.ts'));
		const readers = sources(PROVIDERS)
			.filter(file => !file.endsWith('modelProvider.ts'))
			.map(file => code(read(file)))
			.join('\n');

		const unread = ['CompletionOptions', 'EmbedOptions'].flatMap(name => fieldsOf(declared, name)
			.filter(field => !new RegExp(`\\boptions\\??\\.${field}\\b`).test(readers))
			.map(field => `${name}.${field}`));

		assert.deepStrictEqual(unread, []);
	});

	test('every request that asks for JSON says how long the answer may run', () => {
		const uncapped: string[] = [];
		for (const file of sources(SOURCE)) {
			for (const literal of read(file).matchAll(ASKS_FOR_JSON)) {
				if (!/\bmaxTokens\b/.test(literal[0])) {
					uncapped.push(relative(SOURCE, file).replace(/\\/g, '/'));
				}
			}
		}

		assert.deepStrictEqual(uncapped, []);
	});
});
