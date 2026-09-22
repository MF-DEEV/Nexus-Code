/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the panel is allowed to do with an answer.
//
// A mode is one decision made once, in front of the person, instead of a dialog asked over and
// over: may this model write to my files, and if it may, does it ask first. It is not a personality
// and it is not a prompt preset - each mode changes what the extension does with the reply, and the
// prompt only follows from that.
//
// Chat is the default and stays the default. A panel that can write to the workspace the moment it
// is opened has taken a decision that was never offered.

export type ModeId = 'chat' | 'edit' | 'auto' | 'plan' | 'agent';

export interface Mode {
	readonly id: ModeId;
	/** As it reads in the chooser. */
	readonly label: string;
	/** The one line under it, which has to say what actually happens rather than how it feels. */
	readonly detail: string;
	/** Whether the model is told how to write an edit at all. */
	readonly edits: boolean;
	/** Whether an edit that passes the safety check is applied without being asked about. */
	readonly applies: boolean;
	/**
	 * Whether the model works in a loop with tools rather than answering once. This is a different
	 * kind of thing from the other two flags: they decide what is done with an answer, and this
	 * decides whether there is one answer at all.
	 */
	readonly tools?: boolean;
	/** Named for the panel's glyph set, not for a codicon. */
	readonly glyph: string;
}

export const MODES: readonly Mode[] = [
	{
		id: 'chat',
		label: 'Chat',
		detail: 'Answers questions. Nothing is written to your files.',
		edits: false,
		applies: false,
		glyph: 'chat',
	},
	{
		id: 'edit',
		label: 'Edit',
		detail: 'Proposes changes to your files. You apply each one.',
		edits: true,
		applies: false,
		glyph: 'edit',
	},
	{
		id: 'auto',
		label: 'Auto',
		detail: 'Applies changes that pass the safety check, and asks about the rest.',
		edits: true,
		applies: true,
		glyph: 'auto',
	},
	{
		id: 'plan',
		label: 'Plan',
		detail: 'Works out the steps and the files first. Writes nothing.',
		edits: false,
		applies: false,
		glyph: 'plan',
	},
	{
		id: 'agent',
		label: 'Agent',
		detail: 'Reads, searches, edits, runs commands and looks at the running app in a browser of its own, until the work is done.',
		edits: false,
		applies: true,
		tools: true,
		glyph: 'agent',
	},
];

export const DEFAULT_MODE: ModeId = 'chat';

export function modeOf(id: string | undefined): Mode {
	return MODES.find(one => one.id === id) ?? MODES.find(one => one.id === DEFAULT_MODE)!;
}

/** The next mode round the ring, which is what Shift+Tab does in the composer. */
export function nextMode(id: string | undefined): ModeId {
	const at = MODES.findIndex(one => one.id === modeOf(id).id);
	return MODES[(at + 1) % MODES.length].id;
}

const BASE = [
	'You are Nexus AI, the local-first coding assistant built into the Nexus Code editor.',
	'You run entirely on the user\'s machine. Be concise and practical.',
	'When context is attached it is the editor speaking, not the user: the steps of a function, where a file sits in the workspace, and the source. Ground your answers in it and refer to the real names in it.',
	'Answer in Markdown. Put code in fenced blocks with a language tag.',
].join(' ');

/**
 * How an edit is written. Every part of this shape was chosen for what a small local model can
 * actually produce: a marker trio it has seen thousands of times, a path on the fence line so it
 * cannot be confused with content, and text to search for rather than a line number to trust.
 * A search that matches nothing is refused and shown as refused - never applied to the wrong place.
 */
const EDIT_PROTOCOL = [
	'To change a file, write a block in this shape, with the real lines in it:',
	'',
	'```nexus-edit src/checkout.ts',
	'<<<<<<< SEARCH',
	'\tif (!card.ok) {',
	'\t\treturn null;',
	'\t}',
	'=======',
	'\tif (!card.ok) {',
	'\t\treturn { ok: false, reason: card.reason };',
	'\t}',
	'>>>>>>> REPLACE',
	'```',
	'',
	'That example is what a finished block looks like, not something to copy: the path, the lines',
	'above the divider and the lines below it all come from the file you were shown and the change',
	'you are making.',
	'',
	'Rules for these blocks:',
	'- The path goes on the fence line, relative to the workspace root, and must be a file you were shown.',
	'- SEARCH is copied from the file, not written from memory. Every character of every line, including indentation, `export`, and punctuation.',
	'- SEARCH is at most 6 lines: only the lines that change, plus one either side if that is what makes it appear exactly once.',
	'- Never retype a whole function to change one line inside it. Search for that line.',
	'- Write one block per place that changes. Several small blocks are better than one large one.',
	'- To create a file, leave SEARCH empty.',
	'- Explain in prose outside the block. Never put commentary inside one.',
	'',
	'The lines in SEARCH are found in the file or the block is refused, so a line typed from memory',
	'costs the whole edit. When you are not certain of a line, search for a shorter one you are.',
].join('\n');

const PLAN_PROTOCOL = [
	'Answer with the plan itself, not with the work:',
	'- Name the files that would change and what would change in each.',
	'- Put the steps in the order they would be done.',
	'- Say what you are unsure of and what you would need to look at.',
	'Do not write the edits. This mode changes nothing on disk, so an edit written here is work nobody can use.',
].join('\n');

/**
 * What the agent needs to know about where it is standing. Told rather than guessed at: a model
 * that assumes bash on a Windows box writes `ls | head` for its first command and gets a parse
 * error back, and a model that does not know the project's name cannot tell its files from the
 * paths it half-remembers from training.
 */
export interface Surroundings {
	readonly shell: string;
	readonly root: string;
	/**
	 * What is actually in the project, a couple of folders deep.
	 *
	 * Not a convenience, and the single most valuable thing in this prompt. A model shown no real
	 * path reaches for one it remembers, and what it remembers best is the worked example it was
	 * just handed. Measured on a three-file project against `qwen2.5-coder:1.5b`, six questions,
	 * counting how often the **first** tool call named something that exists:
	 *
	 *   - neither listing nor warning: **1/6**, opening `src/checkout.ts` (out of an example),
	 *     `src/total.ts` and `src/basket.ts` (out of nowhere)
	 *   - a warning that the examples are only a shape, on its own: **1/6**, and it still opened
	 *     `src/checkout.ts` - telling a model not to copy an example does not stop it copying one
	 *   - the listing on its own: **3/6**, and nothing invented
	 *   - both: **4/6**, nothing invented
	 *
	 * The listing is what does the work. It goes before the protocol rather than after it, which
	 * was also measured: moving it below the examples cost a point (4/6 to 3/6).
	 */
	readonly listing?: string;
	/**
	 * What the project itself says about how it is built, tested and written - its `AGENTS.md`, and
	 * the files nested under it, read and fitted to a budget by `pure/projectRules.ts`.
	 *
	 * Unlike the listing this is in every mode, and it is the cheapest thing in this file: one
	 * paragraph of a project's own conventions does more for an answer than any wording of the
	 * protocol below it, because the protocol only decides the shape of an answer and this decides
	 * whether the answer is about this project or about the average of every project.
	 */
	readonly rules?: string;
	/**
	 * Where the app is running, or how it would be started - `pure/devServer.ts`'s paragraph.
	 *
	 * A fact about this run rather than a rule about the tools, so it sits with the listing above
	 * the protocol: what the app shows or logs when it runs is not in the code, and a model that
	 * is not told the page is up answers a blank-page question from the source.
	 */
	readonly app?: string;
	/**
	 * Where a background task is standing - `pure/tasks/taskPrompt.ts`'s paragraph: a fresh checkout
	 * of the repository, elsewhere, on a branch of its own, with what that implies.
	 *
	 * A fact about this run rather than a rule about the tools, like `app`, and placed right after
	 * the sentence that names the folder, because it is the one thing about that folder the model
	 * would otherwise get wrong: told it is working in `nexus-fix-the-tests-a1b2c3` and nothing
	 * more, it reads the listing as the reader's checkout and its edits as landing there.
	 */
	readonly checkout?: string;
	/**
	 * What this project's tests are run with, where anything knows - `pure/testLoop.ts`'s line.
	 *
	 * A fact about this run rather than a rule, so it sits with the listing and the app. It is here
	 * for two reasons: a model that is told the command runs the right one instead of guessing
	 * `npm test` at a project that has no such script, and a model that is told the editor runs
	 * them when it finishes stops spending a step on proving what it has just been promised.
	 */
	readonly tests?: string;
}

const AGENT_PROTOCOL = [
	'Work in steps. Look, then change, then check.',
	'- Before answering about code, read it. You have not seen this project before.',
	'- After changing code, prove it: run the tests, the type-checker or the build, and read the output.',
	'- If what you ran failed, fix what it complained about and run it again.',
	'- Do not claim something passes unless you ran it and saw it pass.',
	'- Prefer small steps you can check over one large change you cannot.',
].join('\n');

/** The whole system prompt for a mode. Built here so what the model is told follows what is allowed. */
export function promptFor(id: string | undefined, where?: Surroundings, protocol?: string): string {
	const mode = modeOf(id);
	// The project's instructions go into every mode, and above the protocol rather than below it.
	// Above, because the protocol is the one part of this prompt that is not the project's to
	// decide: what an edit block looks like is what this extension's parser can read, and a file in
	// the workspace saying otherwise would only produce blocks that are refused. So the standing
	// instructions come first and the shape of the answer is the last thing said before it is asked
	// for.
	const rules = where?.rules ? `\n\n${where.rules}` : '';
	if (mode.tools) {
		const place = where
			? `You are working in ${where.root}. Commands run from that folder, in ${where.shell}.`
			: 'No folder is open, so the file and command tools have nothing to work in.';
		// Its own paragraph, straight after the folder is named and before the listing: what the
		// folder *is* has to be read before what is in it.
		const checkout = where?.checkout ? ['', where.checkout] : [];
		const listing = where?.listing
			? ['', 'These are the files that are really in this project. Paths are relative to that folder:', '', where.listing]
			: [];
		// Above the protocol with the listing, and for the listing's reason: a fact about this run
		// placed here is what moves the first tool call, where a bullet in the advice below was
		// measured not to.
		const app = where?.app ? ['', where.app] : [];
		const tested = where?.tests ? ['', where.tests] : [];
		const said = where?.rules ? ['', where.rules] : [];
		return [BASE, place, ...checkout, ...listing, ...app, ...tested, ...said, '', protocol ?? '', '', AGENT_PROTOCOL].join('\n');
	}
	if (mode.id === 'plan') {
		return `${BASE}${rules}\n\n${PLAN_PROTOCOL}`;
	}
	if (!mode.edits) {
		return `${BASE}${rules}`;
	}
	const closing = mode.applies
		? 'Edits you write are applied to the files as soon as you finish, unless they look risky, in which case they wait to be approved. Be sure before you write one.'
		: 'Edits you write are shown to the user, who applies them one at a time. Nothing reaches a file until they say so.';
	return `${BASE}${rules}\n\n${EDIT_PROTOCOL}\n\n${closing}`;
}
