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

const PANEL = 'extensions/nexus-ai/media/main.js';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const GATHERER = 'extensions/nexus-ai/src/contextGatherer.ts';

// The `@` list offers more than files. Each kind below crosses the wire between the panel and the
// extension, and neither side type-checks the other, so what is pinned here is the literal each
// side has to agree with the other about.
suite('Nexus AI - what the @ list offers besides files', () => {

	// A folder chosen from the list is the pill Add to Chat already puts there, resource and all.
	// Built any other way it would need a reader of its own; built without its resource it would
	// never reach `promptPinned`, which only takes parts that carry one, and nothing would be read.
	test('a folder is offered with its resource and becomes the folder pill that is already read', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const gatherer = read(GATHERER);
		assert.deepStrictEqual({
			offered: provider.includes('Promise.all([findFolders(message.query), findMentionable(message.query)])'),
			carriesItsResource: /folders\.push\(\{ folder: true, path: folder, name: baseName\(folder\), uri: vscode\.Uri\.joinPath\(root, folder\)\.toString\(\) \}\)/.test(gatherer),
			// A search answers with files, and anything under node_modules or out is never read.
			sameExclusions: gatherer.includes('findFiles(`**/*${caseless(cleaned)}*/**`, NEVER,'),
			// `findFiles` matches case for case, and `@Car` is how somebody types a class name.
			anyCase: gatherer.includes('const glob = cleaned ? `**/*${caseless(cleaned)}*`'),
			drawn: panel.includes(`glyph('folder', 'file-mark'), text('file-name', \`\${one.name}/\`)`),
			chosen: panel.includes('one.folder ? folderElement(one) : one.symbol ? symbolElement(one)'),
		}, { offered: true, carriesItsResource: true, sameExclusions: true, anyCase: true, drawn: true, chosen: true });
	});

	// `@problems` is read when Enter is pressed, fitted to its share, and placed beside the terminal
	// as the subject of the question. Each of these is one line nothing type-checks.
	test('the problems are read when the question is asked, fitted, and placed as its subject', () => {
		const provider = read(PROVIDER);
		const gatherer = read(GATHERER);
		const block = provider.slice(provider.indexOf('private async problemsBlock('), provider.indexOf('\n\t}', provider.indexOf('private async problemsBlock(')));
		const parts = gatherer.slice(gatherer.indexOf('const parts: ContextPart[] = [...named];'));
		assert.deepStrictEqual({
			readOnAsk: provider.includes('const fromProblems = scopes.problems ? await this.problemsBlock(budget) : undefined;'),
			// Quoting the lines around every problem in the workspace would open every file that has
			// one; only the ones that will be sent are quoted.
			quotesOnlyWhatIsSent: block.includes('this.problems.withContext(serious.slice(0, MOST_PROBLEMS), shown.where)'),
			// What is on screen in every folder, not the agent's first-folder view.
			everyFolder: block.includes('this.problems.everywhere()') && !block.includes('this.problems.all()'),
			// Every problem still counted, so the report does not claim twenty were all there were.
			countsTheRest: block.includes('[...quoted, ...serious.slice(MOST_PROBLEMS)]'),
			fitted: block.includes('describeProblemsWithin(') && block.includes('PROBLEMS_SHARE'),
			titled: gatherer.includes(`{ title: 'problems', body: more.problems }`),
			besideTheTerminal: parts.indexOf('parts.push(terminalPart);') < parts.indexOf('parts.push(problemsPart);')
				&& parts.indexOf('parts.push(problemsPart);') < parts.indexOf('parts.push(found.part);'),
			withNothingOpen: gatherer.includes('...(problemsPart ? [problemsPart] : [])'),
		}, {
			readOnAsk: true, quotesOnlyWhatIsSent: true, everyFolder: true, countsTheRest: true, fitted: true, titled: true,
			besideTheTerminal: true, withNothingOpen: true,
		});
	});

	// A declaration arrives after the files, from a language server that can take a second, and is
	// read at send time by its name. Each line below is one of the ways that silently goes wrong.
	test('a declaration is offered after the files, kept by name, and read again when sent', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const gatherer = read(GATHERER);
		const pill = panel.slice(panel.indexOf('function symbolElement(one) {'), panel.indexOf('\n\t}', panel.indexOf('function symbolElement(one) {')));
		const handler = panel.slice(panel.indexOf(`case 'symbols':`), panel.indexOf('break;', panel.indexOf(`case 'symbols':`)));
		assert.deepStrictEqual({
			// The file rows first, the language servers' answer on its own behind them.
			filesFirst: provider.indexOf(`this.post({ type: 'files'`) < provider.indexOf('const symbols = await findSymbols(message.query);'),
			// An answer for a prefix somebody has typed past is dropped, as the files' is.
			staleDropped: handler.includes('message.query === fileQuery.query'),
			// The `icons` message replaces the first child of any pill with a path, and every reader
			// of a pill takes `start` for lines to send.
			noPath: !pill.includes('dataset.path') && !pill.includes('dataset.start'),
			sentByName: panel.includes(`pinned.push({ uri: one.uri, path: one.path, symbol: one.symbol,`),
			chosen: panel.includes('one.symbol ? symbolElement(one) : mentionElement(one)'),
			restored: panel.includes(`} else if (one.kind === 'symbol') {\n\t\t\t\tprompt.append(symbolElement(one));`),
			readByName: gatherer.includes('one.symbol ? await symbolPart(one, one.symbol, share)'),
			// A provider may return locations with no range and resolve them later; one such row threw
			// and took every symbol with it.
			rangeless: gatherer.includes('if (!uri || !one.location.range || !vscode.workspace.getWorkspaceFolder(uri)) {'),
			// A declaration has no `start` and is still not the whole of its file.
			notTheWholeFile: gatherer.includes('!one.folder && !one.symbol && one.start === undefined && one.uri === here'),
		}, {
			filesFirst: true, staleDropped: true, noPath: true, sentByName: true, chosen: true, restored: true,
			readByName: true, rangeless: true, notTheWholeFile: true,
		});
	});

	// `@docs` is a second index over what `node_modules` holds. Each of these is a way it would
	// quietly be worse than none: sharing the workspace index's folder drops one whenever the other
	// is written, a hold of its own lets its embedder evict the model mid-answer, and a pill that
	// reads nothing and says nothing is the failure every other pill already guards against.
	test('the documentation is an index of its own, held with the workspace\'s, and says when it read nothing', () => {
		const extension = read('extensions/nexus-ai/src/extension.ts');
		const provider = read(PROVIDER);
		const gatherer = read(GATHERER);
		assert.deepStrictEqual({
			ownFolder: extension.includes(`new RepoIndex(context.storageUri && vscode.Uri.joinPath(context.storageUri, 'docs'), provider, docsCorpus, indexGate)`),
			sameGate: extension.includes('new RepoIndex(context.storageUri, provider, new WorkspaceCorpus(), indexGate)'),
			disposed: /context\.subscriptions\.push\(\s*index,\s*docsIndex,/.test(extension),
			onlyWhenAsked: provider.includes('docs: scopes.docs ? this.docs : undefined'),
			saysWhy: provider.includes('void this.docs?.why().then('),
			// Switched off, the index answers nothing, and that - not the corpus - is the reason to give.
			saysWhenOff: extension.includes('why: async () => docsIndex.searchable()'),
			foundAgainThroughItsIndex: gatherer.includes(`{ title: 'docs', resolve: path => more.docs!.resolve(path), heading: DOCS_HEADING }`),
			unreadWhenNothing: gatherer.includes(`more?.docs && !docs?.part ? [...mentioned.unread, 'the docs'] : mentioned.unread`),
			// Kept apart from the workspace's passages all the way to the trail and the history.
			trail: provider.includes('docHits: context?.docHits,'),
			// Named only where the part holding them was actually sent, not dropped for not fitting.
			onlyWhatWasSent: gatherer.includes(`...(docs && included.includes('docs') ? { docHits: docs.hits } : {}),`)
				&& gatherer.includes(`found && included.includes('codebase') ? { hits: found.hits, rung: found.rung }`),
			history: provider.includes('[...context?.hits ?? [], ...context?.docHits ?? []]'),
		}, {
			ownFolder: true, sameGate: true, disposed: true, onlyWhenAsked: true, saysWhy: true, saysWhenOff: true,
			foundAgainThroughItsIndex: true, unreadWhenNothing: true, trail: true, onlyWhatWasSent: true, history: true,
		});
	});
});
