/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { contextLabel, defaultModel, faceOf, facesOf, sizeLabel } from '../models';

/** `title tag | family | purpose | parameters | quantisation`, so a table reads as one. */
function read(name: string, extras: { sizeBytes?: number; parameterSize?: string; family?: string; quantisation?: string; contextTokens?: number } = {}): string {
	const face = faceOf({ name, ...extras });
	return [face.title, face.tag || '-', face.family, face.purpose, face.parameters ?? '-', face.quantisation ?? '-', face.size ?? '-']
		.join(' | ');
}

suite('Nexus AI - reading what a local model is', () => {

	test('the names a person actually has installed', () => {
		assert.deepStrictEqual([
			read('qwen2.5-coder:1.5b'),
			read('qwen2.5-coder:7b'),
			read('llama3.2:3b'),
			read('deepseek-r1:8b'),
			read('gemma3:4b'),
			read('mistral:latest'),
			read('phi4:14b'),
			read('codellama:13b-instruct-q4_K_M'),
			read('llava:7b'),
			read('nomic-embed-text:latest'),
		], [
			'qwen2.5-coder | 1.5b | qwen | code | 1.5B | - | -',
			'qwen2.5-coder | 7b | qwen | code | 7B | - | -',
			'llama3.2 | 3b | llama | general | 3B | - | -',
			'deepseek-r1 | 8b | deepseek | reasoning | 8B | - | -',
			'gemma3 | 4b | gemma | general | 4B | - | -',
			'mistral | latest | mistral | general | - | - | -',
			'phi4 | 14b | phi | general | 14B | - | -',
			'codellama | 13b-instruct-q4_K_M | llama | code | 13B | Q4_K_M | -',
			'llava | 7b | llama | vision | 7B | - | -',
			'nomic-embed-text | latest | nomic | embedding | - | - | -',
		]);
	});

	test('a model from a registry path is named by what it is, not where it came from', () => {
		assert.deepStrictEqual(read('hf.co/bartowski/Qwen2.5-7B-GGUF:Q4_K_M'), 'Qwen2.5-7B-GGUF | Q4_K_M | qwen | general | 7B | Q4_K_M | -');
	});

	test('what the backend says fills in a family the name does not give away', () => {
		assert.deepStrictEqual(
			read('mystery:latest', { parameterSize: '32.8B', family: 'Llama', sizeBytes: 19_000_000_000 }),
			'mystery | latest | llama | general | 32.8B | - | 19 GB');
	});

	// Ollama answers `qwen2`, `nomic-bert`, `gemma3`. Taken as-is those are three families nobody
	// has drawn a mark for, so both sources go through the same table.
	test('the backend\'s own name for a family is normalised to the one with a mark', () => {
		assert.deepStrictEqual(
			[
				faceOf({ name: 'qwen2.5-coder:7b', family: 'qwen2' }).family,
				faceOf({ name: 'nomic-embed-text:latest', family: 'nomic-bert' }).family,
				faceOf({ name: 'gemma3:4b', family: 'gemma3' }).family,
				faceOf({ name: 'codellama:13b', family: 'llama' }).family,
				faceOf({ name: 'smollm2:1.7b' }).family,
			],
			['qwen', 'nomic', 'gemma', 'llama', 'smollm']);
	});

	// Ollama reports both on /api/tags, and the picker is the one place a person compares models.
	test('what the backend says about precision and how much it can hold is carried through', () => {
		const face = faceOf({ name: 'qwen2.5-coder:1.5b', quantisation: 'Q4_K_M', contextTokens: 32768, sizeBytes: 986_062_089 });

		assert.deepStrictEqual(
			{ quantisation: face.quantisation, context: face.context, size: face.size },
			{ quantisation: 'Q4_K_M', context: '32k', size: '986 MB' });
	});

	test('a context window is written the way a person would say it', () => {
		assert.deepStrictEqual(
			[contextLabel(32768), contextLabel(131072), contextLabel(4096), contextLabel(512), contextLabel(0), contextLabel(undefined)],
			['32k', '128k', '4k', '512', undefined, undefined]);
	});

	// A hosted model's window is a decimal round number, and put through the binary thousand a
	// 200000-token window reads 195k - a number nobody has ever advertised or gone looking for.
	test('a window advertised in decimal thousands is written in them', () => {
		assert.deepStrictEqual(
			[contextLabel(200000), contextLabel(400000), contextLabel(272000), contextLabel(262144), contextLabel(1048576), contextLabel(2e6)],
			['200k', '400k', '272k', '256k', '1M', '2M']);
	});

	// Claude Code names the larger-window run of a model `opus[1m]`, and the parameter pattern reads
	// that `1m` as a million parameters - so the row for a hosted model whose size nobody publishes
	// came out claiming one, next to a context chip saying the same thing twice.
	test('a bracketed context marker is not read as a parameter count', () => {
		const larger = faceOf({ name: 'claude-cli/opus[1m]', family: 'anthropic', contextTokens: 1000000, remote: true, via: 'Claude Code' });
		const smaller = faceOf({ name: 'claude-cli/opus', family: 'anthropic', contextTokens: 200000, remote: true, via: 'Claude Code' });

		assert.deepStrictEqual(
			[larger, smaller].map(face => [face.title, face.family, face.parameters ?? '-', face.context].join(' | ')),
			[
				'opus[1m] | anthropic | - | 1M',
				'opus | anthropic | - | 200k',
			]);
	});

	test('a size is written the way a person would say it', () => {
		assert.deepStrictEqual(
			[sizeLabel(986_000_000), sizeLabel(4_700_000_000), sizeLabel(19_000_000_000), sizeLabel(0), sizeLabel(undefined)],
			['986 MB', '4.7 GB', '19 GB', undefined, undefined]);
	});

	// An embedding model answers every question with an error. It stays in the list, because seeing
	// that it is installed is worth something, but it sinks and is never chosen for anyone.
	test('what you can talk to comes first, smallest first within a family', () => {
		const faces = facesOf([
			{ name: 'nomic-embed-text:latest' },
			{ name: 'qwen2.5-coder:7b' },
			{ name: 'qwen2.5-coder:1.5b' },
			{ name: 'llama3.2:3b' },
		]);

		assert.deepStrictEqual({
			order: faces.map(face => face.name),
			chats: faces.map(face => face.chats),
		}, {
			order: ['llama3.2:3b', 'qwen2.5-coder:1.5b', 'qwen2.5-coder:7b', 'nomic-embed-text:latest'],
			chats: [true, true, true, false],
		});
	});

	test('the model to start on', () => {
		const faces = facesOf([{ name: 'nomic-embed-text:latest' }, { name: 'llama3.2:3b' }, { name: 'qwen2.5-coder:7b' }]);

		assert.deepStrictEqual({
			remembered: defaultModel(faces, 'qwen2.5-coder:7b'),
			rememberedButGone: defaultModel(faces, 'something-uninstalled:7b'),
			nothingRemembered: defaultModel(faces, undefined),
			onlyEmbeddings: defaultModel(facesOf([{ name: 'nomic-embed-text:latest' }]), undefined),
			// The next-edit model writes a window of code back; asked a question it would echo a file.
			onlyNextEdit: defaultModel(facesOf([{ name: 'hf.co/sweepai/sweep-next-edit-1.5B:latest' }]), undefined),
			nextEditRemembered: defaultModel(facesOf([{ name: 'hf.co/sweepai/sweep-next-edit-1.5B:latest' }, { name: 'llama3.2:3b' }]), 'hf.co/sweepai/sweep-next-edit-1.5B:latest'),
			nothingAtAll: defaultModel([], undefined),
		}, {
			remembered: 'qwen2.5-coder:7b',
			rememberedButGone: 'llama3.2:3b',
			nothingRemembered: 'llama3.2:3b',
			// Rather than choose the one model that answers every question with an error.
			onlyEmbeddings: undefined,
			onlyNextEdit: undefined,
			nextEditRemembered: 'llama3.2:3b',
			nothingAtAll: undefined,
		});
	});

	test('a name nobody has seen before still reads as something', () => {
		assert.deepStrictEqual(read('some-new-thing'), 'some-new-thing | - | some | general | - | - | -');
	});
});
