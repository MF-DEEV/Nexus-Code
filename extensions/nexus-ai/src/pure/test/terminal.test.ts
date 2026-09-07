/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { commandFrom, describeTerminal, forgetFinished, lastFailure, lastFinished, looksLikeProse, promptForCommand, questionAbout, RanCommand, readTerminal, tailOf } from '../terminal';

/**
 * A recorded command. An exit code implies the command ended, because the watcher only ever sets
 * the two together - a fixture with a code and no `endedAt` is a state that cannot happen, and
 * writing them as separate facts here is how a test can agree with a bug.
 */
function ran(over: Partial<RanCommand> = {}): RanCommand {
	const ended = over.endedAt ?? (over.exitCode !== undefined ? 1 : undefined);
	return { command: 'npm test', terminal: 'zsh', output: '', startedAt: 0, ...over, endedAt: ended };
}

suite('Nexus AI - reading a terminal', () => {

	test('colours, cursor moves and shell integration markers are not text', () => {
		// OSC 633 is what the editor's own shell integration writes, so it is in every stream this
		// will ever see; the SGR runs are the colours; `ESC =` and `ESC ( B` arrive at shell start.
		const raw = '\x1b]633;A\x07\x1b[32mPASS\x1b[0m \x1b[1msrc/a.test.ts\x1b[m\x1b=\x1b(B\r\n\x1b]0;title\x1b\\done\r\n';
		assert.strictEqual(readTerminal(raw), 'PASS src/a.test.ts\ndone');
	});

	// The one that decides whether this feature is usable at all: a progress bar is not a line of
	// text tens of thousands of characters long, it is one line written over and over.
	test('a carriage return is a line being written over, not text', () => {
		const raw = 'downloading\rdownloading .\rdownloading ..\rdownloading done\r\nnext line\r\n';
		assert.strictEqual(readTerminal(raw), 'downloading done\nnext line');
	});

	test('a cleared screen is not a hundred blank lines, and trailing space is not text', () => {
		assert.strictEqual(readTerminal('a   \n\n\n\n\n\nb\n\n\n'), 'a\n\nb');
	});

	// Save- and restore-cursor, which an ordinary bash or zsh prompt emits on every line. Missed by
	// the first version of the regex, and a missed escape is not a no-op: the ESC is stripped as a
	// control character and the *digit* stays behind, so `abc` arrived as `a7b8c`.
	test('ESC 7 and ESC 8 do not leave their digits behind as text', () => {
		assert.strictEqual(readTerminal('a\x1b7b\x1b8c'), 'abc');
	});

	// The worst one found: an OSC with no terminator used to run to the end of the input, so one
	// stray `ESC ]` - a program killed mid-title-write, a cap slicing through a sequence - silently
	// deleted the whole of the rest of the capture, and the panel then said nothing had run.
	test('an unterminated OSC does not swallow the rest of the output', () => {
		assert.strictEqual(
			readTerminal('\x1b]0;buildbefore\nthe error is here\n'),
			'the error is here');
	});

	test('a terminated OSC still takes its whole payload with it', () => {
		assert.deepStrictEqual({
			bell: readTerminal('\x1b]0;a title\x07kept'),
			st: readTerminal('\x1b]633;C\x1b\\kept'),
		}, { bell: 'kept', st: 'kept' });
	});

	// Cut from the front, which is the opposite of everywhere else here, and deliberately: the end
	// of a build log is the error and the beginning of it is dependency resolution.
	test('what is kept of a long log is the end of it, starting at a whole line', () => {
		const log = ['first line here', 'second line here', 'third line here', 'the error is here'].join('\n');
		const kept = tailOf(log, 60);
		assert.deepStrictEqual({
			endsWithTheError: kept.endsWith('the error is here'),
			saysItCut: kept.startsWith('…[earlier output not shown]…\n'),
			droppedTheStart: !kept.includes('first line'),
			noHalfLine: !kept.includes('ird line'),
			// The marker comes out of the budget rather than being added on top of it.
			withinBudget: kept.length <= 60,
		}, { endsWithTheError: true, saysItCut: true, droppedTheStart: true, noHalfLine: true, withinBudget: true });
	});

	test('nothing is cut where nothing needs to be', () => {
		assert.strictEqual(tailOf('short', 100), 'short');
	});

	// A cut between the halves of a surrogate pair is not a crash, which is why it survives: it is a
	// corrupt prompt that nothing reports.
	test('a cut never lands inside a character', () => {
		const kept = tailOf('\u{1F642}'.repeat(200), 100);
		assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(kept),
			'a lone surrogate survived the cut');
	});

	test('a running command is never forgotten to make room, and the finished ones go oldest first', () => {
		const server: { command: string; startedAt: number; endedAt?: number } = { command: 'npm run dev', startedAt: 1 };
		const finished = (at: number) => ({ command: `git status ${at}`, startedAt: at, endedAt: at + 1 });
		const ring = [server, finished(2), finished(3), finished(4)];
		forgetFinished(ring, 2);
		assert.deepStrictEqual(ring, [server, finished(4)]);
		const alive = [server, { command: 'npm test -- --watch', startedAt: 5 }];
		forgetFinished(alive, 1);
		assert.deepStrictEqual(alive.map(one => one.command), ['npm run dev', 'npm test -- --watch'], 'nothing running goes, however many');
		const none: { endedAt?: number }[] = [];
		forgetFinished(none, 0);
		assert.deepStrictEqual(none, []);
	});
});

suite('Nexus AI - what the model is told a terminal did', () => {

	test('oldest first, each with its own exit code', () => {
		const block = describeTerminal([
			ran({ command: 'npm ci', exitCode: 0, output: 'added 4 packages', cwd: '/w' }),
			ran({ command: 'npm test', exitCode: 1, output: '1 failing', cwd: '/w' }),
		], 4000);
		assert.strictEqual(block, [
			'Terminal (zsh, /w):',
			'',
			'$ npm ci    (exit 0)',
			'added 4 packages',
			'',
			'$ npm test    (exit 1)',
			'1 failing',
		].join('\n'));
	});

	test('a command still going says so rather than claiming an exit code', () => {
		assert.ok(describeTerminal([ran({ command: 'npm run watch' })], 4000).includes('(still running)'));
	});

	// A shell may end a command and report no code at all - this product's own PowerShell
	// integration does exactly that after Ctrl+C. Read as "no code means still going", the model was
	// told a finished command was in flight and the panel denied that anything had finished.
	test('a command that ended without an exit code is finished, not running', () => {
		const ended = ran({ command: 'npm test', endedAt: 2, output: 'stopped' });
		assert.deepStrictEqual({
			header: describeTerminal([ended], 4000).includes('(finished, no exit code reported)'),
			notRunning: !describeTerminal([ended], 4000).includes('still running'),
			finished: lastFinished([ended])?.command,
			notAFailure: lastFailure([ended]),
		}, { header: true, notRunning: true, finished: 'npm test', notAFailure: undefined });
	});

	// An empty Enter fires a shell-integration execution with no command line on it.
	test('a command line the shell could not report says so rather than drawing a bare prompt', () => {
		assert.deepStrictEqual({
			block: describeTerminal([ran({ command: '', endedAt: 2, exitCode: 0 })], 4000),
			asked: questionAbout(ran({ command: '' }), 'fix'),
		}, {
			block: 'Terminal (zsh):\n\n$ (command line not reported)    (exit 0)',
			asked: 'the last command failed in the terminal. Work out why and fix it.',
		});
	});

	// A part that overshoots its share is not trimmed by the assembler, it is dropped whole - so a
	// heading outside the budget cost the reader the entire terminal, not a few lines of it.
	test('the heading is inside the budget, however long the directory is', () => {
		const deep = '/Users/somebody/work/monorepo/packages/services/api-gateway/src/handlers';
		const block = describeTerminal(
			[ran({ command: 'npm test', exitCode: 1, output: 'x'.repeat(5000), cwd: deep })], 500);
		assert.ok(block.length <= 500, `block was ${block.length} characters`);
	});

	// One directory applied to every command told the model, flatly, that a command had run
	// somewhere it had not.
	test('a command that ran somewhere else says where', () => {
		const block = describeTerminal([
			ran({ command: 'npm ci', exitCode: 0, cwd: '/w/pkg-a' }),
			ran({ command: 'npm test', exitCode: 1, cwd: '/w/pkg-b' }),
		], 4000);
		assert.deepStrictEqual({
			heading: block.startsWith('Terminal (zsh, /w/pkg-b):'),
			olderSaysWhere: block.includes('[in /w/pkg-a]'),
			newerDoesNotRepeat: !block.includes('[in /w/pkg-b]'),
		}, { heading: true, olderSaysWhere: true, newerDoesNotRepeat: true });
	});

	// The budget is spent newest-backwards, so what falls off the end of a small budget is the
	// oldest command - never the one that just failed.
	test('a small budget keeps the newest command and drops the older one whole', () => {
		const commands = [
			ran({ command: 'old', exitCode: 0, output: 'x'.repeat(2000) }),
			ran({ command: 'new', exitCode: 1, output: 'the error' }),
		];
		assert.deepStrictEqual({
			tight: describeTerminal(commands, 80).includes('$ old'),
			roomy: describeTerminal(commands, 4000).includes('$ old'),
			keptTheNew: describeTerminal(commands, 80).includes('$ new'),
		}, { tight: false, roomy: true, keptTheNew: true });
	});

	// The newest command is drawn whatever the budget - it is what was asked about - so what this
	// holds is that nothing *else* is allowed to push the block past what it was given.
	test('an older command never takes the block past its budget', () => {
		const many = Array.from({ length: 20 }, (_, at) =>
			ran({ command: `step-${at}`, exitCode: 0, output: 'y'.repeat(500) }));
		assert.ok(describeTerminal(many, 2000).length <= 2000 + 'Terminal:\n\n'.length);
	});

	// A reader with a split pane can be answered about the pane they were not looking at, because a
	// terminal's identity does not cross the extension API cheaply. Naming it is what makes that
	// visible rather than silent.
	test('the block names the terminal it came from', () => {
		assert.ok(describeTerminal([ran({ terminal: 'bash (2)', exitCode: 0 })], 4000)
			.startsWith('Terminal (bash (2)):'));
	});

	test('nothing to say about a terminal nothing has run in', () => {
		assert.strictEqual(describeTerminal([], 4000), '');
	});

	test('the last failure is the last one that failed, not the last one that ran', () => {
		const commands = [
			ran({ command: 'a', exitCode: 1 }),
			ran({ command: 'b', exitCode: 0 }),
		];
		assert.deepStrictEqual({
			failed: lastFailure(commands)?.command,
			finished: lastFinished(commands)?.command,
			none: lastFailure([ran({ exitCode: 0 })]),
		}, { failed: 'a', finished: 'b', none: undefined });
	});

	test('a command still running has not finished and has not failed', () => {
		assert.deepStrictEqual({
			failed: lastFailure([ran({ command: 'watch' })]),
			finished: lastFinished([ran({ command: 'watch' })]),
		}, { failed: undefined, finished: undefined });
	});

	// The log travels beside the question rather than inside it, so everything the panel does with
	// what a message carries - the trail, the budget, a retry - goes on working.
	test('what is asked is a sentence, and the log is not in it', () => {
		const one = ran({ command: 'npm test', exitCode: 1, output: '1 failing' });
		assert.deepStrictEqual({
			fix: questionAbout(one, 'fix'),
			explain: questionAbout(one, 'explain'),
			logIsNotInIt: !questionAbout(one, 'fix').includes('1 failing'),
		}, {
			fix: '`npm test` failed in the terminal. Work out why and fix it.',
			explain: 'Explain what `npm test` printed in the terminal, and what caused it.',
			logIsNotInIt: true,
		});
	});
});

suite('Nexus AI - a sentence into a shell command', () => {

	test('the shell is named, and so is where it would run', () => {
		const prompt = promptForCommand({
			shell: 'zsh', os: 'macOS', cwd: '/w/app', instruction: 'list the big files',
			recent: [ran({ command: 'npm ci' })],
		});
		assert.deepStrictEqual({
			namesTheShell: prompt.system.includes('zsh'),
			namesTheCwd: prompt.system.includes('/w/app'),
			carriesHistory: prompt.user.includes('$ npm ci'),
			asks: prompt.user.includes('list the big files'),
		}, { namesTheShell: true, namesTheCwd: true, carriesHistory: true, asks: true });
	});

	test('a follow-up is told what it answered last time', () => {
		const prompt = promptForCommand({
			shell: 'sh', os: 'Linux', instruction: 'without the flag', recent: [], previous: 'ls -la',
		});
		assert.ok(prompt.user.includes('ls -la'));
	});

	// The inline prompt measured this against `qwen2.5-coder:7b`: told in as many words not to open
	// a fence, it opened one 9 times out of 9. Nothing here re-measures that; what it does is assume
	// it, which is why the instruction is given and then read as if it had been ignored.
	test('a fence, a language tag and a paragraph around it still yield the command', () => {
		assert.strictEqual(commandFrom('Sure, here you go:\n\n```bash\nls -la\n```\n\nThat lists them.'), 'ls -la');
	});

	test('a fence that never closed is still a command', () => {
		assert.strictEqual(commandFrom('```sh\ngit status'), 'git status');
	});

	test('a copied prompt, backticks and a comment are not part of the command', () => {
		assert.deepStrictEqual({
			prompt: commandFrom('$ git status'),
			ticks: commandFrom('`git status`'),
			comment: commandFrom('# lists them\nls -la'),
		}, { prompt: 'git status', ticks: 'git status', comment: 'ls -la' });
	});

	// The model answered with a command and wrapped it in the punctuation of an explanation. Taking
	// the sentence instead is how a paragraph ends up on somebody's command line.
	test('a command written inline in a sentence is the command', () => {
		assert.deepStrictEqual({
			inline: commandFrom('To list all files, use `ls -la`.'),
			// Two spans is a comparison, not an answer, so the sentence is left alone and refused
			// by `looksLikeProse` instead.
			two: commandFrom('Use `ls` or `ls -la` for that.'),
		}, { inline: 'ls -la', two: 'Use `ls` or `ls -la` for that.' });
	});

	// `maxTokens` defaults to 200 here, so a cut mid-chain is the ordinary path and not a corner.
	// Run, `npm ci &&` drops the shell into a continuation prompt and silently eats whatever the
	// reader types next as arguments.
	test('a command cut off mid-chain is not a command', () => {
		assert.deepStrictEqual({
			and: commandFrom('npm ci &&'),
			or: commandFrom('npm ci ||'),
			pipe: commandFrom('find . -name "*.ts" |'),
			slash: commandFrom('docker run \\'),
			// A spare separator is a complete command, not a truncated one.
			semicolon: commandFrom('npm ci ;'),
		}, { and: '', or: '', pipe: '', slash: '', semicolon: 'npm ci ;' });
	});

	test('two commands means the first, but one written across lines is kept whole', () => {
		assert.deepStrictEqual({
			two: commandFrom('ls -la\nls -l'),
			continued: commandFrom('docker run \\\n  --rm alpine'),
			chained: commandFrom('npm ci &&\nnpm test'),
		}, { two: 'ls -la', continued: 'docker run --rm alpine', chained: 'npm ci && npm test' });
	});

	// The one that costs the most if it is wrong: this text lands on a command line under a button.
	test('a paragraph is not a command, and a command with no punctuation still is', () => {
		assert.deepStrictEqual({
			paragraph: looksLikeProse('I cannot do that with a single command, sorry.'),
			sentence: looksLikeProse('You should use the find command instead'),
			bare: looksLikeProse('pwd'),
			flags: looksLikeProse('ls -la'),
			path: looksLikeProse('cat src/a.ts'),
			nothing: looksLikeProse(''),
		}, { paragraph: true, sentence: true, bare: false, flags: false, path: false, nothing: true });
	});

	// Every one of these passed the first version of the rule, because it asked whether the reply
	// contained shell punctuation and answered "not prose" if it did. One hyphen was enough, and
	// each of these was drawn on a command line under a Run button.
	test('a refusal with a hyphen in it is still a refusal', () => {
		const refusals = [
			'Sorry - that cannot be done with a single command.',
			'You can use the find command with -name to do that.',
			'This is not possible - the shell has no such builtin.',
			'There is no single command for this; you need a script.',
			'I cannot do that in a single command - sorry.',
			'You need to install node-fetch first.',
		];
		assert.deepStrictEqual(refusals.filter(one => !looksLikeProse(one)), []);
	});

	// The mirror image, and the reason the fix is not simply "more words means prose": these are
	// real answers with no punctuation at all, and the first version refused every one of them.
	test('a plain install line with five words is a command', () => {
		const commands = [
			'brew install git node python ripgrep',
			'apt install git curl vim wget',
			'pip install numpy pandas scipy requests',
			'cd ..',
			'cp file.txt .',
			'sudo systemctl restart nginx',
		];
		assert.deepStrictEqual(commands.filter(one => looksLikeProse(one)), []);
	});
});
