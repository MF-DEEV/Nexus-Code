/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The only way into Node-Code from outside the renderer.
//
// Node-Code cannot move to the extension host: view zones, setHiddenAreas and overlay widgets
// are not in the extension API. The alternative to these commands is a MainThread/ExtHost proxy
// pair, which means editing files this fork shares with upstream; commands keep every line of
// the bridge inside contrib/nexus, which has no upstream counterpart.
//
// Arguments and results are plain JSON. `resource` is a string rather than a URI so nothing
// depends on the marshalling that revives one.

import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INodeCodePorts } from '../common/nodeCode.js';
import { INodeCodeCreateResult, INodeCodeCreateSpec, INodeCodeDto } from '../common/nodeCodeApi.js';
import { NodeCodeController } from './nodeCodeController.js';

/**
 * The controller for a file, or undefined when it is not open in any editor. Node state only
 * exists where an editor is: the stored copy alone cannot report live line numbers.
 */
function controllerFor(accessor: ServicesAccessor, resource: unknown): NodeCodeController | undefined {
	if (typeof resource !== 'string') {
		return undefined;
	}
	let uri: URI;
	try {
		uri = URI.parse(resource);
	} catch {
		return undefined;
	}
	const editors: readonly ICodeEditor[] = accessor.get(ICodeEditorService).listCodeEditors();
	const editor = editors.find(candidate => candidate.getModel()?.uri.toString() === uri.toString());
	return editor ? NodeCodeController.get(editor) ?? undefined : undefined;
}

CommandsRegistry.registerCommand({
	id: 'nexus.nodeCode.list',
	metadata: {
		description: 'Lists the Node-Code nodes of a file, with their current line numbers.',
		args: [{ name: 'resource', description: 'The file URI as a string.' }],
	},
	handler(accessor: ServicesAccessor, resource: unknown): INodeCodeDto[] {
		return controllerFor(accessor, resource)?.getNodes() ?? [];
	},
});

CommandsRegistry.registerCommand({
	id: 'nexus.nodeCode.create',
	metadata: {
		description: 'Creates Node-Code nodes over a file, inside or around existing ones but never across them. All of them, or none.',
		args: [
			{ name: 'resource', description: 'The file URI as a string.' },
			{ name: 'specs', description: 'The ranges to collapse.' },
		],
	},
	async handler(accessor: ServicesAccessor, resource: unknown, specs: unknown): Promise<INodeCodeCreateResult> {
		const controller = controllerFor(accessor, resource);
		if (!controller) {
			return { created: [], rejected: [{ index: 0, reason: 'that file is not open in an editor' }] };
		}
		if (!Array.isArray(specs)) {
			return { created: [], rejected: [{ index: 0, reason: 'specs must be an array' }] };
		}
		return controller.createNodes(specs as INodeCodeCreateSpec[]);
	},
});

CommandsRegistry.registerCommand({
	id: 'nexus.nodeCode.remove',
	metadata: {
		description: 'Removes Node-Code nodes by id, returning how many went.',
		args: [
			{ name: 'resource', description: 'The file URI as a string.' },
			{ name: 'ids', description: 'Node ids to remove.' },
		],
	},
	handler(accessor: ServicesAccessor, resource: unknown, ids: unknown): number {
		const controller = controllerFor(accessor, resource);
		return controller && Array.isArray(ids) ? controller.removeNodes(ids as string[]) : 0;
	},
});

CommandsRegistry.registerCommand({
	id: 'nexus.nodeCode.reveal',
	metadata: {
		description: 'Expands a node and scrolls it into view.',
		args: [
			{ name: 'resource', description: 'The file URI as a string.' },
			{ name: 'id', description: 'The node id.' },
		],
	},
	handler(accessor: ServicesAccessor, resource: unknown, id: unknown): boolean {
		const controller = controllerFor(accessor, resource);
		return controller && typeof id === 'string' ? controller.revealNode(id) : false;
	},
});

CommandsRegistry.registerCommand({
	id: 'nexus.nodeCode.analyzePorts',
	metadata: {
		description: 'The inputs and outputs a range would have, without creating anything.',
		args: [
			{ name: 'resource', description: 'The file URI as a string.' },
			{ name: 'startLineNumber', description: 'First line, 1-based.' },
			{ name: 'endLineNumber', description: 'Last line, 1-based.' },
		],
	},
	async handler(accessor: ServicesAccessor, resource: unknown, startLineNumber: unknown, endLineNumber: unknown): Promise<INodeCodePorts> {
		const controller = controllerFor(accessor, resource);
		const model = controller?.getModel();
		if (!controller || !model || !Number.isInteger(startLineNumber) || !Number.isInteger(endLineNumber)) {
			return { inputs: [], outputs: [] };
		}
		const start = Math.max(1, startLineNumber as number);
		const end = Math.min(model.getLineCount(), endLineNumber as number);
		return end < start ? { inputs: [], outputs: [] } : controller.portsForRange(start, end);
	},
});
