/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a background task is told about where it is.
//
// The loop, the tools and the protocol are the panel's, unchanged. The one thing a task in a
// worktree knows that the panel never has to say is that it is not in the reader's checkout: the
// files it changes reach nobody until they are applied, the dependencies beside them may not be
// there, and a command that never finishes is not a server somebody is watching but a process the
// timeout will kill. Said once, above the listing, so the model reads it before it reads a path.
//
// Every sentence here is a fact about this run rather than an instruction about tools, which is
// why it sits with the listing and the project's rules and not inside the protocol. The panel has
// the same split: what the app is doing goes in `Surroundings.app`, and what a tool is for goes in
// `toolProtocol`.

/** Where the task is, and what the setup found there. */
export interface CheckoutInput {
	/** The repository's folder name, so the sentence names the project rather than a path alone. */
	readonly repoName: string;
	readonly worktreePath: string;
	/** The install command `detectInstall` found, where it found one. */
	readonly install?: string;
	/** What setup linked into the worktree rather than copied; `node_modules` is the only name today. */
	readonly linked?: readonly string[];
}

/**
 * The paragraph above the listing: a fresh checkout, elsewhere, with what that implies.
 *
 * The install sentence is given only where a command is known, because a sentence saying "run
 * the install command" without naming one is a sentence the model completes from memory. Where
 * `node_modules` is a link to the main checkout's it replaces the install sentence rather than
 * joining it: the link is there so that nothing needs installing, and the only install
 * `detectInstall` names for a project with a `node_modules` is the one that would rewrite it.
 */
export function checkoutParagraph(input: CheckoutInput): string {
	const sentences = [
		`This task runs in a fresh checkout of ${input.repoName} at ${input.worktreePath}, on a branch of its own.`,
		'The reader\'s main checkout is elsewhere; nothing you do here reaches it until they apply your changes.',
	];
	if (input.linked?.includes('node_modules')) {
		sentences.push('node_modules here is a link to the main checkout\'s, so do not run an install that would change it.');
	} else if (input.install) {
		sentences.push(`Dependencies may be missing in this checkout: if a command fails because something is not installed, run \`${input.install}\` first and then carry on.`);
	}
	sentences.push('Do not start dev servers or watchers: a command that does not finish is stopped at the timeout.');
	return sentences.join(' ');
}

/**
 * What Claude Code is told on top of the checkout paragraph when it runs a task: the commit at the end
 * of every turn is the task's, so it must not make one of its own or move the branch out from under it.
 */
export function claudeTaskNote(): string {
	return 'Do not commit, push or switch branches: everything you change is committed for you when you finish. When you are done, say in a few sentences what you changed and why.';
}

/**
 * Codex's half of the same: the sandbox it runs in said to it, so a command the sandbox refuses is
 * read as the fence it is rather than a fault to work around - and, where its agent's brief says to
 * ask another agent, that there is nobody to ask here, since `exec` has no tool of ours to call.
 */
export function codexTaskNote(briefNamesHelpers: boolean): string {
	const fenced = 'You run in a sandbox: you can change files only in this folder, and there is no network. A command it refuses is not something to work around; say so and carry on without it.';
	const alone = briefNamesHelpers ? ' There is no way to hand work to another agent here: where your instructions say to ask one, do that check yourself.' : '';
	return `${claudeTaskNote()} ${fenced}${alone}`;
}

/**
 * The files the reader named when they started the task, as a note on the end of the question.
 *
 * A task's first message carries no gathered context - the worktree is the truth and the listing
 * is what moves the first tool call - so a file the reader put in the composer arrives as a name
 * and an instruction to read it. Returned with its own blank line in front, so it is appended to
 * the question as `text + namedFilesNote(named)`; empty where nothing was named.
 */
export function namedFilesNote(named: readonly string[]): string {
	if (named.length === 0) {
		return '';
	}
	const list = named.join(', ');
	const key = keyToNames(named);
	return named.length === 1
		? `\n\nThe reader named this file: ${list}.${key} Read it with read_file before you change anything.`
		: `\n\nThe reader named these files: ${list}.${key} Read them with read_file before you change anything.`;
}

/**
 * What a name means where it is not simply a path.
 *
 * A reader who points at a range, a folder or a declaration rather than typing a name gets
 * `src/cart.ts:12-48`, `src/cart/` or `checkout in src/cart.ts` in this list, and a model handed
 * that without being told is a model looking for a file with a colon in it. Said only where one is
 * actually there, so the ordinary case is the sentence it always was.
 */
function keyToNames(named: readonly string[]): string {
	const said: string[] = [];
	if (named.some(one => /:\d+(?:-\d+)?$/.test(one))) {
		said.push('`path:from-to` is those lines of that file');
	}
	if (named.some(one => one.endsWith('/'))) {
		said.push('a name ending in `/` is a folder');
	}
	// `checkout in src/cart.ts`, which is how a declaration chosen with `@` is labelled.
	// A name - `checkout`, or `total()` as TypeScript labels a method - then ` in `, then a file: a
	// folder called `Work in progress/` is not one.
	if (named.some(one => /^\S+ in \S*[^\s/]$/.test(one))) {
		said.push('`name in path` is that declaration in that file');
	}
	return said.length === 0 ? '' : ` Here ${said.join(', and ')}.`;
}

/**
 * What the setup command did, for the paragraph above, where it did not exit 0.
 *
 * A non-zero setup does not fail the task - the reader's install may be flaky, or need nothing at
 * all - but a model that runs the tests against half-installed dependencies and is not told why
 * they fail reads the failure as its own. Returned with its own blank line in front, as
 * `namedFilesNote` is, for the same concatenation. `null` is a command the runner killed at the
 * timeout or on Stop, which has no exit code to report.
 */
export function setupNote(exit: number | null, command: string): string {
	return exit === null
		? `\n\nThe setup command \`${command}\` did not finish; its output is in the task's terminal.`
		: `\n\nThe setup command \`${command}\` exited ${exit}; its output is in the task's terminal.`;
}

/**
 * The turn's summary where a task edited files and ran none of the checks.
 *
 * In the background there are no diagnostics - a language server checks only files in a tab, and
 * a worktree has none - so the after-change note that follows every edit in the panel says nothing
 * here. This is the one sentence that says so instead, on a turn that changed something and never
 * ran a command; empty where nothing was changed, since there is nothing to have checked.
 */
export function noChecksNote(files: number): string {
	if (files <= 0) {
		return '';
	}
	return `Changed ${files} ${files === 1 ? 'file' : 'files'}. No tests or type check were run.`;
}
