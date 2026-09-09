/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BROWSER_TOOLS, browserToolNames } from '../../browserTools';
import { namesOf, toolProtocol, TOOLS, ToolSpec } from '../../tools';
import { BACKGROUND_TOOL_NAMES, backgroundTools, NOT_TAUGHT_IN_BACKGROUND } from '../taskTools';

/** A server's tool as `agentToolsFromMcp` shapes it, with the bare alias where it gave one. */
function fromServer(name: string, aliases?: readonly string[]): ToolSpec {
	return { name, summary: `${name} (from the files server)`, params: [], example: `<${name}>\n</${name}>`, ...(aliases ? { aliases } : {}) };
}

suite('Nexus AI - which tools a background task is taught', () => {

	test('every built-in but get_problems, in the catalogue\'s order', () => {
		assert.deepStrictEqual(
			[NOT_TAUGHT_IN_BACKGROUND, BACKGROUND_TOOL_NAMES, backgroundTools(true, []).map(one => one.name)],
			[
				['get_problems'],
				['read_file', 'list_files', 'search_files', 'search_codebase', 'run_command', 'edit_file', 'write_file'],
				['read_file', 'list_files', 'search_files', 'search_codebase', 'run_command', 'edit_file', 'write_file'],
			]);
	});

	test('the names are the catalogue\'s minus the ones not taught, so a new built-in is taught without being named here', () => {
		assert.deepStrictEqual(
			BACKGROUND_TOOL_NAMES,
			TOOLS.map(one => one.name).filter(one => !(NOT_TAUGHT_IN_BACKGROUND as readonly string[]).includes(one)));
	});

	test('search_codebase follows whether there is an index to search', () => {
		assert.deepStrictEqual(
			[backgroundTools(true, []).some(one => one.name === 'search_codebase'), backgroundTools(false, []).some(one => one.name === 'search_codebase')],
			[true, false]);
	});

	test('the built-ins taught are the catalogue\'s own objects, not copies', () => {
		assert.deepStrictEqual(backgroundTools(true, []).map(one => TOOLS.includes(one)), [true, true, true, true, true, true, true]);
	});

	test('no browser name is ever taught, by name or by alias, whoever offers it', () => {
		const offered = [
			...BROWSER_TOOLS,
			fromServer('pw__browser_navigate', ['browser_navigate']),
			fromServer('pw__open', ['open_page']),
			fromServer('files__get_file_info', ['get_file_info']),
		];
		const taught = backgroundTools(true, offered).flatMap(namesOf).map(one => one.toLowerCase());
		const browser = browserToolNames().map(one => one.toLowerCase());
		assert.deepStrictEqual(
			[taught.filter(one => browser.includes(one)), taught.includes('files__get_file_info')],
			[[], true]);
	});

	test('a server tool that takes a built-in\'s name, or get_problems, is dropped rather than taught twice', () => {
		const offered = [fromServer('read_file'), fromServer('GET_PROBLEMS'), fromServer('lint__check', ['codebase_search']), fromServer('files__list')];
		assert.deepStrictEqual(backgroundTools(false, offered).map(one => one.name), ['read_file', 'list_files', 'search_files', 'run_command', 'edit_file', 'write_file', 'files__list']);
	});

	test('an agreed server tool comes after the built-ins, as it was given', () => {
		const agreed = [fromServer('files__get_file_info', ['get_file_info']), fromServer('files__list')];
		assert.deepStrictEqual(backgroundTools(false, agreed).slice(-2), agreed);
	});

	test('the protocol built from these teaches no get_problems and promises no diagnostics', () => {
		const protocol = toolProtocol(backgroundTools(true, []), false);
		assert.deepStrictEqual(
			[/^get_problems — /m.test(protocol), protocol.includes('you are told about any errors the change caused'), /^search_codebase — /m.test(protocol)],
			[false, false, true]);
	});
});
