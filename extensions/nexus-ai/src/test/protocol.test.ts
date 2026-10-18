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

function commandsIn(source: string, pattern: RegExp): string[] {
	return [...source.matchAll(pattern)].map(one => one[1]).sort();
}

const CORE = 'src/vs/workbench/contrib/nexus/browser/modelLibrary.ts';
const CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';

suite('Nexus AI - the model library speaks to the editor', () => {

	// The state is built in the extension and drawn in the workbench, which are separate compilations:
	// a field renamed on one side is not a type error, it is a card that silently stops showing something.
	test('the state the extension sends is the state the workbench declares', () => {
		const core = read(CORE);
		const pure = read('extensions/nexus-ai/src/pure/library.ts');

		assert.deepStrictEqual({
			entry: fieldsOf(core, 'INexusLibraryEntry'),
			state: fieldsOf(core, 'INexusLibraryState'),
			variant: fieldsOf(core, 'INexusLibraryVariant'),
			progress: fieldsOf(core, 'INexusLibraryProgress'),
			settled: fieldsOf(core, 'INexusLibrarySettled'),
			service: fieldsOf(core, 'INexusLibraryService'),
			cloudModel: fieldsOf(core, 'INexusLibraryCloudModel'),
		}, {
			entry: fieldsOf(pure, 'LibraryEntry'),
			state: fieldsOf(pure, 'LibraryState'),
			variant: fieldsOf(read('extensions/nexus-ai/src/pure/catalog.ts'), 'CatalogVariant'),
			progress: fieldsOf(pure, 'LibraryProgress'),
			settled: fieldsOf(pure, 'LibrarySettled'),
			service: fieldsOf(pure, 'LibraryService'),
			cloudModel: fieldsOf(pure, 'LibraryCloudModel'),
		});
	});

	// The tab is a string on the wire and a union in the extension. A tab id drawn in the workbench
	// that the extension does not recognise is a click that silently does nothing at all.
	test('the tabs the workbench draws are the tabs the extension accepts', () => {
		const core = read(CORE);
		const drawn = [...core.matchAll(/\{ id: '(\w+)', label: localize\('nexus\.library\.tab\./g)].map(one => one[1]);
		const accepted = /export type LibraryTab = ([^;]+);/.exec(read('extensions/nexus-ai/src/pure/library.ts'));

		assert.deepStrictEqual({
			drawn,
			accepted: accepted ? [...accepted[1].matchAll(/'(\w+)'/g)].map(one => one[1]) : [],
		}, {
			drawn: ['local', 'cloud'],
			accepted: ['local', 'cloud'],
		});
	});

	// Neither side can see the other's registry, so a command renamed in one place is a button that
	// does nothing at all - and nothing says so, because executeCommand of an unknown id just fails.
	test('every command one side calls, the other side registers', () => {
		const core = read(CORE) + read(CONTRIBUTION);
		const library = read('extensions/nexus-ai/src/modelLibrary.ts');

		assert.deepStrictEqual({
			calledByTheEditor: commandsIn(core, /executeCommand<?[^(]*\('(nexusAi\.[\w.]+)'/g),
			calledByTheExtension: [...new Set(commandsIn(library, /const \w+ = '(nexus\.modelLibrary\.[\w.]+)'/g))],
		}, {
			calledByTheEditor: commandsIn(library, /registerCommand\('(nexusAi\.library\.[\w.]+)'/g),
			calledByTheExtension: commandsIn(core, /registerCommand\('(nexus\.modelLibrary\.[\w.]+)'/g),
		});
	});

	// The picker's two halves are built in src/pure/picker.ts and pushed over; the panel draws what
	// it is handed and decides nothing about a model on its own. Which half it opens on is worked
	// out from the chosen model, so it goes stale the moment somebody picks - from the panel or from
	// the library's Use button - unless it is sent again. Left stale, a reader answering with a
	// hosted model reopens the picker on the local half every time, with their own choice nowhere.
	test('the halves are re-sent every time the chosen model changes', () => {
		const view = read('extensions/nexus-ai/src/chatViewProvider.ts');
		const panel = read('extensions/nexus-ai/media/main.js');

		assert.deepStrictEqual({
			builtWhereItCanBeTested: view.includes(`from './pure/picker'`),
			sentWithTheList: view.includes('picker: pickerViews(faces, this.model)'),
			// Both ways the choice can change, and the one place that answers them.
			rebuiltOnEveryPick: (view.match(/this\.sendPicker\(\);/g) ?? []).length,
			panelTakesIt: panel.includes(`case 'picker':`),
			panelDrawsWhatItIsHanded: panel.includes('pickerViews[pickerTab]'),
		}, {
			builtWhereItCanBeTested: true,
			sentWithTheList: true,
			rebuiltOnEveryPick: 2,
			panelTakesIt: true,
			panelDrawsWhatItIsHanded: true,
		});
	});

	test('the panel asks the editor to open the library, and the extension declares that command', () => {
		const manifest: { contributes: { commands: { command: string; title: string }[] } } = JSON.parse(read('extensions/nexus-ai/package.json'));

		assert.deepStrictEqual({
			panelAsks: read('extensions/nexus-ai/media/main.js').includes(`type: 'browse'`),
			panelHasTheButton: read('extensions/nexus-ai/media/panel.html').includes('id="browse-models"'),
			viewHandlesIt: read('extensions/nexus-ai/src/chatViewProvider.ts').includes(`case 'browse':`),
			declared: manifest.contributes.commands.filter(one => one.command === 'nexusAi.browseModels').map(one => one.title),
			// And the cloud half asks for the cloud half of the library, since the only thing worth
			// doing there is connecting a service. The library opens local unless it is told.
			cloudAsksForCloud: read('extensions/nexus-ai/media/main.js').includes(`type: 'browse', tab: 'cloud'`),
			libraryOpensWhereItIsTold: read('extensions/nexus-ai/src/modelLibrary.ts').includes('this.tab = this.opensOn;')
				&& read(CORE).includes('this.applyTab(state.tab);'),
		}, {
			panelAsks: true,
			panelHasTheButton: true,
			viewHandlesIt: true,
			cloudAsksForCloud: true,
			libraryOpensWhereItIsTold: true,
			declared: ['Browse Models…'],
		});
	});
});
