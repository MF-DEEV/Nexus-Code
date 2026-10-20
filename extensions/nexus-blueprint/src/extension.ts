/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { NexusBlueprintApi, NexusBlueprintExports } from './api/nexusBlueprint';
import { createBlueprintApi } from './blueprintApi';
import { CanvasPanel } from './canvasPanel';
import { blueprintsFromSource } from './pure/fromSource';
import { Blueprint } from './pure/model';
import { sourceNameOf } from './sourceName';

export function activate(context: vscode.ExtensionContext): NexusBlueprintExports {
	const output = vscode.window.createOutputChannel('Nexus Blueprint');
	context.subscriptions.push(output);

	context.subscriptions.push(vscode.commands.registerCommand('nexusBlueprint.open', () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showInformationMessage(vscode.l10n.t('Open a TypeScript or JavaScript file first.'));
			return;
		}
		CanvasPanel.show(context, editor.document, editor.selection.active);
	}));

	context.subscriptions.push(vscode.commands.registerCommand('nexusBlueprint.describeFunction', () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showInformationMessage(vscode.l10n.t('Open a TypeScript or JavaScript file first.'));
			return;
		}

		const text = editor.document.getText();
		const offset = editor.document.offsetAt(editor.selection.active);
		const blueprint = functionAt(sourceNameOf(editor.document), text, offset);
		if (!blueprint) {
			vscode.window.showInformationMessage(vscode.l10n.t('The cursor is not inside a function with a body.'));
			return;
		}

		output.clear();
		output.appendLine(describe(blueprint));
		output.show(true);
	}));

	// Handed to other built-in extensions, so anything that wants to change a function can ask in
	// terms of the drawing and have every request go through the same planner a gesture does.
	const api = createBlueprintApi(context);
	return {
		getAPI(version: 1): NexusBlueprintApi {
			if (version !== 1) {
				throw new Error(`Nexus Blueprint API version ${version} is not implemented`);
			}
			return api;
		},
	};
}

/** The innermost function containing an offset: the one the cursor is actually in. */
function functionAt(fileName: string, text: string, offset: number): Blueprint | undefined {
	const containing = blueprintsFromSource(fileName, text)
		.filter(blueprint => blueprint.span.start <= offset && offset <= blueprint.span.end);
	return containing.sort((a, b) => (a.span.end - a.span.start) - (b.span.end - b.span.start))[0];
}

function describe(blueprint: Blueprint): string {
	const title = (id: string) => blueprint.nodes.find(node => node.id === id)?.title ?? id;
	const lines = [
		`${blueprint.name} - ${blueprint.nodes.length} nodes, ${blueprint.wires.length} wires, ${Math.round(blueprint.coverage * 100)}% drawn`,
		'',
	];
	for (const node of blueprint.nodes) {
		const pins = [...node.inputs, ...node.outputs].map(pin => `${pin.kind === 'exec' ? '>' : '.'}${pin.name || pin.id}`).join(' ');
		lines.push(`  ${node.kind.padEnd(7)} ${node.title}   ${pins}${node.opaqueReason ? `   (${node.opaqueReason})` : ''}`);
	}
	lines.push('');
	for (const wire of blueprint.wires) {
		lines.push(`  ${wire.kind === 'exec' ? '=>' : '->'} ${title(wire.from.node)}.${wire.from.pin} to ${title(wire.to.node)}.${wire.to.pin}`);
	}
	return lines.join('\n');
}
