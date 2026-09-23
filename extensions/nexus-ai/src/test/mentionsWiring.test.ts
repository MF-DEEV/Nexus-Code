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
			sameExclusions: gatherer.includes('findFiles(`**/*${cleaned}*/**`, NEVER,'),
			drawn: panel.includes(`glyph('folder', 'file-mark'), text('file-name', \`\${one.name}/\`)`),
			chosen: panel.includes('one.folder ? folderElement(one) : mentionElement(one)'),
		}, { offered: true, carriesItsResource: true, sameExclusions: true, drawn: true, chosen: true });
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
			quotesOnlyWhatIsSent: block.includes('this.problems.withContext(serious.slice(0, MOST_PROBLEMS))'),
			// Every problem still counted, so the report does not claim twenty were all there were.
			countsTheRest: block.includes('[...quoted, ...serious.slice(MOST_PROBLEMS)]'),
			fitted: block.includes('describeProblemsWithin(') && block.includes('PROBLEMS_SHARE'),
			titled: gatherer.includes(`{ title: 'problems', body: more.problems }`),
			besideTheTerminal: parts.indexOf('parts.push(terminalPart);') < parts.indexOf('parts.push(problemsPart);')
				&& parts.indexOf('parts.push(problemsPart);') < parts.indexOf('parts.push(found.part);'),
			withNothingOpen: gatherer.includes('...(problemsPart ? [problemsPart] : [])'),
		}, {
			readOnAsk: true, quotesOnlyWhatIsSent: true, countsTheRest: true, fitted: true, titled: true,
			besideTheTerminal: true, withNothingOpen: true,
		});
	});
});
