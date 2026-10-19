/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Watching what somebody just changed, so the editor can point at where it goes next.
//
// The drawing is not here and is not anywhere in this extension. The editor already owns the whole
// of it - the mark in the margin, the diff when you get there, Tab to jump and Tab again to take
// it, Escape to dismiss, the menu on the mark. An item with `isInlineEdit` and a range away from
// the cursor is all it needs; `cursorAtInlineEdit` then makes the first Tab a jump and the second
// an accept without a single keybinding contributed from here.
//
// So what is here is the other half: when to speak, where to point, and - far more often - when to
// say nothing. Four things shape it, and three of them are refusals.
//
// **A burst, not a keystroke.** Nothing is read until typing has stopped for `settleMs`, and what
// is read is the difference between the file as it was when typing started and the file as it is
// now. A rename typed out is a dozen change events and the first one is not a rename.
//
// That settle is also the *only* guard on typing speed, and the first version had a second one that
// had to be taken out. It refused a burst whose keystrokes averaged less than 120ms apart, on the
// theory that fast keystrokes are somebody writing rather than editing. Driving a real window
// showed what that actually refuses: typing the six letters of `amount` over a selected word, which
// is the exact gesture this feature exists for. Silence for 400ms already says "this edit is
// finished" far better than a rate does, and a burst that was writing rather than editing is
// already refused for spanning more than one line.
//
// **Nothing is computed on the path of a keystroke.** The provider is never asked to wait for any
// of this. The watch works it out on its own clock and, once it has an answer, says so with
// `onDidChange`; the editor comes back and asks, and by then the answer is sitting in a field. That
// is what the `changeHint` is for - it is how the provider tells "the editor wants a completion at
// the cursor" from "the editor is collecting the thing I just announced", which it is otherwise not
// told: `includeInlineEdits` never crosses into an extension host.
//
// **A suggestion has to be taken back, because the editor will not do it.** `_hideInlineEditOnSelectionChange`
// in the editor's own controller is pinned to `true`, which makes the branch that would keep an
// inline edit through a cursor move dead - and the branch that stops one only runs for ghost text.
// So an inline edit survives arrow keys, clicks and scrolling until the text changes. Left alone
// that is the worst failure this feature has: somebody walks forty lines away, presses Tab expecting
// an indent, and is teleported back. The watch therefore drops its own proposal the moment the
// cursor leaves both ends of it, and says so, and the provider then answers with nothing.
//
// **Our own writing is not somebody's editing.** An agent applying a patch, a restore putting a file
// back, a Ctrl+K answer streaming into a document - all of those are content changes, and none of
// them is a person making a change they might want repeated. They are fenced off rather than
// filtered, because a filter that has to recognise them would have to be right every time.

import * as vscode from 'vscode';
import { NextEditModel } from './nextEditModel';
import { newProblems, Problem, severityOf } from './pure/diagnostics';
import { EditEvent } from './pure/nextEditPrompt';
import {
	AcceptanceWindow, Candidate, ChangePattern, applyPattern, candidatesFor, changedSpan,
	isWorthJumping, Limits, patternOf, rankCandidates, relocate,
} from './pure/nextEdit';

/** How many documents' text is remembered. The active one and whatever was recently active. */
const REMEMBERED_DOCUMENTS = 4;

/** A format on save arrives as many ranges at once; a person does not. */
const MOST_RANGES_A_PERSON_MAKES = 4;

/** A save and the formatting it triggers land together, and neither is an edit anybody made. */
const AFTER_SAVE_MS = 300;

/** How far from either end of a jump the cursor may sit before the jump stops being on offer. */
const NEAR_PROPOSAL_LINES = 1;
const NEAR_ORIGIN_LINES = 3;

/** A file this size is not one somebody is editing by hand. */
const MOST_LINES = 20_000;

/** Below this many characters a name is common enough that how *often* it turns up decides. */
const SHORT_NAME = 6;

/** What is on offer, and everything needed to find it again once the file has moved under it. */
export interface Proposal {
	readonly id: string;
	readonly uri: vscode.Uri;
	readonly line: number;
	readonly before: string;
	readonly column: number;
	readonly length: number;
	readonly replacement: string;
	readonly pattern: ChangePattern;
	/** The line the change that started this was made on, so leaving *it* also counts as leaving. */
	readonly origin: number;
}

interface Shadow {
	lines: string[];
	version: number;
}

export class NextEditWatch {

	private readonly shadows = new Map<string, Shadow>();
	private readonly recent: string[] = [];
	private lastSavedAt = 0;
	private writing = 0;

	private burst: NodeJS.Timeout | undefined;
	private burstDocument: vscode.TextDocument | undefined;
	private problemsAtBurst: Problem[] = [];

	private proposal: Proposal | undefined;
	private announced = 0;

	private readonly found = new vscode.EventEmitter<string>();
	/** Fired with a token when there is something to offer, and again with a new one when there is not. */
	readonly onDidFindNextEdit = this.found.event;

	private readonly changed = new vscode.EventEmitter<void>();
	/** For the status bar: the counts moved. */
	readonly onDidChangeCounts = this.changed.event;

	private window: AcceptanceWindow;

	/**
	 * Whether a change of ours is on screen waiting for an answer.
	 *
	 * Set afterwards rather than taken in the constructor: the panel owns the reviews and is built
	 * after this, and a next edit offered on top of a change somebody is still looking at would be
	 * two proposals on one screen with nothing coordinating them.
	 */
	private reviewing: () => boolean = () => false;

	/**
	 * Who to ask when the change cannot be repeated by substitution. Absent until it is set, and
	 * absent for good in a window where `nexusAi.nextEdit.useModel` is off - in which case this
	 * feature is the textual half and nothing else, which is a smaller feature and not a broken one.
	 */
	private model: NextEditModel | undefined;
	/** Told when a change could have been carried on by a model and there was none to ask. */
	private missing: (() => void) | undefined;

	constructor() {
		this.window = new AcceptanceWindow(this.minRate());
	}

	watchReviews(reviewing: () => boolean): void {
		this.reviewing = reviewing;
	}

	asks(model: NextEditModel, missing?: () => void): void {
		this.model = model;
		this.missing = missing;
	}

	/**
	 * The files already on screen when this starts.
	 *
	 * Without it the first change in every document is thrown away: the shadow is what the file
	 * looked like before, and this extension activates on `onStartupFinished`, by which time the
	 * file somebody is about to edit has been open for a while and no `onDidChangeActiveTextEditor`
	 * is coming. Measured the hard way - in a real window the very first rename of a session
	 * produced nothing at all, and every one after it worked.
	 */
	seed(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			this.remember(editor.document);
		}
	}

	register(): vscode.Disposable[] {
		return [
			this.found,
			this.changed,
			vscode.workspace.onDidChangeTextDocument(event => this.sawChange(event)),
			vscode.workspace.onDidSaveTextDocument(() => { this.lastSavedAt = Date.now(); }),
			vscode.workspace.onWillSaveTextDocument(() => { this.lastSavedAt = Date.now(); }),
			vscode.window.onDidChangeTextEditorSelection(event => this.sawCursor(event)),
			vscode.window.onDidChangeActiveTextEditor(editor => {
				this.forget();
				if (editor) {
					this.remember(editor.document);
				}
			}),
			vscode.workspace.onDidOpenTextDocument(document => this.remember(document)),
			vscode.workspace.onDidCloseTextDocument(document => {
				this.shadows.delete(document.uri.toString());
			}),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('nexusAi.nextEdit')) {
					this.window = new AcceptanceWindow(this.minRate());
					this.forget();
				}
			}),
			new vscode.Disposable(() => {
				if (this.burst) {
					clearTimeout(this.burst);
				}
			}),
		];
	}

	/**
	 * Held while this extension is the one writing.
	 *
	 * Ref-counted because two writes can overlap - a restore that touches four files is four
	 * `applyEdit` calls and one intention. Anything that changes a document inside the hold only
	 * moves the shadow forward; nothing is read from it and nothing is offered.
	 */
	aiIsEditing(): vscode.Disposable {
		this.writing++;
		let released = false;
		return new vscode.Disposable(() => {
			if (!released) {
				released = true;
				this.writing = Math.max(0, this.writing - 1);
			}
		});
	}

	get counts(): { shown: number; accepted: number; resting: boolean; restLeftMs: number } {
		const now = Date.now();
		return {
			shown: this.window.shown,
			accepted: this.window.accepted,
			resting: this.window.resting(now),
			restLeftMs: this.window.restLeftMs(now),
		};
	}

	resume(): void {
		this.window.resume();
		this.changed.fire();
	}

	/**
	 * The item for a token the editor has come back to collect, or undefined.
	 *
	 * Everything is checked again here rather than trusted from when it was found. The file has had
	 * at least one turn of the event loop to move, and the one thing this must never do is write
	 * into a line somebody has since changed.
	 */
	itemFor(token: string, document: vscode.TextDocument): vscode.InlineCompletionItem | undefined {
		const proposal = this.proposal;
		if (!proposal || token !== String(this.announced)) {
			return undefined;
		}
		if (this.window.resting(Date.now()) || this.reviewing()) {
			return undefined;
		}
		const target = proposal.uri.toString() === document.uri.toString()
			? document
			: vscode.workspace.textDocuments.find(one => one.uri.toString() === proposal.uri.toString());
		if (!target) {
			return undefined;
		}
		const lines = target.getText().split('\n');
		const at = relocate(lines, proposal.line, proposal.before);
		if (at === undefined) {
			return undefined;
		}
		const range = new vscode.Range(at, proposal.column, at, proposal.column + proposal.length);
		const item = new vscode.InlineCompletionItem(proposal.replacement, range);
		item.isInlineEdit = true;
		item.completeBracketPairs = false;
		item.correlationId = proposal.id;
		if (proposal.uri.toString() !== document.uri.toString()) {
			item.uri = proposal.uri;
		}
		return item;
	}

	/** Whether this item was one of ours, so the two features' counts never mix. */
	owns(item: vscode.InlineCompletionItem): boolean {
		return typeof item.correlationId === 'string' && item.correlationId.startsWith('nexus-next-edit:');
	}

	shown(): void {
		this.changed.fire();
	}

	ended(reason: vscode.InlineCompletionEndOfLifeReason): void {
		const outcome = reason.kind === vscode.InlineCompletionEndOfLifeReasonKind.Accepted ? 'accepted'
			: reason.kind === vscode.InlineCompletionEndOfLifeReasonKind.Rejected ? 'rejected'
				: 'ignored';
		this.window.record(outcome, Date.now());
		this.changed.fire();
	}

	// --- watching ----------------------------------------------------------------------------

	private sawChange(event: vscode.TextDocumentChangeEvent): void {
		const document = event.document;
		if (!this.worthWatching(document) || event.contentChanges.length === 0) {
			return;
		}
		// Any change at all takes the offer off the table. The editor will not do this and the cost
		// of leaving it up is a Tab that jumps somewhere nobody is looking at any more. A question
		// in flight goes with it: aborting closes the connection, so the model's queue frees too.
		this.forget();
		this.model?.abort();

		const refuse = this.writing > 0
			|| this.reviewing()
			|| event.reason === vscode.TextDocumentChangeReason.Undo
			|| event.reason === vscode.TextDocumentChangeReason.Redo
			|| event.contentChanges.length > MOST_RANGES_A_PERSON_MAKES
			|| Date.now() - this.lastSavedAt < AFTER_SAVE_MS;

		if (refuse) {
			this.remember(document);
			this.stopBurst();
			return;
		}
		if (!this.burst) {
			this.problemsAtBurst = problemsNow();
		}
		this.burstDocument = document;
		this.restartBurst();
	}

	private sawCursor(event: vscode.TextEditorSelectionChangeEvent): void {
		const proposal = this.proposal;
		if (!proposal) {
			return;
		}
		if (event.textEditor.document.uri.toString() !== proposal.uri.toString()) {
			this.forget(true);
			return;
		}
		const line = event.selections[0]?.active.line ?? 0;
		const near = Math.abs(line - proposal.line) <= NEAR_PROPOSAL_LINES
			|| Math.abs(line - proposal.origin) <= NEAR_ORIGIN_LINES;
		if (!near) {
			this.forget(true);
		}
	}

	private restartBurst(): void {
		if (this.burst) {
			clearTimeout(this.burst);
		}
		this.burst = setTimeout(() => {
			this.burst = undefined;
			const document = this.burstDocument;
			this.burstDocument = undefined;
			if (document) {
				this.settle(document);
			}
		}, this.setting('settleMs', 400));
	}

	private stopBurst(): void {
		if (this.burst) {
			clearTimeout(this.burst);
			this.burst = undefined;
		}
		this.burstDocument = undefined;
	}

	/**
	 * Typing has stopped. What was it, and is there anywhere else it belongs?
	 *
	 * The shadow is moved forward whatever happens, including on every refusal: a shadow that is
	 * allowed to fall behind describes a file that stopped existing several edits ago, and the
	 * pattern read from it would be a change nobody made.
	 */
	private settle(document: vscode.TextDocument): void {
		const key = document.uri.toString();
		const shadow = this.shadows.get(key);
		const lines = document.getText().split('\n');
		this.remember(document);

		if (!shadow || !this.enabled(document)) {
			return;
		}
		const pattern = patternOf(shadow.lines, lines);
		if (!pattern) {
			return;
		}
		const mechanical = pattern.kind === 'rename' || pattern.kind === 'literal';
		if (!mechanical && !this.model?.enabled()) {
			// A place with nothing to put in it is the worst of both: a jump that ends in nothing.
			// It is, though, exactly the moment a model trained for this would have helped, so it is
			// said - only where there really was somewhere else to go, never on a change that
			// stands alone. Whoever listens decides whether that is worth a sentence.
			if (this.missing && pattern.kind === 'signature') {
				const found = candidatesFor(pattern, lines, { from: pattern.at, to: pattern.at });
				if (isWorthJumping(pattern, found, pattern.at, this.limits())) {
					this.missing();
				}
			}
			return;
		}
		if (this.window.resting(Date.now()) || this.reviewing()) {
			return;
		}

		const cursor = vscode.window.activeTextEditor?.document.uri.toString() === key
			? vscode.window.activeTextEditor.selection.active.line
			: pattern.at;

		// `pattern.at` is the line as it stands now; the line it replaced is at the same index only
		// while the file has not changed length, so the before-picture is taken from the span
		// rather than assumed. A model shown the wrong "before" is a model answering a question
		// nobody asked.
		const span = changedSpan(shadow.lines, lines);
		const event: EditEvent = {
			path: relativeOf(document.uri),
			line: pattern.at,
			was: shadow.lines[span?.before.from ?? pattern.at] ?? '',
			now: lines[pattern.at] ?? '',
		};
		this.offerFrom(document, lines, pattern, event, cursor, new Set<number>());

		// The language servers are still thinking. What they underline is the strongest evidence
		// there is that something is now wrong somewhere, so a moment is given to it - but only to
		// re-order what was already found, never to hold up saying anything.
		//
		// Only for a change that can be repeated without asking anybody. Re-ranking a model-backed
		// pattern would mean a second question about a second place, and one burst of typing is
		// worth one question on a model a keystroke is also waiting for.
		const waitMs = mechanical ? this.setting('diagnosticsMs', 600) : 0;
		if (waitMs > 0) {
			setTimeout(() => {
				if (document.isClosed) {
					return;
				}
				const fresh = newProblems(this.problemsAtBurst, problemsNow());
				if (fresh.length === 0) {
					return;
				}
				const lit = new Set(fresh.filter(one => one.path === relativeOf(document.uri)).map(one => one.line - 1));
				if (lit.size > 0) {
					this.offerFrom(document, document.getText().split('\n'), pattern, event, cursor, lit);
				}
			}, waitMs);
		}
	}

	/**
	 * Picks the one place worth pointing at, and announces it.
	 *
	 * Only this file in v1. Another open file is a jump the editor can draw - `uri` on the item is
	 * enough - but it also makes the editor load a text model inside the path that draws, and one
	 * file is where nearly all of the value is.
	 */
	private offerFrom(document: vscode.TextDocument, lines: string[], pattern: ChangePattern, event: EditEvent, cursor: number, lit: ReadonlySet<number>): void {
		const limits = this.limits();
		const found = candidatesFor(pattern, lines, { from: pattern.at, to: pattern.at });
		if (!isWorthJumping(pattern, found, cursor, limits)) {
			return;
		}
		const ranked = rankCandidates(found, cursor, lit);

		if (pattern.kind === 'rename' || pattern.kind === 'literal') {
			const candidate = ranked.find(one => one.line !== cursor && this.canWrite(one, pattern));
			if (!candidate) {
				return;
			}
			// The item replaces the candidate's own span and nothing else, so what goes in it is
			// the pattern's new text - no arithmetic over the line. An earlier version rebuilt the
			// whole line and sliced the span back out of it, and got the slice wrong: in a real
			// window the third jump of a chain produced `return amount   + owed; + owed;`.
			const was = candidate.before.slice(candidate.column, candidate.column + candidate.length);
			if (was !== pattern.from || was === pattern.to) {
				return;
			}
			this.offer(document, candidate.line, candidate.before, candidate.column, candidate.length, pattern.to, pattern);
			return;
		}

		// Nothing here can be written by substitution, so exactly one place is asked about, once.
		// Asking about the rest of them would turn a burst of typing into a queue of questions on
		// the one model a keystroke also needs.
		const candidate = ranked.find(one => one.line !== cursor);
		if (!candidate || !this.model) {
			return;
		}
		void this.askAbout(document, lines, pattern, event, candidate);
	}

	private async askAbout(
		document: vscode.TextDocument,
		lines: readonly string[],
		pattern: ChangePattern,
		event: EditEvent,
		candidate: Candidate,
	): Promise<void> {
		const around = this.model!.contextLines();
		// What the file was when the question went out. A cached answer comes back in the same tick
		// and an asked one a second later, and in that second the reader may have typed, moved,
		// undone or closed the thing being asked about.
		const asked = document.version;
		const answer = await this.model!.ask(pattern, event, {
			path: relativeOf(document.uri),
			before: lines.slice(Math.max(0, candidate.line - around), candidate.line),
			region: candidate.before,
			after: lines.slice(candidate.line + 1, candidate.line + 1 + around),
			line: candidate.line,
		}, vscode.workspace.workspaceFolders?.[0]?.name ?? 'workspace');

		// Everything is asked again, because a second of thinking is long enough for all of it to
		// have stopped being true.
		if (!answer || document.isClosed || document.version !== asked) {
			return;
		}
		if (this.reviewing() || this.window.resting(Date.now())) {
			return;
		}
		if (document.getText().split('\n')[candidate.line] !== candidate.before) {
			return;
		}
		this.offer(document, candidate.line, candidate.before, answer.column, answer.length, answer.text, pattern);
	}

	private limits(): Limits {
		return {
			maxCandidates: this.setting('maxCandidates', 20),
			shortName: SHORT_NAME,
			shortNameCandidates: this.setting('shortNameCandidates', 2),
			minLength: 3,
		};
	}

	private canWrite(candidate: Candidate, pattern: ChangePattern): boolean {
		return applyPattern(candidate.before, candidate.column, pattern) !== undefined;
	}

	private offer(
		document: vscode.TextDocument,
		line: number,
		before: string,
		column: number,
		length: number,
		replacement: string,
		pattern: ChangePattern,
	): void {
		const proposal: Proposal = {
			id: `nexus-next-edit:${this.announced + 1}`,
			uri: document.uri, line, before, column, length, replacement, pattern, origin: pattern.at,
		};
		if (this.proposal
			&& this.proposal.uri.toString() === proposal.uri.toString()
			&& this.proposal.line === proposal.line
			&& this.proposal.column === proposal.column) {
			return; // the same place as before; announcing it again would only make the editor ask again
		}
		this.proposal = proposal;
		this.announced++;
		this.found.fire(String(this.announced));
	}

	/**
	 * Takes the offer back.
	 *
	 * `tell` says whether the editor has to be told. It does when something is on screen - the only
	 * way to clear an inline edit from here is to make the editor ask again and answer with nothing
	 * - and it does not when the offer was never drawn, where announcing would buy a pointless
	 * round trip on every keystroke.
	 */
	private forget(tell = false): void {
		if (!this.proposal) {
			return;
		}
		this.proposal = undefined;
		if (tell) {
			this.announced++;
			this.found.fire(String(this.announced));
		}
	}

	private remember(document: vscode.TextDocument): void {
		if (!this.worthWatching(document)) {
			return;
		}
		const key = document.uri.toString();
		this.shadows.set(key, { lines: document.getText().split('\n'), version: document.version });
		const at = this.recent.indexOf(key);
		if (at >= 0) {
			this.recent.splice(at, 1);
		}
		this.recent.unshift(key);
		while (this.recent.length > REMEMBERED_DOCUMENTS) {
			const dropped = this.recent.pop();
			if (dropped) {
				this.shadows.delete(dropped);
			}
		}
	}

	private worthWatching(document: vscode.TextDocument): boolean {
		return (document.uri.scheme === 'file' || document.uri.scheme === 'untitled')
			&& document.lineCount <= MOST_LINES;
	}

	private enabled(document: vscode.TextDocument): boolean {
		const settings = vscode.workspace.getConfiguration('nexusAi');
		if (!settings.get<boolean>('nextEdit.enabled', true)) {
			return false;
		}
		const per = settings.get<Record<string, boolean>>('nextEdit.enable');
		const language = document.languageId;
		if (per && typeof per[language] === 'boolean') {
			return per[language];
		}
		return per?.['*'] !== false;
	}

	private setting<T>(name: string, fallback: T): T {
		return vscode.workspace.getConfiguration('nexusAi').get<T>(`nextEdit.${name}`, fallback);
	}

	private minRate(): number {
		return this.setting('minAcceptRate', 0.2);
	}

	dispose(): void {
		this.stopBurst();
		this.found.dispose();
		this.changed.dispose();
	}
}

/** Every problem the editor currently knows about, as the pure side understands one. */
function problemsNow(): Problem[] {
	const out: Problem[] = [];
	for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
		const path = relativeOf(uri);
		for (const one of diagnostics) {
			out.push({
				path,
				line: one.range.start.line + 1,
				severity: severityOf(one.severity),
				message: one.message,
				source: one.source,
				code: typeof one.code === 'object' ? String(one.code.value) : one.code === undefined ? undefined : String(one.code),
			});
		}
	}
	return out;
}

function relativeOf(uri: vscode.Uri): string {
	return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
}
