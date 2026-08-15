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

export type ModeId = 'chat' | 'edit' | 'auto' | 'plan';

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

/** The whole system prompt for a mode. Built here so what the model is told follows what is allowed. */
export function promptFor(id: string | undefined): string {
	const mode = modeOf(id);
	if (mode.id === 'plan') {
		return `${BASE}\n\n${PLAN_PROTOCOL}`;
	}
	if (!mode.edits) {
		return BASE;
	}
	const closing = mode.applies
		? 'Edits you write are applied to the files as soon as you finish, unless they look risky, in which case they wait to be approved. Be sure before you write one.'
		: 'Edits you write are shown to the user, who applies them one at a time. Nothing reaches a file until they say so.';
	return `${BASE}\n\n${EDIT_PROTOCOL}\n\n${closing}`;
}
