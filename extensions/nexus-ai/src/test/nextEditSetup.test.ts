/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..', '..', '..');

function read(path: string): string {
	return readFileSync(join(ROOT, path), 'utf8');
}

// Three ways in, written in two compilations: the Setup walkthrough and the library's card are core,
// the commands and the context key are the extension's. A name that drifts on one side is a button
// that does nothing, or a walkthrough step that never ticks, and neither says so.
suite('Nexus AI - installing next edit predictions, wired through', () => {

	test('every command and context key the walkthrough and the library card name, the extension registers', () => {
		const walkthrough = read('src/vs/workbench/contrib/welcomeGettingStarted/common/gettingStartedContent.ts');
		const library = read('src/vs/workbench/contrib/nexus/browser/modelLibrary.ts');
		const setup = read('extensions/nexus-ai/src/nextEditSetup.ts');
		const manifest = JSON.parse(read('extensions/nexus-ai/package.json')) as { contributes: { commands: { command: string }[]; configuration: { properties: Record<string, unknown> } } };
		const named = [
			...[...walkthrough.matchAll(/command:(nexusAi\.nextEdit\.[\w.]+)/g)].map(one => one[1]),
			...[...library.matchAll(/'(nexusAi\.nextEdit\.[\w.]+)'/g)].map(one => one[1]),
		];
		const registered = [...setup.matchAll(/registerCommand\('(nexusAi\.nextEdit\.[\w.]+)'/g)].map(one => one[1]);
		assert.deepStrictEqual({
			named: [...new Set(named)].sort(),
			unregistered: named.filter(one => !registered.includes(one)),
			inThePalette: manifest.contributes.commands.some(one => one.command === 'nexusAi.nextEdit.install'),
			completesOn: /completionEvents: \['onContext:(nexusAi\.nextEdit\.\w+)', 'onCommand:nexusAi\.nextEdit\.install'\]/.exec(walkthrough)?.[1],
			contextSet: /const READY_CONTEXT = '([\w.]+)';/.exec(setup)?.[1],
			switchDeclared: Object.keys(manifest.contributes.configuration.properties).includes('nexusAi.nextEdit.useInstalledModel'),
			switchRead: read('extensions/nexus-ai/src/nextEditModel.ts').includes(`'nextEdit.useInstalledModel', true`) && setup.includes(`'nextEdit.useInstalledModel'`),
		}, {
			named: ['nexusAi.nextEdit.install', 'nexusAi.nextEdit.turnOff', 'nexusAi.nextEdit.turnOn'],
			unregistered: [],
			inThePalette: true,
			completesOn: 'nexusAi.nextEdit.ready',
			contextSet: 'nexusAi.nextEdit.ready',
			switchDeclared: true,
			switchRead: true,
		});
	});

	// The offer in the editor is the one surface nobody asked for, so the rules that keep it polite are
	// read where they are kept: once a window, never after Don't Ask Again, never on a guess.
	test('the offer in the editor asks once, remembers no, and never offers what is there or cannot be known', () => {
		const setup = read('extensions/nexus-ai/src/nextEditSetup.ts');
		const missed = /\tmissed\(\): void \{[\s\S]*?\n\t\}/.exec(setup)?.[0] ?? '';
		assert.deepStrictEqual({
			oncePerWindow: missed.includes('this.offered ||') && missed.includes('this.offered = true;'),
			declinedRemembered: missed.includes('this.memory.get<boolean>(DECLINED, false)') && missed.includes('void this.memory.update(DECLINED, true);'),
			notWhenUnknown: missed.includes('!state.listed'),
			notWhenInstalled: missed.includes('state.installed'),
			notWhileDownloading: missed.includes('this.installer.pulling'),
			onlyForAChangeWithSomewhereToGo: /pattern\.kind === 'signature'[\s\S]{0,200}isWorthJumping\(pattern, found, pattern\.at, this\.limits\(\)\)[\s\S]{0,60}this\.missing\(\)/.test(read('extensions/nexus-ai/src/nextEditWatch.ts')),
		}, {
			oncePerWindow: true,
			declinedRemembered: true,
			notWhenUnknown: true,
			notWhenInstalled: true,
			notWhileDownloading: true,
			onlyForAChangeWithSomewhereToGo: true,
		});
	});
});
