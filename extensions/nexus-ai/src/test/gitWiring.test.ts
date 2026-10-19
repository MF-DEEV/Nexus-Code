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

const MANIFEST = 'extensions/nexus-ai/package.json';
const PANEL = 'extensions/nexus-ai/media/main.js';
const PROVIDER = 'extensions/nexus-ai/src/chatViewProvider.ts';
const GATHERER = 'extensions/nexus-ai/src/contextGatherer.ts';
const WRITER = 'extensions/nexus-ai/src/gitWriter.ts';
const ENTRY = 'extensions/nexus-ai/src/extension.ts';

interface MenuItem {
	readonly command: string;
	readonly when?: string;
	readonly group?: string;
}

// Source Control and the panel meet the model in several places that nothing type-checks against
// each other: a manifest the workbench reads, commands registered in code, a proposal that has to be
// switched on for a menu to exist at all, and a scope the webview sends as a bare flag.
suite('Nexus AI - the reader\'s changes, wired through', () => {

	test('the sparkle is in the commit box, for git only, and the box\'s menu exists because its proposal is on', () => {
		const manifest = JSON.parse(read(MANIFEST));
		const menus = manifest.contributes.menus as Record<string, MenuItem[]>;
		const tsconfig = read('extensions/nexus-ai/tsconfig.json');
		assert.deepStrictEqual({
			inTheBox: menus['scm/inputBox'],
			icon: manifest.contributes.commands.find((one: { command: string }) => one.command === 'nexusAi.generateCommitMessage')?.icon,
			// Without these the menus are dropped as the manifest is read, with one line in the log.
			proposals: ['contribSourceControlInputBoxMenu', 'contribSourceControlHistoryItemMenu'].every(one => manifest.enabledApiProposals.includes(one) && tsconfig.includes(`vscode.proposed.${one}.d.ts`)),
			review: menus['scm/title'].find(one => one.command === 'nexusAi.reviewChanges'),
			describe: menus['scm/title'].find(one => one.command === 'nexusAi.describeBranch'),
			fromTheGraph: menus['scm/historyItem/context'],
		}, {
			inTheBox: [{ command: 'nexusAi.generateCommitMessage', when: 'scmProvider == git' }],
			icon: '$(sparkle)',
			proposals: true,
			review: { command: 'nexusAi.reviewChanges', when: 'scmProvider == git', group: 'navigation' },
			describe: { command: 'nexusAi.describeBranch', when: 'scmProvider == git', group: '9_nexusAi@1' },
			fromTheGraph: [{ command: 'nexusAi.describeSinceCommit', when: 'scmProvider == git', group: '9_nexusAi@1' }],
		});
	});

	test('every command the manifest names is registered, and the one that needs a commit is not in the palette', () => {
		const manifest = JSON.parse(read(MANIFEST));
		const code = read(WRITER) + read(ENTRY);
		const ids = ['nexusAi.generateCommitMessage', 'nexusAi.reviewChanges', 'nexusAi.describeBranch', 'nexusAi.describeSinceCommit'];
		const palette = manifest.contributes.menus.commandPalette as MenuItem[];
		assert.deepStrictEqual({
			declared: ids.filter(id => manifest.contributes.commands.some((one: { command: string }) => one.command === id)),
			registered: ids.filter(id => code.includes(`registerCommand('${id}'`)),
			palette: ids.map(id => palette.find(one => one.command === id)?.when),
		}, {
			declared: ids,
			registered: ids,
			palette: [
				'config.git.enabled && !git.missing && gitOpenRepositoryCount != 0',
				'config.git.enabled && !git.missing && gitOpenRepositoryCount != 0',
				'config.git.enabled && !git.missing && gitOpenRepositoryCount != 0',
				'false',
			],
		});
	});

	// `settings.test.ts` reads `getConfiguration('nexusAi').get(...)` written as one expression, and these
	// are read through a `settings` variable, so the defaults in code are held to the manifest here.
	test('every Git setting read in code has the default the manifest declares', () => {
		const manifest = JSON.parse(read(MANIFEST)).contributes.configuration.properties as Record<string, { default: unknown }>;
		const writer = read(WRITER);
		const reads = [...writer.matchAll(/settings\.get<\w+>\('(?<key>[\w.]+)', (?<fallback>[^)]+)\)/g)].map(match => match.groups!);
		assert.deepStrictEqual({
			count: reads.length >= 7,
			mismatched: reads.filter(one => manifest[`nexusAi.${one.key}`]?.default !== JSON.parse(one.fallback.replace(/'/g, '"'))).map(one => one.key),
		}, { count: true, mismatched: [] });
	});

	// The box hands its command the repository root, its groups and a token its own Cancel button
	// cancels. Read in that order, or the message goes to the first repository and Cancel does nothing.
	test('the box\'s repository and its Cancel reach the work', () => {
		const writer = read(WRITER);
		assert.deepStrictEqual({
			arguments: writer.includes(`registerCommand('nexusAi.generateCommitMessage', (root?: unknown, _groups?: unknown, token?: vscode.CancellationToken) =>`),
			cancels: writer.includes('token?.onCancellationRequested(() => abort.abort())'),
			// A commit is the reader's decision: the message goes in the box and nothing is committed.
			writesTheBox: writer.includes('repository.inputBox.value = withTrailers(message, trailers);'),
			// Neither the API's `commit()` nor the git extension's commit commands.
			neverCommits: !/\.commit\(|'git\.commit(All|Staged|Empty)?'/.test(writer),
			// Somebody typing while the model answered keeps what they typed.
			keepsTyping: writer.includes('if (repository.inputBox.value !== before) {'),
			// Asked without waiting: the box's Cancel stays up for as long as the command runs.
			doesNotWaitForTheAnswer: !/await vscode\.window\.showInformationMessage\(\s*vscode\.l10n\.t\('The commit message box changed/.test(writer),
			// The attribution lines go, except the ones the author had already written in the box.
			noCredit: writer.includes(`const message = messageFrom(reply, trailers.join('\\n'));`),
			// A late Replace only while the box is as it was and no newer message has been written.
			staleReplace: writer.includes('if (chose === replace && repository.inputBox.value === asked && this.latest.get(key) === abort) {'),
		}, { arguments: true, cancels: true, writesTheBox: true, neverCommits: true, keepsTyping: true, doesNotWaitForTheAnswer: true, noCredit: true, staleReplace: true });
	});

	// `@git` is a scope like `@problems`: sent as a flag, kept on the turn, read when Enter is pressed,
	// fitted to its share and placed first among the scopes, and named on the trail.
	test('@git is read when the question is asked, fitted, placed as its subject, and says when it could not be read', () => {
		const panel = read(PANEL);
		const provider = read(PROVIDER);
		const gatherer = read(GATHERER);
		const parts = gatherer.slice(gatherer.indexOf('const parts: ContextPart[] = [...named];'));
		const block = provider.slice(provider.indexOf('private async gitBlock('), provider.indexOf('\n\t}', provider.indexOf('private async gitBlock(')));
		assert.deepStrictEqual({
			offered: /\bgit: \{\n\t\t\ticon: 'git',/.test(panel) && panel.includes(`git: 'M4 1.9a1.3`),
			// `@diff` and `@changes` find it too, since those are the words the issue asked for.
			otherWords: panel.includes(`also: ['diff', 'changes'],`) && panel.includes('(SCOPES[scope].also || []).some(word => word.startsWith(asked))'),
			onTheMessage: provider.includes('problems?: boolean; docs?: boolean; git?: boolean; web?: boolean }'),
			onTheTurn: read('extensions/nexus-ai/src/turn.ts').includes('git?: boolean;'),
			readOnAsk: provider.includes('const fromGit = scopes.git ? await this.gitBlock(budget) : undefined;'),
			fitted: block.includes('Math.floor(budget * GIT_SHARE)'),
			titled: gatherer.includes(`{ title: 'git', body: more.git }`),
			first: parts.indexOf('parts.push(gitPart);') >= 0 && parts.indexOf('parts.push(gitPart);') < parts.indexOf('parts.push(terminalPart);'),
			withNothingOpen: gatherer.includes('...(gitPart ? [gitPart] : [])'),
			saysWhy: provider.includes('if (fromGit?.why) {') && provider.includes(`...(fromGit?.why ? ['the changes'] : [])`),
			onTheTrail: read('extensions/nexus-ai/src/pure/reasoning.ts').includes(`said.push('the changes');`),
		}, {
			offered: true, otherWords: true, onTheMessage: true, onTheTurn: true, readOnAsk: true, fitted: true, titled: true,
			first: true, withNothingOpen: true, saysWhy: true, onTheTrail: true,
		});
	});

	// A review is somebody reading. In Agent mode a model asked to review goes and changes what it
	// was shown, so it is asked in Chat whatever the panel is in, through `/review` so a project's own
	// review prompt is the one used, and with the changes attached the way `@git` attaches them.
	test('a review from Source Control is /review, in Chat, with the changes attached', () => {
		const provider = read(PROVIDER);
		assert.deepStrictEqual({
			asked: provider.includes(`await this.ask('/review the changes since the last commit', { scopes: { git: true }, mode: 'chat' });`),
			askTakesScopes: provider.includes('async ask(question: string, options: { scopes?: Scopes; pinned?: readonly Pinned[]; mode?: ModeId } = {}): Promise<void> {')
				&& provider.includes('scopesOf(options.scopes), [], undefined, options.pinned ?? [], options.mode);'),
			wired: read(ENTRY).includes(`vscode.commands.registerCommand('nexusAi.reviewChanges', () => chatView.reviewChanges()),`),
		}, { asked: true, askTakesScopes: true, wired: true });
	});

	// The git extension's API is what decides whether git runs at all - it is off in a workspace
	// nobody trusted and under `git.enabled: false` - so it is asked before anything is spawned.
	test('git is only run in a repository the git extension opened', () => {
		const context = read('extensions/nexus-ai/src/gitContext.ts');
		assert.deepStrictEqual({
			trust: context.includes('if (!vscode.workspace.isTrusted) {'),
			setting: context.includes(`getConfiguration('git').get<boolean>('enabled', true)`),
			fromTheExtension: context.includes(`vscode.extensions.getExtension<GitExtension>('vscode.git')`),
			waitsForDiscovery: context.includes(`if (api.state !== 'initialized') {`),
		}, { trust: true, setting: true, fromTheExtension: true, waitsForDiscovery: true });
	});
});
