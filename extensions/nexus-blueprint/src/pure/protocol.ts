/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the canvas and the extension say to each other.
//
// The file is the only thing that is true. The canvas holds no state that the file does not already
// contain: it is sent a drawing, it sends back an intent, and the answer comes as a fresh drawing.
// That is what keeps the two views from disagreeing about what the code is.

import { ArrangeMode } from './arrange';
import { DiffChange, DiffCounts, DiffNode, DiffSide, DiffWire } from './diffModel';
import { Hit } from './find';
import { BlueprintEdit } from './toEdits';
import { Layout } from './layout';
import { pointsFrom } from './reroutes';
import { Variable } from './variables';
import { Blueprint } from './model';
import { AvailableName } from './scope';
import { Template, WRAP_TEMPLATES, WrapKind, WrapTemplate } from './templates';

/** One entry in the function picker. */
export interface FunctionEntry {
	readonly name: string;
	readonly startLine: number;
	readonly coverage: number;
	/**
	 * Written where it is passed rather than named. Kept out of the picker - one file of real code
	 * holds hundreds of them - and reached by opening the node that stands for it instead.
	 */
	readonly anonymous: boolean;
}

/** Everything the canvas needs to draw that is not in the blueprint itself. */
export interface DrawingContext {
	/** Node kind to the colour family it wears. The colours themselves are in the stylesheet. */
	readonly families: Record<string, string>;
	readonly metrics: { readonly headerHeight: number; readonly pinRowHeight: number; readonly pinPadding: number };
	/** `nodeId:pinId` to the colour family its value belongs to. */
	readonly types: Record<string, string>;
	/** `nodeId:pinId` for every pin a wire actually reaches, which is drawn filled. */
	readonly connected: Record<string, true>;
	/**
	 * What each node is, by id for this reading: the key its position is remembered under. What lets
	 * the canvas keep a selection across a redraw that renumbered every node.
	 */
	readonly keys: Record<string, string>;
	/**
	 * What the editor knows about a statement that the drawing cannot: the first error reported in
	 * it, and whether a breakpoint stops on its line. Unreal shows both on the node, and without them
	 * a graph that compiles nothing looks exactly like one that compiles.
	 */
	readonly marks: Record<string, { readonly problem?: string; readonly breakpoint?: boolean }>;
	/** The names this function works with, as Unreal's My Blueprint panel lists its variables. */
	readonly variables: readonly Variable[];
	/** The points each wire is pulled through, by its index in this reading: Unreal's reroute nodes. */
	readonly reroutes: Record<string, readonly { readonly x: number; readonly y: number }[]>;
	/** Where the reader last put each node, for the nodes they have moved. */
	readonly places: Record<string, { readonly x: number; readonly y: number }>;
	/**
	 * The rings drawn round groups of nodes, by node id for this reading. Not in the file and never
	 * will be - a note about the shape of a function rather than about any line of it.
	 */
	readonly groups: readonly { readonly title: string; readonly members: readonly string[] }[];
	/** True the first time anyone opens a canvas, when the walkthrough should introduce itself. */
	readonly showTour: boolean;
	/**
	 * What the palette can put on the canvas. Sent from here rather than written into the webview,
	 * so the code a template produces is decided in one place and the list the reader picks from
	 * cannot describe something other than what they get.
	 */
	readonly templates: {
		readonly statements: readonly Template[];
		readonly expressions: readonly Template[];
		/** The blocks a run of statements can be put inside. Sent for the same reason as the rest. */
		readonly wraps: readonly WrapTemplate[];
		/** What can be done with a name, offered when a wire off the pin handing it out is let go. */
		readonly readings: readonly Template[];
	};
}

export type ToCanvas =
	/** Draw this function. Sent on open, on every text change, and after any accepted edit. */
	| ({
		readonly type: 'render'; readonly blueprint: Blueprint; readonly layout: Layout;
		readonly functions: readonly FunctionEntry[]; readonly active: number;
		/**
		 * The functions this one is written inside, outermost first, ending with the one drawn.
		 * A callback has no place in the picker, so this is the only thing on screen saying where
		 * the reader is and the only way back out.
		 */
		readonly trail: readonly number[];
	} & DrawingContext)
	/** The file holds nothing this canvas can draw. */
	| { readonly type: 'empty'; readonly reason: string }
	/** Mark the node the text cursor is inside, so the two views point at the same statement. */
	| { readonly type: 'highlight'; readonly node: string | undefined }
	/** An edit was refused; say so where the user asked for it rather than in a corner. */
	| { readonly type: 'refused'; readonly reason: string }
	/** Something worth saying about an edit that did happen, which is not a refusal. */
	| { readonly type: 'notice'; readonly text: string }
	/**
	 * Open the editor on this pin, or on the node's title when no pin is named. Sent after the
	 * palette writes a template that left a placeholder: a word nobody declared, sitting in the
	 * file, is only acceptable if whoever put it there is asked about it immediately.
	 */
	| { readonly type: 'focus'; readonly node: string; readonly pin?: string }
	/** So many statements are now on the clipboard, which is the only sign a copy happened. */
	| { readonly type: 'copied'; readonly count: number }
	/** Run the walkthrough, because someone asked for it. */
	| { readonly type: 'tour' }
	/** Somebody is proposing changes to this function. Nothing has been done to the file yet. */
	| { readonly type: 'review'; readonly label: string; readonly items: readonly ReviewItem[] }
	/** How the proposals turned out once they were applied. */
	| { readonly type: 'reviewed'; readonly items: readonly ReviewItem[] }
	/**
	 * What each expression template would put on this pin, worked out here. The canvas asked for
	 * these rather than building them, because building them needs the rule about when an
	 * expression has to be bracketed to keep its meaning - and a palette that shows
	 * `a + b * value` while writing `(a + b) * value` is showing a different sum.
	 */
	| {
		readonly type: 'previews'; readonly node: string; readonly pin: string;
		readonly entries: readonly TemplatePreview[];
		/**
		 * The names this pin could read instead, worked out from the drawing itself. Offered above
		 * the templates because reading something that is already there is the commoner answer, and
		 * the only one that leaves no word behind for the reader to replace.
		 */
		readonly names: readonly AvailableName[];
	}
	/** What could be done with the name this pin hands out, each with the line it would write. */
	| { readonly type: 'readings'; readonly node: string; readonly pin: string; readonly entries: readonly TemplatePreview[] }
	/** The statements that mention what was typed in the search box. */
	| { readonly type: 'found'; readonly query: string; readonly hits: readonly Hit[] }
	/** Where these nodes now sit, after a tidying gesture. Moves nothing in the file. */
	| { readonly type: 'placed'; readonly places: Record<string, { readonly x: number; readonly y: number }> }
	/**
	 * Draw a change to this function as a difference between two drawings of it. Nothing has been
	 * done to the file, and the canvas is read-only for as long as this is up: every state of it is
	 * laid out from spans that were made up, so an edit planned against one would land anywhere.
	 */
	| { readonly type: 'diff'; readonly diff: DiffDrawing }
	/** Take the difference down. Said out loud, because a drawing vanishing needs a reason. */
	| { readonly type: 'diffEnded'; readonly reason: string };

/** One of the three drawings a difference is shown as. */
export interface DiffStateDrawing {
	readonly blueprint: Blueprint;
	readonly layout: Layout;
	/** `nodeId:pinId` for every pin a wire actually reaches in this state, which is drawn filled. */
	readonly connected: Record<string, true>;
}

export interface DiffDrawing {
	/** What was asked for, in the words it was asked in. */
	readonly label: string;
	/** Which function, so an answer can be reported against the same one it was drawn for. */
	readonly fn: string;
	/**
	 * All three, in one id space. A node keeps the same name in every one of them, which is what
	 * lets the canvas carry a box from where it was to where it will be rather than destroying it
	 * and building another that happens to look the same.
	 */
	readonly states: Readonly<Record<DiffSide, DiffStateDrawing>>;
	readonly nodes: readonly DiffNode[];
	readonly wires: readonly DiffWire[];
	readonly counts: DiffCounts;
	/** Only what changed, in the order the drawing reads. Also the list a screen reader is given. */
	readonly changes: readonly DiffChange[];
	/** Node kind to the colour family it wears, and `nodeId:pinId` to the family its value is. */
	readonly families: Record<string, string>;
	readonly types: Record<string, string>;
	readonly metrics: { readonly headerHeight: number; readonly pinRowHeight: number; readonly pinPadding: number };
	/**
	 * How long the boxes should take to travel out of the middle state, in milliseconds. Worked out
	 * from how many of them actually travel: measured over this repository's own history the median
	 * is two boxes and the 99th centile is 167, so one fixed duration either loses the movement in
	 * the ordinary case or turns the worst case into a flash. Numbers in docs/MEASUREMENTS.md.
	 */
	readonly slideMs: number;
	/** Said in the corner where the drawing cannot show it: how much of this function has pins. */
	readonly coverage: number;
}

/** One row of the expression palette, with the code it would actually write. */
export interface TemplatePreview {
	readonly id: string;
	readonly label: string;
	readonly kind: string;
	readonly preview: string;
}

/** One proposed change, as the canvas needs to show it. */
export interface ReviewItem {
	/** Its place in the set, which is how the canvas asks for it to be applied. */
	readonly index: number;
	/** The node it touches, so the canvas can point at it. */
	readonly node?: string;
	readonly summary: string;
	readonly accepted: boolean;
	readonly reason?: string;
	readonly before?: string;
	readonly after?: string;
	/** Set once it has actually been applied, or refused at the moment of applying. */
	readonly done?: 'applied' | 'refused';
}

export type FromCanvas =
	/** The canvas is ready to be drawn into. */
	| { readonly type: 'ready' }
	/** Show a different function. */
	| { readonly type: 'pick'; readonly index: number }
	/** Put the text cursor on this node's statement. */
	| { readonly type: 'reveal'; readonly node: string }
	/** Remember where a node was dragged to. This moves nothing in the file. */
	| { readonly type: 'place'; readonly node: string; readonly x: number; readonly y: number }
	/** Draw this wire through these points, or straight again when there are none. Moves nothing in the file. */
	| { readonly type: 'reroute'; readonly wire: number; readonly points: readonly { readonly x: number; readonly y: number }[] }
	/** Forget every remembered position and lay the function out again. */
	| { readonly type: 'rearrange' }
	/** The walkthrough was finished or skipped, so it should not open itself again. */
	| { readonly type: 'tourDone' }
	/** Apply these proposals, named by their place in the set the canvas was shown. */
	| { readonly type: 'applyChanges'; readonly indexes: readonly number[] }
	/** Draw what these proposals together would do, as a difference between two drawings. */
	| { readonly type: 'reviewAsGraph'; readonly indexes: readonly number[] }
	/** Ask the model for changes to the function currently drawn. */
	| { readonly type: 'ask' }
	/** Look for these words among the statements of the function on screen. */
	| { readonly type: 'find'; readonly query: string }
	/** Tidy these nodes up against each other. This moves nothing in the file. */
	| { readonly type: 'arrange'; readonly mode: ArrangeMode; readonly nodes: readonly string[] }
	/**
	 * Put a statement from the palette after this node. The entry node means "first in the body",
	 * and `pin` - an execution output - means wherever that output leads, as a wire from it would.
	 */
	| { readonly type: 'insertTemplate'; readonly template: string; readonly after: string; readonly pin?: string; readonly before?: boolean }
	/** Write something that reads the name this output pin hands out, where the name can first be read. */
	| { readonly type: 'insertReading'; readonly template: string; readonly node: string; readonly pin: string }
	/** What could be done with the name this output hands out? Answered with `readings`. */
	| { readonly type: 'askReadings'; readonly node: string; readonly pin: string }
	/** What would each expression template write on this pin? Answered with `previews`. */
	| { readonly type: 'askPreviews'; readonly node: string; readonly pin: string }
	/** Build a template around what this pin already reads. */
	| { readonly type: 'wrapPin'; readonly template: string; readonly node: string; readonly pin: string }
	/** Draw a ring round these nodes, or take one away by giving it no members. */
	| { readonly type: 'group'; readonly at: number; readonly title: string; readonly nodes: readonly string[] }
	/** Put the source of these statements on the clipboard. */
	| { readonly type: 'copy'; readonly nodes: readonly string[] }
	/**
	 * Take these statements out of the file. Not an edit like the rest: several removals have to be
	 * worked out together against one reading, which the canvas has no way to do for itself.
	 */
	| { readonly type: 'removeNodes'; readonly nodes: readonly string[] }
	/** Copy these statements and take them out, as one gesture. */
	| { readonly type: 'cut'; readonly nodes: readonly string[] }
	/** Write these statements again after the last of them, leaving the clipboard alone. */
	| { readonly type: 'duplicate'; readonly nodes: readonly string[] }
	/** Stop, or stop stopping, on the line of each of these statements when the code runs under a debugger. */
	| { readonly type: 'toggleBreakpoint'; readonly nodes: readonly string[] }
	/** Put these statements into a function of their own and call it where they were. */
	| { readonly type: 'collapse'; readonly nodes: readonly string[] }
	/** Take back the last change to the file, or put it back. */
	| { readonly type: 'undo'; readonly redo: boolean }
	/** The review was put away without an answer, so nothing is waiting on it any more. */
	| { readonly type: 'reviewDismissed' }
	/** Put whatever is on the clipboard into the file after this node, or where `pin` leads. */
	| { readonly type: 'paste'; readonly after: string; readonly pin?: string }
	/** Draw the function this node stands for, which is written inside the one on screen. */
	| { readonly type: 'drill'; readonly node: string }
	/** Draw one of the functions named in the trail, on the way back out of a callback. */
	| { readonly type: 'climb'; readonly index: number }
	/** Change the file. */
	| { readonly type: 'edit'; readonly edit: BlueprintEdit }
	/**
	 * Say yes or no to the whole difference. Whoever proposed the change is what actually carries
	 * that out - this is a way of looking at a change, not a second place to decide about one.
	 *
	 * Which of the three states is on screen, and which change is in view, are deliberately not
	 * here: the canvas was handed all three drawings and can answer both for itself, and a round
	 * trip to say "the reader pressed Before" would be a round trip that can arrive late.
	 */
	| { readonly type: 'diffSettle'; readonly accepted: boolean };

/** Reads a message that arrived from the canvas, or nothing when it is not one we know. */
export function parseFromCanvas(raw: unknown): FromCanvas | undefined {
	if (typeof raw !== 'object' || raw === null) {
		return undefined;
	}
	const message = raw as Record<string, unknown>;
	switch (message.type) {
		case 'ready':
			return { type: 'ready' };
		case 'pick':
			return Number.isInteger(message.index) ? { type: 'pick', index: message.index as number } : undefined;
		case 'reveal':
			return typeof message.node === 'string' ? { type: 'reveal', node: message.node } : undefined;
		case 'place':
			return typeof message.node === 'string' && Number.isFinite(message.x) && Number.isFinite(message.y)
				? { type: 'place', node: message.node, x: message.x as number, y: message.y as number }
				: undefined;
		case 'rearrange':
			return { type: 'rearrange' };
		case 'reroute': {
			const points = pointsFrom(message.points);
			return Number.isInteger(message.wire) && points ? { type: 'reroute', wire: message.wire as number, points } : undefined;
		}
		case 'tourDone':
			return { type: 'tourDone' };
		case 'applyChanges':
			return Array.isArray(message.indexes) && message.indexes.every(Number.isInteger)
				? { type: 'applyChanges', indexes: message.indexes as number[] }
				: undefined;
		case 'reviewAsGraph':
			return Array.isArray(message.indexes) && message.indexes.every(Number.isInteger)
				? { type: 'reviewAsGraph', indexes: message.indexes as number[] }
				: undefined;
		case 'ask':
			return { type: 'ask' };
		case 'insertTemplate':
			return typeof message.template === 'string' && typeof message.after === 'string' && optionalString(message.pin)
				&& (message.before === undefined || typeof message.before === 'boolean')
				? { type: 'insertTemplate', template: message.template, after: message.after, ...pinOf(message), ...(message.before ? { before: true } : {}) }
				: undefined;
		case 'insertReading':
			return typeof message.template === 'string' && typeof message.node === 'string' && typeof message.pin === 'string'
				? { type: 'insertReading', template: message.template, node: message.node, pin: message.pin }
				: undefined;
		case 'askReadings':
			return typeof message.node === 'string' && typeof message.pin === 'string'
				? { type: 'askReadings', node: message.node, pin: message.pin }
				: undefined;
		case 'askPreviews':
			return typeof message.node === 'string' && typeof message.pin === 'string'
				? { type: 'askPreviews', node: message.node, pin: message.pin }
				: undefined;
		case 'wrapPin':
			return typeof message.template === 'string' && typeof message.node === 'string' && typeof message.pin === 'string'
				? { type: 'wrapPin', template: message.template, node: message.node, pin: message.pin }
				: undefined;
		case 'group':
			return Number.isInteger(message.at) && typeof message.title === 'string'
				&& Array.isArray(message.nodes) && message.nodes.every(node => typeof node === 'string')
				? { type: 'group', at: message.at as number, title: message.title, nodes: message.nodes as string[] }
				: undefined;
		case 'copy':
			return Array.isArray(message.nodes) && message.nodes.every(node => typeof node === 'string')
				? { type: 'copy', nodes: message.nodes as string[] }
				: undefined;
		case 'cut':
		case 'duplicate':
		case 'toggleBreakpoint':
		case 'collapse':
			return Array.isArray(message.nodes) && message.nodes.every(node => typeof node === 'string')
				? { type: message.type, nodes: message.nodes as string[] }
				: undefined;
		case 'undo':
			return typeof message.redo === 'boolean' ? { type: 'undo', redo: message.redo } : undefined;
		case 'reviewDismissed':
			return { type: 'reviewDismissed' };
		case 'removeNodes':
			return Array.isArray(message.nodes) && message.nodes.every(node => typeof node === 'string')
				? { type: 'removeNodes', nodes: message.nodes as string[] }
				: undefined;
		case 'paste':
			return typeof message.after === 'string' && optionalString(message.pin) ? { type: 'paste', after: message.after, ...pinOf(message) } : undefined;
		case 'drill':
			return typeof message.node === 'string' ? { type: 'drill', node: message.node } : undefined;
		case 'climb':
			return Number.isInteger(message.index) ? { type: 'climb', index: message.index as number } : undefined;
		case 'find':
			return typeof message.query === 'string' ? { type: 'find', query: message.query } : undefined;
		case 'arrange':
			return isArrangeMode(message.mode) && Array.isArray(message.nodes) && message.nodes.every(node => typeof node === 'string')
				? { type: 'arrange', mode: message.mode, nodes: message.nodes as string[] }
				: undefined;
		case 'edit': {
			const edit = parseEdit(message.edit);
			return edit ? { type: 'edit', edit } : undefined;
		}
		case 'diffSettle':
			return typeof message.accepted === 'boolean' ? { type: 'diffSettle', accepted: message.accepted } : undefined;
		default:
			return undefined;
	}
}

function optionalString(raw: unknown): boolean {
	return raw === undefined || typeof raw === 'string';
}

/** The execution output a gesture names, where it names one. Left out entirely otherwise. */
function pinOf(message: Record<string, unknown>): { pin?: string } {
	return typeof message.pin === 'string' ? { pin: message.pin } : {};
}

const ARRANGE_MODES: readonly ArrangeMode[] = [
	'top', 'bottom', 'left', 'right', 'middle', 'centre', 'distributeHorizontally', 'distributeVertically', 'straighten',
];

function isArrangeMode(raw: unknown): raw is ArrangeMode {
	return ARRANGE_MODES.includes(raw as ArrangeMode);
}

function parseEdit(raw: unknown): BlueprintEdit | undefined {
	if (typeof raw !== 'object' || raw === null) {
		return undefined;
	}
	const edit = raw as Record<string, unknown>;
	// Wrapping names a set of nodes rather than one, so it is read before the guard that every other
	// operation depends on. Its kind is checked against the templates, not merely against a string:
	// an unknown one would otherwise reach planEdit and be refused there by a less useful sentence.
	if (edit.op === 'wrap') {
		return Array.isArray(edit.nodes) && edit.nodes.every(node => typeof node === 'string')
			&& WRAP_TEMPLATES.some(template => template.id === edit.kind)
			? { op: 'wrap', nodes: edit.nodes as string[], kind: edit.kind as WrapKind }
			: undefined;
	}
	const node = edit.node;
	if (typeof node !== 'string') {
		return undefined;
	}
	switch (edit.op) {
		case 'setPin':
			return typeof edit.pin === 'string' && typeof edit.text === 'string'
				? { op: 'setPin', node, pin: edit.pin, text: edit.text }
				: undefined;
		case 'rename':
			return typeof edit.pin === 'string' && typeof edit.text === 'string'
				? { op: 'rename', node, pin: edit.pin, text: edit.text }
				: undefined;
		case 'setTitle':
			return typeof edit.text === 'string' ? { op: 'setTitle', node, text: edit.text } : undefined;
		case 'extract':
			return typeof edit.text === 'string' ? { op: 'extract', node, text: edit.text } : undefined;
		case 'addArgument':
			return { op: 'addArgument', node };
		case 'removeArgument':
			return typeof edit.pin === 'string' ? { op: 'removeArgument', node, pin: edit.pin } : undefined;
		case 'remove':
			return { op: 'remove', node };
		case 'addElse':
			return { op: 'addElse', node };
		case 'insertAfter':
			return typeof edit.text === 'string' && optionalString(edit.pin) ? { op: 'insertAfter', node, text: edit.text, ...pinOf(edit) } : undefined;
		case 'insertBefore':
			return typeof edit.text === 'string' ? { op: 'insertBefore', node, text: edit.text } : undefined;
		case 'move':
			return typeof edit.after === 'string' && optionalString(edit.pin) ? { op: 'move', node, after: edit.after, ...pinOf(edit) } : undefined;
		case 'setNote':
			return typeof edit.text === 'string' ? { op: 'setNote', node, text: edit.text } : undefined;
		default:
			return undefined;
	}
}
