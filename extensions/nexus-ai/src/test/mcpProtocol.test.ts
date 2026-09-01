/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

function fieldsOf(source: string, name: string): string[] {
	const start = source.indexOf(`interface ${name} {`);
	assert.ok(start >= 0, `${name} is not declared where this test looks for it`);
	const body = source.slice(start, source.indexOf('\n}', start));
	return [...body.matchAll(/^\t(?:readonly )?(\w+)\??:/gm)].map(one => one[1]).sort();
}

function matches(source: string, pattern: RegExp): string[] {
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

const BRIDGE = 'src/vs/workbench/contrib/nexus/browser/mcpBridge.ts';
const CLIENT = 'extensions/nexus-ai/src/mcpBridge.ts';
const STATE = 'extensions/nexus-ai/src/pure/mcpState.ts';

suite('Nexus AI - the panel speaks to the editor about MCP', () => {

	// Two compilations that cannot see each other. A field renamed on one side is not a type error,
	// it is a tool that silently stops being offered - or worse, a call placed with a missing name.
	test('the state the editor pushes is the state the panel reads', () => {
		const core = read(BRIDGE);
		const pure = read(STATE);

		assert.deepStrictEqual({
			state: fieldsOf(core, 'INexusMcpState'),
			server: fieldsOf(core, 'INexusMcpServer'),
			tool: fieldsOf(core, 'INexusMcpTool'),
			hints: fieldsOf(core, 'INexusMcpToolAnnotations'),
			call: fieldsOf(core, 'INexusMcpCall'),
			result: fieldsOf(core, 'INexusMcpResult'),
			content: fieldsOf(core, 'INexusMcpContent'),
			progress: fieldsOf(core, 'INexusMcpProgress'),
			outcome: fieldsOf(core, 'INexusMcpStartOutcome'),
		}, {
			state: fieldsOf(pure, 'McpState'),
			server: fieldsOf(pure, 'McpServerView'),
			tool: fieldsOf(pure, 'McpToolView'),
			hints: fieldsOf(pure, 'McpToolHints'),
			call: fieldsOf(pure, 'McpCall'),
			result: fieldsOf(pure, 'McpResult'),
			content: fieldsOf(pure, 'McpContent'),
			progress: fieldsOf(pure, 'McpProgress'),
			outcome: fieldsOf(pure, 'McpStartOutcome'),
		});
	});

	test('every command one side calls, the other side registers', () => {
		const core = read(BRIDGE);
		const client = read(CLIENT);

		assert.deepStrictEqual({
			calledByTheEditor: matches(core, /executeCommand<?[^(]*\('(nexusAi\.mcp\.[\w.]+)'/g),
			calledByThePanel: matches(client, /^const \w+ = '(nexus\.mcp\.[\w.]+)';$/gm),
		}, {
			calledByTheEditor: matches(client, /registerCommand\('(nexusAi\.mcp\.[\w.]+)'/g),
			calledByThePanel: matches(core, /registerCommand\('(nexus\.mcp\.[\w.]+)'/g),
		});
	});

	// The bridge delegates the lifecycle to upstream by id, and `executeCommand` takes a string.
	// An upstream rename breaks Start with no compile error and no message anyone would connect to
	// MCP - so the rebase that renames one fails here instead.
	test('the upstream command ids the bridge leans on still exist', () => {
		const used = matches(read(BRIDGE), /McpCommandIds\.(\w+)/g);
		const declared = read('src/vs/workbench/contrib/mcp/common/mcpCommandIds.ts');

		assert.ok(used.length > 0, 'the bridge stopped delegating to upstream, which this test exists to watch');
		assert.deepStrictEqual(used.filter(one => !new RegExp(`\\b${one} =`).test(declared)), []);
	});

	// The panel switches on these four words. A fifth added upstream must land in `unknown` rather
	// than in whichever branch happens to be first.
	test('the words for a connection are the words core produces', () => {
		const core = read('src/vs/workbench/contrib/mcp/common/mcpTypes.ts');
		const kinds = /export const toKindString[\s\S]*?\n\t\};/.exec(core);
		assert.ok(kinds, 'toKindString is not where this test looks for it');

		assert.deepStrictEqual(
			matches(kinds[0], /return '(\w+)';/g),
			matches(read(STATE), /case '(\w+)':/g).filter(one => one !== 'unknown'));
	});

	// These four drive the approval policy. A typo would make everything look harmless.
	test('the hints the panel reads are the hints the protocol defines', () => {
		const protocol = read('src/vs/platform/mcp/common/modelContextProtocol.ts');
		const hints = fieldsOf(read(BRIDGE), 'INexusMcpToolAnnotations').filter(one => one.endsWith('Hint'));

		assert.deepStrictEqual(hints.length, 4);
		assert.deepStrictEqual(hints.filter(one => !new RegExp(`\\n\\t\\t${one}\\?:`).test(protocol)), []);
	});
});
