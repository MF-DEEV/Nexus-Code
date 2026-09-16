/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Tab: the suggestion that appears while you type.
//
// The editor already owns everything visible about this - the grey text, Tab to accept, Escape to
// dismiss, Ctrl+Right for one word, Alt+] for the next one. None of it is drawn here and none of it
// is bound here. What is here is the answer to a single question, asked on every keystroke: what
// goes in the hole, if anything.
//
// Everything below is shaped by three things measured on this machine against
// `qwen2.5-coder:1.5b`, not by preference:
//
//   - **Reading the prompt costs far more than writing the answer.** A 4000-character window takes
//     ~3.0s to evaluate cold and ~64 tokens come out in well under a second after that. Asked again
//     with the same prefix it is 12ms, because the server keeps the evaluated prompt. So the first
//     completion in a file is slow and every one after it is not - which is what `warm` is for: it
//     pays that cost while the reader is reading rather than while they are waiting.
//   - **The size of the half after the cursor is what typing costs.** Everything after the point
//     that changed has to be re-read, and in a fill-in-the-middle prompt that is the whole suffix.
//     Same 8000-character window, split 75/25: 2450ms per keystroke. Split 90/10: 1070ms. That is
//     where `prefixShare` defaults to 0.9 from.
//   - **The model does not stop at the end of the hole.** It fills it, closes the block, and carries
//     on into text that is already three characters to the right of the cursor. Nearly all of
//     `pure/completionShape.ts` exists because of that.

import * as vscode from 'vscode';
import { CompletionContext, commentPrefixFor } from './completionContext';
import { ChosenModel, InlineModelChooser } from './inlineModel';
import { fimWindow, FimWindow, neighbourPrelude, tokensFor } from './pure/fim';
import { fimFamilyOf, stopTokensFor } from './pure/fimFamilies';
import { CompletionCache } from './pure/completionCache';
import {
	cutAtDedent, cutAtRepeatingLines, cutAtSimilarLine, cutAtStopToken, cutWhereSuffixRepeats,
	isExtremeRepetition, isWorthShowing, limitToLines, pendingStopLength, rewritesLineAbove,
	shouldBeSingleLine, trimOverlapWithSuffix, withEol, withoutRepeatedIndent,
} from './pure/completionShape';
import { NextEditWatch } from './nextEditWatch';
import { ModelRouter } from './providers/modelRouter';

/** What the status bar is told, so it can say what is happening without asking. */
export type InlineState =
	| { readonly kind: 'ready'; readonly model: string; readonly instructTag: boolean }
	| { readonly kind: 'working'; readonly model: string }
	| { readonly kind: 'disabled'; readonly forLanguage?: string }
	| { readonly kind: 'no-model' }
	| { readonly kind: 'offline' };

/** What the last completion actually cost. Every field measured; none filled in by guessing. */
export interface InlineTiming {
	readonly firstTokenMs?: number;
	readonly totalMs: number;
	readonly promptTokens?: number;
	readonly replyTokens?: number;
	/** True where the answer came out of the cache and nothing was asked of the model. */
	readonly fromCache?: boolean;
}

/** A file this size has nothing useful to say about a window a thousandth of its length. */
const MOST_CHARS = 2_000_000;

/** Room left in the model's window beyond the prompt and the answer, for the template's own tokens. */
const CONTEXT_MARGIN_TOKENS = 256;

export class NexusInlineCompletionProvider implements vscode.InlineCompletionItemProvider {

	private readonly cache = new CompletionCache();
	/** Set when the last request failed for a reason other than being deliberately cut short. */
	private backendFailed = false;
	private inFlight: AbortController | undefined;
	private warming: AbortController | undefined;
	private lastVersion = -1;

	private readonly stateChanged = new vscode.EventEmitter<void>();
	readonly onDidChangeState = this.stateChanged.event;

	private state: InlineState = { kind: 'ready', model: '', instructTag: false };
	private timing: InlineTiming | undefined;
	private shown = 0;
	private accepted = 0;

	private readonly changed = new vscode.EventEmitter<vscode.InlineCompletionChangeHint>();
	/**
	 * How the next-edit half asks to be collected.
	 *
	 * The editor is told only that this provider has something new; it comes back and asks in the
	 * ordinary way, carrying the token in `changeHint`, and that token is the whole of how this
	 * method tells "somebody is typing and wants grey text" from "the thing I announced is being
	 * picked up". There is no other way to know: whether the editor wanted a completion or an
	 * inline edit is decided on its side and never crosses into an extension host.
	 */
	readonly onDidChange = this.changed.event;

	constructor(
		private readonly provider: ModelRouter,
		private readonly models: InlineModelChooser,
		private readonly context: CompletionContext,
		private readonly nextEdit: NextEditWatch,
	) {
		this.nextEdit.onDidFindNextEdit(token => this.changed.fire({ data: token }));
	}

	get currentState(): InlineState { return this.state; }
	get lastTiming(): InlineTiming | undefined { return this.timing; }
	get counts(): { shown: number; accepted: number } { return { shown: this.shown, accepted: this.accepted }; }

	dispose(): void {
		this.inFlight?.abort();
		this.warming?.abort();
		this.stateChanged.dispose();
		this.changed.dispose();
	}

	/** After an install, a change of model, or a change of setting: what was worked out is stale. */
	reset(): void {
		this.models.forget();
		this.cache.clear();
	}

	async provideInlineCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
		context: vscode.InlineCompletionContext,
		token: vscode.CancellationToken,
	): Promise<vscode.InlineCompletionItem[] | undefined> {
		// A collection rather than a keystroke. Nothing is asked of a model on this path: the answer
		// was worked out while nobody was waiting, and all that is left is to check it is still true
		// of the file. Returning undefined here is also how a proposal is *taken back* - the watch
		// announces a new token with nothing behind it, and the editor clears what it was showing.
		const announced = typeof context.changeHint?.data === 'string' ? context.changeHint.data : undefined;
		if (announced !== undefined) {
			const item = this.nextEdit.itemFor(announced, document);
			return item ? [item] : undefined;
		}

		const ready = await this.prepare(document, position);
		if (!ready) {
			return undefined;
		}
		const { chosen, window, prefix, settings } = ready;

		// An edit somewhere other than at the cursor leaves every remembered prefix describing a
		// file that no longer exists, so the cache goes rather than being quietly wrong.
		if (this.lastVersion >= 0 && document.version - this.lastVersion > 1) {
			this.cache.clear();
		}
		this.lastVersion = document.version;

		const line = document.lineAt(position.line);
		const linePrefix = line.text.slice(0, position.character);
		const lineSuffix = line.text.slice(position.character);
		const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

		const cached = this.cache.get(prefix, window.suffix);
		if (cached !== undefined) {
			this.timing = { totalMs: 0, fromCache: true };
			this.publish({ kind: 'ready', model: chosen.name, instructTag: chosen.instructTag });
			return [this.itemFor(cached, document, position, linePrefix, lineSuffix, eol)];
		}

		if (token.isCancellationRequested) {
			return undefined;
		}

		const singleLine = shouldBeSingleLine(linePrefix, lineSuffix, !!context.selectedCompletionInfo);
		const maxLines = singleLine ? 1 : settings.get<number>('inline.maxLines', 8);
		const lineBelow = position.line + 1 < document.lineCount ? document.lineAt(position.line + 1).text : '';

		this.publish({ kind: 'working', model: chosen.name });
		this.backendFailed = false;
		const written = await this.ask(chosen, prefix, window.suffix, {
			contextTokens: ready.contextTokens,
			replyTokens: settings.get<number>('inline.maxTokens', 128),
			maxLines,
			lineBelow,
			cursorIndent: linePrefix.slice(0, linePrefix.length - linePrefix.trimStart().length),
			temperature: settings.get<number>('inline.temperature', 0.1),
			keepAlive: settings.get<string>('inline.keepAlive', '30m'),
			timeoutMs: settings.get<number>('inline.timeoutMs', 2000),
		}, token);

		// A backend that stopped answering has to be said out loud rather than looking like a model
		// with nothing to suggest - those are the same silence and want different things done about
		// them. Forgetting the chosen model is what lets it be found again when Ollama comes back:
		// the choice is otherwise worked out once and kept for the session.
		if (this.backendFailed) {
			this.models.forget();
			this.publish({ kind: 'offline' });
			return undefined;
		}
		this.publish({ kind: 'ready', model: chosen.name, instructTag: chosen.instructTag });

		if (written === undefined) {
			return undefined;
		}

		let completion = withoutRepeatedIndent(trimOverlapWithSuffix(written, window.suffix), linePrefix);
		completion = limitToLines(completion, maxLines).replace(/\s+$/, '');
		if (!isWorthShowing(completion) || isExtremeRepetition(completion) || rewritesLineAbove(completion, linePrefix)) {
			return undefined;
		}

		this.cache.set(prefix, window.suffix, completion);
		return [this.itemFor(completion, document, position, linePrefix, lineSuffix, eol)];
	}

	/**
	 * Reads the prompt now so that asking later is cheap.
	 *
	 * The server keeps the prompt it last evaluated, and evaluating one is where nearly all of the
	 * time goes: measured here, a 4000-character window costs about three seconds cold and twelve
	 * milliseconds warm. Doing it when a file is opened or the cursor is parked means the reader
	 * pays that while reading rather than while waiting for grey text - and doing it with an answer
	 * one token long means the model spends nothing writing something nobody will see.
	 *
	 * Silent about everything. A warm-up that fails is a completion that will be slow, not an error.
	 */
	async warm(document: vscode.TextDocument, position: vscode.Position): Promise<void> {
		if (this.inFlight) {
			return; // a real request is already doing this, and better
		}
		const ready = await this.prepare(document, position);
		if (!ready || this.inFlight) {
			return;
		}
		this.warming?.abort();
		const abort = new AbortController();
		this.warming = abort;
		try {
			await this.provider.infill(ready.chosen.name, ready.prefix, ready.window.suffix, () => { }, abort.signal, {
				maxTokens: 1,
				contextWindow: ready.contextTokens,
				temperature: 0,
				keepAlive: ready.settings.get<string>('inline.keepAlive', '30m'),
				stop: stopTokensFor(ready.chosen.name),
			});
		} catch {
			// Nothing to report: this is work done ahead of time, not work somebody asked for.
		} finally {
			if (this.warming === abort) {
				this.warming = undefined;
			}
		}
	}

	/**
	 * Everything both paths need: whether this is on, which model, and the two halves of the file.
	 *
	 * Returns undefined where there is nothing to ask, having already said why on the status bar.
	 */
	private async prepare(document: vscode.TextDocument, position: vscode.Position): Promise<{
		chosen: ChosenModel; window: FimWindow; prefix: string; contextTokens: number;
		settings: vscode.WorkspaceConfiguration;
	} | undefined> {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		if (!settings.get<boolean>('inline.enabled', true)) {
			this.publish({ kind: 'disabled' });
			return undefined;
		}
		if (!enabledFor(document.languageId, settings.get<Record<string, boolean>>('inline.enable'))) {
			this.publish({ kind: 'disabled', forLanguage: document.languageId });
			return undefined;
		}
		const text = document.getText();
		if (text.length > MOST_CHARS) {
			return undefined;
		}

		const chosen = await this.models.chosen();
		if (chosen === 'offline') {
			this.publish({ kind: 'offline' });
			return undefined;
		}
		if (chosen === 'none-capable') {
			this.publish({ kind: 'no-model' });
			return undefined;
		}

		const windowChars = settings.get<number>('inline.windowChars', 4000);
		const prefixShare = settings.get<number>('inline.prefixShare', 0.9);
		const replyTokens = settings.get<number>('inline.maxTokens', 128);

		const neighbours = await this.context.neighbours(document, settings.get<number>('inline.neighbourFiles', 3));
		const family = fimFamilyOf(chosen.name);
		const prelude = neighbourPrelude(
			neighbours,
			family,
			workspaceName(),
			vscode.workspace.asRelativePath(document.uri, false).replace(/\\/g, '/'),
			commentPrefixFor(document.languageId),
		);

		const lf = text.replace(/\r\n/g, '\n');
		const window = fimWindow(lf, lfOffset(text, document.offsetAt(position)), windowChars, prefixShare);
		const prefix = prelude + window.prefix;

		// Fixed from the settings and the model, never from the size of this particular prompt:
		// changing the window between requests throws away the evaluated prompt the server is
		// holding, which is the one thing making a second completion fast.
		const wanted = tokensFor(windowChars + prelude.length) + replyTokens + CONTEXT_MARGIN_TOKENS;
		const contextTokens = Math.min(chosen.contextTokens ?? wanted, Math.max(wanted, 2048));

		return { chosen, window, prefix, contextTokens, settings };
	}

	/**
	 * Streams one completion, cutting it the moment it stops being worth continuing.
	 *
	 * Each `cut*` returns an offset into what has arrived, and the first to fire ends the request -
	 * the connection is aborted rather than drained, because the tokens still coming were going to
	 * be thrown away and the model has better things to do with the machine. The deadline is the
	 * same idea applied to time: what has arrived by then is what the reader gets.
	 */
	private async ask(
		chosen: ChosenModel,
		prefix: string,
		suffix: string,
		options: {
			contextTokens: number; replyTokens: number; maxLines: number; lineBelow: string;
			cursorIndent: string; temperature: number; keepAlive: string; timeoutMs: number;
		},
		token: vscode.CancellationToken,
	): Promise<string | undefined> {
		this.inFlight?.abort();
		this.warming?.abort();
		const abort = new AbortController();
		this.inFlight = abort;

		const cancelled = token.onCancellationRequested(() => abort.abort());
		const deadline = setTimeout(() => abort.abort(), options.timeoutMs);
		const stops = stopTokensFor(chosen.name);

		const started = Date.now();
		let firstTokenMs: number | undefined;
		let written = '';
		let cut = -1;

		try {
			const stats = await this.provider.infill(chosen.name, prefix, suffix, chunk => {
				firstTokenMs ??= Date.now() - started;
				written += chunk;
				cut = firstCut(written, suffix, stops, options.maxLines, options.lineBelow, options.cursorIndent);
				if (cut >= 0) {
					abort.abort();
				}
			}, abort.signal, {
				maxTokens: options.replyTokens,
				contextWindow: options.contextTokens,
				temperature: options.temperature,
				keepAlive: options.keepAlive,
				stop: stops,
			});
			this.timing = {
				firstTokenMs, totalMs: Date.now() - started,
				promptTokens: stats.promptTokens, replyTokens: stats.replyTokens,
			};
		} catch (error) {
			// Aborting is how this ends in the ordinary case - either enough had arrived or the time
			// ran out. Anything else is a backend that could not answer, which is not worth putting
			// in front of somebody mid-keystroke: it is noted for the status bar and nothing else.
			if (!abort.signal.aborted) {
				this.backendFailed = true;
				return undefined;
			}
			if (token.isCancellationRequested) {
				return undefined;
			}
			this.timing = { firstTokenMs, totalMs: Date.now() - started };
			void error;
		} finally {
			clearTimeout(deadline);
			cancelled.dispose();
			if (this.inFlight === abort) {
				this.inFlight = undefined;
			}
		}

		if (cut >= 0) {
			return written.slice(0, cut);
		}
		// Nothing cut it, so the tail may be the first characters of a marker rather than code.
		return written.slice(0, written.length - pendingStopLength(written, stops));
	}

	/**
	 * The suggestion, in the shape the editor wants it.
	 *
	 * Three things about the range, each of which was a bug first.
	 *
	 * It has to begin and end on **one line**. Given a multi-line one the editor computes no ghost
	 * text at all and the suggestion never appears, with nothing said about it anywhere.
	 *
	 * Where the model has written its own indentation and the cursor sits on a line that holds
	 * nothing but indentation, the range starts at **column one** rather than at the cursor. This
	 * looks like a detail and is the difference between Tab working and Tab inserting a tab
	 * character: the editor only reconciles a suggestion's indentation against the line's when the
	 * range reaches back to it, and refuses to accept on Tab while the ghost text still begins with
	 * a full level of indentation. Measured in a real window - the suggestion was drawn correctly
	 * and Tab silently indented the line instead of taking it.
	 *
	 * And where a multi-line completion is offered at the end of a line, the range covers the rest
	 * of that line, so deleting typed text does not leave the suggestion stranded beside it.
	 */
	private itemFor(
		completion: string,
		document: vscode.TextDocument,
		position: vscode.Position,
		linePrefix: string,
		lineSuffix: string,
		eol: '\n' | '\r\n',
	): vscode.InlineCompletionItem {
		const replacesIndent = linePrefix.trim().length === 0 && /^[ \t]/.test(completion);
		const start = replacesIndent ? new vscode.Position(position.line, 0) : position;
		const replacesLineEnd = completion.includes('\n') && lineSuffix.length > 0 && lineSuffix.trim().length === 0;
		const end = replacesLineEnd ? document.lineAt(position.line).range.end : position;
		const item = new vscode.InlineCompletionItem(withEol(completion, eol), new vscode.Range(start, end));
		item.completeBracketPairs = true;
		return item;
	}

	// Both halves come back through the same two callbacks, so an item says which it was. Mixing
	// the counts would make the acceptance rate the next-edit half watches itself by meaningless:
	// Tab completions are taken far more often, and would hide a run of jumps nobody wanted.
	handleDidShowCompletionItem(item: vscode.InlineCompletionItem): void {
		if (this.nextEdit.owns(item)) {
			this.nextEdit.shown();
			return;
		}
		this.shown++;
		this.stateChanged.fire();
	}

	handleEndOfLifetime(item: vscode.InlineCompletionItem, reason: vscode.InlineCompletionEndOfLifeReason): void {
		if (this.nextEdit.owns(item)) {
			this.nextEdit.ended(reason);
			return;
		}
		if (reason.kind === vscode.InlineCompletionEndOfLifeReasonKind.Accepted) {
			this.accepted++;
			this.stateChanged.fire();
		}
	}

	private publish(state: InlineState): void {
		if (JSON.stringify(state) !== JSON.stringify(this.state)) {
			this.state = state;
			this.stateChanged.fire();
		}
	}
}

/**
 * Where this completion stops being worth continuing, or -1.
 *
 * Ordered by how cheap the answer is and how certain: a marker the model wrote is unambiguous, a
 * restatement of the text after the cursor nearly so, and the similar-line test - which costs an
 * edit distance per line - runs last.
 */
export function firstCut(written: string, suffix: string, stops: readonly string[], maxLines: number, lineBelow: string, cursorIndent: string): number {
	const candidates = [
		cutAtStopToken(written, stops),
		cutWhereSuffixRepeats(written, suffix),
		cutAtDedent(written, cursorIndent),
		cutAtRepeatingLines(written),
		cutAtSimilarLine(written, lineBelow),
		cutAtLine(written, maxLines),
	].filter(at => at >= 0);
	return candidates.length === 0 ? -1 : Math.min(...candidates);
}

/** Where the completion has written one line more than it is allowed to show. */
function cutAtLine(written: string, maxLines: number): number {
	let seen = 0;
	for (let at = 0; at < written.length; at++) {
		if (written[at] === '\n' && ++seen >= maxLines) {
			return at;
		}
	}
	return -1;
}

/**
 * Whether completions are on for this language.
 *
 * The shape is the one people already have in their settings from every other tool that does this:
 * a map of language id to boolean, with `*` as the fallback.
 */
export function enabledFor(languageId: string, enable: Record<string, boolean> | undefined): boolean {
	if (!enable) {
		return true;
	}
	if (typeof enable[languageId] === 'boolean') {
		return enable[languageId];
	}
	return enable['*'] !== false;
}

function workspaceName(): string {
	return vscode.workspace.workspaceFolders?.[0]?.name ?? 'workspace';
}

/**
 * The same offset, counted in a copy of the text whose line endings are all `\n`.
 *
 * The document may be `\r\n` - most of the files in this repository are - and the window is cut
 * from a normalised copy, so an offset taken from the original lands one character further right
 * for every line above the cursor.
 */
export function lfOffset(text: string, offset: number): number {
	let carriageReturns = 0;
	for (let at = 0; at < offset; at++) {
		if (text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10) {
			carriageReturns++;
		}
	}
	return offset - carriageReturns;
}
