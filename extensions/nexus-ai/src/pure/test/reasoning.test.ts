/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blocksFrom } from '../markdown';
import {
	answerStep,
	editStep,
	gatherStep,
	readingStep,
	retryStep,
	rulesStep,
	untrustedStep,
	splitReasoning,
	Step,
	stepsDelta,
	stoppedStep,
	thoughtSteps,
} from '../reasoning';

function shape(steps: readonly Step[]): { label: string; kind: string; state: string }[] {
	return steps.map(one => ({ label: one.label, kind: one.kind, state: one.state }));
}

suite('Nexus AI - the model thinking out loud', () => {

	test('a reply with no reasoning in it is all answer', () => {
		assert.deepStrictEqual(splitReasoning('Use `map` here.', true), {
			thinking: '',
			answer: 'Use `map` here.',
			open: false,
		});
	});

	test('what a reasoning model works out is kept out of the answer', () => {
		const raw = '<think>The user wants a loop.\nMaybe a map.</think>\n\nUse `map` here.';
		assert.deepStrictEqual(splitReasoning(raw, true), {
			thinking: 'The user wants a loop.\nMaybe a map.',
			answer: 'Use `map` here.',
			open: false,
		});
	});

	test('every tag a model has been seen to use, whatever its case', () => {
		const said = ['<think>a</think>A', '<THINKING>b</THINKING>B', '<Reason>c</Reason>C', '<reasoning>d</reasoning>D'];
		assert.deepStrictEqual(said.map(one => splitReasoning(one, true)).map(one => `${one.thinking}|${one.answer}`), [
			'a|A', 'b|B', 'c|C', 'd|D',
		]);
	});

	test('a model that thinks more than once has one trail, not one per block', () => {
		const raw = '<think>first</think>Part one.<think>second</think>Part two.';
		assert.deepStrictEqual(splitReasoning(raw, true), {
			thinking: 'first\n\nsecond',
			answer: 'Part one.Part two.',
			open: false,
		});
	});

	test('while the tag is still open, nothing of it has reached the answer', () => {
		assert.deepStrictEqual(splitReasoning('<think>I should check the'), {
			thinking: 'I should check the',
			answer: '',
			open: true,
		});
	});

	test('a reply cut off inside its thinking is thinking, not an answer', () => {
		assert.deepStrictEqual(splitReasoning('<think>half a thought', true), {
			thinking: 'half a thought',
			answer: '',
			open: true,
		});
	});

	test('a tag half-arrived is never drawn as the answer', () => {
		assert.deepStrictEqual([
			splitReasoning('Right. <').answer,
			splitReasoning('Right. <thi').answer,
			splitReasoning('Right. <think').answer,
			splitReasoning('Right. <think>done</think>').answer,
		], ['Right. ', 'Right. ', 'Right. ', 'Right. ']);
	});

	test('a less-than sign that is only a less-than sign survives', () => {
		assert.deepStrictEqual([
			splitReasoning('if (a < b) {').answer,
			splitReasoning('if (a <\nb) {').answer,
			splitReasoning('if (a <', true).answer,
		], ['if (a < b) {', 'if (a <\nb) {', 'if (a <']);
	});

	test('thinking never becomes a block of the reply', () => {
		const raw = '<think>I will write a heading.\n\n# not a heading</think>\n# A heading';
		const blocks = blocksFrom(splitReasoning(raw, true).answer, { final: true });
		assert.deepStrictEqual(blocks.map(one => one.kind), ['heading']);
	});

	test('reasoning becomes one step per paragraph, the last one still going', () => {
		const thinking = 'First I need the file.\n\nThen I check the imports.\n\nFinally I write it out.';
		assert.deepStrictEqual(shape(thoughtSteps(thinking, true)), [
			{ label: 'First I need the file.', kind: 'thought', state: 'done' },
			{ label: 'Then I check the imports.', kind: 'thought', state: 'done' },
			{ label: 'Finally I write it out.', kind: 'thought', state: 'running' },
		]);
	});

	test('a step is labelled by its first sentence, shortened, and keeps every word of it underneath', () => {
		const long = '## Checking whether the caller already handles the empty case before adding a guard here. It does not.';
		const steps = thoughtSteps(long);
		assert.deepStrictEqual({ label: steps[0].label, detail: steps[0].detail }, {
			label: 'Checking whether the caller already handles the empty case before…',
			detail: long,
		});
	});

	test('nothing thought is no steps at all', () => {
		assert.deepStrictEqual(thoughtSteps('   \n\n  ', true), []);
	});

	test('a model that thinks for pages does not draw a page of rows', () => {
		const many = Array.from({ length: 200 }, (_, at) => `Thought ${at}.`).join('\n\n');
		const steps = thoughtSteps(many);
		assert.deepStrictEqual({
			rows: steps.length,
			last: steps[steps.length - 1].detail?.startsWith('Thought 59.'),
			keptAll: steps.map(one => one.detail).join('\n\n').includes('Thought 199.'),
		}, { rows: 60, last: true, keptAll: true });
	});

	test('what was read is counted by what it is, and what did not fit is said', () => {
		const step = gatherStep({
			included: ['src/a.ts', 'src/b.ts', 'checkout()', 'workspace', 'selection'],
			dropped: ['src/huge.ts'],
			searched: 1,
		}, 1200);
		assert.deepStrictEqual(step, {
			kind: 'context',
			label: 'Read 2 files, 1 outline, 1 selection, the workspace map, 1 search',
			items: ['src/a.ts', 'src/b.ts', 'checkout()', 'workspace', 'selection', 'src/huge.ts did not fit'],
			ms: 1200,
			state: 'done',
		});
	});

	// The one asymmetry in this function: 'terminal' is said in the label and then kept *out* of the
	// items, because unlike a file its title is not something anybody would click through to. The
	// same treatment 'codebase' gets, for the same reason, and neither is obvious from the code.
	test('the terminal is named in the label and not listed among the items', () => {
		const step = gatherStep({
			included: ['src/a.ts', 'terminal'],
			dropped: [],
			searched: 0,
		}, 40);
		assert.deepStrictEqual(step, {
			kind: 'context',
			label: 'Read 1 file, the terminal',
			items: ['src/a.ts'],
			ms: 40,
			state: 'done',
		});
	});

	// Said once and singular whatever was read: what goes over is a transcript of one terminal, and
	// "2 terminals" would be describing commands rather than panes.
	test('the terminal is not counted as a file', () => {
		assert.strictEqual(gatherStep({ included: ['terminal'], dropped: [], searched: 0 }, 5)?.label,
			'Read the terminal');
	});

	// `@problems`: one report, named like the terminal. Counted as a file it read "Read 2 files" for a
	// question about one file and the problems, which describes something that did not happen.
	test('the problems are named in the label, not counted as a file and not listed as one', () => {
		assert.deepStrictEqual(gatherStep({ included: ['src/a.ts', 'terminal', 'problems'], dropped: [], searched: 0 }, 7), {
			kind: 'context',
			label: 'Read 1 file, the terminal, the problems',
			items: ['src/a.ts'],
			ms: 7,
			state: 'done',
		});
	});

	// `@git`: one diff, named like the problems. Counted as a file it read "Read 2 files" for a question
	// about one file and the changes, and a diff of twelve files is not twelve files read.
	test('the changes are named in the label, and a diff that did not fit says so', () => {
		assert.deepStrictEqual([
			gatherStep({ included: ['src/a.ts', 'problems', 'git'], dropped: [], searched: 0 }, 5),
			gatherStep({ included: ['src/a.ts'], dropped: ['git'], searched: 0 }, 5)?.items,
		], [{
			kind: 'context',
			label: 'Read 1 file, the problems, the changes',
			items: ['src/a.ts'],
			ms: 5,
			state: 'done',
		}, ['src/a.ts', 'git did not fit']]);
	});

	// `@docs`: a library's README is not the project's code, so its passages are counted apart and
	// listed after the workspace's.
	test('passages from the docs are counted apart from the workspace\'s and listed after them', () => {
		assert.deepStrictEqual(gatherStep({ included: ['codebase', 'docs'], dropped: [], searched: 0, hits: ['src/a.ts:1-9'], docHits: ['zod/README.md:4-30', 'zod/v3/types.d.cts:88-120'] }, 3), {
			kind: 'context',
			label: 'Read 1 passage, 2 passages from the docs',
			items: ['src/a.ts:1-9', 'zod/README.md:4-30', 'zod/v3/types.d.cts:88-120'],
			ms: 3,
			state: 'done',
		});
	});

	test('nothing read is no row, rather than a row saying nothing', () => {
		assert.strictEqual(gatherStep({ included: [], dropped: [], searched: 0 }, 4), undefined);
		assert.deepStrictEqual(readingStep(), { kind: 'context', label: 'Reading the editor', state: 'running' });
	});

	test('what became of the changes is counted by outcome', () => {
		const step = editStep([
			{ path: 'src/a.ts', state: 'applied', because: '' },
			{ path: 'src/b.ts', state: 'held', because: 'it touches a lockfile' },
			{ path: 'src/c.ts', state: 'applied', because: '' },
		]);
		assert.deepStrictEqual(step, {
			kind: 'edit',
			label: 'Applied 2 changes, held back 1 change',
			items: ['src/a.ts — applied', 'src/b.ts — held: it touches a lockfile', 'src/c.ts — applied'],
			state: 'done',
		});
	});

	test('no changes proposed is no row, and a block asked about twice says so', () => {
		assert.strictEqual(editStep([]), undefined);
		assert.strictEqual(retryStep([]), undefined);
		assert.deepStrictEqual(shape([retryStep(['src/a.ts']) as Step]), [
			{ label: 'Asked again for 1 block that missed', kind: 'retry', state: 'done' },
		]);
	});

	// An assistant that quietly reads more than you offered it is one you stop trusting, and
	// standing instructions are the part of a prompt a reader is least likely to remember is there.
	test('the instructions an answer was written under are named on it', () => {
		assert.strictEqual(rulesStep([]), undefined);
		assert.deepStrictEqual([
			rulesStep([{ path: 'AGENTS.md' }]),
			rulesStep([{ path: 'AGENTS.md', cut: true }, { path: 'api/AGENTS.md' }]),
		], [
			{ kind: 'context', label: 'Following AGENTS.md', items: ['AGENTS.md'], state: 'done' },
			{
				kind: 'context',
				label: 'Following 2 instruction files',
				items: ['AGENTS.md — too long to read all of it', 'api/AGENTS.md'],
				state: 'done',
			},
		]);
		// A file found and then not sent is the one thing here that could go wrong in silence: it
		// reads, from the answer, exactly like a rule being ignored.
		assert.deepStrictEqual(rulesStep([{ path: 'api/AGENTS.md' }], ['AGENTS.md'])?.items, [
			'api/AGENTS.md',
			'AGENTS.md — no room left for it',
		]);
		// A budget too small to spend finds the files and sends none of them, which without a row
		// of its own is indistinguishable from a project whose rules are being ignored.
		assert.deepStrictEqual(rulesStep([], ['AGENTS.md']), {
			kind: 'context',
			label: 'No room for AGENTS.md',
			items: ['AGENTS.md'],
			state: 'done',
		});
		// A workspace nobody has trusted is one whose instructions are not followed. Which is a
		// decision the panel made on the reader's behalf, so it is a decision the panel says.
		assert.deepStrictEqual([untrustedStep([]), untrustedStep(['AGENTS.md'])], [undefined, {
			kind: 'context',
			label: 'Not following AGENTS.md: this workspace is not trusted',
			items: ['AGENTS.md'],
			state: 'done',
		}]);
	});

	test('how the answer ended is a row of its own', () => {
		assert.deepStrictEqual([
			answerStep('running'),
			answerStep('done', 3200),
			answerStep('failed', 900, 'the model went away'),
			stoppedStep(400),
		], [
			{ kind: 'answer', label: 'Writing the answer', ms: undefined, state: 'running' },
			{ kind: 'answer', label: 'Answered', ms: 3200, state: 'done' },
			{ kind: 'answer', label: 'The answer stopped short', detail: 'the model went away', ms: 900, state: 'failed' },
			{ kind: 'answer', label: 'Stopped', ms: 400, state: 'done' },
		]);
	});

	test('a thought that only grew is sent as what was added to it', () => {
		const before = thoughtSteps('Looking at the file.\n\nIt has two exports. Also one', true);
		const after = thoughtSteps('Looking at the file.\n\nIt has two exports. Also one import', true);
		assert.deepStrictEqual(stepsDelta(before, after), { kind: 'grow', at: 1, text: ' import' });
	});

	test('a thought still inside its first sentence is replaced, not grown', () => {
		const delta = stepsDelta(thoughtSteps('It has two', true), thoughtSteps('It has two exports', true));
		assert.strictEqual(delta?.kind, 'replace');
	});

	test('a new step, or a step that settled, replaces from where it differs', () => {
		const before = thoughtSteps('One.\n\nTwo.', true);
		const after = thoughtSteps('One.\n\nTwo.\n\nThree.', true);
		const delta = stepsDelta(before, after);
		assert.deepStrictEqual({
			kind: delta?.kind,
			from: delta?.kind === 'replace' ? delta.from : -1,
			states: delta?.kind === 'replace' ? delta.steps.map(one => one.state) : [],
		}, { kind: 'replace', from: 1, states: ['done', 'running'] });
	});

	test('nothing changed is nothing sent', () => {
		const steps = thoughtSteps('One.\n\nTwo.', true);
		assert.strictEqual(stepsDelta(steps, thoughtSteps('One.\n\nTwo.', true)), undefined);
		assert.strictEqual(stepsDelta([], []), undefined);
	});

	test('a step whose label or items changed is never sent as a growth', () => {
		const before: Step[] = [{ kind: 'edit', label: 'Proposed 1 change', items: ['a'], state: 'done' }];
		const after: Step[] = [{ kind: 'edit', label: 'Applied 1 change', items: ['a'], state: 'done' }];
		assert.deepStrictEqual(stepsDelta(before, after), { kind: 'replace', from: 0, steps: after });
	});
});
