/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { canInfillFromShow, contextLimitFromShow, fimFamilyOf, isBaseTag, stopTokensFor, visionFromShow } from '../fimFamilies';

/**
 * The template `qwen2.5-coder:1.5b` actually ships with, read out of the blob Ollama stored on this
 * machine. Kept verbatim rather than paraphrased: the whole point of the check is that this exact
 * string is what a real installation answers with.
 */
const QWEN_TEMPLATE = '{{- if .Suffix }}<|fim_prefix|>{{ .Prompt }}<|fim_suffix|>{{ .Suffix }}<|fim_middle|>\n{{- else if .Messages }}\n<|im_start|>assistant\n{{ end }}';

/** A model with no fill-in-the-middle branch: `codellama:7b`, the instruct tag. */
const CHAT_ONLY_TEMPLATE = '[INST] <<SYS>>{{ .System }}<</SYS>>\n\n{{ .Prompt }} [/INST]';

suite('Nexus AI - what a model that fills holes needs said to it', () => {

	test('a family is recognised from the model name', () => {
		const read = (model: string) => `${model} -> ${fimFamilyOf(model)}`;
		assert.deepStrictEqual([
			'qwen2.5-coder:1.5b', 'qwen2.5-coder:7b-base', 'codeqwen:latest',
			'codellama:7b-code', 'codegemma:code', 'starcoder2:3b',
			'deepseek-coder-v2:16b', 'codestral:latest', 'stable-code:3b', 'granite-code:8b',
			'llama3.2:1b',
		].map(read), [
			'qwen2.5-coder:1.5b -> qwen',
			'qwen2.5-coder:7b-base -> qwen',
			'codeqwen:latest -> qwen',
			'codellama:7b-code -> codellama',
			'codegemma:code -> codegemma',
			'starcoder2:3b -> starcoder',
			'deepseek-coder-v2:16b -> deepseek',
			'codestral:latest -> codestral',
			'stable-code:3b -> stablecode',
			'granite-code:8b -> granite',
			'llama3.2:1b -> undefined',
		]);
	});

	/**
	 * The bytes, not the look of them. DeepSeek's markers use U+FF5C FULLWIDTH VERTICAL LINE and
	 * U+2581 LOWER ONE EIGHTH BLOCK, and typed as an ASCII bar and an underscore they are simply
	 * different strings that never match anything the model emits. That mistake is in a shipped
	 * extension today, where it silently stops DeepSeek completions ever terminating early - so it
	 * is asserted here in escapes, where nobody can "tidy" it into ASCII without the test failing.
	 */
	test('the markers that end a completion are the bytes the model writes, not lookalikes', () => {
		const deepseek = stopTokensFor('deepseek-coder-v2:16b');
		// allow-any-unicode-next-line
		assert.ok(deepseek.includes('<｜fim▁begin｜>'), 'fim begin must use U+FF5C and U+2581');
		// allow-any-unicode-next-line
		assert.ok(deepseek.includes('<｜fim▁hole｜>'));
		// allow-any-unicode-next-line
		assert.ok(deepseek.includes('<｜end▁of▁sentence｜>'));
		assert.ok(!deepseek.some(stop => stop.includes('<|fim|begin|>')), 'never the ASCII lookalike');

		// CodeLlama's pieces carry a leading U+2581 in the vocabulary, so both spellings are needed.
		const codellama = stopTokensFor('codellama:7b-code');
		// allow-any-unicode-next-line
		assert.ok(codellama.includes('<EOT>') && codellama.includes('▁<EOT>'));

		// StarCoder2's real end-of-text marker. Ollama's own template writes `<|end_of_text|>`, which
		// is not in that model's vocabulary at all - so it is not what we stop on.
		const starcoder = stopTokensFor('starcoder2:3b');
		assert.ok(starcoder.includes('<|endoftext|>'));
		assert.ok(!starcoder.includes('<|end_of_text|>'));
	});

	/**
	 * Not a token in any of these models, which is exactly why it needs catching here: a model that
	 * writes it is writing ordinary characters that no vocabulary check would ever see. Observed on
	 * qwen2.5-coder:1.5b-base, offered as part of a suggestion ready to be accepted into a file.
	 */
	test('the cursor marker a model invents is stopped on, though it is not a real token', () => {
		for (const model of ['qwen2.5-coder:1.5b', 'codellama:7b-code', 'something-else:3b']) {
			assert.ok(stopTokensFor(model).includes('<|cursor|>'), model);
		}
	});

	test('a model nobody recognises still gets the markers every family uses', () => {
		const stops = stopTokensFor('some-new-coder:4b');
		assert.ok(stops.includes('<|fim_middle|>') && stops.includes('<fim_middle>') && stops.includes('<EOT>'));
	});

	/**
	 * Capability comes from the server. Two sources, because both have been the only one available
	 * at different versions - and the newer one wins outright, so a server that lists capabilities
	 * and does not list `insert` is believed rather than second-guessed from its template.
	 */
	test('whether a model can fill a hole is read from what the server said', () => {
		const read = (label: string, show: Parameters<typeof canInfillFromShow>[0]) => `${label}: ${canInfillFromShow(show)}`;
		assert.deepStrictEqual([
			read('nothing at all', undefined),
			read('capabilities say insert', { capabilities: ['completion', 'tools', 'insert'] }),
			read('capabilities without insert', { capabilities: ['completion', 'tools'], template: QWEN_TEMPLATE }),
			read('old server, template branches on suffix', { template: QWEN_TEMPLATE }),
			read('old server, chat-only template', { template: CHAT_ONLY_TEMPLATE }),
			read('no template layer at all', {}),
		], [
			'nothing at all: false',
			'capabilities say insert: true',
			'capabilities without insert: false',
			'old server, template branches on suffix: true',
			'old server, chat-only template: false',
			'no template layer at all: false',
		]);
	});

	/**
	 * Guessed wrong, this costs the reader a wait and then a jargon 400 - measured against Ollama
	 * 0.32.15, `qwen2.5-coder:7b` with an image attached answers "Multimodal data provided, but
	 * model does not support multimodal requests" and nothing about what to do instead. No template
	 * fallback, for the same reason `toolsFromShow` has none: a server too old to report
	 * capabilities is treated as unable, which is a refusal that at least names a model that works.
	 */
	test('whether a model can look at a picture is read from what the server said', () => {
		assert.deepStrictEqual([
			visionFromShow({ capabilities: ['completion', 'vision'] }),
			visionFromShow({ capabilities: ['completion', 'tools'] }),
			// gemma3 sees, gemma2 does not, and they are one character apart: an old server that
			// says nothing is believed to say nothing rather than read for hints.
			visionFromShow({ template: '{{ .Prompt }}' }),
			visionFromShow({}),
			visionFromShow(undefined),
		], [true, false, false, false, false]);
	});

	test('the context length is found under whatever the architecture calls it', () => {
		assert.strictEqual(contextLimitFromShow({ model_info: { 'qwen2.context_length': 32768, 'qwen2.block_count': 28 } }), 32768);
		assert.strictEqual(contextLimitFromShow({ model_info: { 'llama.context_length': 8192 } }), 8192);
		assert.strictEqual(contextLimitFromShow({ model_info: { 'qwen2.block_count': 28 } }), undefined);
		assert.strictEqual(contextLimitFromShow(undefined), undefined);
	});

	test('a base tag is told from an instruction-tuned one', () => {
		assert.deepStrictEqual(
			['qwen2.5-coder:1.5b-base', 'qwen2.5-coder:1.5b', 'codellama:7b-code', 'deepseek-coder:base', 'basecamp:7b']
				.map(model => `${model} ${isBaseTag(model)}`),
			['qwen2.5-coder:1.5b-base true', 'qwen2.5-coder:1.5b false', 'codellama:7b-code false',
				'deepseek-coder:base true', 'basecamp:7b false']);
	});
});
