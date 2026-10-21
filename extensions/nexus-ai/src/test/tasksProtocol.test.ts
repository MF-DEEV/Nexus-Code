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
	return [...new Set([...source.matchAll(pattern)].map(one => one[1]))].sort();
}

const CORE = 'src/vs/workbench/contrib/nexus/browser/tasksWindow.ts';
const DETAIL = 'src/vs/workbench/contrib/nexus/browser/tasksDetail.ts';
const CONTRIBUTION = 'src/vs/workbench/contrib/nexus/browser/nexus.contribution.ts';
const WORDS = 'extensions/nexus-ai/src/pure/tasks/words.ts';
const DETAIL_WORDS = 'extensions/nexus-ai/src/pure/tasks/detail.ts';

suite('Nexus AI - the tasks window speaks to the editor', () => {

	// The rows are composed in the extension and drawn in the workbench, two separate compilations:
	// a field renamed on one side is not a type error there, it is a card that silently stops
	// showing something.
	test('the state the extension sends is the state the workbench declares', () => {
		const core = read(CORE);
		const detail = read(DETAIL);
		const words = read(WORDS);
		const detailWords = read(DETAIL_WORDS);

		assert.deepStrictEqual({
			row: fieldsOf(core, 'INexusTaskRow'),
			state: fieldsOf(core, 'INexusTasksState'),
			choice: fieldsOf(core, 'INexusTaskChoice'),
			agent: fieldsOf(core, 'INexusTaskAgentCard'),
			routine: fieldsOf(core, 'INexusRoutineRow'),
			detail: fieldsOf(detail, 'INexusTaskDetail'),
			turn: fieldsOf(detail, 'INexusTaskTurn'),
			step: fieldsOf(detail, 'INexusTaskStep'),
			file: fieldsOf(detail, 'INexusTaskFile'),
		}, {
			row: fieldsOf(words, 'TaskRow'),
			state: fieldsOf(words, 'TasksState'),
			choice: fieldsOf(words, 'TaskChoice'),
			agent: fieldsOf(words, 'TaskAgentCard'),
			routine: fieldsOf(words, 'RoutineRow'),
			detail: fieldsOf(detailWords, 'TaskDetail'),
			turn: fieldsOf(detailWords, 'DetailTurn'),
			step: fieldsOf(detailWords, 'DetailStep'),
			file: fieldsOf(detailWords, 'DetailFile'),
		});
	});

	// Neither side can see the other's registry, and executeCommand of an unknown id fails quietly:
	// a renamed command is a button that does nothing at all.
	test('every command one side calls, the other side registers', () => {
		const editor = read(CORE) + read(DETAIL);
		const extension = ['tasksWindow.ts', 'tasksIndicator.ts', 'extension.ts'].map(one => read('extensions/nexus-ai/src', one)).join('\n');
		const registeredByTheExtension = commandsIn(extension, /registerCommand\('(nexusAi\.tasks\.[\w.]+)'/g);
		const registeredByTheEditor = commandsIn(read(CONTRIBUTION), /registerCommand\('(nexus\.tasks\.[\w.]+)'/g);

		assert.deepStrictEqual({
			calledByTheEditor: commandsIn(editor, /executeCommand<?[^(]*\('(nexusAi\.tasks\.[\w.]+)'/g).filter(one => !registeredByTheExtension.includes(one)),
			calledByTheExtension: commandsIn(read('extensions/nexus-ai/src/tasksWindow.ts'), /const \w+ = '(nexus\.tasks\.[\w.]+)'/g).filter(one => !registeredByTheEditor.includes(one)),
		}, {
			calledByTheEditor: [],
			calledByTheExtension: [],
		});
	});

	// A state the workbench has no class for is a row drawn with no mark and no colour.
	test('the states on the wire are the states the workbench draws', () => {
		const declared = /NEXUS_TASK_STATES: readonly string\[\] = \[([^\]]+)\]/.exec(read(CORE));
		const { WIRE_STATES } = require('../pure/tasks/words') as { WIRE_STATES: readonly string[] };

		assert.deepStrictEqual(declared ? [...declared[1].matchAll(/'([\w-]+)'/g)].map(one => one[1]) : [], [...WIRE_STATES]);
	});
});
