/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// "Filter the graph by describing it" — the milestone where a sentence becomes a view change.
//
// Deliberately a command rather than something every chat turn triggers: measured against a
// local model, one conversational question in three still came back as a filter, and a panel
// that rearranges the graph when you ask it a question is worse than one that never does.

import * as vscode from 'vscode';
import { GraphFilterDto, NexusGraphApi } from './api/nexusGraph';
import { describeGraphUnavailable, getGraphApi } from './graphBridge';
import { extractFilterTerms } from './pure/literalFilter';
import { parseAction, PLAN_SCHEMA } from './pure/plan';
import { ModelProvider } from './providers/modelProvider';

const PLAN_TIMEOUT_MS = 20000;
/** A plan is a handful of terms and a label: measured at 28 to 58 tokens. */
const PLAN_MOST_TOKENS = 256;

/** The model used for planning: the configured one, else whatever is installed. */
export async function resolveModel(provider: ModelProvider): Promise<string | undefined> {
	const configured = vscode.workspace.getConfiguration('nexusAi').get<string>('plan.model', '').trim();
	if (configured) {
		return configured;
	}
	try {
		return (await provider.listModels())[0]?.name;
	} catch {
		return undefined; // backend down — the literal fallback still works
	}
}

const REFUSAL_MESSAGES: Record<string, string> = {
	'no-terms': 'Nothing to filter by.',
	'no-matches': 'No files match that description.',
	'over-match': 'That description keeps almost the whole graph — be more specific.',
};

function buildSystemPrompt(vocabulary: string): string {
	return `You decide whether the user is asking to filter a file dependency graph, and if so, how.
Reply with JSON only.

Set "op" to "none" when the user asks a question or wants an explanation rather than a change of
which files are shown. Set "op" to "filterGraph" only for a request to show or narrow files.

"include" holds plain search terms matched as substrings against file paths. Never use glob
syntax. Prefer one broad folder term over listing many file names.
"expand" pulls in neighbours: dependencies (files it imports) or dependents (files importing it),
depth 1 or 2. "label" is a short description.

${vocabulary}`;
}

/** Terms taken straight from the sentence, used when no model can be reached. */
function literalFallback(sentence: string): GraphFilterDto | undefined {
	const { include, exclude } = extractFilterTerms(sentence);
	if (include.length === 0 && exclude.length === 0) {
		return undefined;
	}
	return { include, exclude, label: sentence.trim().slice(0, 80) };
}

async function planWithModel(
	provider: ModelProvider,
	model: string,
	api: NexusGraphApi,
	sentence: string,
	signal: AbortSignal,
): Promise<GraphFilterDto | undefined> {
	const graph = await api.getGraph();
	const folders = [...new Set(graph.nodes.map(node => node.folder))].sort();
	const names = [...new Set(graph.nodes.map(node => node.label.replace(/\.[^.]+$/, '')))].sort();
	const vocabulary = `Folders: ${folders.join(', ')}\nFiles: ${names.slice(0, 120).join(', ')}`;

	const reply = await provider.complete(
		model,
		[{ role: 'system', content: buildSystemPrompt(vocabulary) }, { role: 'user', content: sentence }],
		signal,
		{ json: PLAN_SCHEMA as unknown as Record<string, unknown>, temperature: 0, maxTokens: PLAN_MOST_TOKENS, timeoutMs: PLAN_TIMEOUT_MS },
	);

	const parsed = parseAction(reply);
	if (!parsed.ok || parsed.action.op !== 'filterGraph') {
		return undefined;
	}
	return {
		include: parsed.action.include,
		expand: parsed.action.expand,
		label: parsed.action.label,
	};
}

/**
 * Asks for a sentence, turns it into a filter, and applies it. The model is tried first and the
 * literal terms are the fallback, so the feature still works with the backend stopped.
 */
export async function filterGraphFromDescription(provider: ModelProvider): Promise<void> {
	const sentence = await vscode.window.showInputBox({
		title: 'Filter the Dependency Graph',
		prompt: 'Describe what you want to see, for example "only the graph extension and what it imports"',
	});
	if (!sentence?.trim()) {
		return;
	}

	const api = await getGraphApi();
	if (typeof api === 'string') {
		void vscode.window.showWarningMessage(describeGraphUnavailable(api));
		return;
	}

	const controller = new AbortController();
	const result = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Window, title: 'Nexus AI: planning a filter' },
		async () => {
			const model = await resolveModel(provider);
			if (model) {
				try {
					const planned = await planWithModel(provider, model, api, sentence, controller.signal);
					if (planned) {
						return { filter: planned, source: 'model' as const };
					}
				} catch (error) {
					// A model that is down, slow or confused must not sink the feature.
					console.warn('Nexus AI: filter planning failed, falling back to literal terms', error);
				}
			}
			const fallback = literalFallback(sentence);
			return fallback ? { filter: fallback, source: 'literal' as const } : undefined;
		},
	);

	if (!result) {
		void vscode.window.showWarningMessage('That description has nothing to match on.');
		return;
	}

	const applied = await api.applyFilter(result.filter);
	if (applied.refused) {
		void vscode.window.showWarningMessage(REFUSAL_MESSAGES[applied.refused] ?? 'That filter cannot be applied.');
		return;
	}
	if (result.source === 'literal') {
		void vscode.window.setStatusBarMessage(`Filtered by the words you typed — ${applied.matched} files`, 4000);
	}
}
