/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a terminal has been doing, in a form a model can read.
//
// The panel could already read the file in front of you, the function under the cursor and the
// whole workspace, and the one thing it could not read was the pane where the work actually
// fails. A stack trace, a compiler's complaint, a test runner's last twelve lines: those are the
// text somebody is most likely to be looking at when they ask a question, and until now the only
// way to get them into the panel was to select them and paste.
//
// Everything here is pure, because everything here is the part that goes wrong. What comes off a
// terminal is not text - it is a byte stream with the cursor moved around in it, and reading it
// as text is how a progress bar becomes forty thousand characters of the same word.

/** One command that ran, as this extension records it. */
export interface RanCommand {
	/** The command line, as the shell reported it. */
	readonly command: string;
	/** The terminal it ran in, for saying which when there is more than one. */
	readonly terminal: string;
	/**
	 * What it exited with, where the shell said. **Undefined does not mean "still running"** - a
	 * shell may finish a command and report no code at all, which `endedAt` is what distinguishes.
	 */
	readonly exitCode?: number;
	readonly cwd?: string;
	/** What it printed, already stripped. Empty where nothing was captured. */
	readonly output: string;
	readonly startedAt: number;
	/** Set the moment the shell said the command was over, code or no code. */
	readonly endedAt?: number;
}

/**
 * The escape sequences a terminal stream is full of.
 *
 * Four families, and all four turn up in an ordinary `npm test`. CSI is the colours and the cursor
 * moves. OSC is the window title and - the one that matters here - shell integration's own OSC 633
 * and OSC 133 markers, which are how the editor knows where a command began and are therefore in
 * every single stream this code will ever see. DCS/SOS/PM/APC are rarer but arrive from anything
 * doing terminal feature detection. And the short ones are a bare `ESC` and a final byte, with or
 * without intermediates: the charset selection (`ESC ( B`), the mode switching (`ESC =`), and
 * **`ESC 7` / `ESC 8`**, which is save-and-restore-cursor and which an ordinary bash or zsh prompt
 * emits on every single line.
 *
 * **Two things here are bugs that were proven rather than imagined, and both are one character of
 * regex.**
 *
 * The short alternative is the whole of `0x30-0x7E` rather than a hand-picked set. Written as
 * `[@-Z\-_=><]` it covered `ESC =` and missed `ESC 7`, whose final byte is 0x37 - and a missed
 * escape is not a no-op, because the `ESC` is then eaten by `LEFTOVERS` below and the **digit is
 * left behind as text**: `a<ESC>7b<ESC>8c` read as `a7b8c`. Stray digits in every prompt line of
 * the transcript a model is asked to reason about.
 *
 * And the OSC and DCS payloads are **stopped at a newline or a second `ESC`**, never run to the
 * end of the input. Written as `[\s\S]*?` with only a terminator to stop it, a single unterminated
 * `ESC ]` - a program killed mid-title-write, a `cat` of something binary, the recording cap
 * slicing through a sequence - swallowed **the entire rest of the capture**:
 * `'<ESC>]0;buildbefore\nthe error is here\n'` read as the empty string, and the panel then
 * reported that nothing had run. A real terminal abandons an OSC string on a C0 control too.
 *
 * The order of the alternatives carries the rest of the correctness. `[`, `]`, `P`, `^`, `_` and
 * `X` are all inside `0x30-0x7E`, so the short alternative would swallow the introducer of every
 * long sequence and leave its payload as text. Alternation is first-match-wins, so the long
 * families are listed first and the short one last.
 */
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[P^_X][^\x1b\n]*(?:\x1b\\)?|[ -/]+[0-~]|[0-~])/g;

/** What is left over once the escapes are gone and is still not text. Bell, and the C1 range. */
const LEFTOVERS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * A terminal stream read as the lines a person would have seen.
 *
 * The escapes go first, and then the one thing a naive strip gets wrong: a carriage return with no
 * newline after it is a command writing over the line it just wrote, which is what every progress
 * bar, every `npm install` and every `docker pull` does hundreds of times a second. Read as text
 * that is one line however many thousands of characters long - and it goes into the budget as one,
 * so a single progress bar can be most of what the model is shown of a build.
 *
 * What is kept is the **last** write, not a character-by-character overlay of them. Where the last
 * write is shorter than the one before it a real screen keeps the tail of the older line, so
 * `'Progress: 100%\rDone'` is `Donerss: 100%` on a terminal and `Done` here. That is deliberate:
 * the shorter final write is the summary, the longer one underneath it is the noise, and a model
 * reading `Donerss` learns nothing a person would have read. Said out loud because the difference
 * is invisible until somebody compares this against a screenshot.
 */
/**
 * Forgets the oldest *finished* recordings until `most` are left, and never one still running.
 *
 * A dev server started this morning is a command that never ends, and sixteen `git status`
 * calls in another pane would otherwise push it out - with the banner saying where it serves,
 * which is the one line the panel reads to know the app is up. Where everything remembered is
 * still running, nothing goes: the list is then as long as the number of live commands, which is
 * bounded by how many terminals a person can keep open, not by anything here.
 */
export function forgetFinished<T extends { readonly endedAt?: number }>(recordings: T[], most: number): void {
	while (recordings.length > most) {
		const oldestEnded = recordings.findIndex(one => one.endedAt !== undefined);
		if (oldestEnded < 0) {
			return;
		}
		recordings.splice(oldestEnded, 1);
	}
}

export function readTerminal(raw: string): string {
	const text = raw.replace(ESCAPES, '').replace(LEFTOVERS, '');
	const lines = text.split('\n').map(line => {
		// `\r` at the end of the line is the other half of a CRLF and means nothing on its own.
		const written = line.endsWith('\r') ? line.slice(0, -1) : line;
		const last = written.lastIndexOf('\r');
		return last === -1 ? written : written.slice(last + 1);
	});
	// Trailing blanks are the prompt's own room, and a run of them is a command that cleared the
	// screen. Neither says anything, and both cost the same as a line that does.
	return lines
		.map(line => line.replace(/[ \t]+$/, ''))
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const CUT_MARKER = '…[earlier output not shown]…\n';

/**
 * A cut that never lands between the two halves of a surrogate pair.
 *
 * The same rule `toolOutput.ts` already keeps, for the same reason: a lone surrogate is not a
 * character, and what happens to it downstream - `JSON.stringify` escaping it, UTF-8 encoding
 * replacing it with U+FFFD - is corruption of the prompt rather than a crash, which is worse
 * because nothing reports it.
 */
function sliceFrom(text: string, from: number): string {
	const start = Math.max(0, Math.min(from, text.length));
	const code = text.charCodeAt(start);
	return text.slice(start > 0 && code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

/**
 * What a command printed, cut to fit.
 *
 * Cut from the **front**, which is the opposite of what this product does everywhere else and is
 * the whole reason this is not `budgetOutput`. A tool's answer is a listing whose beginning is its
 * subject; a build log's beginning is dependency resolution and its end is the error. Somebody
 * asking about a terminal is asking about the last thing in it.
 */
export function tailOf(output: string, limitChars: number): string {
	if (output.length <= limitChars) {
		return output;
	}
	// The marker's own length comes out of the budget rather than being added to it. Added, a
	// function that promises a limit quietly returns more than it, and the caller spending that
	// limit across several commands overshoots by a little on each - which is how a context budget
	// is exceeded by code that looks like it cannot exceed it.
	const room = limitChars - CUT_MARKER.length;
	if (room < 1) {
		// Not even room to say it was cut. The log is worth more than the note about the log, and a
		// floor here would be a function that returns more than the limit it was given - which is
		// exactly the overshoot this is trying to avoid, moved one line down.
		return sliceFrom(output, output.length - Math.max(0, limitChars));
	}
	const kept = sliceFrom(output, output.length - room);
	// Never start mid-line: a fragment of a stack frame reads as a different stack frame.
	const at = kept.indexOf('\n');
	const clean = at === -1 || at > 200 ? kept : kept.slice(at + 1);
	return `${CUT_MARKER}${clean}`;
}

/**
 * How a command's own header reads, above whatever it printed.
 *
 * **"Still running" is decided by `endedAt`, never by a missing exit code**, and that distinction
 * shipped wrong. A shell may finish a command and report no code at all - this product's own
 * PowerShell integration does exactly that after Ctrl+C, with a comment saying so - and read as
 * "no code means still going" the model was told a finished command was still in flight, while
 * `lastFinished` skipped it and the panel answered "nothing has finished running in this terminal
 * yet" about a command the reader had just watched finish.
 */
function headerFor(one: RanCommand): string {
	const status = one.endedAt === undefined
		? 'still running'
		: one.exitCode === undefined ? 'finished, no exit code reported'
			: one.exitCode === 0 ? 'exit 0' : `exit ${one.exitCode}`;
	// A command line the shell could not report is said to be missing rather than drawn as an empty
	// `$` with a status after it, which reads as a command whose name is nothing.
	return `$ ${one.command || '(command line not reported)'}    (${status})`;
}

/** How the block names where a command ran, where that is worth saying. */
function whereOf(one: RanCommand, heading: string | undefined): string {
	return one.cwd && one.cwd !== heading ? `  [in ${one.cwd}]` : '';
}

/**
 * The block that goes in a message.
 *
 * Newest last, because that is the order they happened in and the order a terminal shows them, and
 * a model reading a transcript backwards is a model that reports the fix as the failure. The
 * budget is spent from the newest backwards for the same reason the project-rules chain is spent
 * from the nearest file backwards: what is oldest is what can go.
 *
 * **The heading comes out of the budget rather than being added after it.** Left outside, the
 * block was reliably `budget + 9` characters and more where the working directory was long - and a
 * part that overshoots its share is not trimmed by `assembleContext`, it is **dropped whole**, so
 * a deep monorepo path silently cost the reader the entire terminal rather than a few lines of it.
 *
 * The heading names the newest command's directory, and any command that ran somewhere else says
 * so on its own line. Applying one directory to every command told the model, flatly, that a
 * command had run somewhere it had not.
 *
 * **The heading also names the terminal**, and that is not decoration. Everything that reads a
 * terminal here resolves to whichever one is active, because a terminal's identity does not cross
 * the extension API cheaply - so somebody with a split pane can right-click one and be answered
 * about the other. Naming it does not fix that, and is not meant to: it turns a wrong answer that
 * looks right into one the reader can see is about the wrong pane.
 */
export function describeTerminal(commands: readonly RanCommand[], budget: number): string {
	if (commands.length === 0) {
		return '';
	}
	const newest = commands[commands.length - 1];
	const named = [newest.terminal, newest.cwd].filter(one => one).join(', ');
	const heading = named ? `Terminal (${named}):` : 'Terminal:';
	const where = newest.cwd;
	const room = budget - heading.length - 2;

	const blocks: string[] = [];
	let used = 0;
	for (let at = commands.length - 1; at >= 0; at--) {
		const one = commands[at];
		const header = `${headerFor(one)}${whereOf(one, where)}`;
		const left = room - used - header.length - 3;
		// An earlier command that will not fit is left out entirely rather than reduced to a stub:
		// two lines out of the middle of a build log say less than nothing. The *newest* one is the
		// exception and is always drawn, however small the budget - it is what was asked about, and
		// a terminal block that omits the command somebody is looking at is a bug, not a saving.
		if (blocks.length > 0 && left < LEAST_USEFUL_OUTPUT) {
			break;
		}
		const output = one.output ? tailOf(one.output, Math.max(LEAST_USEFUL_OUTPUT, left)) : '';
		const block = output ? `${header}\n${output}` : header;
		blocks.unshift(block);
		used += block.length + 2;
	}
	return `${heading}\n\n${blocks.join('\n\n')}`;
}

/**
 * Whether the shell has said this command is over.
 *
 * By `endedAt` and not by the exit code, for the reason `headerFor` records: a shell may end a
 * command and report no code, and treating that as "still going" made the panel deny that a
 * command the reader had just watched finish had finished.
 */
function isOver(one: RanCommand): boolean {
	return one.endedAt !== undefined;
}

/** The most recent command that failed, which is what "fix this error" is about. */
export function lastFailure(commands: readonly RanCommand[]): RanCommand | undefined {
	for (let at = commands.length - 1; at >= 0; at--) {
		const one = commands[at];
		if (isOver(one) && one.exitCode !== undefined && one.exitCode !== 0) {
			return one;
		}
	}
	return undefined;
}

/** The most recent command that finished, failed or not. */
export function lastFinished(commands: readonly RanCommand[]): RanCommand | undefined {
	for (let at = commands.length - 1; at >= 0; at--) {
		if (isOver(commands[at])) {
			return commands[at];
		}
	}
	return undefined;
}

/**
 * The sentence "explain this" and "fix this" put in the transcript.
 *
 * A sentence and **not** the log. What the command printed travels the ordinary way, as a piece of
 * context the panel gathered, which is what keeps every rule about a message true of this one: it
 * is budgeted with everything else, the trail names it as something that was read, and a retry
 * re-reads the terminal rather than replaying a stale copy pasted into the middle of a question.
 */
export function questionAbout(one: RanCommand, intent: 'explain' | 'fix'): string {
	const named = one.command ? `\`${one.command}\`` : 'the last command';
	return intent === 'explain'
		? `Explain what ${named} printed in the terminal, and what caused it.`
		: `${named} failed in the terminal. Work out why and fix it.`;
}

/**
 * Everything the model is told before it writes a shell command.
 *
 * The rules are short and every one of them is something a local model got wrong when it was not
 * said. "One line" because a model handed a task writes a script with comments in it, and a
 * comment on the command line is the rest of the line silently discarded. "No explanation" because
 * the answer goes onto somebody's command line, where a sentence is a command not found. And the
 * shell is named because `&&` is not a thing in Windows PowerShell 5.1 and `$env:` is not a thing
 * anywhere else - the same finding `commandRunner.ts` already writes down.
 */
export function promptForCommand(about: {
	readonly shell: string;
	readonly os: string;
	readonly cwd?: string;
	readonly instruction: string;
	/** What has just been run here, so "do that again but for the other package" resolves. */
	readonly recent: readonly RanCommand[];
	/** What the reader had selected in the terminal, where they had anything. */
	readonly selection?: string;
	readonly rules?: string;
	/** The command last offered, where this is a follow-up about the same request. */
	readonly previous?: string;
}): { system: string; user: string } {
	const lines = [
		`You write a single shell command for ${about.shell} on ${about.os}.`,
		'',
		'Rules:',
		'- Answer with the command and nothing else. No explanation, no markdown fence, no comments.',
		'- One line. Chain steps with the shell\'s own operators if you need more than one.',
		`- Write it for ${about.shell}. Do not use syntax from another shell.`,
		'- If the request cannot be done with one command, answer with the closest single command that makes a start.',
	];
	if (about.cwd) {
		lines.push(`- The working directory is ${about.cwd}. Write paths relative to it.`);
	}
	if (about.rules) {
		lines.push('', 'This project says:', about.rules);
	}
	const system = lines.join('\n');

	const parts: string[] = [];
	const history = about.recent.filter(one => one.command.trim()).slice(-RECENT_FOR_PROMPT);
	if (history.length > 0) {
		parts.push(`Recently run here:\n${history.map(one => `$ ${one.command}`).join('\n')}`);
	}
	if (about.selection?.trim()) {
		parts.push(`Selected in the terminal:\n${about.selection.trim()}`);
	}
	if (about.previous) {
		parts.push(`You last answered:\n${about.previous}\n\nThat was not right. Answer again.`);
	}
	parts.push(`Write the command for: ${about.instruction}`);
	return { system, user: parts.join('\n\n') };
}

/** How many earlier commands go in the prompt. Enough for "and now the other one", no more. */
const RECENT_FOR_PROMPT = 5;

/** Below this there is no room for a stack frame, so an earlier command is dropped instead. */
const LEAST_USEFUL_OUTPUT = 120;

/**
 * The command out of a reply, however the model chose to wrap it.
 *
 * Told nine ways not to use a fence, `qwen2.5-coder:7b` still opens one most of the time - the
 * same measurement the inline prompt records, and the same conclusion: the instruction is given
 * and then read as if it had been ignored. What is different here is the last rule. A reply that
 * is a fence plus a paragraph is a command; a reply that is only a paragraph is **not a command**
 * and must not be offered as one, because unlike a file this text is going somewhere it can be
 * executed by pressing one key.
 */
export function commandFrom(reply: string): string {
	let text = reply.trim();

	// A fenced block is the command, whatever is written around it. The opening fence may name a
	// language (```bash, ```sh, ```powershell); the closing one may never have arrived.
	const fenced = /```[^\n`]*\n([\s\S]*?)(?:```|$)/.exec(text);
	if (fenced) {
		text = fenced[1];
	} else {
		const bare = text.replace(/^`+|`+$/g, '');
		// A command written inline in a sentence: "To list all files, use `ls -la`." The model was
		// asked for a command and answered with one, wrapped in the punctuation of an explanation -
		// and taking the sentence instead is how a paragraph ends up on a command line. Only where
		// there is exactly one such span, since two is a comparison rather than an answer.
		const spans = [...bare.matchAll(/`([^`\n]+)`/g)];
		text = spans.length === 1 && spans[0][1].trim() ? spans[0][1] : bare;
	}

	const lines = text.split('\n')
		.map(line => line.trim())
		// A `$ ` or `> ` prompt copied in front of the command, and a shell comment on its own line.
		.map(line => line.replace(/^[$>]\s+/, ''))
		.filter(line => line !== '' && !line.startsWith('#') && !line.startsWith('//'));

	if (lines.length === 0) {
		return '';
	}

	// More than one line and the first is the command: a model that writes two writes the answer
	// first and its variations after. A continuation (`\` or a trailing operator) is one command
	// written across lines and is kept whole.
	const out: string[] = [];
	for (const line of lines) {
		out.push(line);
		if (!/(?:\\|&&|\|\||\||;)$/.test(line)) {
			break;
		}
	}
	const joined = out.join(' ').replace(/\s*\\\s+/g, ' ').trim();

	// **A command that ends in an operator never finished arriving**, and the default token budget
	// here is 200, so this is the ordinary truncation path rather than a corner. It is the same
	// rule the inline prompt keeps about a fence that never closed: a truncated thing is not a
	// short thing. Run on `npm ci &&` the shell drops into a continuation prompt and silently eats
	// whatever the reader types next as arguments, which is a worse failure than answering nothing.
	// A trailing `;` is left alone - that one is a complete command with a spare separator.
	return /(?:\\|&&|\|\||\|)$/.test(joined) ? '' : joined;
}

/**
 * Words a command's arguments are almost never made of, and a refusal is almost always made of.
 *
 * This is what tells `brew install ripgrep fd bat` - five words, no punctuation, a real command -
 * from `I cannot do that with a single command`, which is also five-plus words with no punctuation.
 * Counting words alone cannot separate those two, and neither can looking for flags.
 */
const ENGLISH = new Set([
	'a', 'an', 'and', 'are', 'as', 'be', 'but', 'by', 'can', 'cannot', 'could', 'do', 'does', 'for',
	'from', 'has', 'have', 'in', 'is', 'it', 'need', 'no', 'not', 'of', 'on', 'or', 'should', 'that',
	'the', 'there', 'this', 'to', 'use', 'want', 'was', 'what', 'which', 'will', 'with', 'would', 'you',
]);

/**
 * Whether a reply is prose rather than a command.
 *
 * The same shape of rule as `isProse` in the inline prompt, and narrow for the same reason: the two
 * mistakes do not cost the same. A sentence let through lands on somebody's command line under a
 * button marked **Run**. A wrong refusal costs the price of asking again.
 *
 * **The first version of this had the test backwards, and backwards it was worse than no test at
 * all.** It asked whether the reply contained any shell punctuation and answered "not prose" if it
 * did - so one hyphen was enough, and *"Sorry - that cannot be done with a single command."* went
 * through as a command, was judged `ask` rather than `refuse`, and was drawn with a Run button
 * under it. Five realistic refusals all passed, and each of them is a test below. Shell punctuation
 * is not evidence of a command: English sentences are full of it. The same version refused real
 * commands for the mirror reason - `brew install git node python ripgrep` has no punctuation at all
 * and five words, so it was called prose.
 *
 * So the sentence tests run first, and shell shape can no longer veto them.
 *
 * **A closing full stop is the strongest signal there is** and it fires whatever else is in the
 * line - but only where what precedes it is a letter or a closing quote, and only past three words,
 * because `cd ..` and `cp file.txt .` both end in a full stop and are commands. **A run of English
 * function words** catches the refusals that end without punctuation, and *that* test is gated on
 * there being no shell punctuation at all, so a commit message full of ordinary words is not read
 * as a paragraph.
 */
export function looksLikeProse(command: string): boolean {
	if (!command) {
		return true;
	}
	const words = command.split(/\s+/).filter(one => one.length > 0);

	// A sentence that has ended. Enough words that it is not `cd ..`, and something that ends a
	// word before the stop rather than a path separator or a dot of its own.
	if (words.length >= 4 && /[a-z0-9`'")\]][.!?]$/i.test(command)) {
		return true;
	}

	const hasShellShape = /[-/\\|&;><*$~=]|\.\w/.test(command);
	if (hasShellShape) {
		return false;
	}
	// No punctuation anywhere, and it reads as English: two function words is already a sentence,
	// and is more than any real argument list has.
	const english = words.filter(one => ENGLISH.has(one.toLowerCase().replace(/[^a-z]/g, ''))).length;
	return words.length >= 5 && english >= 2;
}
