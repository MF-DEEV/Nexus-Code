/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What was there before, and what putting it back would mean.
//
// A card tells you what one change did to one file. It does not tell you what an answer did to the
// workspace, and it gives you nothing at all when the answer touched four files and the third one
// was the mistake. So a copy of every file is kept the moment before a turn first writes to it, and
// a turn can be put back.
//
// Two decisions are in the shape of the data rather than in any function, and both were taken
// against what other editors do here. The first: only files this extension itself writes to are
// kept. Snapshotting the whole workspace catches more - a terminal command, a hand edit - at the
// price of walking the tree on every turn and of a second repository living beside the real one,
// which is where the tools that took that route have their reliability bugs. The second: nothing is
// ever put back over work somebody else did. A file that has changed since the turn touched it is
// reported and left exactly as it is. An undo that silently eats a person's typing is worse than no
// undo at all, so the refusals here are the feature and not the edge case.
//
// Hashes are opaque strings in this file. Whoever hashes decides how; that keeps this module free
// of node and lets the tests read.

/** The on-disk format. A ledger written by any other version is not read. */
export const LEDGER_FORMAT = 1;

/** Past this, no copy is kept: a checkpoint that eats the disk is one somebody turns off. */
export const MOST_SNAPSHOT_BYTES = 1024 * 1024;

/** How far into a file to look for the byte that says it is not text. */
const SNIFF = 8192;

/** Why no copy of a file was kept. Said the way it would be said to the person whose file it is. */
export type Omission = 'tooLarge' | 'notText';

export const OMISSIONS: Readonly<Record<Omission, string>> = {
	tooLarge: 'it was too large to keep a copy of',
	notText: 'this file is not text, so no copy was kept',
};

/** What became of one file when a checkpoint was put back. */
export type RestoreState = 'restored' | 'removed' | 'held' | 'skipped' | 'failed';

export interface FileSnapshot {
	/** Workspace-relative, forward slashes. The same string an edit block names. */
	readonly path: string;
	/** The text as it was before this turn first touched the file. Absent where the turn created it. */
	readonly before?: string;
	/** The text as this turn left it, which is how "has somebody typed here since" is asked. */
	readonly after?: string;
	/** The file was not there before this turn: putting it back means removing it. */
	readonly created?: boolean;
	/**
	 * The turn left the file not there at all, which is what putting back a file the AI made looks
	 * like from the other side. Without this a restore cannot be taken back: a file we deleted is
	 * indistinguishable from one somebody else deleted, and the safe answer for the second is to
	 * leave it alone, which would make Redo do nothing and say nothing.
	 */
	readonly wiped?: boolean;
	/** No copy was kept, and this is why. Said at the time, not only when somebody tries to go back. */
	readonly omitted?: Omission;
	readonly bytes?: number;
	readonly added?: number;
	readonly removed?: number;
}

export interface Checkpoint {
	/** The question this belongs to. An index is not an identity: retries and reloads move those. */
	readonly turn: string;
	readonly conversation: string;
	/** The question, cut to a line, so the list reads as something a person recognises. */
	readonly title: string;
	readonly takenAt: number;
	/** In the order the files were first touched. */
	readonly files: readonly FileSnapshot[];
	/** Set where this checkpoint is the way back from a restore, which is what Redo is. */
	readonly undoes?: string;
}

export interface Ledger {
	readonly version: number;
	/** The folder these paths are relative to. A different one and none of this means anything. */
	readonly root: string;
	readonly checkpoints: readonly Checkpoint[];
}

/** The file as it really is right now, which is the only thing a restore may be decided against. */
export interface CurrentFile {
	readonly path: string;
	/** Absent where the file is not there now. */
	readonly hash?: string;
	/** Whether the text this file would be put back to is still on disk. */
	readonly kept: boolean;
}

export type FileVerdict =
	| { readonly kind: 'write'; readonly path: string; readonly hash: string }
	| { readonly kind: 'remove'; readonly path: string }
	| { readonly kind: 'leave'; readonly path: string; readonly state: RestoreState; readonly because: string };

/** One file across a run of checkpoints: the oldest before, the newest after. */
export interface Collapsed {
	readonly path: string;
	readonly before?: string;
	readonly after?: string;
	readonly created?: boolean;
	readonly wiped?: boolean;
	readonly omitted?: Omission;
	readonly added: number;
	readonly removed: number;
}

export interface FileChange {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly created?: boolean;
	readonly omitted?: Omission;
}

export interface TurnSummary {
	readonly files: readonly FileChange[];
	readonly added: number;
	readonly removed: number;
}

export interface PruneRules {
	readonly conversations: number;
	readonly perConversation: number;
	readonly bytes: number;
}

export const PRUNE: PruneRules = { conversations: 30, perConversation: 40, bytes: 64 * 1024 * 1024 };

/** The path as the ledger names it: forward slashes, no leading `./`, no leading slash. */
export function keyOf(path: string): string {
	return path
		.replace(/\\/g, '/')
		.split('/')
		.filter(part => part.length > 0 && part !== '.')
		.join('/');
}

/** Whether a copy of this text is worth keeping, and why not. */
export function omissionFor(text: string, bytes: number, most: number = MOST_SNAPSHOT_BYTES): Omission | undefined {
	if (bytes > most) {
		return 'tooLarge';
	}
	// A NUL is what every tool in this family uses to tell a file it can diff from one it cannot.
	// Reading the whole of a large file to answer that proves nothing the first page has not.
	return text.slice(0, SNIFF).includes('\u0000') ? 'notText' : undefined;
}

/**
 * What one change did to a file, near enough for a count on a card.
 *
 * The matching lines at each end are taken off and what is left is called changed. For a change
 * shaped like the ones this extension makes - one run of lines swapped for another - that is the
 * exact answer, and there is no arrangement of lines it can overstate.
 */
export function countChange(before: string | undefined, after: string | undefined): { readonly added: number; readonly removed: number } {
	if (before === undefined) {
		return { added: after === undefined || after.length === 0 ? 0 : after.split('\n').length, removed: 0 };
	}
	if (after === undefined) {
		return { added: 0, removed: before.length === 0 ? 0 : before.split('\n').length };
	}
	const was = before.split('\n');
	const now = after.split('\n');
	let head = 0;
	while (head < was.length && head < now.length && was[head] === now[head]) {
		head++;
	}
	let tail = 0;
	while (tail < was.length - head && tail < now.length - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) {
		tail++;
	}
	return { removed: was.length - head - tail, added: now.length - head - tail };
}

export function newCheckpoint(conversation: string, turn: string, title: string, takenAt: number, undoes?: string): Checkpoint {
	return undoes === undefined
		? { turn, conversation, title, takenAt, files: [] }
		: { turn, conversation, title, takenAt, files: [], undoes };
}

/**
 * Kept on the first touch only. What gets put back is what was there when the turn started, not
 * what the turn's own second edit to the same file left behind.
 */
export function withFirstTouch(checkpoint: Checkpoint, snapshot: FileSnapshot): Checkpoint {
	const path = keyOf(snapshot.path);
	if (checkpoint.files.some(file => file.path === path)) {
		return checkpoint;
	}
	return { ...checkpoint, files: [...checkpoint.files, { ...snapshot, path }] };
}

/** What the turn left there, recorded once the change has landed. */
export function withAfter(checkpoint: Checkpoint, path: string, after: string | undefined, counts?: { readonly added: number; readonly removed: number }): Checkpoint {
	const wanted = keyOf(path);
	return {
		...checkpoint,
		files: checkpoint.files.map(file => file.path === wanted
			? { ...file, after, added: counts?.added ?? file.added, removed: counts?.removed ?? file.removed }
			: file),
	};
}

/**
 * A change the turn took back itself. There is nothing left to put back, so the file leaves the
 * checkpoint rather than sitting in it claiming a change that is not there.
 */
export function withUndone(checkpoint: Checkpoint, path: string): Checkpoint {
	const wanted = keyOf(path);
	return { ...checkpoint, files: checkpoint.files.filter(file => file.path !== wanted) };
}

/** Whether this checkpoint is worth writing down at all. */
export function isEmpty(checkpoint: Checkpoint): boolean {
	return checkpoint.files.length === 0;
}

/**
 * Every path rewritten, for a file that has been moved since.
 *
 * Without this a rename is indistinguishable from a delete, and every restore after one holds the
 * file back for a reason that is not true - which is the commonest way this feature would look
 * broken while working exactly as written.
 */
export function withRenamed(ledger: Ledger, from: string, to: string): Ledger {
	const was = keyOf(from);
	const now = keyOf(to);
	if (was === now) {
		return ledger;
	}
	return {
		...ledger,
		checkpoints: ledger.checkpoints.map(checkpoint => ({
			...checkpoint,
			files: checkpoint.files.map(file => file.path === was ? { ...file, path: now } : file),
		})),
	};
}

/** Every checkpoint of a conversation, oldest first, ways back included. */
export function inConversation(ledger: Ledger, conversation: string): readonly Checkpoint[] {
	return ledger.checkpoints.filter(checkpoint => checkpoint.conversation === conversation);
}

/**
 * The questions, and only the questions.
 *
 * A way back from a restore is a checkpoint like any other - that is what makes Redo the same code
 * as Undo - but it is not a thing anybody asked, and counting it as one is how "one file, +1 -1"
 * becomes "+4 -4" after two undos of the same single change.
 */
export function turnsIn(ledger: Ledger, conversation: string): readonly Checkpoint[] {
	return inConversation(ledger, conversation).filter(checkpoint => checkpoint.undoes === undefined);
}

/**
 * This checkpoint and everything taken after it, oldest first, or nothing where the turn is not
 * known. Nothing matters: a restore that cannot find its turn must refuse, and an empty list is
 * the only answer that cannot be mistaken for "the whole conversation".
 */
export function fromCheckpoint(ledger: Ledger, conversation: string, turn: string): readonly Checkpoint[] {
	const mine = inConversation(ledger, conversation);
	const at = mine.findIndex(checkpoint => checkpoint.turn === turn);
	// The one named, whatever it is - a way back is named on purpose, and that is Redo - and after
	// it only the questions. A way back taken later is a decision already carried out; replaying it
	// as part of going back would undo the undo.
	return at < 0 ? [] : mine.slice(at).filter((one, index) => index === 0 || one.undoes === undefined);
}

/**
 * A run of checkpoints as one file list: the earliest copy of each file, and the latest thing known
 * about what was left there.
 *
 * The latest *known* after, not the latest entry's: a turn that touched a file and then failed to
 * change it records no after, and taking that as the answer would hold back a file nothing has
 * happened to.
 */
export function collapse(checkpoints: readonly Checkpoint[]): readonly Collapsed[] {
	const order: string[] = [];
	const found = new Map<string, { first: FileSnapshot; after?: string; wiped?: boolean; added: number; removed: number }>();
	for (const checkpoint of checkpoints) {
		for (const file of checkpoint.files) {
			const already = found.get(file.path);
			if (!already) {
				order.push(file.path);
				found.set(file.path, { first: file, after: file.after, wiped: file.wiped, added: file.added ?? 0, removed: file.removed ?? 0 });
				continue;
			}
			found.set(file.path, {
				first: already.first,
				after: file.after ?? already.after,
				wiped: file.wiped ?? (file.after === undefined ? already.wiped : undefined),
				added: already.added + (file.added ?? 0),
				removed: already.removed + (file.removed ?? 0),
			});
		}
	}
	return order.map(path => {
		const one = found.get(path)!;
		return {
			path,
			before: one.first.before,
			after: one.after,
			created: one.first.created,
			wiped: one.wiped,
			omitted: one.first.omitted,
			added: one.added,
			removed: one.removed,
		};
	});
}

/** What a run of checkpoints amounts to, for the row that says "3 files, +42 -7". */
export function summarise(collapsed: readonly Collapsed[]): TurnSummary {
	const files = collapsed.map(one => ({
		path: one.path,
		added: one.added,
		removed: one.removed,
		...(one.created ? { created: true } : {}),
		...(one.omitted ? { omitted: one.omitted } : {}),
	}));
	return {
		files,
		added: files.reduce((sum, file) => sum + file.added, 0),
		removed: files.reduce((sum, file) => sum + file.removed, 0),
	};
}

const HELD_CHANGED = 'you edited this file after the change, so it was left alone';
const HELD_UNKNOWN = 'nothing is known about what this turn left here, so it was left alone';
const HELD_GONE = 'that file is not there any more, so it was left alone';
const SAME_ALREADY = 'it is already as it was';
const GONE_ALREADY = 'that file is already gone';
const LOST_COPY = 'the copy kept of this file is gone';
const UNSEEN = 'that file could not be looked at';

/**
 * What a restore would do to each file, given what is really there now.
 *
 * Every branch that is not certain lands on `leave`. The rule the whole feature rests on is that a
 * file only goes back where what is in it is exactly what this turn left there.
 */
export function planRestore(wanted: readonly Collapsed[], now: readonly CurrentFile[]): readonly FileVerdict[] {
	const here = new Map(now.map(file => [file.path, file]));
	return wanted.map((file): FileVerdict => {
		const current = here.get(file.path);
		if (!current) {
			return { kind: 'leave', path: file.path, state: 'failed', because: UNSEEN };
		}
		if (file.omitted) {
			return { kind: 'leave', path: file.path, state: 'skipped', because: OMISSIONS[file.omitted] };
		}
		if (!current.kept) {
			return { kind: 'leave', path: file.path, state: 'failed', because: LOST_COPY };
		}

		if (file.created) {
			if (current.hash === undefined) {
				return { kind: 'leave', path: file.path, state: 'skipped', because: GONE_ALREADY };
			}
			if (file.after === undefined) {
				return { kind: 'leave', path: file.path, state: 'held', because: HELD_UNKNOWN };
			}
			return file.after === current.hash
				? { kind: 'remove', path: file.path }
				: { kind: 'leave', path: file.path, state: 'held', because: HELD_CHANGED };
		}

		if (file.before === undefined) {
			return { kind: 'leave', path: file.path, state: 'failed', because: LOST_COPY };
		}
		// A file this turn took away. Putting the turn back means writing it again - and only where
		// it is still gone, because a file somebody has since made again is theirs, not ours.
		if (file.wiped) {
			return current.hash === undefined
				? { kind: 'write', path: file.path, hash: file.before }
				: { kind: 'leave', path: file.path, state: 'held', because: HELD_CHANGED };
		}
		if (current.hash === undefined) {
			return { kind: 'leave', path: file.path, state: 'held', because: HELD_GONE };
		}
		if (current.hash === file.before) {
			return { kind: 'leave', path: file.path, state: 'skipped', because: SAME_ALREADY };
		}
		if (file.after === undefined || file.after !== current.hash) {
			return { kind: 'leave', path: file.path, state: 'held', because: file.after === undefined ? HELD_UNKNOWN : HELD_CHANGED };
		}
		return { kind: 'write', path: file.path, hash: file.before };
	});
}

/**
 * The files of a run that are still not what they were.
 *
 * The difference between "what this conversation touched" and "what this conversation has left
 * changed", and the strip above the composer means the second: put everything back and there is
 * nothing to review and nothing to undo, so the strip has to go rather than sit there offering
 * both. A file with no copy kept is left in the list - something was changed there and there is no
 * way back, which is worth saying, not hiding.
 */
export function stillChanged(wanted: readonly Collapsed[], now: readonly CurrentFile[]): readonly Collapsed[] {
	const here = new Map(now.map(file => [file.path, file]));
	return wanted.filter(file => {
		const current = here.get(file.path);
		if (!current || file.omitted) {
			return true;
		}
		// One this run made: it counts while it is still there.
		if (file.created && file.before === undefined) {
			return current.hash !== undefined;
		}
		return current.hash !== file.before;
	});
}

/** Every copy the ledger still refers to. Anything else in the store is nobody's. */
export function reachable(ledger: Ledger): ReadonlySet<string> {
	const held = new Set<string>();
	for (const checkpoint of ledger.checkpoints) {
		for (const file of checkpoint.files) {
			if (file.before !== undefined) {
				held.add(file.before);
			}
			if (file.after !== undefined) {
				held.add(file.after);
			}
		}
	}
	return held;
}

/**
 * The ledger trimmed to what may be kept, and the copies that are now nobody's.
 *
 * Checkpoints are only ever dropped from the front of a conversation. A gap in the middle is worse
 * than a shorter history: the run from a checkpoint to the end is what a restore walks, and one
 * missing link makes the answer wrong rather than unavailable.
 */
export function prune(ledger: Ledger, rules: PruneRules = PRUNE): { readonly ledger: Ledger; readonly drop: readonly string[] } {
	const byConversation = new Map<string, Checkpoint[]>();
	for (const checkpoint of ledger.checkpoints) {
		const held = byConversation.get(checkpoint.conversation) ?? [];
		held.push(checkpoint);
		byConversation.set(checkpoint.conversation, held);
	}

	const lastTouched = (held: readonly Checkpoint[]) => held.reduce((most, one) => Math.max(most, one.takenAt), 0);
	const conversations = [...byConversation.entries()]
		.sort((left, right) => lastTouched(right[1]) - lastTouched(left[1]))
		.slice(0, rules.conversations);

	const kept = new Set<Checkpoint>();
	for (const [, all] of conversations) {
		for (const one of all.slice(-rules.perConversation)) {
			kept.add(one);
		}
	}

	let flat = ledger.checkpoints.filter(checkpoint => kept.has(checkpoint));
	while (flat.length > 0 && weigh(flat) > rules.bytes) {
		const oldest = flat.reduce((first, one) => one.takenAt < first.takenAt ? one : first, flat[0]);
		flat = flat.filter(one => one !== oldest);
	}

	const after: Ledger = { ...ledger, checkpoints: flat };
	const held = reachable(after);
	const drop = [...reachable(ledger)].filter(hash => !held.has(hash));
	return { ledger: after, drop };
}

/** What the copies behind these checkpoints weigh, counting each copy once. */
function weigh(checkpoints: readonly Checkpoint[]): number {
	const seen = new Map<string, number>();
	for (const checkpoint of checkpoints) {
		for (const file of checkpoint.files) {
			if (file.before !== undefined && !seen.has(file.before)) {
				seen.set(file.before, file.bytes ?? 0);
			}
			if (file.after !== undefined && !seen.has(file.after)) {
				seen.set(file.after, file.bytes ?? 0);
			}
		}
	}
	let total = 0;
	for (const bytes of seen.values()) {
		total += bytes;
	}
	return total;
}

/**
 * A ledger read off disk, or an empty one where it is from a format or a folder this is not.
 *
 * A ledger from another folder is not merely useless: its paths are relative to somewhere else, so
 * reading it would mean offering to put back files nobody here has ever touched.
 */
export function ledgerFrom(raw: unknown, root: string): Ledger {
	const empty: Ledger = { version: LEDGER_FORMAT, root, checkpoints: [] };
	if (typeof raw !== 'object' || raw === null) {
		return empty;
	}
	const held = raw as Partial<Ledger>;
	if (held.version !== LEDGER_FORMAT || held.root !== root || !Array.isArray(held.checkpoints)) {
		return empty;
	}
	const checkpoints: Checkpoint[] = [];
	for (const one of held.checkpoints) {
		if (!one || typeof one.turn !== 'string' || typeof one.conversation !== 'string' || !Array.isArray(one.files)) {
			continue;
		}
		checkpoints.push({
			turn: one.turn,
			conversation: one.conversation,
			title: typeof one.title === 'string' ? one.title : '',
			takenAt: typeof one.takenAt === 'number' ? one.takenAt : 0,
			files: one.files.filter((file: FileSnapshot) => file && typeof file.path === 'string'),
			...(typeof one.undoes === 'string' ? { undoes: one.undoes } : {}),
		});
	}
	return { version: LEDGER_FORMAT, root, checkpoints };
}
