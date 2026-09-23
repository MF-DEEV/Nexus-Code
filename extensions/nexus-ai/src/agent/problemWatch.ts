/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The one place that asks the editor what is currently underlined in red.
//
// `vscode.languages.getDiagnostics()` is an in-memory read of what every language server has
// already said, so taking it costs nothing and may be taken as often as anybody likes. What it is
// not is instant: a server is told about a change and answers a moment later, and asking in that
// moment gets the answer to the previous question. Everything awkward in this file is that.
//
// **The wait has to start before the change, not after it.** A subscription set up after the edit
// has already missed the event it is waiting for on a fast server, and then waits the whole
// timeout for a second one that never comes. So `begin()` is called first and hands back something
// to ask afterwards.
//
// **A language server only checks files that are open in a tab.** Not files that are open: files
// that are in a *tab*. `vscode.workspace.openTextDocument` is not enough, and this is the finding
// the whole feature turns on. It is written down in the TypeScript extension this product ships,
// in as many words - `bufferSyncSupport.ts`, `shouldValidate`:
//
//     if (!this.client.configuration.enableProjectDiagnostics && !this._tabResources.has(...)) {
//         // Only validate resources that are showing to the user
//         return false;
//     }
//
// Measured before that was read, on a file with a plain type error in it and eight seconds of
// waiting: `get_problems` answered **"No problems in src/tax.ts"**, and the model went on to run
// the tests, watch them pass, and report the code was fine. A false clean bill of health is worse
// than having no feature at all. So a file this asks about is put in a tab first - as a preview,
// without taking focus, which is also the tab the reader would want open while an agent changes
// their code. It is the same limitation Copilot's own `get_errors` has and has an open bug for.
//
// The other half of the same rule: the before-picture must be taken *after* the file is in a tab.
// Putting it there is what makes its errors appear for the first time; snapshot any earlier and
// every error the file already had is reported as something this edit caused.
//
// **The cascade is the interesting half.** An edit that deletes an export breaks the files that
// imported it, and those are different files, so the settle waits on any diagnostics change rather
// than only the edited file's. It is the same reason the snapshot is the whole workspace and not
// one file.

import * as vscode from 'vscode';
import { codeOf, contextRange, newProblems, oneLine, Problem, severityOf, tidyLine } from '../pure/diagnostics';

/** How long after the last thing a language server said before we take it as having finished. */
const QUIET_MS = 250;

/** How often the settle looks. Small enough not to add much to the wait, large enough to be free. */
const TICK_MS = 40;

/**
 * How long a file asked about by name may take to be looked at for the first time.
 *
 * Longer than the wait after a change, and deliberately not a setting: this is a **language server
 * starting**, which for TypeScript means spawning `tsserver` and loading the project, and it is
 * paid once per session rather than once per call. Every later ask short-circuits, because by then
 * the editor already has something to say about the file. The alternative - the same second and a
 * half a change gets - is what produced a confident "no problems" about a file that did not
 * compile, measured in a real window.
 */
const COLD_MS = 8000;

/** Quiet after any server has spoken before taking them all as having finished. */
const AWAKE_MS = 400;

/**
 * One file's diagnostics, as this product talks about them.
 *
 * A severity outside the four the editor defines becomes `info` rather than nothing: an unknown
 * severity that reads as `undefined` sorts by `NaN`, is dropped by `onlyErrors`, counts as nothing
 * in the tally and still prints a row - present in the list and absent from the count, which is a
 * worse answer than calling it a note.
 */
function at(path: string, diagnostics: readonly vscode.Diagnostic[]): Problem[] {
	return diagnostics.map(one => {
		const code = codeOf(one.code);
		return {
			path,
			line: one.range.start.line + 1,
			severity: severityOf(one.severity),
			message: oneLine(one.message),
			...(one.source ? { source: one.source } : {}),
			...(code ? { code } : {}),
		};
	});
}

/**
 * Whether this tab is what makes the editor look at that file.
 *
 * A diff counts, and it has to: this product opens its own multi-file diff over a checkpoint, and
 * a file judged not-in-a-tab because it is only in one buys the whole cold budget on every single
 * call rather than once.
 */
function inTab(tab: vscode.Tab, uri: vscode.Uri): boolean {
	const wanted = uri.toString();
	const input = tab.input;
	if (input instanceof vscode.TabInputText) {
		return input.uri.toString() === wanted;
	}
	if (input instanceof vscode.TabInputTextDiff) {
		return input.original.toString() === wanted || input.modified.toString() === wanted;
	}
	return false;
}

/** Watching one change go by. Made before the change, asked after it, and disposed either way. */
export interface ProblemProbe {
	/** What the change left behind that was not there before. Disposes the watch. */
	since(waitMs: number, signal?: AbortSignal): Promise<Problem[]>;
	/** For the paths that never get as far as making a change. */
	dispose(): void;
}

export class ProblemWatch {

	/** Every problem the editor is showing right now, anywhere in the workspace. */
	all(): Problem[] {
		const found: Problem[] = [];
		for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
			const path = this.pathOf(uri);
			if (path !== undefined) {
				found.push(...at(path, diagnostics));
			}
		}
		return found;
	}

	/**
	 * Every problem the editor is showing in any folder of the workspace, and where each file is.
	 *
	 * `all()` is the agent's view - the first folder, the one it may write to - and that is wrong for
	 * `@problems`, which asks what is on screen: an error in the second folder of two would be
	 * dropped and the model told the editor shows nothing. So this counts every folder, names a path
	 * with its folder where there is more than one (two roots can hold the same `src/x.ts`), and
	 * hands back where each path lives so the lines quoted come out of the right file.
	 */
	everywhere(): { readonly problems: Problem[]; readonly where: ReadonlyMap<string, vscode.Uri> } {
		const several = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
		const problems: Problem[] = [];
		const where = new Map<string, vscode.Uri>();
		for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
			if (uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(uri)) {
				continue;
			}
			const path = vscode.workspace.asRelativePath(uri, several).replace(/\\/g, '/');
			where.set(path, uri);
			problems.push(...at(path, diagnostics));
		}
		return { problems, where };
	}

	/**
	 * Start watching. Everything after this that a language server says is a candidate for having
	 * been caused by whatever happens next.
	 */
	begin(): ProblemProbe {
		const before = this.all();
		let last = 0;
		const listening = vscode.languages.onDidChangeDiagnostics(() => { last = Date.now(); });
		let done = false;
		const dispose = () => {
			if (!done) {
				done = true;
				listening.dispose();
			}
		};
		return {
			dispose,
			since: async (waitMs: number, signal?: AbortSignal): Promise<Problem[]> => {
				try {
					// A quarter of a second after the last thing anybody said, so the usual cost is
					// whatever the type-checker actually took rather than a flat sleep - which is
					// either too short on a big project, where it quietly turns the feature off, or
					// too long on every edit in a small one.
					await this.poll(waitMs, () => last > 0 && Date.now() - last >= QUIET_MS, signal);
				} finally {
					dispose();
				}
				return await this.withContext(newProblems(before, this.all()));
			},
		};
	}

	/**
	 * What the editor says about one file, or about everything.
	 *
	 * A file that is asked about by name is opened first, because a server that has never been
	 * shown a file has nothing to say about it and "nothing to say" and "nothing wrong" would then
	 * be the same answer.
	 */
	async look(path: string | undefined, waitMs: number, signal?: AbortSignal): Promise<Problem[] | undefined> {
		if (!path) {
			return await this.withContext(this.all());
		}
		const uri = this.uriOf(path);
		// Nothing, not an empty list. "The editor could not look at this" and "the editor sees
		// nothing wrong with this" are different facts, and a caller that cannot tell them apart
		// reports the first as the second - which is the one answer this whole file exists to
		// stop the model being given.
		if (!uri || !await this.attend(uri, waitMs, signal)) {
			return undefined;
		}
		// Asked for by uri rather than by filtering everything on the path text. The model writes
		// `src//checkout.ts` and `src/./checkout.ts`, both of which resolve to the right file and
		// neither of which is the string `asRelativePath` hands back - so a filter on the spelling
		// finds nothing and answers "no problems" about a file that does not compile.
		return await this.withContext(at(path, vscode.languages.getDiagnostics(uri)));
	}

	/**
	 * Puts a file where the language servers will look at it, and waits until they have.
	 *
	 * The tab is a **preview** and does not take the focus, so it behaves the way clicking once in
	 * the file tree behaves: the next preview replaces it rather than stacking up, and whatever the
	 * reader was typing in keeps the caret. A file that is already in a tab is left alone.
	 */
	async attend(uri: vscode.Uri, waitMs: number, signal?: AbortSignal): Promise<boolean> {
		let opened: boolean;
		try {
			opened = await this.show(uri);
		} catch {
			// Binary, too large, deleted since it was read, or refused by whatever owns it. The
			// caller has to say so rather than call it clean.
			return false;
		}
		// The long wait is only for a file the editor is looking at for the first time, because
		// that is the one that may be waiting on a language server to start. A file that was
		// already in a tab has already had its chance, and measured in a real window, giving one
		// the cold budget put a flat eight seconds in front of every clean answer. Nought stays
		// nought either way: the setting says it turns the waiting off, so it turns it off here
		// as well as after a change.
		await this.spoken(uri, waitMs <= 0 ? 0 : (opened ? Math.max(waitMs, COLD_MS) : waitMs), signal);
		return true;
	}

	/**
	 * In a tab, because that is the whole of what "the editor is looking at this file" means.
	 * Answers whether it had to be put there, which is the same question as whether anything has
	 * looked at it yet.
	 */
	async show(uri: vscode.Uri): Promise<boolean> {
		const already = vscode.window.tabGroups.all.some(group => group.tabs.some(tab => inTab(tab, uri)));
		if (already) {
			return false;
		}
		await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
		return true;
	}

	/**
	 * Waits until some language server has said something about this file.
	 *
	 * The first version of this skipped the wait for a document that was already in
	 * `workspace.textDocuments`, on the reasoning that an open file has already been analysed.
	 * Measured in a real window, that is false and expensively so: the panel's own context
	 * gatherer opens the file the question names a moment before the run starts, so by the time
	 * the agent asked, the document was open, nothing had been analysed, and `get_problems`
	 * answered "No problems in src/discount.ts" **in 1ms**, about a file with a type error in it.
	 *
	 * So it waits for the file itself to be spoken about, and gives up on four grounds, each of
	 * which is a different way of already knowing the answer:
	 *  - the editor already has something to say about this file, so there is nothing to wait for;
	 *  - a server has just reported on this file, which is the answer arriving;
	 *  - some server has spoken and then gone quiet, so they are awake and have said their piece -
	 *    which is what covers a clean file, if reporting one produces no event of its own;
	 *  - the time is up.
	 */
	private async spoken(uri: vscode.Uri, waitMs: number, signal?: AbortSignal): Promise<void> {
		if (waitMs <= 0 || vscode.languages.getDiagnostics(uri).length > 0) {
			return;
		}
		let heard = false;
		let last = 0;
		const listening = vscode.languages.onDidChangeDiagnostics(event => {
			last = Date.now();
			heard = heard || event.uris.some(one => one.toString() === uri.toString());
		});
		try {
			await this.poll(waitMs, () => heard || (last > 0 && Date.now() - last >= AWAKE_MS), signal);
		} finally {
			listening.dispose();
		}
	}

	/**
	 * Polls until it has its answer, the time is up, or the reader pressed Stop.
	 *
	 * The signal is not a nicety. Without it, Stop on an agent that is part-way through the cold
	 * wait does nothing for eight seconds, because the loop only looks at the signal again once
	 * the tool has returned - which is the shape of a bug this product has already had once, where
	 * Stop reached a call waiting to be approved and nothing else.
	 */
	private poll(waitMs: number, done: () => boolean, signal?: AbortSignal): Promise<void> {
		return new Promise<void>(resolve => {
			const started = Date.now();
			const finish = () => {
				clearInterval(tick);
				signal?.removeEventListener('abort', finish);
				resolve();
			};
			const tick = setInterval(() => {
				if (done() || Date.now() - started >= waitMs) {
					finish();
				}
			}, TICK_MS);
			signal?.addEventListener('abort', finish, { once: true });
			if (signal?.aborted) {
				finish();
			}
		});
	}

	/**
	 * The code each problem is about. Only for problems somebody is going to read - `@problems` in
	 * the composer calls this on the few it will send, never on everything the workspace is showing.
	 */
	async withContext(problems: readonly Problem[], where?: ReadonlyMap<string, vscode.Uri>): Promise<Problem[]> {
		const documents = new Map<string, vscode.TextDocument | undefined>();
		const out: Problem[] = [];
		for (const problem of problems) {
			if (!documents.has(problem.path)) {
				documents.set(problem.path, await this.documentOf(problem.path, where));
			}
			const document = documents.get(problem.path);
			if (!document) {
				out.push(problem);
				continue;
			}
			const range = contextRange(problem.line, document.lineCount);
			if (!range) {
				out.push(problem);
				continue;
			}
			const lines: string[] = [];
			for (let at = range.from; at <= range.to; at++) {
				lines.push(tidyLine(document.lineAt(at - 1).text));
			}
			out.push({ ...problem, context: { from: range.from, lines } });
		}
		return out;
	}

	private async documentOf(path: string, where?: ReadonlyMap<string, vscode.Uri>): Promise<vscode.TextDocument | undefined> {
		const uri = where?.get(path) ?? this.uriOf(path);
		if (!uri) {
			return undefined;
		}
		try {
			return await vscode.workspace.openTextDocument(uri);
		} catch {
			return undefined;
		}
	}

	private uriOf(path: string): vscode.Uri | undefined {
		const root = vscode.workspace.workspaceFolders?.[0];
		return root ? vscode.Uri.joinPath(root.uri, ...path.split('/').filter(part => part && part !== '.')) : undefined;
	}

	/**
	 * The path relative to the folder this agent works in, or nothing.
	 *
	 * The **first** folder, matching `EditService` and `safety.insideWorkspace`: everything this
	 * extension writes is resolved against that one, so a problem anywhere else is one the agent
	 * could not act on anyway. It also has to be that one for the paths to round-trip. Counting
	 * every root would produce `src/x.ts` for a file in each of two folders - one path, resolving
	 * to the first folder's file whichever it came from, so an error genuinely new in the second
	 * cancels against an identical one that was always in the first, and the context lines quoted
	 * come out of the wrong file.
	 *
	 * Everything else the editor keeps diagnostics for - an output channel, a settings document,
	 * a file in another window's folder - is not something this agent can be asked to fix.
	 */
	private pathOf(uri: vscode.Uri): string | undefined {
		const root = vscode.workspace.workspaceFolders?.[0];
		if (uri.scheme !== 'file' || !root) {
			return undefined;
		}
		const path = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
		return vscode.workspace.getWorkspaceFolder(uri)?.index === root.index ? path : undefined;
	}
}
