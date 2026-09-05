/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Two places declare what a setting is worth when nobody has set it, and only one of them is real.
//
// `getConfiguration('nexusAi').get('x', 12000)` looks like it sets the default and does not: a key
// declared in the manifest always resolves, so the fallback beside the call is dead code that never
// runs and is never noticed to be wrong. It had already drifted here - `context.maxChars` was
// declared as 24000 and read with a fallback of 12000 - which is not a bug in behaviour but is a
// lie in the source, and the next person to read that line believes it.

import * as assert from 'assert';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../../..');
const SOURCE = join(ROOT, 'extensions/nexus-ai/src');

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

/** `get<T>('key', default)` on the nexusAi section, wherever it is written. */
const READS = /getConfiguration\('nexusAi'\)\s*\.\s*get<[^>]+>\(\s*'([\w.]+)'\s*,\s*([^)]+?)\s*\)/g;

function valueOf(literal: string): unknown {
	const trimmed = literal.trim();
	if (trimmed === 'true' || trimmed === 'false') {
		return trimmed === 'true';
	}
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
		return Number(trimmed);
	}
	if (/^'[^']*'$/.test(trimmed)) {
		return trimmed.slice(1, -1);
	}
	return undefined;
}

suite('Nexus AI - settings', () => {

	test('every fallback written beside a read is the default declared in the manifest', () => {
		const manifest: { contributes: { configuration: { properties: Record<string, { default: unknown }> } } } =
			JSON.parse(readFileSync(join(ROOT, 'extensions/nexus-ai/package.json'), 'utf8'));
		const properties = manifest.contributes.configuration.properties;

		const disagreements: { key: string; declared: unknown; written: unknown }[] = [];
		const undeclared: string[] = [];
		for (const file of sources(SOURCE)) {
			const text = readFileSync(file, 'utf8');
			for (const [, key, literal] of text.matchAll(READS)) {
				const full = `nexusAi.${key}`;
				const property = properties[full];
				if (!property) {
					undeclared.push(full);
					continue;
				}
				const written = valueOf(literal);
				if (written !== undefined && written !== property.default) {
					disagreements.push({ key: full, declared: property.default, written });
				}
			}
		}

		assert.deepStrictEqual({ disagreements, undeclared }, { disagreements: [], undeclared: [] });
	});

	test('every number the index offers has a range and a reason', () => {
		const manifest: { contributes: { configuration: { properties: Record<string, { type: string; description: string; minimum?: number; maximum?: number }> } } } =
			JSON.parse(readFileSync(join(ROOT, 'extensions/nexus-ai/package.json'), 'utf8'));
		const properties = manifest.contributes.configuration.properties;

		const keys = Object.keys(properties).filter(one => one.startsWith('nexusAi.index.'));
		const wrong = keys.filter(key => {
			const property = properties[key];
			// A description short enough to be a label is a description that says only what the
			// setting is called, which the name already said.
			if (!property.description || property.description.length < 120) {
				return true;
			}
			return property.type === 'number' && (property.minimum === undefined || property.maximum === undefined);
		});

		assert.deepStrictEqual({ keys: keys.length > 0, wrong }, { keys: true, wrong: [] });
	});

	test('every index command the extension registers is one the palette declares', () => {
		const manifest: { contributes: { commands: { command: string }[] } } =
			JSON.parse(readFileSync(join(ROOT, 'extensions/nexus-ai/package.json'), 'utf8'));
		const declared = manifest.contributes.commands.map(one => one.command).filter(one => one.includes('ndex') || one === 'nexusAi.searchCodebase').sort();

		const registered = new Set<string>();
		for (const file of sources(SOURCE)) {
			for (const [, command] of readFileSync(file, 'utf8').matchAll(/registerCommand\('(nexusAi\.(?:index\.[\w.]+|searchCodebase))'/g)) {
				registered.add(command);
			}
		}

		assert.deepStrictEqual([...registered].sort(), declared);
	});
});
