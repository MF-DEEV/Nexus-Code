/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// "Map this file into nodes" — the model proposes where a file's parts begin and end, and the
// editor collapses them once a human agrees. Nothing touches the file until Apply, and the
// model is never asked for ports: those are computed from the real code by the editor.

import * as vscode from 'vscode';
import { NodeProposal, numberLines, parseProposals, PROPOSAL_SCHEMA } from './pure/proposal';
import { ModelProvider } from './providers/modelProvider';

const FILE_BUDGET_CHARS = 12000;
const MAP_TIMEOUT_MS = 60000;
/** Room for the sixteen parts the schema allows: measured at about 32 tokens a part, laid out. */
const MAP_MOST_TOKENS = 768;

interface INodeCodeCreateSpec {
	readonly startLineNumber: number;
	readonly endLineNumber: number;
	readonly name?: string;
}

interface INodeCodeCreateResult {
	readonly created: readonly string[];
	readonly rejected: readonly { readonly index: number; readonly reason: string }[];
}

const SYSTEM_PROMPT = `You are shown a source file with every line numbered.
Name the meaningful parts of it — a function, a setup block, a cleanup block — and give the first
and last line of each. Reply with JSON only.

Rules:
- startLine and endLine are the numbers shown in the file, and endLine must be at least startLine + 1. A single line is never a part.
- Parts must not overlap.
- Name each part for what it does, in a few words. Do not describe the syntax.
- Prefer a handful of real parts over chopping the file up. If the file has no natural parts, reply with an empty list.`;

async function proposeNodes(provider: ModelProvider, model: string, document: vscode.TextDocument, signal: AbortSignal): Promise<NodeProposal[]> {
	const { content, truncatedAt } = numberLines(document.getText(), FILE_BUDGET_CHARS);
	const reply = await provider.complete(
		model,
		[
			{ role: 'system', content: SYSTEM_PROMPT },
			{ role: 'user', content },
		],
		signal,
		{ json: PROPOSAL_SCHEMA as unknown as Record<string, unknown>, temperature: 0, maxTokens: MAP_MOST_TOKENS, timeoutMs: MAP_TIMEOUT_MS },
	);
	return parseProposals(reply, truncatedAt ?? document.lineCount);
}

/** Shows what the model suggested and lets the user choose which parts to collapse. */
async function pickProposals(document: vscode.TextDocument, proposals: NodeProposal[]): Promise<NodeProposal[] | undefined> {
	const items = proposals.map(proposal => ({
		label: proposal.name,
		description: `lines ${proposal.startLineNumber}-${proposal.endLineNumber}`,
		detail: document.lineAt(proposal.startLineNumber - 1).text.trim().slice(0, 80),
		picked: true,
		proposal,
	}));

	const chosen = await vscode.window.showQuickPick(items, {
		title: `Map ${document.fileName.split(/[\\/]/).pop()} into nodes`,
		placeHolder: 'Nothing changes until you confirm',
		canPickMany: true,
	});
	return chosen?.map(item => item.proposal);
}

export async function mapFileIntoNodes(provider: ModelProvider, resolveModel: () => Promise<string | undefined>): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		void vscode.window.showInformationMessage('Open a file first — there is nothing to map.');
		return;
	}

	const model = await resolveModel();
	if (!model) {
		void vscode.window.showWarningMessage('No local model is available, so the file cannot be mapped.');
		return;
	}

	const document = editor.document;
	const controller = new AbortController();
	let proposals: NodeProposal[];
	try {
		proposals = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `Nexus AI is reading ${document.fileName.split(/[\\/]/).pop()}`, cancellable: true },
			(_progress, token) => {
				token.onCancellationRequested(() => controller.abort());
				return proposeNodes(provider, model, document, controller.signal);
			},
		);
	} catch (error) {
		void vscode.window.showWarningMessage(`Nexus AI could not read that file: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}

	if (proposals.length === 0) {
		void vscode.window.showInformationMessage('Nexus AI found no parts worth collapsing in this file.');
		return;
	}

	const chosen = await pickProposals(document, proposals);
	if (!chosen?.length) {
		return; // dismissed, and nothing was touched
	}

	const specs: INodeCodeCreateSpec[] = chosen.map(proposal => ({
		startLineNumber: proposal.startLineNumber,
		endLineNumber: proposal.endLineNumber,
		name: proposal.name,
	}));

	// The editor validates again and applies all of them or none.
	const result = await vscode.commands.executeCommand<INodeCodeCreateResult>(
		'nexus.nodeCode.create', document.uri.toString(), specs);

	if (!result || result.created.length === 0) {
		const reason = result?.rejected[0]?.reason ?? 'the editor refused the request';
		void vscode.window.showWarningMessage(`No nodes were created: ${reason}`);
		return;
	}

	// Creating a node is not a text edit, so it is on no undo stack of its own.
	const undo = await vscode.window.showInformationMessage(
		`Collapsed ${result.created.length} ${result.created.length === 1 ? 'part' : 'parts'} of ${document.fileName.split(/[\\/]/).pop()}.`,
		'Undo');
	if (undo === 'Undo') {
		await vscode.commands.executeCommand('nexus.nodeCode.remove', document.uri.toString(), result.created);
	}
}
