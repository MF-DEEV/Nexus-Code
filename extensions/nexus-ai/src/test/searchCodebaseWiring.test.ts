/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { namesOf, TOOLS } from '../pure/tools';

// The joins between the catalogue, the runner and the panel, none of which the type checker sees.
//
// A tool is three separate things that have to agree: an entry in `TOOLS`, a branch in the runner's
// switch, and a decision in the panel about whether to offer it. Adding the entry alone compiles
// perfectly and produces a tool the model is taught, calls, and is told does not exist - which is
// worse than not having it, because the model then has the refusal in its history and tries again.
//
// Read out of the source rather than exercised, for the reason the other wiring tests here are:
// every one of these files imports `vscode` at load, and standing up a workbench to check that a
// switch has a case in it is a great deal of machinery for a fact that is plainly in the text.

const ROOT = path.join(__dirname, '..', '..');

function read(...parts: string[]): string {
	return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - search_codebase reaches the index it promises', () => {

	// Every built-in the catalogue teaches has somewhere to land. Written as a sweep rather than as
	// a check on the new one, because the failure is the same for whichever tool is added next.
	test('every built-in tool the prompt teaches has a branch in the runner, and a name while it runs', () => {
		const runner = read('src', 'agent', 'toolRunner.ts');
		const session = read('src', 'agent', 'agentSession.ts');
		const dispatched = new Set([...runner.matchAll(/case '([a-z_]+)':/g)].map(one => one[1]));
		// The second switch, and the one this change missed: `runningLabel` turns a tool name into
		// the sentence the trail shows while it works. It switches on `string` rather than on
		// `BuiltInToolName` and falls through to the bare name, so a tool added without a case here
		// is a type-clean change that puts `search_codebase` on screen - for the seconds a first
		// call spends building the index, which is the longest any of them is shown.
		const named = new Set([...(/function runningLabel[\s\S]*?\n\}/.exec(session)?.[0] ?? '')
			.matchAll(/case '([a-z_]+)':/g)].map(one => one[1]));
		const builtIn = TOOLS.map(one => one.name);
		// The catalogue against the type, rather than against a number written here: a count would
		// have to be edited by whoever adds the next tool, and the thing actually worth catching is
		// the two disagreeing - an entry added to `TOOLS` and not to `BuiltInToolName`, or a name in
		// the union that no entry answers to. Both compile.
		const union = /export type BuiltInToolName = ([^;]*);/.exec(read('src', 'pure', 'tools.ts'))?.[1] ?? '';
		const declared = [...union.matchAll(/'([a-z_]+)'/g)].map(one => one[1]);
		assert.deepStrictEqual({
			taughtButNotRun: builtIn.filter(one => !dispatched.has(one)),
			runsWithNoNameOfItsOwn: builtIn.filter(one => !named.has(one)),
			inTheCatalogueButNotTheType: builtIn.filter(one => !declared.includes(one)),
			inTheTypeButNotTheCatalogue: declared.filter(one => !builtIn.includes(one)),
		}, {
			taughtButNotRun: [],
			runsWithNoNameOfItsOwn: [],
			inTheCatalogueButNotTheType: [],
			inTheTypeButNotTheCatalogue: [],
		});
	});

	// The one that would ship broken in silence. A tool taught in a window that has no index is a
	// step spent on a refusal, so it is dropped from the offered list instead - and because the
	// parser reads calls back against that same list, dropping it also makes it uncallable.
	test('the panel drops it where there is no index, rather than offering it to fail', () => {
		const panel = read('src', 'chatViewProvider.ts');
		const decision = /private builtInTools\(\): readonly ToolSpec\[\] \{\n([^}]*)\n\t\}/.exec(panel)?.[1] ?? '';
		assert.deepStrictEqual({
			// `searchable()`, never `state().available`. The second is true with indexing switched
			// off - it is how the status bar says so - and asking it taught the tool to a reader who
			// had turned the whole feature off, which is one of the three cases the comment above
			// this method promises it drops.
			asksTheIndexWhetherItCanAnswer: decision.includes('this.index?.searchable()')
				&& !decision.includes('state().available'),
			dropsTheRightOne: decision.includes(`one.name !== 'search_codebase'`),
			// And every path that builds the offered list goes through it, rather than one of the
			// three reaching for the raw catalogue and handing the tool out anyway.
			rawCatalogueLeftInAgentTools: /private agentTools\([\s\S]*?\n\t\}/.exec(panel)?.[0].includes('...TOOLS'),
		}, {
			asksTheIndexWhetherItCanAnswer: true,
			dropsTheRightOne: true,
			rawCatalogueLeftInAgentTools: false,
		});
	});

	// A question waits for the words and never for the vectors. This ordering *was* wrong, and it
	// was invisible: with no embedding model installed `embedAll` returns at once and the two are
	// indistinguishable, and with one installed the first question asked of a cold index waited for
	// every chunk to be embedded - measured at 409 seconds on this repository. Under the agent it
	// was worse than slow: the panel holds the model for the length of a run, the embedder waits on
	// that hold, and the tool call waited on the embedder.
	test('asking a cold index waits for the words and lets the vectors fill in behind', () => {
		const index = read('src', 'repoIndex.ts');
		const ensure = /async ensure\(\): Promise<void> \{[\s\S]*?\n\t\}/.exec(index)?.[0] ?? '';
		assert.deepStrictEqual({
			buildIsNotAwaited: ensure.includes('void this.build()') && !ensure.includes('await this.build()'),
			waitsForTheWords: ensure.includes('await this.wordsReady'),
			// Settled on the failure and the cancellation paths too, or the one case where the panel
			// can say least about what went wrong is the one where it hangs.
			settledWhateverHappens: (read('src', 'repoIndex.ts').match(/wordsDone\(\);/g) ?? []).length >= 2,
		}, { buildIsNotAwaited: true, waitsForTheWords: true, settledWhateverHappens: true });
	});

	// The runner reads passages through the editor, exactly as `read_file` does. Off disk it would
	// show the agent the code it has just replaced and not yet saved - the same shape of failure
	// that had `npm test` running three times against an old file.
	//
	// And it reads them from the root they came from. `edits.textOfPath` joins onto the *first*
	// workspace folder, while the index stores a path with no root on it, so in a two-root window a
	// hit from the second either vanished or resolved to a different file of the same name - whose
	// text was then quoted under the other one's `path:line`.
	test('a passage is read through the editor, from the root it came from', () => {
		const runner = read('src', 'agent', 'toolRunner.ts');
		const method = /private async searchCodebase\([\s\S]*?\n\t\}/.exec(runner)?.[0] ?? '';
		const resolver = /private async passageText\([\s\S]*?\n\t\}/.exec(runner)?.[0] ?? '';
		assert.deepStrictEqual({
			readsThroughOneResolver: method.includes('this.passageText(') && !method.includes('this.edits.textOfPath'),
			// Both of its branches are the editor's: the buffer through `textOfPath` where there is
			// one root, and `openTextDocument` on what `findFiles` located where there are several.
			resolverUsesTheEditor: resolver.includes('this.edits.textOfPath') && resolver.includes('openTextDocument'),
			resolverLooksAcrossRoots: resolver.includes('findFiles'),
			readsOffDisk: resolver.includes('workspace.fs.readFile'),
			// A search only reads, so it never stops the run to ask permission.
			asksPermission: method.includes('this.approve') || method.includes('judgeCommand'),
		}, {
			readsThroughOneResolver: true,
			resolverUsesTheEditor: true,
			resolverLooksAcrossRoots: true,
			readsOffDisk: false,
			asksPermission: false,
		});
	});

	// It spends a setting a reader can find, and does not invent a second one for the same job.
	test('it spends the setting the composer already spends', () => {
		const manifest = JSON.parse(read('package.json')) as { contributes: { configuration: { properties: Record<string, unknown> } } };
		// The read moved into the shared reader when background tasks arrived: the panel and a task
		// spend the same setting through the same function, which is the same promise one file over.
		const reader = read('src', 'agentSettings.ts');
		const panel = read('src', 'chatViewProvider.ts');
		assert.deepStrictEqual({
			declared: manifest.contributes.configuration.properties['nexusAi.index.hits'] !== undefined,
			readForTheAgent: /codebaseHits: settings\.get<number>\('index\.hits'/.test(reader),
			panelUsesTheReader: /\breadAgentSettings\b/.test(panel),
		}, { declared: true, readForTheAgent: true, panelUsesTheReader: true });
	});

	// Every name a built-in answers to is guarded, not only its own. `search_codebase` also answers
	// to `codebase_search` - the name the other editors gave this, and therefore the one that comes
	// out of the weights - and a shadowed alias is worse than a shadowed name: the model reaches for
	// it *because* it was trained to, and nothing on screen says the search it got was somebody's
	// server.
	test('the shadowing guard reads every name, not every tool', () => {
		const guard = read('src', 'pure', 'mcpAgentTools.ts');
		assert.deepStrictEqual({
			readsAliasesToo: guard.includes('TOOLS.flatMap(namesOf)'),
			// There is at least one alias to protect, or this test is guarding nothing.
			aliasesToProtect: TOOLS.flatMap(namesOf).length > TOOLS.length,
		}, { readsAliasesToo: true, aliasesToProtect: true });
	});
});
