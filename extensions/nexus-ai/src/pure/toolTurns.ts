/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The conversation the model is told about, rebuilt from the conversation the reader can see.
//
// The panel keeps turns to draw and a history to send, and they are not the same list: a turn
// holds cards, steps and decisions, while a history holds what the model needs to make sense of
// what it said last time. Tool calls are where the difference becomes load-bearing.
//
// **The orphan rule.** An assistant turn that declares a tool call must be followed by that call's
// result. Anthropic answers a dangling `tool_use` with a flat 400; the other wires accept it and
// quietly reason from a hole. So a turn whose results were lost - the panel was closed mid-call,
// the conversation was reopened from disk, the reader retried from further up - is replayed as
// *text*, with the call summarised in prose. The model then knows a tool was used and that the
// answer is gone, which is the truth, rather than being handed an incomplete exchange.

import { AttachedImage, ChatImage } from './images';
import { describeTests, TestsVerdict } from './testLoop';
import { ToolCall } from './toolWire';

/** What became of one call, as the panel drew it. */
export type ToolTurnState = 'awaiting' | 'running' | 'done' | 'failed' | 'denied' | 'cancelled' | 'stale';

export interface ToolTurn {
	readonly id: string;
	readonly server: string;
	readonly serverName: string;
	/** Qualified, as the model wrote it. */
	readonly name: string;
	/** As the server calls it, for the card. */
	readonly tool: string;
	readonly input: Record<string, unknown>;
	readonly inputText: string;
	/**
	 * Required, not optional. `workspaceState` drops `undefined` on the way out, and a card
	 * restored without a state offers to run something that already ran.
	 */
	readonly state: ToolTurnState;
	/** Everything the tool said. What the panel shows. */
	readonly output?: string;
	/** What the model was given, where that is less. */
	readonly shown?: string;
	readonly droppedChars?: number;
	readonly ms?: number;
	readonly isError?: boolean;
	/** The tool's pin at the moment it was allowed, so a later change can be noticed. */
	readonly pin?: string;
	/** Why it was refused or held, in the words the card uses. */
	readonly because?: string;
	/** Whether the call was read out of prose rather than taken off the wire. */
	readonly prompted?: boolean;
}

/** Enough of a turn for this file to work on. The panel's own `Turn` is a superset. */
export interface Turnish {
	readonly role: 'user' | 'assistant';
	readonly text: string;
	/** A question that asked for changes to a function on the Blueprint, said so in the history. */
	readonly blueprint?: { readonly name: string };
	readonly calls?: readonly ToolTurn[];
	/**
	 * What the model thought on the way to these calls, where a backend reported it apart from the
	 * answer. Replayed only with the calls, and only because it has to be: DeepSeek V3.2 rejects an
	 * assistant turn carrying tool calls whose reasoning was not replayed with them, so a
	 * conversation that used a tool could not be retried or reopened at all.
	 */
	readonly reasoning?: string;
	/** On a question: the pictures it carried, as references. The bytes live in `imageStore.ts`. */
	readonly images?: readonly AttachedImage[];
	/** On a question that ran a command: what the model was actually sent, in place of what was typed. */
	readonly said?: string;
	/**
	 * On an answer that changed something: what became of the project's tests.
	 *
	 * Carried into the rebuilt history for the reason a background task carries it: a conversation
	 * reopened after the sidebar was hidden, or replayed from a checkpoint, would otherwise hand the
	 * model an answer that said "fixed it" with nothing about the suite still being red - and the
	 * next question is then answered by a model that believes the last change worked.
	 */
	readonly tests?: TestsVerdict;
}

export interface HistoryMessage {
	readonly role: 'system' | 'user' | 'assistant' | 'tool';
	readonly content: string;
	readonly toolCalls?: readonly ToolCall[];
	readonly reasoning?: string;
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly isError?: boolean;
	/** Resolved, unlike the reference on the turn: this is what goes on the wire. */
	readonly images?: readonly ChatImage[];
}

/** A call that finished, one way or another, and so has something to say back to the model. */
function answered(call: ToolTurn): boolean {
	return call.state === 'done' || call.state === 'failed' || call.state === 'denied' || call.state === 'cancelled';
}

/** The calls on a turn that were declared but never answered. */
export function orphanedCalls(turn: Turnish): ToolTurn[] {
	return (turn.calls ?? []).filter(call => !answered(call));
}

function resultOf(call: ToolTurn): string {
	switch (call.state) {
		case 'denied':
			return 'The reader did not allow this call.';
		case 'cancelled':
			return 'The reader stopped this call.';
		default:
			return call.shown ?? call.output ?? '';
	}
}

/** How a turn whose results are gone is described instead of replayed. */
function inProse(turn: Turnish): string {
	const named = (turn.calls ?? []).map(call => call.name).join(', ');
	const said = turn.text.trim();
	const note = `[Nexus asked ${named} here, and the answer was lost when the panel was closed.]`;
	return said ? `${said}\n\n${note}` : note;
}

/**
 * What the model is told, out of what the reader can see.
 *
 * Every assistant turn either carries all of its calls with all of their results, or none of them.
 * There is no middle: a half-replayed exchange is the failure this exists to prevent.
 */
/** What a Blueprint request is in the history: the sentence, and what it was asked of. */
export function blueprintAsked(text: string, name: string): string {
	return `${text}\n\n(Asked as changes to ${name} on the Blueprint.)`;
}

export function historyFrom(turns: readonly Turnish[], pictures?: ReadonlyMap<string, ChatImage>): HistoryMessage[] {
	const history: HistoryMessage[] = [];
	for (const turn of turns) {
		if (turn.role === 'user') {
			// A picture whose bytes are gone - the copy was swept, the storage folder was cleared -
			// is *said* rather than silently left off. A model asked a follow-up about "the error in
			// the screenshot", with no screenshot and nothing telling it there was meant to be one,
			// answers about an error it has invented.
			const found = (turn.images ?? []).map(one => pictures?.get(one.id)).filter((one): one is ChatImage => !!one);
			const lost = (turn.images ?? []).length - found.length;
			// What the model was sent, not what was typed: rebuilt from `/test` alone, a follow-up
			// would be asked of a model that no longer knows what the command said.
			const asked = turn.blueprint ? blueprintAsked(turn.text, turn.blueprint.name) : turn.said ?? turn.text;
			const content = lost > 0
				? `${asked}\n\n[${lost === 1 ? 'An image' : `${lost} images`} attached to this message ${lost === 1 ? 'is' : 'are'} no longer available.]`
				: asked;
			history.push(found.length > 0 ? { role: 'user', content, images: found } : { role: 'user', content });
			continue;
		}
		// The one line the loop knows and the answer does not say: whether the change was ever checked.
		const proved = turn.tests ? `\n\n(${describeTests(turn.tests).text}.)` : '';
		const calls = turn.calls ?? [];
		if (calls.length === 0) {
			history.push({ role: 'assistant', content: `${turn.text}${proved}` });
			continue;
		}
		if (orphanedCalls(turn).length > 0) {
			history.push({ role: 'assistant', content: `${inProse(turn)}${proved}` });
			continue;
		}
		history.push({
			role: 'assistant',
			content: `${turn.text}${proved}`,
			toolCalls: calls.map(call => ({ id: call.id, name: call.name, input: call.input, rawInput: call.inputText })),
			// Only where there is any. A key present and undefined is not the same as no key, and
			// every test here compares these messages whole.
			...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
		});
		for (const call of calls) {
			history.push({
				role: 'tool',
				content: resultOf(call),
				toolCallId: call.id,
				toolName: call.name,
				isError: call.isError === true || call.state === 'failed',
			});
		}
	}
	return history;
}

/**
 * The most of one tool's output that is written down with the conversation.
 *
 * Generous enough that a card reopened tomorrow still shows what the tool said, and small enough
 * that a search tool answering with eight megabytes does not go into `workspaceState` and get
 * re-serialised on every turn after it, for thirty conversations.
 */
export const REMEMBERED_OUTPUT = 20000;

/**
 * One call as it is kept between sessions, rather than as it was while it ran.
 *
 * Two things do not survive the turn. The whole of what a tool said, which is unbounded and is the
 * one thing here that a server chooses the size of - the card is told how much was dropped, so it
 * can still say what there was. And `awaiting`, which is a promise to a resolver that dies with the
 * process: drawn again from disk it is three live buttons whose click reaches nothing, so it is
 * written down as the `stale` it has become.
 */
export function rememberable(call: ToolTurn): ToolTurn {
	const output = call.output ?? '';
	const over = output.length > REMEMBERED_OUTPUT;
	return {
		...call,
		state: call.state === 'awaiting' || call.state === 'running' ? 'stale' : call.state,
		output: over ? output.slice(0, REMEMBERED_OUTPUT) : call.output,
		droppedChars: over
			? (call.droppedChars ?? 0) + (output.length - REMEMBERED_OUTPUT)
			: call.droppedChars,
	};
}
