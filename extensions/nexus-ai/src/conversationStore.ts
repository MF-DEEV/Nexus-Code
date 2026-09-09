/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The one owner of the list of past conversations.
//
// The list is a single key in workspace state, read whole and written whole, and until now the
// panel was the only thing that touched it. A task running in the background writes a conversation
// of its own into the same list, and two writers each holding their own idea of the cap and the
// trimming is how the list ends up with forty-one turns in one entry and none of the pinning in
// the other. So what is kept, how much of it, and which entries may not be dropped are decided
// here and nowhere else; the panel and the task manager hand over a conversation and ask for one.
//
// Nothing in here reads the editor: the store is handed the memento it writes to, so it can be
// driven from a test with a map.

import { forget, remember } from './pure/history';
import { rememberable } from './pure/toolTurns';
import { Conversation, Turn } from './turn';

/**
 * Past conversations, in the workspace they were about. A question about this code belongs to this
 * project, and following someone into a different one would be the wrong kind of memory.
 */
const CONVERSATIONS = 'nexusAi.conversations';

/** How many are kept. Beyond this the oldest goes, which is what nobody was going back to. */
const REMEMBERED = 30;

/**
 * How many turns of one conversation are kept. Enough to reopen a long session where it left
 * off; short enough that the list, which is re-serialised whole on every write, stays small.
 */
const MOST_TURNS = 40;

/** What the store needs from workspace state. `vscode.Memento` is one; a test's map is another. */
export interface ConversationMemory {
	get<T>(key: string, fallback: T): T;
	update(key: string, value: unknown): Thenable<void>;
}

/**
 * What is written down of a conversation's turns.
 *
 * Two things must not survive the turn they belong to. A tool that answered with eight megabytes
 * of text put all eight in `output` - `shown` is the budgeted half - and `workspaceState` then
 * carried it, re-serialised on every turn after it, for thirty conversations. What is kept is
 * what the card needs to be drawn again, and the card says how much there was.
 *
 * And a call still waiting on the reader is waiting on a resolver that dies with the process:
 * restored, it draws three live buttons whose click reaches nothing. `stale` is a state this
 * already has, and it is what that is. Both are `rememberable`'s doing; this only applies it.
 */
function kept(turns: readonly Turn[]): Turn[] {
	return turns.slice(-MOST_TURNS).map(turn => turn.calls?.length ? { ...turn, calls: turn.calls.map(rememberable) } : turn);
}

/** The list of past conversations in this workspace, and the only thing that writes it. */
export class ConversationStore {

	constructor(private readonly memory: ConversationMemory) { }

	/** Every conversation kept, most recently touched first. */
	list(): Conversation[] {
		return this.memory.get<Conversation[]>(CONVERSATIONS, []);
	}

	find(id: string): Conversation | undefined {
		return this.list().find(one => one.id === id);
	}

	/**
	 * Writes a conversation into the list, at the front, replacing any earlier copy of it.
	 *
	 * `pinned` names conversations that may not be dropped to make room - a task still running
	 * in the background is one, since a task that outlived its own transcript would have nothing
	 * to continue from. The cap still holds for everything else.
	 */
	put(conversation: Conversation, pinned?: ReadonlySet<string>): Thenable<void> {
		const list = remember(this.list(), { ...conversation, turns: kept(conversation.turns) }, REMEMBERED, pinned);
		return this.memory.update(CONVERSATIONS, list);
	}

	/** The list without that conversation. Forgetting one that is not there changes nothing. */
	forget(id: string): Thenable<void> {
		return this.memory.update(CONVERSATIONS, forget(this.list(), id));
	}
}
