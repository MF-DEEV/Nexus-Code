/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One side of one exchange, and the conversation it belongs to.
//
// This is the shape the panel draws and the shape a conversation is kept in between sessions, and
// it lives in a file of its own because the panel is no longer the only thing that writes one: a
// task running in the background keeps a conversation of its own, in the same list, and rebuilds
// it after a reload from what is written here. A shape with two writers and one reader cannot be
// private to either writer.
//
// Nothing in here reads the editor, so the file can be loaded where `vscode` cannot be.

import type { EditState } from './editService';
import { TurnChanges } from './pure/changes';
import { Remembered } from './pure/history';
import { AttachedImage } from './pure/images';
import { ModeId } from './pure/modes';
import { Pinned } from './pure/picked';
import { Step } from './pure/reasoning';
import { TestsVerdict } from './pure/testLoop';
import { ToolTurn } from './pure/toolTurns';
import { CompletionStats } from './providers/modelProvider';

/** One side of one exchange, in the shape the panel draws. */
export interface Turn {
	readonly role: 'user' | 'assistant';
	text: string;
	/**
	 * For a question: the function on the Blueprint it asked for changes to. Kept on the question so
	 * asking it again asks for changes again, rather than putting the sentence to the chat.
	 */
	blueprint?: { readonly uri: string; readonly fn: string; readonly name: string; readonly path: string };
	/** For a question: what the editor handed over with it, as the reader reads it. */
	attached?: readonly string[];
	/**
	 * The same thing as the gatherer names it. Asking again has to send the ids: the labels are
	 * what a person reads (`checkout()`, `src/checkout.ts`) and match nothing, so a retry that
	 * replayed them would quietly ask the question again with no context at all.
	 */
	asked?: readonly string[];
	named?: readonly string[];
	/**
	 * What the reader pointed at rather than named: a file, a range of lines, a folder, each with
	 * the resource it was pointed at. Beside `named` rather than folded into it because the two are
	 * resolved differently - a name is searched for, a resource is opened - and because a
	 * conversation already written down carries `named` alone and has to go on loading.
	 *
	 * Kept on the turn for the same reason `codebase` is: a retry replays the turn, and a retry that
	 * forgot these would quietly ask the question again about the whole file, or about nothing.
	 */
	pinned?: readonly Pinned[];
	/**
	 * Whether the reader put `@codebase` in the message. Kept on the turn because a retry replays
	 * the turn, and a retry that forgot this would silently ask the question again without the one
	 * source the reader went out of their way to add.
	 */
	codebase?: boolean;
	/**
	 * Whether the reader put `@terminal` in the message, or asked one of the two questions about a
	 * command that failed. Kept on the turn for the same reason `codebase` is: a retry replays the
	 * turn, and the transcript is re-read from the terminal as it is *now* rather than stored, so
	 * asking again about a run that has since been re-run asks about the new one.
	 */
	terminal?: boolean;
	/**
	 * Whether the reader put `@problems` in the message. Kept on the turn for the terminal's reason:
	 * a retry reads the problems the editor is showing *then*, so asking again after a fix asks about
	 * what is still wrong rather than replaying a list that has since gone out of date.
	 */
	problems?: boolean;
	/**
	 * Whether the reader put `@docs` in the message. Kept on the turn so a retry searches the
	 * documentation again - as installed then, which after an upgrade is the version that matters.
	 */
	docs?: boolean;
	/**
	 * Whether the reader put `@git` in the message, or asked for a review of their changes. Kept on
	 * the turn for the terminal's reason: a retry reads what has changed since the last commit *then*,
	 * so asking again after committing half of it asks about the half that is left.
	 */
	git?: boolean;
	/**
	 * Whether the reader put `@web` in the message. Kept so a retry searches again - the web as it is
	 * then, through whatever search engine is connected then, and with none connected, not at all.
	 */
	web?: boolean;
	/**
	 * What did not fit in the budget. A file left out of an edit request is the whole difference
	 * between a change that lands and one that quotes lines from nowhere, so it is not left silent.
	 */
	left?: readonly string[];
	/**
	 * What was pointed at and could not be read at all. Apart from `left` because "did not fit" and
	 * "is not there any more" are different things to tell somebody, and saying the first about the
	 * second is a lie they would act on.
	 */
	unread?: readonly string[];
	/** Set when the reader stopped this answer, so it still says so after the panel is rebuilt. */
	stopped?: boolean;
	/**
	 * What the model thought on the way to this turn's tool calls, where a backend reported it apart
	 * from the answer. Kept only on a turn that made calls, and only because DeepSeek V3.2 rejects
	 * replaying those calls without it - so a conversation that used a tool could otherwise not be
	 * retried or reopened at all. It is never drawn from here; the trail has its own steps.
	 */
	reasoning?: string;
	/**
	 * For an answer that proposed changes: what became of each, by the index of its block. Kept on
	 * the turn so a panel rebuilt after the sidebar hid it does not offer to apply something that
	 * was applied ten minutes ago.
	 */
	edits?: Record<number, { state: EditState | 'proposed'; because: string; loose?: boolean; graphable?: boolean }>;
	steps?: readonly Step[];
	/**
	 * For an answer that used tools: what was called, in the order it happened. Kept on the turn
	 * for the same reason `edits` is - the view is destroyed the moment the sidebar hides it, and a
	 * card rebuilt without its decision would offer to run something that already ran.
	 */
	calls?: ToolTurn[];
	/**
	 * For a question that ran a project command: which one, where it was read from, and what did
	 * not go the way the file asked. `text` stays what the reader typed, because that is what they
	 * will recognise in the transcript.
	 */
	command?: { readonly name: string; readonly from: string; readonly note?: string };
	/**
	 * For a question that ran a command: the message the model was actually sent. Kept on the turn
	 * because a history rebuilt after a reopen, a retry or a task picking up again is rebuilt from
	 * turns, and one rebuilt from `/test` alone would leave the model guessing what that meant.
	 */
	said?: string;
	/**
	 * For an answer: the mode it was written in. Not always the panel's - a command may run one
	 * message in another - and what becomes of its edits is decided by the mode it was written for.
	 */
	mode?: ModeId;
	/**
	 * For a question asked from elsewhere in the editor that has to be answered in one mode whatever
	 * the panel is in - Explain with Nexus AI asks in Chat. Kept so asking it again asks in it again.
	 * Not `mode`, which is an answer's and is read as one.
	 */
	askedIn?: ModeId;
	/** For an answer: which model gave it, and what it cost. */
	model?: string;
	stats?: CompletionStats;
	/** For an answer Claude Code gave in Agent mode: its session, which the next question resumes. */
	claudeSession?: string;
	/** For an answer Codex gave a background task: its thread, which the task's next turn resumes. */
	codexThread?: string;
	error?: string;
	/**
	 * What a checkpoint is filed under. An index is not an identity here: a retry slices the array,
	 * a remembered conversation is cut to its last forty turns, and a reload rebuilds it from disk -
	 * so a checkpoint named by position would, after any of those, name a different question.
	 */
	id?: string;
	/** For an answer: the id of the question it answers, so both halves name the same checkpoint. */
	of?: string;
	/** Set once the files this answer changed have been put back. The transcript is kept either way. */
	reverted?: boolean;
	/** What this answer did to the workspace, in the words the row draws. */
	changes?: TurnChanges;
	/**
	 * For an answer that changed something the project's tests could be about: what became of them.
	 *
	 * On the turn rather than only on the wire, for the reason every field here is: the view is
	 * destroyed the moment the sidebar hides it, and an answer rebuilt without this would go from
	 * saying the tests are still failing to saying nothing at all - which reads as passing.
	 */
	tests?: TestsVerdict;
	/** For a question: whether there is a way back to before it was asked. */
	checkpoint?: { restorable: boolean; because?: string };
	/**
	 * For a question: the pictures it carried, as references.
	 *
	 * References rather than bytes, because a turn is written into `workspaceState` and read back
	 * whole on every message after it - a megabyte of base64 in here is a megabyte re-serialised
	 * thirty conversations over. The bytes live under their own hash in `imageStore.ts`.
	 */
	images?: readonly AttachedImage[];
	/**
	 * For an answer: the files it changed, so a follow-up after a reload can be told what there is
	 * to undo.
	 *
	 * The panel tells the model this in the history it keeps in memory (`Files I changed while
	 * answering: …`) and nowhere else, which is fine for a conversation that lives and dies with the
	 * window. A task in the background outlives the window, and rebuilds the history it continues
	 * from out of its turns - so what was changed has to be on the turn, or the model picks up a
	 * task not knowing it has already written to three files.
	 */
	wrote?: readonly string[];
}

/**
 * One conversation, as it is kept between sessions.
 *
 * `task` is the id of the background task this conversation belongs to, where it belongs to one.
 * It is what tells the panel that a question typed here continues a task rather than starting an
 * answer of its own, and what keeps the conversation from being dropped off the end of the list
 * while the task is still running.
 */
export type Conversation = Remembered<Turn> & { readonly task?: string };

/** Enough to tell one conversation from another within a workspace. */
export function newId(): string {
	return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
