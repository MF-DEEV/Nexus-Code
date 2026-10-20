/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The contract nexus-blueprint exposes to other built-in extensions through its activate() return
// value. Both extensions declare extensionKind "ui", so they share one extension host and this
// hands over real object references rather than a JSON round trip.
//
// This file is duplicated in extensions/nexus-ai/src/api; build/nexus/check-api-copies.ts fails
// the build if the two drift apart.

/** A value a node reads, and where the caller may put a different expression. */
export interface BlueprintValueDto {
	readonly pin: string;
	readonly name: string;
	/** The expression exactly as it stands in the file. */
	readonly text: string;
}

export interface BlueprintNodeDto {
	readonly id: string;
	readonly kind: string;
	readonly title: string;
	readonly startLine: number;
	readonly endLine: number;
	/**
	 * The node works a value out inside a statement rather than being one. It can have its pins
	 * retyped, and it is not a line anything can comment on, remove or move after.
	 */
	readonly value: boolean;
	/** The comment written against this statement, if there is one. */
	readonly note?: string;
	/**
	 * For a branch, whether the file already writes an else for it. Absent on everything else. A
	 * caller cannot see this from the drawing - the node always draws both execution pins - so
	 * without it every proposal to add an else would be a guess at whether there is room for one.
	 */
	readonly hasElse?: boolean;
	readonly values: readonly BlueprintValueDto[];
	/** The names this node hands out, which anything below it may be wired to read. */
	readonly produces: readonly string[];
}

export interface BlueprintDto {
	readonly name: string;
	/**
	 * Names this function among the ones the file holds, so a caller can say which it means. The
	 * name alone cannot: a file with five classes holds five functions called `constructor`, and
	 * changes meant for one of them would be planned against another.
	 */
	readonly key: string;
	readonly startLine: number;
	readonly endLine: number;
	/** How much of the function has a pin-and-wire form, 0..1. */
	readonly coverage: number;
	readonly nodes: readonly BlueprintNodeDto[];
}

/**
 * A change asked for in terms of the drawing. Nodes are named by the id from the same reading of
 * the file that produced them; anything holding a change across an edit should re-read first.
 */
export type BlueprintChangeDto =
	| { readonly op: 'setValue'; readonly node: string; readonly pin: string; readonly text: string }
	| { readonly op: 'insertAfter'; readonly node: string; readonly text: string }
	| { readonly op: 'remove'; readonly node: string }
	/** Write the whole statement again: the one change a single value or a comment cannot say. */
	| { readonly op: 'replace'; readonly node: string; readonly text: string }
	| { readonly op: 'move'; readonly node: string; readonly after: string }
	| { readonly op: 'setNote'; readonly node: string; readonly text: string }
	/** Give a branch that has none an empty else. Refused where the file already writes one. */
	| { readonly op: 'addElse'; readonly node: string }
	/**
	 * Put a run of statements inside a new block. They have to be consecutive siblings: anything
	 * between them would be wrapped too, and statements from different blocks have no one place
	 * to go. Named in any order; what matters is which statements, not which was given first.
	 */
	| { readonly op: 'wrap'; readonly nodes: readonly string[]; readonly kind: 'if' | 'try' | 'forEach' | 'while' };

/** What one change would do, worked out without doing it. */
export interface ChangeVerdictDto {
	readonly change: BlueprintChangeDto;
	readonly accepted: boolean;
	/** Why not, in words meant for a person, when it was refused. */
	readonly reason?: string;
	/** One line of what stands there now, and what would stand there instead. */
	readonly before?: string;
	readonly after?: string;
}

export interface NexusBlueprintApi {
	readonly apiVersion: 1;
	/** The functions in a file as they are right now. */
	read(uri: string): Promise<readonly BlueprintDto[]>;
	/** What each change would do to the file, without touching it. */
	plan(uri: string, fn: string, changes: readonly BlueprintChangeDto[]): Promise<readonly ChangeVerdictDto[]>;
	/**
	 * Applies changes one at a time, re-reading between them so each is planned against the file
	 * as it actually is. Returns a verdict per change, in the order they were given.
	 */
	apply(uri: string, fn: string, changes: readonly BlueprintChangeDto[]): Promise<readonly ChangeVerdictDto[]>;
	/** Puts them on the canvas for a person to look at, opening it beside the code if needed. */
	review(uri: string, fn: string, changes: readonly BlueprintChangeDto[], label: string): Promise<void>;
	/**
	 * Draws a change to one function as a difference between two drawings of it, and says whether it
	 * could be drawn at all. Nothing is written anywhere by this: the caller keeps the change and
	 * keeps the deciding, and hears through `settled` what the reader said about it.
	 */
	diff(request: BlueprintDiffRequest): Promise<BlueprintDiffOutcome>;
	/**
	 * Takes a difference down without an answer, because the change it was showing has been settled
	 * somewhere else. Doing nothing for an id this never drew, which is how a caller that did not
	 * open this one is safe to call it.
	 */
	closeDiff(id: string): Promise<void>;
}

export interface BlueprintDiffRequest {
	readonly uri: string;
	/**
	 * The two readings to compare: the file as it stands and the file as it would read once the
	 * change had been carried out.
	 *
	 * Both are handed over rather than one being read from the document, and that is not
	 * belt-and-braces. A proposal can already be *in* the buffer - that is what the change drawn in
	 * the file is - and then the document holds the after and reading it for the before shows the
	 * difference backwards, or finds nothing to place and refuses. Only the caller knows which
	 * reading is which, so only the caller can say.
	 *
	 * Which function to draw is worked out from the pair: it is the innermost one holding everything
	 * they disagree about. A caller has no offset to get wrong, and cannot name a function the
	 * change is not in.
	 */
	readonly before: string;
	readonly after: string;
	/** What was asked for, in the words it was asked in, shown above the drawing. */
	readonly label: string;
	/** Names this proposal, so it can be taken down again and nothing else with it. */
	readonly id: string;
	/**
	 * How it ended, called exactly once. `accepted` is the reader saying yes to the whole change -
	 * and it is the caller, not this, that then carries it out: there is one place to answer for a
	 * change and this is a way of looking at one, not a second place to decide about it.
	 */
	readonly settled: (accepted: boolean) => void;
}

/**
 * Drawn, or the reason it could not be. Every refusal is a case where a drawing would be a worse
 * answer than none: a change spread over several functions has no one drawing, and a file that does
 * not parse has no drawing at all.
 */
export type BlueprintDiffOutcome =
	| 'shown'
	/** What the two readings disagree about is not inside any function this can draw. */
	| 'noFunction'
	/** The change reaches into more than one function, and a difference here is of one function. */
	| 'severalFunctions'
	/**
	 * There is nothing honest to compare: the function cannot be found on both sides, or the second
	 * reading does not parse where the first one did - which the caller cannot always know, since a
	 * change proposed as text may not leave the file readable.
	 */
	| 'notDrawable'
	/** Nothing changed inside that function, so there would be nothing to show. */
	| 'noChange';

export interface NexusBlueprintExports {
	/** Throws for an unknown version rather than handing back a shape the caller cannot read. */
	getAPI(version: 1): NexusBlueprintApi;
}
