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
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';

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
			install: fieldsOf(core, 'INexusMcpInstall'),
			installInput: fieldsOf(core, 'INexusMcpInstallInput'),
			installed: fieldsOf(core, 'INexusMcpInstallOutcome'),
			removed: fieldsOf(core, 'INexusMcpRemoveOutcome'),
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
			install: fieldsOf(pure, 'McpInstall'),
			installInput: fieldsOf(pure, 'McpInstallInput'),
			installed: fieldsOf(pure, 'McpInstallOutcome'),
			removed: fieldsOf(pure, 'McpRemoveOutcome'),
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

	// The panel and the extension are one compilation and one file each, but the messages between
	// them are strings on both sides. A name typed differently in one place is a button that does
	// nothing at all, silently.
	test('the messages the panel sends are the messages the extension handles', () => {
		const view = read('extensions/nexus-ai/src/chatViewProvider.ts');
		const panel = read('extensions/nexus-ai/media/main.js');

		assert.deepStrictEqual({
			sentByThePanel: matches(panel, /postMessage\(\{ type: '(tool\w*)'/g),
			sentByTheExtension: matches(view, /this\.post\(\{ type: '(tool)'/g),
		}, {
			sentByThePanel: matches(view, /case '(toolDecision)':/g),
			sentByTheExtension: matches(panel, /case '(tool)': \{/g),
		});
	});

	// The chip's own message, which the test above deliberately leaves out: it matches `type: 'tool'`
	// exactly, so `tools` was never covered by anything. Every field the extension puts on it is one
	// the panel reads by name off an untyped object, and a rename on either side is a chip that
	// quietly stops saying what it says - which is how it came to tell somebody watching a server
	// they had started to connect a server.
	test('every field the chip is sent is a field the panel reads', () => {
		const view = read('extensions/nexus-ai/src/chatViewProvider.ts');
		const panel = read('extensions/nexus-ai/media/main.js');
		// Bounded by the post itself rather than by whatever method happens to follow it. Anchored on
		// the next method, this quietly grew to cover the one after it the day a new section landed
		// in between, and started failing about fields belonging to something else entirely.
		const opens = view.indexOf(`this.post({\n\t\t\ttype: 'tools',`);
		const sent = view.slice(opens, view.indexOf('\n\t\t});', opens));
		const draw = panel.slice(panel.indexOf('function drawTools('), panel.indexOf('toolsButton.addEventListener('));

		const fields = [...new Set([...sent.matchAll(/^\t\t\t(\w+):/gm)].map(one => one[1]))]
			.filter(one => one !== 'type');
		assert.deepStrictEqual(fields.filter(one => !new RegExp(`state\\.${one}\\b`).test(draw)), []);
	});

	test('the panel draws every state a call can be in', () => {
		const panel = read('extensions/nexus-ai/media/main.js');
		const states = matches(read('extensions/nexus-ai/src/pure/toolTurns.ts'), /'(awaiting|running|done|failed|denied|cancelled|stale)'/g);

		assert.strictEqual(states.length, 7);
		assert.deepStrictEqual(states.filter(one => !new RegExp(`\\b${one}:`).test(panel)), []);
	});

	test('every mcp setting the extension reads is declared, and every declared one is read', () => {
		const manifest: { contributes: { configuration: { properties: Record<string, unknown> } } } = JSON.parse(read('extensions/nexus-ai/package.json'));
		const declared = Object.keys(manifest.contributes.configuration.properties)
			.filter(one => one.startsWith('nexusAi.mcp.'))
			.map(one => one.slice('nexusAi.mcp.'.length))
			.sort();
		const runtime = read('extensions/nexus-ai/src/toolRuntime.ts');
		const read_ = matches(runtime, /config\.get<[^>]+>\('([\w.]+)'/g);

		assert.deepStrictEqual(read_, declared);
	});

	// The card exists to show what a tool is about to be given. Behind a disclosure it shows nothing.
	test('the arguments are drawn in full while the decision is pending', () => {
		const panel = read('extensions/nexus-ai/media/main.js');
		const card = panel.slice(panel.indexOf('function toolCard('), panel.indexOf('function toolWord('));

		assert.ok(/args\.textContent = call\.inputText/.test(card), 'the arguments are not drawn from the call');
		assert.ok(!/details/.test(card), 'the arguments were put behind a disclosure');
	});

	test('the window the editor draws is the window the panel describes', () => {
		const core = read('src/vs/workbench/contrib/nexus/browser/mcpWindow.ts');
		const panel = read('extensions/nexus-ai/src/mcpWindow.ts');

		assert.deepStrictEqual({
			state: fieldsOf(core, 'INexusMcpWindowState'),
			server: fieldsOf(core, 'INexusMcpWindowServer'),
			tool: fieldsOf(core, 'INexusMcpWindowTool'),
			entry: fieldsOf(core, 'INexusMcpWindowCatalogueEntry'),
			input: fieldsOf(core, 'INexusMcpWindowCatalogueInput'),
		}, {
			state: fieldsOf(panel, 'McpWindowState'),
			server: fieldsOf(panel, 'McpWindowServer'),
			tool: fieldsOf(panel, 'McpWindowTool'),
			entry: fieldsOf(panel, 'McpWindowCatalogueEntry'),
			input: fieldsOf(panel, 'McpWindowCatalogueInput'),
		});
	});

	test('every window command one side calls, the other registers', () => {
		const core = read('src/vs/workbench/contrib/nexus/browser/mcpWindow.ts')
			+ read('src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts');
		const panel = read('extensions/nexus-ai/src/mcpWindow.ts');

		assert.deepStrictEqual({
			calledByTheEditor: matches(core, /executeCommand<?[^(]*\(\s*`?'?(nexusAi\.mcpWindow\.[\w.]+)'?/g),
			calledByThePanel: matches(panel, /^const \w+ = '(nexus\.mcpServers\.[\w.]+)';$/gm),
		}, {
			calledByTheEditor: matches(panel, /registerCommand\('(nexusAi\.mcpWindow\.[\w.]+)'/g),
			calledByThePanel: matches(core, /registerCommand\('(nexus\.mcpServers\.[\w.]+)'/g),
		});
	});

	// These four drive the approval policy. A typo would make everything look harmless.
	test('the hints the panel reads are the hints the protocol defines', () => {
		const protocol = read('src/vs/platform/mcp/common/modelContextProtocol.ts');
		const hints = fieldsOf(read(BRIDGE), 'INexusMcpToolAnnotations').filter(one => one.endsWith('Hint'));

		assert.deepStrictEqual(hints.length, 4);
		assert.deepStrictEqual(hints.filter(one => !new RegExp(`\\n\\t\\t${one}\\?:`).test(protocol)), []);
	});
});

suite('Nexus AI - the model is told each round of an answer exactly once', () => {

	// A round that asked for tools is pushed to the history as it happens, because the call and its
	// result have to sit together for the next round to be built on them. `ask` then pushed the
	// whole accumulated answer on top, so the model was handed its own first round twice - and the
	// live conversation disagreed with the one the same chat is rebuilt from after a restore or a
	// retry. Driven through one tool round with a stub provider, the history read:
	//
	//   assistant "I will read that file."                            (+toolCalls)
	//   tool      "export function a() {}"
	//   assistant "I will read that file.\n\nIt exports one function."
	//
	// So `converse` reports how far it has already committed, and `ask` pushes only what is past it.
	test('what the loop already told the model is not told again at the end', () => {
		const view = read(PROVIDER);

		assert.deepStrictEqual({
			// The loop marks how much of the answer it has put in the history...
			marked: /committed = this\.stream\?\.raw\.length \?\? committed;/.test(view),
			// ...reports it...
			reported: /readonly committed: number;/.test(view),
			// ...and the end of the turn pushes only what is past that mark.
			tailOnly: /const untold = committed > 0 \? splitReasoning\(rawAtEnd\.slice\(committed\), true\)\.answer\.trim\(\) : reply;/.test(view),
			pushesTheTail: /this\.history\.push\(\{ role: 'assistant', content: noted \}\);/.test(view),
		}, {
			marked: true,
			reported: true,
			tailOnly: true,
			pushesTheTail: true,
		});
	});
});

suite('Nexus AI - a call read out of prose is never a call off the wire', () => {

	// The rule this holds is written down in `toolPolicy.ts`: a prompted call is asked about every
	// time, however many times the reader has allowed that tool, because what was parsed out of
	// prose is not what the reader agreed to. `judgeTool` honours it; the question is what the
	// caller tells it.
	//
	// Said as `!offered.native` - a fact about the *model* - the rule is wrong exactly where it
	// matters. `qwen2.5-coder:7b` reports a tools field and writes the call into its prose anyway,
	// which is the first thing it did when this was driven against a live server: the call is
	// rescued from the text and then marked as having arrived on the wire. It could be run under an
	// agreement given to a real call, and grant one of its own.
	//
	// So `prompted` comes from `callsIn`, which is the one place that knows which of the two
	// happened, and nothing here may go back to reading it off the model.
	test('whether a call was prompted is decided by where it came from, not by the model', () => {
		const source = read(PROVIDER);
		const found = source.slice(source.indexOf('private callsIn('), source.indexOf('private contextTokensOf('));

		assert.deepStrictEqual({
			// The wire path and the rescue path each say which they are.
			wireIsNotPrompted: /return \{ calls: \[\.\.\.pending\], prompted: false \}/.test(found),
			rescuedIsPrompted: /return \{ calls: \[\.\.\.rescued\.calls\], prompted: true \}/.test(found),
			// And the runtime is told that, rather than a fact about the model.
			runFromTheCall: source.includes('\n\t\t\t\t\t\tprompted,\n'),
			neverFromTheModel: !source.includes('prompted: !offered.native'),
		}, {
			wireIsNotPrompted: true,
			rescuedIsPrompted: true,
			runFromTheCall: true,
			neverFromTheModel: true,
		});
	});
});
