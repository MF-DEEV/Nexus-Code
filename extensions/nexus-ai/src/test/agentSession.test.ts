/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { AgentHooks, AgentSession, AgentStep } from '../agent/agentSession';
import { ToolExecutor, ToolOutcome } from '../pure/agentLoop';
import { ToolCall } from '../pure/tools';
import { ChatMessage, CompletionOptions, CompletionStats, ModelInfo, ModelProvider, ProviderStatus } from '../providers/modelProvider';
import { problemNote } from '../pure/diagnostics';
import { changedTestNote, nudgeMessage, TestCommand, TestsHook, testsNote, TESTS_ASKING, TESTS_NUDGED } from '../pure/testLoop';

/**
 * A model that says what it was told to say, one scripted reply per turn, a character at a time.
 *
 * A character at a time on purpose: the loop cuts the stream the moment a whole call has arrived,
 * and a fake that hands over the reply in one piece would never exercise that at all - which is
 * the part most likely to be wrong.
 */
export class Scripted implements ModelProvider {

	readonly id = 'scripted';
	readonly displayName = 'Scripted';
	/** What it was asked, in order, so a test can assert on what the model was actually shown. */
	readonly asked: ChatMessage[][] = [];
	/** How much of each scripted reply was allowed out before the loop cut the stream. */
	readonly emitted: string[] = [];

	constructor(private readonly replies: readonly string[]) { }

	async status(): Promise<ProviderStatus> {
		return { available: true, baseUrl: 'test' };
	}

	async listModels(): Promise<ModelInfo[]> {
		return [];
	}

	async pullModel(): Promise<void> {
		throw new Error('not used');
	}

	async chat(_model: string, messages: readonly ChatMessage[], onToken: (token: string) => void, signal: AbortSignal, _options?: CompletionOptions): Promise<CompletionStats> {
		this.asked.push(messages.map(one => ({ ...one })));
		const reply = this.replies[this.asked.length - 1] ?? 'Nothing left to say.';
		let out = '';
		for (const ch of reply) {
			if (signal.aborted) {
				break;
			}
			out += ch;
			onToken(ch);
			// A turn of the microtask queue between characters, so the abort the loop raises
			// inside onToken is seen on the next character rather than after the whole reply.
			await Promise.resolve();
		}
		this.emitted.push(out);
		if (signal.aborted) {
			throw new Error('aborted');
		}
		return { replyTokens: reply.length };
	}

	async complete(): Promise<string> {
		throw new Error('not used');
	}
}

/** Tools that answer from a table, and remember what they were asked for. */
export class Bench implements ToolExecutor {

	readonly calls: ToolCall[] = [];

	constructor(private readonly answers: (call: ToolCall, at: number, note: (label: string) => void) => ToolOutcome) { }

	async run(call: ToolCall, _signal: AbortSignal, note?: (label: string) => void): Promise<ToolOutcome> {
		const at = this.calls.length;
		this.calls.push(call);
		return this.answers(call, at, note ?? (() => { /* a tool that never stops to ask */ }));
	}
}

export function collect(): { hooks: AgentHooks; text: () => string; steps: () => readonly AgentStep[] } {
	let text = '';
	let steps: readonly AgentStep[] = [];
	return {
		hooks: {
			onText: whole => { text = whole; },
			onThought: () => { /* not what these tests are about */ },
			onSteps: next => { steps = next.map(one => ({ ...one })); },
		},
		text: () => text,
		steps: () => steps,
	};
}

const LIMITS = { maxSteps: 25, contextWindow: 16384, replyTokens: 4096 };

const ok = (body: string, label: string): ToolOutcome => ({ ok: true, body, label });

suite('Nexus AI - the agent loop', () => {

	test('reads a file, changes it, runs the tests and answers', async () => {
		const model = new Scripted([
			'I need to see it.\n<read_file>\n<path>src/total.ts</path>\n</read_file>',
			'That returns the wrong thing.\n<edit_file>\n<path>src/total.ts</path>\n<search>return 0;</search>\n<replace>return prices.reduce((sum, one) => sum + one, 0);</replace>\n</edit_file>',
			'<run_command>\n<command>npm test</command>\n</run_command>',
			'Fixed `total` to sum the prices. `npm test` passes.',
		]);
		const bench = new Bench(call => {
			switch (call.name) {
				case 'read_file': return ok('export function total() { return 0; }', 'Read src/total.ts');
				case 'edit_file': return { ...ok('src/total.ts changed', 'Changed src/total.ts'), wrote: 'src/total.ts' };
				default: return ok('4 passing', 'Ran `npm test` — exited 0');
			}
		});
		const seen = collect();

		const outcome = await new AgentSession(model, bench).run('m', [
			{ role: 'system', content: 'rules' },
			{ role: 'user', content: 'make total add up the prices' },
		], LIMITS, seen.hooks, new AbortController().signal);

		assert.deepStrictEqual(bench.calls.map(one => one.name), ['read_file', 'edit_file', 'run_command']);
		assert.deepStrictEqual(outcome.wrote, ['src/total.ts']);
		assert.strictEqual(outcome.used, 3);
		assert.strictEqual(outcome.error, undefined);
		assert.deepStrictEqual(outcome.steps.map(one => one.state), ['done', 'done', 'done']);
		assert.deepStrictEqual(outcome.steps.map(one => one.label), ['Read src/total.ts', 'Changed src/total.ts', 'Ran `npm test` — exited 0']);
	});

	test('the answer is the prose, with every call taken out of it', async () => {
		const model = new Scripted([
			'Looking at it.\n<read_file>\n<path>a.ts</path>\n</read_file>',
			'Done: it exports one function.',
		]);
		const seen = collect();
		const outcome = await new AgentSession(model, new Bench(() => ok('export const a = 1;', 'Read a.ts')))
			.run('m', [{ role: 'system', content: 'rules' }, { role: 'user', content: 'what is in a.ts' }], LIMITS, seen.hooks, new AbortController().signal);

		assert.strictEqual(outcome.text, 'Looking at it.\n\nDone: it exports one function.');
		assert.strictEqual(seen.text(), outcome.text, 'what the panel was told last is what the run returned');
		assert.ok(!outcome.text.includes('<read_file>'), 'a tool call is never part of the answer');
	});

	test('the stream is cut the moment one whole call has arrived', async () => {
		const model = new Scripted([
			'<read_file>\n<path>a.ts</path>\n</read_file>\nThe file says the total is 42 and everything passes.',
			'Read it.',
		]);
		await new AgentSession(model, new Bench(() => ok('export const a = 1;', 'Read a.ts')))
			.run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.ok(!model.emitted[0].includes('42'), 'nothing the model invented after the call was ever read');
		const handedBack = model.asked[1].map(one => one.content).join('\n');
		assert.ok(!handedBack.includes('42'), 'and none of it survived into the next turn');
	});

	test('prose with no call in it is the end of the task', async () => {
		const model = new Scripted(['There is nothing to change here.']);
		const bench = new Bench(() => ok('', ''));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.strictEqual(bench.calls.length, 0);
		assert.strictEqual(outcome.text, 'There is nothing to change here.');
		assert.strictEqual(model.asked.length, 1, 'the model is not nagged into calling something');
	});

	test('asking for the same thing a third time ends the run rather than looping', async () => {
		const same = '<read_file>\n<path>a.ts</path>\n</read_file>';
		const model = new Scripted([same, same, same, 'I could not find it.']);
		const bench = new Bench(() => ok('export const a = 1;', 'Read a.ts'));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.strictEqual(bench.calls.length, 2, 'it is answered twice and then stopped');
		assert.ok(outcome.steps.some(one => one.state === 'failed' && one.label.includes('three times')));
		assert.strictEqual(outcome.text, 'I could not find it.', 'and it still gets to say what it found');
	});

	test('the second identical ask is answered, and told it is a repeat', async () => {
		const same = '<read_file>\n<path>a.ts</path>\n</read_file>';
		const model = new Scripted([same, same, 'Right, I have it.']);
		await new AgentSession(model, new Bench(() => ok('export const a = 1;', 'Read a.ts')))
			.run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const third = model.asked[2].map(one => one.content).join('\n');
		assert.ok(third.includes('You already asked for exactly this'));
	});

	test('running out of steps asks for a summary instead of stopping dead', async () => {
		const model = new Scripted([
			'<read_file>\n<path>a.ts</path>\n</read_file>',
			'<read_file>\n<path>b.ts</path>\n</read_file>',
			'I ran out of room. a.ts and b.ts both export a constant.',
		]);
		const outcome = await new AgentSession(model, new Bench(call => ok(`contents of ${call.args['path']}`, `Read ${call.args['path']}`)))
			.run('m', [{ role: 'user', content: 'q' }], { ...LIMITS, maxSteps: 2 }, collect().hooks, new AbortController().signal);

		assert.strictEqual(outcome.used, 2);
		assert.ok(outcome.steps.some(one => one.label === 'Used all 2 steps'));
		assert.ok(outcome.text.endsWith('a.ts and b.ts both export a constant.'));
		assert.ok(model.asked[2].some(one => one.content.includes('Do not call another tool')));
	});

	test('a tool that failed is shown as failed and the model is told why', async () => {
		const model = new Scripted([
			'<edit_file>\n<path>a.ts</path>\n<search>return 0;</search>\n<replace>return 1;</replace>\n</edit_file>',
			'The lines were not there; I will read the file first.',
		]);
		const outcome = await new AgentSession(model, new Bench(() => ({
			ok: false,
			body: 'That edit was not applied: the lines it asked to change are not in the file',
			label: 'Could not change a.ts',
		}))).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.deepStrictEqual(outcome.steps.map(one => one.state), ['failed']);
		assert.ok(model.asked[1].some(one => one.content.includes('not in the file')));
	});

	test('a person saying no to a command ends the run rather than being worked around', async () => {
		const model = new Scripted([
			'<run_command>\n<command>rm -rf build</command>\n</run_command>',
			'Understood — I have left the build folder alone.',
		]);
		const bench = new Bench(() => ({ ok: false, declined: true, body: 'The person said no.', label: 'Did not run `rm -rf build`' }));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.strictEqual(bench.calls.length, 1, 'it does not try something else instead');
		assert.strictEqual(outcome.text, 'Understood — I have left the build folder alone.');
	});

	test('stopping mid-run leaves what was done and says it was stopped', async () => {
		const controller = new AbortController();
		const model = new Scripted([
			'<read_file>\n<path>a.ts</path>\n</read_file>',
			'<read_file>\n<path>b.ts</path>\n</read_file>',
		]);
		const bench = new Bench(call => {
			if (call.args['path'] === 'a.ts') {
				controller.abort();
			}
			return ok('contents', `Read ${call.args['path']}`);
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, controller.signal);

		assert.strictEqual(outcome.stopped, true);
		assert.strictEqual(bench.calls.length, 1);
		assert.deepStrictEqual(outcome.steps.map(one => one.label), ['Read a.ts']);
	});

	test('a backend that fails is reported rather than swallowed', async () => {
		const broken: ModelProvider = {
			...new Scripted([]),
			chat: async () => { throw new Error('model runner has crashed'); },
		} as unknown as ModelProvider;
		const outcome = await new AgentSession(broken, new Bench(() => ok('', '')))
			.run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.strictEqual(outcome.error, 'model runner has crashed');
		assert.strictEqual(outcome.text, '');
	});

	test('the trail is shown while the tool is still working, not only after', async () => {
		const model = new Scripted(['<run_command>\n<command>npm test</command>\n</run_command>', 'Passed.']);
		const seen = collect();
		let whileRunning: readonly AgentStep[] = [];
		const bench = new Bench(() => {
			whileRunning = seen.steps();
			return ok('4 passing', 'Ran `npm test` — exited 0');
		});
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, seen.hooks, new AbortController().signal);

		assert.deepStrictEqual(whileRunning.map(one => ({ label: one.label, state: one.state })), [
			{ label: 'Running a command', state: 'running' },
		]);
	});

	// A modal on Windows is a separate window, and it can be behind this one. A trail that says
	// "Running a command" while nothing is running is the panel claiming to be busy with something
	// that is in fact waiting on a person who does not know they are being waited on.
	test('a tool that stops to ask says so in the trail while it waits', async () => {
		const model = new Scripted(['<run_command>\n<command>git init</command>\n</run_command>', 'Done.']);
		const seen = collect();
		let whileAsking: readonly AgentStep[] = [];
		const bench = new Bench((_call, _at, note) => {
			note('Waiting for you to allow `git init`');
			whileAsking = seen.steps();
			return ok('Initialized empty Git repository', 'Ran `git init` — exited 0');
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, seen.hooks, new AbortController().signal);

		assert.deepStrictEqual(whileAsking.map(one => ({ label: one.label, state: one.state })), [
			{ label: 'Waiting for you to allow `git init`', state: 'running' },
		]);
		assert.deepStrictEqual(outcome.steps.map(one => one.label), ['Ran `git init` — exited 0'], 'and the finished row says what happened, not what it was waiting for');
	});

	// The lint loop. Cursor tells its own agent in as many words not to go round more than three
	// times on linter errors, and an unbounded loop of them is still among the most-reported things
	// its agent does - because a sentence in a system prompt is a request. Counted by the loop and
	// said on the result the model is actually reading, it is a different kind of instruction.
	test('three changes in a row that leave errors are told to stop editing, and the first two are not', async () => {
		const edit = (at: number) => `<edit_file>\n<path>src/a.ts</path>\n<search>line ${at}</search>\n<replace>line ${at} fixed</replace>\n</edit_file>`;
		const model = new Scripted([edit(1), edit(2), edit(3), 'I cannot get this to compile.']);
		const bench = new Bench(() => ({
			ok: true,
			body: 'src/a.ts changed: 1 line replaced with 1.\n\nThat left 1 error:\n\nsrc/a.ts\n- error at line 4: Cannot find name \'x\'.',
			label: 'Changed src/a.ts — left 1 error',
			wrote: 'src/a.ts',
			newProblems: 1,
		}));
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const told = model.asked[model.asked.length - 1]
			.filter(one => one.role === 'user' && one.content.startsWith('<tool_result'))
			.map(one => one.content.includes('Stop editing'));
		assert.deepStrictEqual(told, [false, false, true]);
	});

	test('a change that leaves nothing behind clears the run, so the fourth try is not blamed for the first three', async () => {
		const edit = (at: number) => `<edit_file>\n<path>src/a.ts</path>\n<search>line ${at}</search>\n<replace>line ${at} fixed</replace>\n</edit_file>`;
		const model = new Scripted([edit(1), edit(2), edit(3), edit(4), 'Done.']);
		const bench = new Bench((_call, at) => at === 1
			? { ok: true, body: 'src/a.ts changed.', label: 'Changed src/a.ts', wrote: 'src/a.ts' }
			: { ok: true, body: 'src/a.ts changed.\n\nThat left 1 error:', label: 'Changed src/a.ts — left 1 error', wrote: 'src/a.ts', newProblems: 1 });
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const told = model.asked[model.asked.length - 1]
			.filter(one => one.role === 'user' && one.content.startsWith('<tool_result'))
			.map(one => one.content.includes('Stop editing'));
		assert.deepStrictEqual(told, [false, false, false, false], 'the clean change in the middle put the count back to nothing');
	});

	test('a step the editor had nothing to say about carries no note at all', async () => {
		const model = new Scripted(['<read_file>\n<path>src/a.ts</path>\n</read_file>', 'It reads fine.']);
		const bench = new Bench(() => ok('export const a = 1;', 'Read src/a.ts'));
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const result = model.asked[1].find(one => one.content.startsWith('<tool_result'));
		assert.strictEqual(result?.content, '<tool_result tool="read_file">\nexport const a = 1;\n</tool_result>');
	});

	test('a step that changed nothing does not clear the run, so a read between two bad edits still counts', async () => {
		// Only a change resets the count. A model that reads the file between two failed edits is
		// doing the right thing and is still going round in circles, and a reset there is how the
		// bounded loop quietly becomes an unbounded one.
		const edit = (at: number) => `<edit_file>\n<path>src/a.ts</path>\n<search>line ${at}</search>\n<replace>line ${at} fixed</replace>\n</edit_file>`;
		const model = new Scripted([edit(1), '<read_file>\n<path>src/a.ts</path>\n</read_file>', edit(2), edit(3), 'I cannot get this to compile.']);
		const bench = new Bench(call => call.name === 'read_file'
			? ok('line 1 fixed', 'Read src/a.ts')
			: { ok: true, body: 'src/a.ts changed.', label: 'Changed src/a.ts — left 1 error', wrote: 'src/a.ts', newProblems: 1 });
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const told = model.asked[model.asked.length - 1]
			.filter(one => one.role === 'user' && one.content.startsWith('<tool_result'))
			.map(one => one.content.includes('Stop editing'));
		assert.deepStrictEqual(told, [false, false, false, true]);
	});

	test('a change that repeats an earlier one and leaves errors again is told both things', async () => {
		const edit = '<edit_file>\n<path>src/a.ts</path>\n<search>line 1</search>\n<replace>line 1 fixed</replace>\n</edit_file>';
		const model = new Scripted([edit, edit, 'I give up.']);
		const bench = new Bench(() => ({ ok: true, body: 'src/a.ts changed.', label: 'Changed src/a.ts — left 1 error', wrote: 'src/a.ts', newProblems: 1 }));
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		const second = model.asked[2].filter(one => one.role === 'user' && one.content.startsWith('<tool_result'))[1];
		assert.strictEqual(second.content, [
			'<tool_result tool="edit_file">',
			'src/a.ts changed.',
			'',
			'(You already asked for exactly this. The answer has not changed — do something else.)',
			'',
			problemNote(2),
			'</tool_result>',
		].join('\n'));
	});
});

suite('Nexus AI - the tests that close the loop', () => {

	/** A command that ran and ended, which is the only kind of answer a test run is read from. */
	const exited = (code: number, body: string): ToolOutcome => ({
		ok: code === 0,
		body,
		label: `Ran \`npm test\` — exited ${code}`,
		detail: body,
		ran: { code, timedOut: false, cancelled: false },
	});

	const editing = (path: string, search = 'old', replace = 'new') =>
		`<edit_file>\n<path>${path}</path>\n<search>${search}</search>\n<replace>${replace}</replace>\n</edit_file>`;

	const changed = (path: string): ToolOutcome => ({ ok: true, body: `${path} changed`, label: `Changed ${path}`, wrote: path });

	const npmTest: TestCommand = { line: 'npm test', from: 'AGENTS.md' };

	const hook = (over: Partial<TestsHook> = {}): TestsHook => ({
		known: npmTest,
		writeTests: false,
		resolve: async () => ({ none: 'nobody was asked' }),
		...over,
	});

	const runs = (bench: Bench) => bench.calls.filter(one => one.name === 'run_command');

	const ask = (model: Scripted, turn: number) => model.asked[turn].map(one => one.content).join('\n');

	test('taught nothing about tests, the loop is exactly what it was', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(() => changed('src/cart.ts'));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.deepStrictEqual(bench.calls.map(one => one.name), ['edit_file']);
		assert.strictEqual(outcome.tests, undefined);
		assert.strictEqual(outcome.text, 'Fixed it.');
	});

	test('an answer that changed nothing runs no tests and says nothing about them', async () => {
		const model = new Scripted(['<read_file>\n<path>src/cart.ts</path>\n</read_file>', 'It adds the prices up.']);
		const bench = new Bench(() => ok('export function cart() {}', 'Read src/cart.ts'));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.deepStrictEqual(runs(bench), []);
		assert.strictEqual(outcome.tests, undefined);
	});

	test('a change is followed by the project\'s tests, and a pass ends the answer where it stood', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed the total.']);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(0, '4 passing')));
		const seen = collect();
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, seen.hooks, new AbortController().signal, hook());

		assert.deepStrictEqual(runs(bench).map(one => one.args['command']), ['npm test']);
		assert.strictEqual(model.asked.length, 2, 'a pass is not worth another request');
		assert.deepStrictEqual(outcome.tests, { state: 'passed', runs: 1, changedTests: [], command: 'npm test', from: 'AGENTS.md' });
		assert.deepStrictEqual(outcome.steps.map(one => one.label), ['Changed src/cart.ts', 'Tests passed — `npm test`']);
		assert.strictEqual(outcome.text, 'Fixed the total.');
		assert.strictEqual(outcome.used, 1, 'the editor\'s own run is not a step the model spent');
	});

	test('a failing run hands the output back with the note, and the fix after it ends green', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed the total.', editing('src/cart.ts', 'new', 'newer'), 'Rounded it properly.']);
		let ran = 0;
		const bench = new Bench(call => {
			if (call.name === 'edit_file') {
				return changed('src/cart.ts');
			}
			ran++;
			return ran === 1 ? exited(1, '1 failing\n  cart totals\n  AssertionError: expected 3 to equal 3.3') : exited(0, '4 passing');
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(model.asked.length, 4);
		const told = ask(model, 2);
		assert.ok(told.includes('AssertionError: expected 3 to equal 3.3'), told);
		assert.ok(told.includes('The editor ran this project\'s tests after your changes (`npm test`, named in AGENTS.md)'), told);
		assert.ok(told.includes(testsNote(1)), told);
		assert.ok(told.includes('<run_command>\n<command>npm test</command>\n</run_command>'), 'the result it is handed follows a call');
		assert.deepStrictEqual(outcome.tests, { state: 'passed', runs: 2, changedTests: [], command: 'npm test', from: 'AGENTS.md' });
		assert.strictEqual(outcome.text, 'Fixed the total.\n\nRounded it properly.');
	});

	test('three rounds of failing tests stop the run and ask for a summary instead', async () => {
		const model = new Scripted([
			editing('src/cart.ts'), 'Try one.', editing('src/cart.ts', 'a', 'b'), 'Try two.', editing('src/cart.ts', 'b', 'c'), 'Try three.',
			'I cannot get the rounding right; the cart test wants banker\'s rounding.',
		]);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(1, '1 failing')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(runs(bench).length, 3);
		assert.strictEqual(model.asked.length, 7, 'six turns and one final word');
		assert.ok(outcome.steps.some(one => one.label === 'Stopped: the tests failed 3 rounds in a row' && one.state === 'failed'));
		assert.ok(ask(model, 6).includes(testsNote(3)), 'the last thing it was told is to stop and say what is wrong');
		assert.deepStrictEqual(outcome.tests?.state, 'gaveUp');
		assert.strictEqual(outcome.tests?.runs, 3);
	});

	test('three rounds of failing tests stop the run even when the model runs them itself', async () => {
		// The bound is on rounds, not on who asked: left to the note alone, a model that runs
		// `npm test` after each of its own edits went twelve rounds and stopped only on maxSteps.
		const run = '<run_command>\n<command>npm test</command>\n</run_command>';
		const model = new Scripted([
			editing('src/cart.ts', 'a', 'b'), run, editing('src/cart.ts', 'b', 'c'), run, editing('src/cart.ts', 'c', 'd'), run,
			'The rounding is beyond me; the cart test wants banker\'s rounding.',
		]);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(1, '1 failing')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(runs(bench).length, 3, 'it is stopped on the third round, not left to run out of steps');
		assert.ok(outcome.steps.some(one => one.label === 'Stopped: the tests failed 3 rounds in a row'));
		assert.strictEqual(outcome.tests?.state, 'gaveUp');
		assert.ok(!outcome.steps.some(one => one.label.startsWith('Used all ')));
	});

	test('the model running the project\'s tests itself is not made to run them again', async () => {
		const model = new Scripted([editing('src/cart.ts'), '<run_command>\n<command>npm  test</command>\n</run_command>', 'Fixed, and the tests pass.']);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(0, '4 passing')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(runs(bench).length, 1);
		assert.strictEqual(outcome.tests?.state, 'passed');
	});

	test('the model\'s own failing run is counted, and its next change is checked', async () => {
		const model = new Scripted([editing('src/cart.ts'), '<run_command>\n<command>npm test</command>\n</run_command>', 'The rounding is wrong.']);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(1, '1 failing')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.ok(ask(model, 2).includes(testsNote(1)), 'a run the model made itself is read the same way');
		assert.strictEqual(runs(bench).length, 1, 'nothing was written after that run, so there is nothing to check');
		assert.strictEqual(outcome.tests?.state, 'failed');
	});

	test('a run the person did not allow is not a failing test', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(call => (call.name === 'edit_file'
			? changed('src/cart.ts')
			: { ok: false, declined: true, body: 'The person said no to `npm test`, so it did not run.', label: 'Did not run `npm test`', detail: 'you said no' }));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(model.asked.length, 2, 'the model is not sent back over a decision somebody just made');
		assert.deepStrictEqual(outcome.tests, {
			state: 'notRun', because: 'you did not allow `npm test`', runs: 0, changedTests: [], command: 'npm test', from: 'AGENTS.md',
		});
		assert.strictEqual(outcome.steps.at(-1)?.label, 'Did not run `npm test`');
	});

	test('a script this project does not have is not a failing test either', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(1, 'npm error Missing script: "test"')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.strictEqual(model.asked.length, 2);
		assert.strictEqual(outcome.tests?.state, 'notRun');
		assert.strictEqual(outcome.tests?.because, 'this project has no such script');
	});

	test('Stop while the tests are running leaves the answer unverified rather than passed', async () => {
		const aborter = new AbortController();
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(call => {
			if (call.name === 'edit_file') {
				return changed('src/cart.ts');
			}
			aborter.abort();
			return { ok: false, body: '`npm test` was stopped.', label: 'Ran `npm test` — was stopped', ran: { code: null, timedOut: false, cancelled: true } };
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, aborter.signal, hook());

		assert.strictEqual(outcome.tests?.state, 'unverified');
		assert.strictEqual(outcome.tests?.because, 'you stopped the answer');
	});

	test('with no command known, the person is asked once and the answer is used', async () => {
		let asked = 0;
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(0, '4 passing')));
		const seen = collect();
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, seen.hooks, new AbortController().signal, hook({
			known: undefined,
			resolve: async (_signal, note) => {
				asked++;
				note(TESTS_ASKING);
				return { line: 'pnpm vitest run', from: 'you' };
			},
		}));

		assert.strictEqual(asked, 1);
		assert.deepStrictEqual(runs(bench).map(one => one.args['command']), ['pnpm vitest run']);
		assert.ok(outcome.steps.some(one => one.label === 'Tests run with `pnpm vitest run`' && one.state === 'done'));
		assert.strictEqual(outcome.tests?.from, 'you');
	});

	test('a project with no tests is asked about once and then left alone', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(() => changed('src/cart.ts'));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook({
			known: undefined,
			resolve: async (_signal, note) => {
				note(TESTS_ASKING);
				return { none: 'this project has no tests' };
			},
		}));

		assert.deepStrictEqual(runs(bench), []);
		assert.deepStrictEqual(outcome.tests, { state: 'notRun', because: 'this project has no tests', runs: 0, changedTests: [] });
		assert.ok(outcome.steps.some(one => one.label === 'The tests were not run' && one.detail === 'this project has no tests'));
	});

	test('a question that throws ends as tests not run, rather than taking the answer with it', async () => {
		const model = new Scripted([editing('src/cart.ts'), 'Fixed it.']);
		const bench = new Bench(() => changed('src/cart.ts'));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook({
			known: undefined,
			resolve: async () => { throw new Error('the picker went away'); },
		}));

		assert.strictEqual(outcome.text, 'Fixed it.');
		assert.deepStrictEqual(outcome.tests, { state: 'notRun', because: 'the picker went away', runs: 0, changedTests: [] });
	});

	test('a change with no test beside it is sent back once for one, and then checked', async () => {
		const model = new Scripted([
			editing('src/cart.ts'),
			'Fixed the total.',
			'<write_file>\n<path>src/cart.test.ts</path>\n<content>test(\'totals\', () => {});</content>\n</write_file>',
			'Added a test for the total.',
		]);
		const bench = new Bench(call => {
			switch (call.name) {
				case 'edit_file': return changed('src/cart.ts');
				case 'write_file': return { ...changed('src/cart.test.ts'), created: true, label: 'Created src/cart.test.ts' };
				default: return exited(0, '5 passing');
			}
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook({ writeTests: true }));

		const told = ask(model, 2);
		assert.ok(told.includes(nudgeMessage(['src/cart.ts'])), told);
		assert.ok(outcome.steps.some(one => one.label === TESTS_NUDGED));
		assert.strictEqual(runs(bench).length, 1, 'the tests run once, after the test was written');
		assert.strictEqual(model.asked.length, 4);
		assert.strictEqual(outcome.tests?.state, 'passed');
	});

	test('a test written with the change is not asked about at all', async () => {
		const model = new Scripted([
			'<write_file>\n<path>src/cart.test.ts</path>\n<content>test(\'totals\', () => {});</content>\n</write_file>',
			editing('src/cart.ts'),
			'Fixed the total and covered it.',
		]);
		const bench = new Bench(call => {
			switch (call.name) {
				case 'write_file': return { ...changed('src/cart.test.ts'), created: true, label: 'Created src/cart.test.ts' };
				case 'edit_file': return changed('src/cart.ts');
				default: return exited(0, '5 passing');
			}
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook({ writeTests: true }));

		assert.ok(!outcome.steps.some(one => one.label === TESTS_NUDGED));
		assert.strictEqual(model.asked.length, 3);
		assert.strictEqual(outcome.tests?.state, 'passed');
	});

	test('a test changed while the tests are failing is named in its own row, in the answer and to the model', async () => {
		const model = new Scripted([
			editing('src/cart.ts'),
			'Fixed the total.',
			editing('src/cart.test.ts', 'expect(total()).toBe(4)', 'expect(total()).toBe(3)'),
			'The test expected the wrong number.',
		]);
		let ran = 0;
		const bench = new Bench(call => {
			if (call.name === 'edit_file') {
				return changed(call.args['path']);
			}
			ran++;
			return ran === 1 ? exited(1, '1 failing') : exited(0, '4 passing');
		});
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal, hook());

		assert.ok(outcome.steps.some(one => one.label === 'Changed src/cart.test.ts — a test, changed while the tests are failing'), JSON.stringify(outcome.steps.map(one => one.label)));
		assert.ok(ask(model, 3).includes(changedTestNote('changed')));
		assert.deepStrictEqual(outcome.tests?.changedTests, [{ path: 'src/cart.test.ts', how: 'changed' }]);
		assert.strictEqual(outcome.tests?.state, 'passed');
	});

	test('changing something and running the tests three times over is not going round in circles', async () => {
		const run = '<run_command>\n<command>npm test</command>\n</run_command>';
		const model = new Scripted([
			editing('src/cart.ts', 'a', 'b'), run, editing('src/cart.ts', 'b', 'c'), run, editing('src/cart.ts', 'c', 'd'), run, 'Three tries and it passes now.',
		]);
		const bench = new Bench(call => (call.name === 'edit_file' ? changed('src/cart.ts') : exited(1, '1 failing')));
		const outcome = await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.strictEqual(runs(bench).length, 3, 'the third identical run is not the run that ends the task');
		assert.ok(!outcome.steps.some(one => one.label.startsWith('Stopped: asked for')), JSON.stringify(outcome.steps.map(one => one.label)));
		assert.ok(!ask(model, 4).includes('You already asked for exactly this'), 'a change happened in between, so the answer did change');
	});

	test('the same read twice with nothing written between them is still a repeat', async () => {
		const read = '<read_file>\n<path>src/cart.ts</path>\n</read_file>';
		const model = new Scripted([read, read, 'It is what it is.']);
		const bench = new Bench(() => ok('export function cart() {}', 'Read src/cart.ts'));
		await new AgentSession(model, bench).run('m', [{ role: 'user', content: 'q' }], LIMITS, collect().hooks, new AbortController().signal);

		assert.ok(ask(model, 2).includes('You already asked for exactly this'));
	});
});
