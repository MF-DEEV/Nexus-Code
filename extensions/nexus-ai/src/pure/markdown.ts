/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Turning a model's reply into blocks.
//
// This runs where the reply arrives rather than in the webview, for two reasons. A reply is read
// far more often than it is written, so the thing that decides what a heading is belongs somewhere
// it can be tested. And a reply arrives a token at a time: re-reading and re-drawing the whole of
// it on every token is quadratic, and it throws away the reader's text selection and scroll
// position several times a second. Blocks make the update small - `changedFrom` says which block
// is the first to differ, and in a stream that is nearly always the last one.
//
// Deliberately not a Markdown implementation. It covers what a coding assistant actually emits:
// fenced code, headings, bullet and numbered lists, block quotes, rules, and inline code, bold,
// italic and links. Anything else is left as the text the model wrote, which is never wrong.
//
// Nothing here produces HTML. A block is data, and the webview builds elements from it with
// textContent, so a reply that contains markup is text about markup rather than markup.

import { parseEditBody } from './edits';
import { highlight, Token } from './highlight';

/** A run of inline content inside a block. */
export type Span =
	| { readonly kind: 'text'; readonly text: string }
	| { readonly kind: 'code'; readonly text: string }
	| { readonly kind: 'strong'; readonly text: string }
	| { readonly kind: 'emphasis'; readonly text: string }
	| { readonly kind: 'link'; readonly text: string; readonly href: string };

export type Block =
	| { readonly kind: 'paragraph'; readonly spans: readonly Span[] }
	| { readonly kind: 'heading'; readonly level: number; readonly spans: readonly Span[] }
	| { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly Span[])[] }
	| { readonly kind: 'quote'; readonly spans: readonly Span[] }
	| { readonly kind: 'rule' }
	/**
	 * `closed` is false while the fence is still open, which is most of the time in a stream.
	 * `tokens` is what the block is coloured from, and is only worked out once the fence has
	 * stopped growing: lexing it again on every update would be quadratic over a stream.
	 */
	| { readonly kind: 'code'; readonly language: string; readonly text: string; readonly closed: boolean; readonly tokens?: readonly Token[] }
	/**
	 * A change to a file, which the panel draws as something to apply rather than something to
	 * read. Only a finished, well-formed block becomes one: a half-written edit is still a fence
	 * being typed, and is drawn as the code it looks like until it says what it means.
	 */
	| { readonly kind: 'edit'; readonly path: string; readonly search: string; readonly replace: string };

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
/** The rest of the fence line is captured because an edit block carries its path there. */
const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w.+#-]*)[ \t]*(\S*)\s*$/;
const EDIT_FENCE = 'nexus-edit';

/**
 * Only what a link can safely be. A model writing `[click](javascript:...)` is not necessarily
 * attacking anyone, but the panel has no reason to carry it, so it stays as the text it was.
 */
function safeHref(href: string): string | undefined {
	return /^(https?:\/\/|mailto:)/i.test(href.trim()) ? href.trim() : undefined;
}

/**
 * The inline content of one line. Code comes first and swallows what is inside it: a backtick run
 * is the one construct where the characters within stop meaning anything else, which is exactly
 * why a model puts `*` or `_` in there.
 */
export function spansFrom(text: string): Span[] {
	const spans: Span[] = [];
	let plain = '';
	const flush = () => {
		if (plain) {
			spans.push({ kind: 'text', text: plain });
			plain = '';
		}
	};

	let at = 0;
	while (at < text.length) {
		const rest = text.slice(at);

		const code = /^(`+)([^`]+?)\1/.exec(rest);
		if (code) {
			flush();
			spans.push({ kind: 'code', text: code[2] });
			at += code[0].length;
			continue;
		}

		const strong = /^(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/.exec(rest);
		if (strong) {
			flush();
			spans.push({ kind: 'strong', text: strong[2] });
			at += strong[0].length;
			continue;
		}

		// A single `_` inside a word is part of a name, not the start of emphasis: snake_case is
		// far more common in the text this panel shows than italics are.
		const emphasis = /^(\*|_)(?=\S)([^*_]+?)(?<=\S)\1/.exec(rest);
		if (emphasis && !(emphasis[1] === '_' && at > 0 && /\w/.test(text[at - 1]))) {
			flush();
			spans.push({ kind: 'emphasis', text: emphasis[2] });
			at += emphasis[0].length;
			continue;
		}

		const link = /^\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
		if (link) {
			const href = safeHref(link[2]);
			if (href) {
				flush();
				spans.push({ kind: 'link', text: link[1] || href, href });
				at += link[0].length;
				continue;
			}
			// Not a link this panel will carry. Consume only the bracket, so the rest is read as the
			// plain text it is and comes back as one run rather than as a torn-off fragment.
		}

		plain += text[at];
		at++;
	}
	flush();
	return spans;
}

function paragraph(lines: readonly string[]): Block {
	return { kind: 'paragraph', spans: spansFrom(lines.join('\n')) };
}

/**
 * The reply as blocks. Safe to call on a half-written reply: an open fence comes back as a code
 * block that is not closed yet, so a stream shows code as code from the first line rather than as
 * prose that turns into code when the closing fence finally arrives.
 */
/**
 * `final` says nothing more is coming, so a fence the model never closed is as finished as it will
 * get and can be coloured like any other. During a stream it is left alone: an open fence is the
 * one block still growing, and lexing it on every update is the cost this file exists to avoid.
 */
export function blocksFrom(markdown: string, options?: { readonly final?: boolean }): Block[] {
	const lines = markdown.split('\n');
	const blocks: Block[] = [];
	let pending: string[] = [];

	const closeParagraph = () => {
		if (pending.length) {
			blocks.push(paragraph(pending));
			pending = [];
		}
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];

		const fence = FENCE.exec(line);
		if (fence) {
			closeParagraph();
			const marker = fence[1][0];
			const body: string[] = [];
			let closed = false;
			index++;
			for (; index < lines.length; index++) {
				const end = FENCE.exec(lines[index]);
				if (end && end[1][0] === marker && !end[2] && !end[3]) {
					closed = true;
					break;
				}
				body.push(lines[index]);
			}
			const text = body.join('\n');
			const settled = closed || options?.final === true;

			// An edit only becomes one once it is whole. Half of a conflict block is not a change
			// to anything, and the fallback below means a block that never becomes one is still
			// read as what the model typed rather than disappearing.
			if (fence[2] === EDIT_FENCE && settled && fence[3]) {
				const halves = parseEditBody(text);
				if (halves) {
					blocks.push({ kind: 'edit', path: fence[3], search: halves.search, replace: halves.replace });
					continue;
				}
			}

			// A block that says it is an edit and is not one keeps saying so. Drawn as the code it
			// looks like, but labelled, because silently reading it as ordinary code hides the one
			// thing worth knowing: the model wrote half of a change.
			const language = fence[2];
			blocks.push({ kind: 'code', language, text, closed, tokens: settled ? highlight(text, language === EDIT_FENCE ? '' : language) : undefined });
			continue;
		}

		if (line.trim() === '') {
			closeParagraph();
			continue;
		}

		if (RULE.test(line)) {
			closeParagraph();
			blocks.push({ kind: 'rule' });
			continue;
		}

		const heading = HEADING.exec(line);
		if (heading) {
			closeParagraph();
			blocks.push({ kind: 'heading', level: heading[1].length, spans: spansFrom(heading[2].trim()) });
			continue;
		}

		const bullet = BULLET.exec(line);
		const numbered = NUMBERED.exec(line);
		if (bullet || numbered) {
			closeParagraph();
			const ordered = !!numbered;
			const items: Span[][] = [];
			for (; index < lines.length; index++) {
				const item = ordered ? NUMBERED.exec(lines[index]) : BULLET.exec(lines[index]);
				if (!item) {
					break;
				}
				items.push(spansFrom(ordered ? item[2] : item[1]));
			}
			index--;
			blocks.push({ kind: 'list', ordered, items });
			continue;
		}

		const quote = QUOTE.exec(line);
		if (quote) {
			closeParagraph();
			const body: string[] = [];
			for (; index < lines.length; index++) {
				const more = QUOTE.exec(lines[index]);
				if (!more) {
					break;
				}
				body.push(more[1]);
			}
			index--;
			blocks.push({ kind: 'quote', spans: spansFrom(body.join('\n')) });
			continue;
		}

		pending.push(line);
	}

	closeParagraph();
	return blocks;
}

/**
 * The first block that differs, and everything from there on. A reply grows at its end, so this is
 * nearly always "the last one changed" - which is the difference between redrawing one paragraph
 * and redrawing the whole answer several times a second.
 */
export function changedFrom(previous: readonly Block[], next: readonly Block[]): { from: number; blocks: readonly Block[] } {
	let same = 0;
	while (same < previous.length && same < next.length && sameBlock(previous[same], next[same])) {
		same++;
	}
	return { from: same, blocks: next.slice(same) };
}

/** What actually has to be sent for the drawing to catch up. */
export type Delta =
	/** Throw away everything from `from` and draw these instead. */
	| { readonly kind: 'replace'; readonly from: number; readonly blocks: readonly Block[] }
	/** The last block is a fence that simply grew: send only what was added to it. */
	| { readonly kind: 'append'; readonly index: number; readonly text: string };

/**
 * A reply that ends in a long fenced block is the common case, and it is the expensive one: the
 * block is the changed suffix, so every update would carry the whole fence again. While the fence
 * is only growing at its end, the addition alone is enough - which is the difference between
 * sending a reply once and sending it once per update.
 */
export function deltaFrom(previous: readonly Block[], next: readonly Block[]): Delta | undefined {
	const change = changedFrom(previous, next);
	// Nothing new to draw is not the same as nothing to do: an answer that *shrank* to a prefix of
	// itself has blocks on screen that are no longer in it, and there is no other message that takes
	// them off. Measured against a live model: `qwen2.5-coder:7b` wrote a tool call as ordinary text,
	// the rescue scanner took it out of the answer, and the raw JSON stayed on screen under the card
	// describing the same call - because a delta of no blocks was read as no change at all.
	if (change.blocks.length === 0 && previous.length === next.length) {
		return undefined;
	}
	const last = next.length - 1;
	if (change.from === last && previous.length === next.length) {
		const before = previous[last];
		const after = next[last];
		if (before.kind === 'code' && after.kind === 'code'
			&& before.language === after.language && before.closed === after.closed
			&& after.text.length > before.text.length && after.text.startsWith(before.text)) {
			return { kind: 'append', index: last, text: after.text.slice(before.text.length) };
		}
	}
	return { kind: 'replace', from: change.from, blocks: change.blocks };
}

/**
 * Whether two blocks are the same. Called on every unchanged block of every update, so it compares
 * what is cheap and discriminating before it compares any text: serialising both sides to JSON
 * instead costs more the longer the answer gets, on exactly the answers that are already long.
 */
function sameBlock(left: Block, right: Block): boolean {
	if (left.kind !== right.kind) {
		return false;
	}
	switch (left.kind) {
		case 'rule':
			return true;
		case 'code': {
			const other = right as typeof left;
			return left.closed === other.closed && left.language === other.language && left.text === other.text;
		}
		case 'edit': {
			const other = right as typeof left;
			return left.path === other.path && left.search === other.search && left.replace === other.replace;
		}
		case 'heading': {
			const other = right as typeof left;
			return left.level === other.level && sameSpans(left.spans, other.spans);
		}
		case 'list': {
			const other = right as typeof left;
			return left.ordered === other.ordered
				&& left.items.length === other.items.length
				&& left.items.every((item, at) => sameSpans(item, other.items[at]));
		}
		default: {
			const other = right as { spans: readonly Span[] };
			return sameSpans((left as { spans: readonly Span[] }).spans, other.spans);
		}
	}
}

function sameSpans(left: readonly Span[], right: readonly Span[]): boolean {
	return left.length === right.length
		&& left.every((span, at) => span.kind === right[at].kind
			&& span.text === right[at].text
			&& (span.kind !== 'link' || span.href === (right[at] as { href?: string }).href));
}
