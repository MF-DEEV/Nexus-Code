/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The lightbulb on a problem: Fix with Nexus AI, and Explain with Nexus AI.
//
// Neither of them is new. Fixing is the prompt bar - the same streaming into the file, the same
// Accept and Reject - opened over the function the problem is in, with the problem as its sentence.
// Explaining is the panel, asked a question the reader did not have to write. What is here is only
// the way in: the rows in the menu, and the two commands they run. Every decision about which
// problems, which lines and which words is in `pure/problemActions.ts`, where a test can reach it.
//
// The rows cost nothing to offer. Reading the outline and building the sentence wait until one of
// them is chosen, because the lightbulb asks for its rows every time the caret lands on a squiggle
// and a menu that waits on a language server is one that appears late or not at all.

import * as vscode from 'vscode';
import { pinnedFile, READABLE } from './addToChat';
import { ChatViewProvider } from './chatViewProvider';
import { OutlineRow, outlineOf } from './contextGatherer';
import { InlinePromptService } from './inlinePrompt';
import { codeOf, oneLine, severityOf } from './pure/diagnostics';
import { actionLabel, explainProblemQuestion, explainRegion, fixable, fixInstruction, fixLimits, fixRegion, Lines, Limits, offered, OutlineSpan, ProblemAt, problemFrom, problemLines, Sized } from './pure/problemActions';

/**
 * Where the rows are offered: every scheme the panel can read a file back out of, except a notebook
 * cell. A cell is not something the editor can be opened on by itself, so the bar has nowhere to go.
 */
const SCHEMES = [...READABLE].filter(scheme => scheme !== 'vscode-notebook-cell');

/**
 * How long a fix waits for the outline before taking the problem's own lines instead. The reader has
 * just clicked and is watching for the bar; a language server that is still starting is not a reason
 * for nothing to happen.
 */
const OUTLINE_PATIENCE_MS = 1500;

export function registerProblemActions(inlinePrompt: InlinePromptService, panel: ChatViewProvider): vscode.Disposable[] {
	return [
		vscode.languages.registerCodeActionsProvider(
			SCHEMES.map(scheme => ({ scheme })),
			new ProblemActions(inlinePrompt),
			{ providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		vscode.commands.registerCommand('nexusAi.fixProblem', (problem?: unknown) => fixProblem(inlinePrompt, problem)),
		vscode.commands.registerCommand('nexusAi.explainProblem', (problem?: unknown) => explainProblem(panel, problem)),
	];
}

class ProblemActions implements vscode.CodeActionProvider {

	constructor(private readonly inlinePrompt: InlinePromptService) { }

	async provideCodeActions(document: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext, token: vscode.CancellationToken): Promise<vscode.CodeAction[]> {
		if (context.diagnostics.length === 0) {
			return [];
		}
		// Asked for one kind of action only - organise imports, fix all on save - and a question to
		// a model is not that kind.
		if (context.only && !vscode.CodeActionKind.QuickFix.intersects(context.only)) {
			return [];
		}
		if (!vscode.workspace.getConfiguration('nexusAi').get<boolean>('problemActions.enabled', true)) {
			return [];
		}
		// Not offered where nothing would answer: a row that opens a bar saying no model is
		// installed is a row that should not have been there. The same test the bar makes.
		if (!await this.inlinePrompt.ready() || token.isCancellationRequested) {
			return [];
		}

		const { path } = pinnedFile(document.uri);
		const chosen = offered(context.diagnostics.map(diagnostic => ({ diagnostic, problem: problemAt(document.uri, path, diagnostic) })), one => one.problem);
		// A file nobody may write to can still be explained; it cannot be fixed in place.
		const writable = vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) !== false;
		const limits = limitsNow();

		// Each problem's two rows together. The order is the editor's to decide in the end - it puts the
		// language server's own fixes first and sorts the rest by the problem they are about - so this is
		// only the order it is handed them in, which is the order it keeps: seen in a running window as
		// fix, explain, fix, explain for two problems on one line.
		return chosen.flatMap(one => {
			const label = actionLabel(one.problem.message, one.problem.severity);
			const explain = action(vscode.l10n.t('Explain with Nexus AI: {0}', label), 'nexusAi.explainProblem', one.diagnostic, one.problem);
			return writable && fixable(sized(document, problemLines(one.problem)), limits)
				? [action(vscode.l10n.t('Fix with Nexus AI: {0}', label), 'nexusAi.fixProblem', one.diagnostic, one.problem), explain]
				: [explain];
		});
	}
}

/**
 * One row. Never preferred: "Auto Fix" and fix-on-save take the preferred quick fix without asking,
 * and a question to a model is not something to be asked without anybody choosing it.
 */
function action(title: string, command: string, diagnostic: vscode.Diagnostic, problem: ProblemAt): vscode.CodeAction {
	const one = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
	one.diagnostics = [diagnostic];
	one.isPreferred = false;
	one.command = { command, title, arguments: [problem] };
	return one;
}

function problemAt(uri: vscode.Uri, path: string, diagnostic: vscode.Diagnostic): ProblemAt {
	const code = codeOf(diagnostic.code);
	const { start, end } = diagnostic.range;
	return {
		uri: uri.toString(),
		path,
		start: { line: start.line, character: start.character },
		end: { line: end.line, character: end.character },
		severity: severityOf(diagnostic.severity),
		message: oneLine(diagnostic.message),
		...(diagnostic.source ? { source: diagnostic.source } : {}),
		...(code ? { code } : {}),
	};
}

/**
 * The bar, opened over the function the problem is in, asking for it to be fixed.
 *
 * The lines are worked out against the document as it is now rather than as it was when the row was
 * drawn, and the outline is asked for only now, for the same reason: the row may have been on screen
 * for a while, and a region worked out then is about a file that has since moved.
 */
async function fixProblem(inlinePrompt: InlinePromptService, argument: unknown): Promise<void> {
	const problem = problemFrom(argument);
	const document = problem ? await openDocument(problem) : undefined;
	if (!problem || !document) {
		return;
	}
	const lines = problemLines(problem);
	const region = fixRegion(sized(document, lines), spansOf(document, await outlineOf(document.uri, OUTLINE_PATIENCE_MS)), limitsNow());
	if (!region) {
		// Only reachable from a row drawn before the problem grew, or before the reply was allowed
		// fewer tokens, since a problem this big is not offered a fix at all. Said rather than
		// silently doing nothing.
		void vscode.window.showInformationMessage(vscode.l10n.t('This problem covers more code than a fix can rewrite in place. Use Explain with Nexus AI instead.'));
		return;
	}
	await inlinePrompt.ask({
		resource: problem.uri,
		startLine: region.start,
		endLine: region.end,
		instruction: fixInstruction(problem, lineText(document, lines.start), spanText(document, problem), region.end - region.start + 1),
	});
}

/**
 * A question to the panel, with the lines it is about pinned beside it and answered in Chat whatever
 * the panel is in: an explanation is not permission to change anything.
 */
async function explainProblem(panel: ChatViewProvider, argument: unknown): Promise<void> {
	const problem = problemFrom(argument);
	const document = problem ? await openDocument(problem) : undefined;
	if (!problem || !document) {
		return;
	}
	const lines = explainRegion(sized(document, problemLines(problem)), spansOf(document, await outlineOf(document.uri, OUTLINE_PATIENCE_MS)), limitsNow());
	await panel.ask(explainProblemQuestion(problem), {
		pinned: [{ uri: problem.uri, path: problem.path, start: lines.start, end: lines.end }],
		mode: 'chat',
	});
}

async function openDocument(problem: ProblemAt): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(vscode.Uri.parse(problem.uri, true));
	} catch {
		void vscode.window.showInformationMessage(vscode.l10n.t('Nexus AI cannot read {0} any more.', problem.path));
		return undefined;
	}
}

/** One line of the file as it is now, or nothing where the file no longer reaches that far. */
function lineText(document: vscode.TextDocument, line: number): string {
	return line >= 1 && line <= document.lineCount ? document.lineAt(line - 1).text : '';
}

/** What the problem is drawn under, where that is on one line. Across lines it is not worth naming. */
function spanText(document: vscode.TextDocument, problem: ProblemAt): string {
	if (problem.start.line !== problem.end.line) {
		return '';
	}
	const range = document.validateRange(new vscode.Range(problem.start.line, problem.start.character, problem.end.line, problem.end.character));
	return document.getText(range).trim();
}

/**
 * How big a region a fix may be handed now: the fixed number of lines, and what fits in the reply
 * the bar will accept - a reply that repeats the region has to have room to finish.
 */
function limitsNow(): Limits {
	return fixLimits(vscode.workspace.getConfiguration('nexusAi').get<number>('inlinePrompt.maxTokens', 2048));
}

/** Lines, with how many characters they come to in the document as it is. */
function sized(document: vscode.TextDocument, lines: Lines): Sized {
	const last = Math.min(Math.max(lines.end, 1), document.lineCount);
	const first = Math.min(Math.max(lines.start, 1), last);
	const range = new vscode.Range(first - 1, 0, last - 1, document.lineAt(last - 1).text.length);
	return { start: lines.start, end: lines.end, chars: document.offsetAt(range.end) - document.offsetAt(range.start) };
}

/** The outline, flattened to the lines each declaration covers, how big it is and what kind of thing it is. */
function spansOf(document: vscode.TextDocument, rows: readonly OutlineRow[]): OutlineSpan[] {
	const spans: OutlineSpan[] = [];
	for (const row of rows) {
		const range = row.range ?? row.location?.range;
		if (range) {
			spans.push({ ...sized(document, { start: range.start.line + 1, end: range.end.line + 1 }), kind: kindOf(row.kind) });
		}
		if (row.children?.length) {
			spans.push(...spansOf(document, row.children));
		}
	}
	return spans;
}

function kindOf(kind: vscode.SymbolKind | undefined): OutlineSpan['kind'] {
	switch (kind) {
		case vscode.SymbolKind.Function:
		case vscode.SymbolKind.Method:
		case vscode.SymbolKind.Constructor:
		case vscode.SymbolKind.Operator:
			return 'callable';
		case vscode.SymbolKind.Variable:
		case vscode.SymbolKind.Constant:
		case vscode.SymbolKind.Property:
		case vscode.SymbolKind.Field:
			return 'value';
		default:
			return 'other';
	}
}
