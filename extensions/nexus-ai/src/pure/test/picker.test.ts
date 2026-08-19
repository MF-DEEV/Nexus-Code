/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ModelInfo } from '../../providers/modelProvider';
import { facesOf } from '../models';
import { openingTab, pickerView, pickerViews, tabOf } from '../picker';

/** What a person actually has: four local models, one that cannot chat, and two services. */
const INSTALLED: ModelInfo[] = [
	{ name: 'qwen2.5-coder:1.5b', sizeBytes: 986e6, quantisation: 'Q4_K_M', contextTokens: 32768 },
	{ name: 'qwen2.5-coder:7b', sizeBytes: 4.7e9, quantisation: 'Q4_K_M', contextTokens: 32768 },
	{ name: 'deepseek-r1:1.5b', sizeBytes: 1.1e9, quantisation: 'Q4_K_M', contextTokens: 131072 },
	{ name: 'llama3.1:8b', sizeBytes: 4.9e9, quantisation: 'Q4_K_M', contextTokens: 131072 },
	{ name: 'nomic-embed-text:latest', sizeBytes: 274e6 },
	{ name: 'claude-cli/fable', family: 'anthropic', contextTokens: 200000, remote: true, via: 'Claude Code', kind: 'cli' },
	{ name: 'claude-cli/fable[1m]', family: 'anthropic', contextTokens: 1000000, remote: true, via: 'Claude Code', kind: 'cli' },
	{ name: 'anthropic/claude-sonnet-5', family: 'anthropic', contextTokens: 1000000, remote: true, via: 'Anthropic', kind: 'key' },
];

const FACES = facesOf(INSTALLED);

/** One row as a line: `name | chip | cells`, so a whole tab reads as a table. */
function row(one: { face: { name: string }; chip: string; cells: readonly string[] }): string {
	return [one.face.name, one.chip || '-', one.cells.map(cell => cell || '-').join(' ')].join(' | ');
}

suite('Nexus AI - the two halves of the model picker', () => {

	// The split the whole redesign is about. A question leaving this machine is the one thing about
	// a model that has to be visible before it is asked, and as a tab it is said once rather than
	// buried third in a grey sentence that the panel's width then cuts off.
	test('a model belongs to the half that answers it', () => {
		assert.deepStrictEqual(FACES.map(face => `${face.name} ${tabOf(face)}`), [
			'deepseek-r1:1.5b local',
			'llama3.1:8b local',
			'qwen2.5-coder:1.5b local',
			'qwen2.5-coder:7b local',
			'anthropic/claude-sonnet-5 cloud',
			'claude-cli/fable cloud',
			'claude-cli/fable[1m] cloud',
			'nomic-embed-text:latest local',
		]);
	});

	// Two columns on this machine, one on the other tab, because the facts differ: a local model is
	// chosen by what it costs on disk, and a hosted one costs nothing here.
	test('the local tab is one unheaded group with a size and a window', () => {
		const view = pickerView(FACES, 'local', '');

		assert.deepStrictEqual({
			columns: view.columns,
			counts: view.counts,
			groups: view.groups.map(group => `${group.title || '-'} / ${group.note || '-'}`),
			rows: view.groups.flatMap(group => group.rows).map(row),
			empty: view.empty,
		}, {
			columns: ['Size', 'Context'],
			counts: { local: 5, cloud: 3 },
			groups: ['- / -'],
			rows: [
				'deepseek-r1:1.5b | reason | 1.1 GB 128k',
				'llama3.1:8b | - | 4.9 GB 128k',
				'qwen2.5-coder:1.5b | - | 986 MB 32k',
				'qwen2.5-coder:7b | - | 4.7 GB 32k',
				'nomic-embed-text:latest | embed | 274 MB -',
			],
			empty: '',
		});
	});

	// `Claude Code` does not fit in a column at 320px, and shortening it to `CLI` answers a question
	// nobody asked - two connected services can both be CLIs. It is a heading instead, and the thing
	// the shortening was really carrying, whether this costs a second invoice, goes beside it.
	test('the cloud tab groups by service, and says which ones cost extra', () => {
		const view = pickerView(FACES, 'cloud', '');

		assert.deepStrictEqual({
			columns: view.columns,
			groups: view.groups.map(group => `${group.title} / ${group.note}`),
			rows: view.groups.flatMap(group => group.rows).map(row),
		}, {
			columns: ['Context'],
			groups: ['Anthropic / API key', 'Claude Code / subscription'],
			rows: [
				'anthropic/claude-sonnet-5 | - | 1M',
				'claude-cli/fable | - | 200k',
				'claude-cli/fable[1m] | - | 1M',
			],
		});
	});

	// `qwen2.5-coder:7b  CODE` is the name written twice, and at 320px every character the chip takes
	// is one the name loses to an ellipsis. The dimmed row is the exception: its chip is the only
	// thing on screen saying why it cannot be chosen.
	test('the chip is only for a purpose the name does not already give away', () => {
		const chips = facesOf([
			{ name: 'qwen2.5-coder:7b' },
			{ name: 'codellama:13b' },
			{ name: 'deepseek-r1:8b' },
			{ name: 'llava:7b' },
			{ name: 'llama3.1:8b' },
			{ name: 'nomic-embed-text:latest' },
		]);

		assert.deepStrictEqual(
			pickerView(chips, 'local', '').groups[0].rows.map(one => `${one.face.title} ${one.chip || '-'}`),
			[
				'codellama -',
				'deepseek-r1 reason',
				'llama3.1 -',
				'llava vision',
				'qwen2.5-coder -',
				'nomic-embed-text embed',
			]);
	});

	// The two Claude Code entries have the same mark and very nearly the same name; before this the
	// only thing telling them apart sat at the end of a line the panel was already ellipsising.
	test('two runs of one model are told apart by the column, not by the end of a cut-off line', () => {
		const rows = pickerView(FACES, 'cloud', 'fable').groups.flatMap(group => group.rows);

		assert.deepStrictEqual(rows.map(row), [
			'claude-cli/fable | - | 200k',
			'claude-cli/fable[1m] | - | 1M',
		]);
	});

	// The columns are drawn once and hidden from a screen reader, so each row has to say in words
	// what its own cells mean - otherwise it is heard as a name and two unexplained numbers.
	test('a row says in words what its cells mean', () => {
		const local = pickerView(FACES, 'local', 'qwen2.5-coder:7b').groups[0].rows[0];
		const muted = pickerView(FACES, 'local', 'nomic').groups[0].rows[0];
		const cloud = pickerView(FACES, 'cloud', 'fable[1m]').groups[0].rows[0];

		assert.deepStrictEqual([local.spoken, muted.spoken, cloud.spoken], [
			'qwen2.5-coder:7b, code, 7B, Q4_K_M, 4.7 GB on disk, 32k context',
			'nomic-embed-text:latest, embedding, 274 MB on disk, cannot answer questions',
			'claude-cli/fable[1m], Claude Code, subscription, 1M context',
		]);
	});

	// Three different situations that all used to read as one blank list. A picker that says "no
	// models" while somebody is looking at the box they typed into is blaming them for its filter.
	test('an empty tab says which kind of empty it is', () => {
		const nothing = facesOf([]);

		assert.deepStrictEqual([
			pickerView(FACES, 'local', 'mixtral').empty,
			pickerView(nothing, 'local', '').empty,
			pickerView(facesOf(INSTALLED.filter(one => !one.remote)), 'cloud', '').empty,
			pickerView(FACES, 'cloud', '').empty,
		], [
			'Nothing matches "mixtral".',
			'No models are installed on this machine yet. Install one below.',
			'No service is connected. A question is answered on this machine until you connect one.',
			'',
		]);
	});

	// Opening on the tab that hides the model about to answer is the fifth thing wrong with the old
	// picker: the current choice is invisible. With nothing chosen it is local - nothing here
	// connects a service for anybody, so a picker opening on Cloud is a picker advertising an upsell.
	test('the picker opens on the half holding the model that answers', () => {
		assert.deepStrictEqual([
			openingTab(FACES, 'qwen2.5-coder:7b'),
			openingTab(FACES, 'claude-cli/fable[1m]'),
			openingTab(FACES, 'a model that was uninstalled'),
			openingTab(FACES, undefined),
			openingTab(facesOf([]), undefined),
		], ['local', 'cloud', 'local', 'local', 'local']);
	});

	// Both halves travel together, unnarrowed: the panel narrows rows by name as they are typed,
	// and a round trip per keystroke is a picker that lags behind the typing.
	test('both halves and the opening tab are sent as one', () => {
		const views = pickerViews(FACES, 'claude-cli/fable');

		assert.deepStrictEqual({
			opening: views.opening,
			local: views.local.groups.flatMap(group => group.rows).length,
			cloud: views.cloud.groups.map(group => group.title),
			counts: views.cloud.counts,
		}, {
			opening: 'cloud',
			local: 5,
			cloud: ['Anthropic', 'Claude Code'],
			counts: { local: 5, cloud: 3 },
		});
	});
});
