/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// "Change this function" - the model proposes changes to a function's graph rather than writing
// code into the file, and the Blueprint puts every one of them through the same planner a human
// gesture goes through before anything is applied.
//
// The model is never asked for a node or a pin. It gets the function with its lines numbered and
// answers in line numbers and expressions it can see; pure code resolves those against the real
// drawing. A line it invented resolves to nothing, and an expression that is not there matches
// nothing, so the worst a confused reply can do is produce a list a person then declines.

import * as vscode from 'vscode';
import { BlueprintDto, ChangeVerdictDto } from './api/nexusBlueprint';
import { describeBlueprintUnavailable, getBlueprintApi } from './blueprintBridge';
import { CHANGE_SCHEMA, numberedFunction, resolveChanges } from './pure/blueprintChange';
import { ModelProvider } from './providers/modelProvider';

const FUNCTION_BUDGET_CHARS = 8000;
/** No more than this many of the editor's problems go with a request; past it they are noise. */
const PROBLEMS_SHOWN = 12;
const CHANGE_TIMEOUT_MS = 90000;
/**
 * Room for the twelve changes the schema allows. Measured against `qwen2.5-coder:7b`: twelve
 * comments in 270 to 311 tokens, and 437 to 500 when asked for comments near the 200 characters
 * that are kept of one - with a `setValue` carrying a `find` besides its text, twelve long ones
 * reach about a thousand. What this stops is a model going round inside one string, which the
 * schema does not bound; a list cut short by it does not parse, so it sits well above an answer.
 */
const CHANGE_MOST_TOKENS = 1536;

const SYSTEM_PROMPT = `You are changing one function, shown to you with every line numbered.
Answer with JSON only: a list of changes, each naming a line of the function.

You are changing this one function only. You cannot add a new function, rename it, or touch
anything outside it. If what is asked for cannot be done inside this function, answer with an
empty list.

The operations are:
- setValue: replace one expression on a line. "find" must be one of the values listed for that line, copied exactly; "text" is what to put there.
- replace: write the whole statement on a line again. "text" is the complete new statement. Use it only where one value cannot say the change.
- comment: set the comment on a line. "text" is the comment, without slashes. An empty text clears it.
- insertAfter: add a statement after a line. "text" is the whole statement, ending in a semicolon. After the function's own line it goes first in the body.
- remove: delete the statement on a line.
- moveAfter: move the statement on "line" to sit after "afterLine".
- addElse: give the branch on a line an empty else. Only where the line is listed as having no else yet.
- wrap: put the statements from "line" to "toLine" inside a new block. "kind" is one of if, try, forEach, while.

Rules:
- Only use line numbers shown in the function. Never invent one.
- For setValue, "find" must be one of that line's listed values, not the whole statement.
- Asked to explain, describe, document or comment anything, use "comment" - never setValue.
- Asked to fix errors, fix the problems listed under "Problems the editor reports"; each names the line it is on.
- Write comments in the same language the request was written in.
- Change as little as possible. If nothing needs changing, answer with an empty list.
- For wrap, "line" and "toLine" must be whole statements, never half of one; a range covering a branch covers its body too.
- Never rewrite the whole function, and never explain yourself outside the JSON.

Worked examples, for a function whose lines were listed as:
line 4: call charge, values: \`user\`, \`total\`
line 5: return, values: \`total\`

"explain each step" ->
{"changes":[{"op":"comment","line":4,"text":"Takes the money"},{"op":"comment","line":5,"text":"Hands the total back"}]}

"wyjasnij kazdy krok komentarzem" ->
{"changes":[{"op":"comment","line":4,"text":"Pobiera platnosc"},{"op":"comment","line":5,"text":"Zwraca sume"}]}

"charge the discounted total instead" ->
{"changes":[{"op":"setValue","line":4,"find":"total","text":"discounted"}]}

"drop the return" ->
{"changes":[{"op":"remove","line":5}]}

"only charge when there is something to charge" ->
{"changes":[{"op":"wrap","line":4,"toLine":4,"kind":"if"}]}

"guard those two lines against a failure" ->
{"changes":[{"op":"wrap","line":4,"toLine":5,"kind":"try"}]}

With "Problems the editor reports: line 4: Cannot find name 'total'." and the function on line 3,
"fix the errors" ->
{"changes":[{"op":"insertAfter","line":3,"text":"const total = 0;"}]}

"charge twice the total" ->
{"changes":[{"op":"replace","line":4,"text":"charge(user, total * 2);"}]}`;

/** The function the cursor is in, as the Blueprint sees it. */
function functionAt(blueprints: readonly BlueprintDto[], line: number): BlueprintDto | undefined {
	return blueprints
		.filter(blueprint => blueprint.startLine <= line && line <= blueprint.endLine)
		.sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
}

/**
 * What the model is told about the drawing, beyond the source. The values it may change are the
 * only things in backticks, because whatever this text calls a value is what comes back as `find`:
 * a description that reads like prose invites the model to quote the prose.
 */
function describeDrawing(blueprint: BlueprintDto): string {
	return blueprint.nodes
		.map(node => {
			// The function's own line is where a statement goes to be first in the body: an empty
			// function, or one whose fix is a declaration it is missing, has no other line to name.
			if (node.kind === 'entry') {
				return `line ${node.startLine}: the function itself; insertAfter it puts a statement first in the body`;
			}
			const what = node.title === node.kind ? node.kind : `${node.kind} ${node.title}`;
			const values = node.values.map(value => `\`${value.text}\``).join(', ');
			const gives = node.produces.join(', ');
			return `line ${node.startLine}: ${what}`
				+ (values ? `, values: ${values}` : ', no values to change')
				+ (gives ? `, gives: ${gives}` : '')
				// Said out loud because the drawing cannot show it: a branch draws both execution
				// pins whether or not the file writes an else, so without this the model guesses.
				+ (node.hasElse === false ? ', no else yet' : '');
		})
		.join('\n');
}

/** Which function to work on, when the asker already knows - the canvas, for one. */
export interface ChangeTarget {
	readonly uri: string;
	readonly fn: string;
}

/** The function a conversation in the panel is changing, as the panel names it. */
export interface BlueprintTarget extends ChangeTarget {
	/** What it is called, for the chip and the transcript. */
	readonly name: string;
	/** The file, workspace-relative where there is a workspace. */
	readonly path: string;
}

/**
 * Which function is meant: the one the canvas names, or the one the cursor is in. A sentence comes
 * back where there is none, worded for the reader, because each reason is one they can act on.
 */
export async function targetFor(target?: ChangeTarget): Promise<BlueprintTarget | string> {
	const api = await getBlueprintApi();
	if (typeof api === 'string') {
		return describeBlueprintUnavailable(api);
	}
	// Asked from the canvas, the function is already known; asked from the palette, it is whichever
	// one the cursor is in. The canvas has no cursor, which is why it says so itself.
	const editor = vscode.window.activeTextEditor;
	if (!target && !editor) {
		return 'Open a TypeScript or JavaScript file first.';
	}
	const uri = target?.uri ?? editor!.document.uri.toString();
	const blueprints = await api.read(uri);
	// The canvas says which function it means by key, not by name: a file holding several called
	// `constructor` would otherwise send changes meant for one of them to whichever came first.
	const blueprint = target
		? blueprints.find(candidate => candidate.key === target.fn)
		: functionAt(blueprints, editor!.selection.active.line + 1);
	if (!blueprint) {
		return target ? `${target.fn} is no longer in that file.` : 'The cursor is not inside a function that can be drawn.';
	}
	return { uri, fn: blueprint.key, name: blueprint.name, path: vscode.workspace.asRelativePath(vscode.Uri.parse(uri)) };
}

/** What became of one request, said in the words the transcript shows. */
export type Proposal =
	| { readonly ok: true; readonly verdicts: readonly ChangeVerdictDto[]; readonly unresolved: readonly string[] }
	| { readonly ok: false; readonly reason: string };

/**
 * Asks the model for changes to one function and puts them on the canvas for review. Nothing is
 * applied: the canvas lists every proposal with what the planner would do about it, and the reader
 * picks. The verdicts come back as well, so whoever asked can say the same thing where they are.
 */
export async function proposeChanges(provider: ModelProvider, model: string, target: ChangeTarget, instruction: string, signal: AbortSignal): Promise<Proposal> {
	try {
		return await propose(provider, model, target, instruction, signal);
	} catch (error) {
		// The file may have gone, or the function changed shape while the model was answering; the
		// conversation is told rather than left waiting on an answer that will not come.
		return { ok: false, reason: `Nothing could be proposed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** What the editor reports in these lines, as the model is told it: one line each, errors first. */
function problemsIn(uri: string, startLine: number, endLine: number): string {
	const found = vscode.languages.getDiagnostics(vscode.Uri.parse(uri))
		.filter(diagnostic => diagnostic.severity <= vscode.DiagnosticSeverity.Warning
			&& diagnostic.range.start.line + 1 >= startLine && diagnostic.range.start.line + 1 <= endLine)
		.sort((left, right) => left.severity - right.severity || left.range.start.line - right.range.start.line)
		.slice(0, PROBLEMS_SHOWN);
	return found.map(diagnostic => `line ${diagnostic.range.start.line + 1}: ${diagnostic.message.split('\n')[0]}`).join('\n');
}

async function propose(provider: ModelProvider, model: string, target: ChangeTarget, instruction: string, signal: AbortSignal): Promise<Proposal> {
	const api = await getBlueprintApi();
	if (typeof api === 'string') {
		return { ok: false, reason: describeBlueprintUnavailable(api) };
	}
	const blueprint = (await api.read(target.uri)).find(candidate => candidate.key === target.fn);
	if (!blueprint) {
		return { ok: false, reason: `${target.fn} is no longer in that file.` };
	}
	const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
	const source = document.getText(new vscode.Range(
		new vscode.Position(blueprint.startLine - 1, 0),
		new vscode.Position(blueprint.endLine, 0)));

	// Said to the model in the editor's own words, because "fix the errors" is otherwise a guess at
	// which errors: the drawing shows that a node has one, the prompt has to say what it is.
	const problems = problemsIn(target.uri, blueprint.startLine, blueprint.endLine);
	let reply: string;
	try {
		reply = await provider.complete(
			model,
			[
				{ role: 'system', content: SYSTEM_PROMPT },
				{ role: 'user', content: `${instruction.trim()}\n\nThe function:\n${numberedFunction(source, blueprint.startLine, FUNCTION_BUDGET_CHARS)}\n\nWhat each line does:\n${describeDrawing(blueprint)}${problems ? `\n\nProblems the editor reports:\n${problems}` : ''}` },
			],
			signal,
			{ json: CHANGE_SCHEMA as unknown as Record<string, unknown>, temperature: 0, maxTokens: CHANGE_MOST_TOKENS, timeoutMs: CHANGE_TIMEOUT_MS },
		);
	} catch (error) {
		return { ok: false, reason: `Nexus AI could not answer: ${error instanceof Error ? error.message : String(error)}` };
	}

	const { changes, unresolved } = resolveChanges(reply, blueprint, { text: source, startLine: blueprint.startLine });
	if (changes.length === 0) {
		// This changes the function on screen; it cannot write a new one, and saying so is more use
		// than repeating whichever line the model failed to find.
		const detail = unresolved.length
			? ` It asked for ${unresolved.length} thing${unresolved.length === 1 ? '' : 's'} that is not there: ${unresolved[0].reason}.`
			: '';
		return {
			ok: false,
			reason: `Nexus AI proposed no change to ${blueprint.name}.${detail} This changes ${blueprint.name} itself: a value it uses, the order of its statements, a statement added or removed, or the comments on them. It cannot write a new function or touch anything outside this one.`,
		};
	}
	// Judged before the canvas shows them, so the transcript can say the same thing the list does.
	const verdicts = await api.plan(target.uri, blueprint.key, changes);
	// Onto the canvas, where each one is shown with what the planner would do about it. Nothing has
	// touched the file yet, and nothing will until the reader picks.
	await api.review(target.uri, blueprint.key, changes, instruction.trim());
	return { ok: true, verdicts, unresolved: unresolved.map(entry => entry.reason) };
}
