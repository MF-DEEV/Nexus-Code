/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { URI } from '../../../../base/common/uri.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../editor/common/editorCommon.js';
import { ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { localize } from '../../../../nls.js';
import { analyzePorts, INodeCode, INodeCodePorts, NodeCodeRelation, relateNodes } from '../common/nodeCode.js';
import { INodeCodeCreateResult, INodeCodeCreateSpec, INodeCodeDto, toDto, validateCreateSpecs } from '../common/nodeCodeApi.js';
import { INodeCodeBlock, renderNodeCodeBlock } from './nodeCodeBlock.js';
import { NodeCodeZone } from './nodeCodeZone.js';

const STORAGE_PREFIX = 'nexus.nodeCode:';
const MAX_NAME_LENGTH = 48;
/** Long enough that a burst of typing settles into one write, short enough to survive a crash. */
const SYNC_DEBOUNCE_MS = 500;

function marker(modifier: string): ModelDecorationOptions {
	return ModelDecorationOptions.register({
		description: 'nexus-node-code-marker',
		stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
		linesDecorationsClassName: `nexus-node-code-margin${modifier}`,
	});
}

const MARKERS_BY_RELATION: Record<NodeCodeRelation, ModelDecorationOptions> = {
	none: marker(''),
	selected: marker(' is-selected'),
	upstream: marker(' is-upstream'),
	downstream: marker(' is-downstream'),
};

const NODE_TRACKER = ModelDecorationOptions.register({
	description: 'nexus-node-code-range',
	stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
});

/**
 * Turns a selected range into a visual node: the lines are hidden from the view and a block
 * describing the node is drawn in their place. Node definitions are kept per resource in
 * workspace storage, and their ranges are tracked with decorations so edits do not shift them.
 */
export class NodeCodeController extends Disposable implements IEditorContribution {

	static readonly ID = 'nexus.nodeCodeController';

	static get(editor: ICodeEditor): NodeCodeController | null {
		return editor.getContribution<NodeCodeController>(NodeCodeController.ID);
	}

	private nodes: INodeCode[] = [];
	private selectedId: string | undefined;
	private zoneIds: string[] = [];
	private syncTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly ranges: IEditorDecorationsCollection;
	private readonly markers: IEditorDecorationsCollection;
	private readonly blocks = this._register(new DisposableStore());

	constructor(
		private readonly editor: ICodeEditor,
		@IStorageService private readonly storageService: IStorageService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
	) {
		super();

		this.ranges = this.editor.createDecorationsCollection();
		this.markers = this.editor.createDecorationsCollection();

		this._register(this.editor.onDidChangeModel(() => this.load()));
		// Without this, editing above a node leaves storage pointing at the lines the node used
		// to cover: the decorations move, but nothing writes the corrected range back.
		this._register(this.editor.onDidChangeModelContent(() => this.scheduleSync()));
		this.load();
	}

	override dispose(): void {
		if (this.syncTimer !== undefined) {
			clearTimeout(this.syncTimer);
		}
		// Decorations are the only live record of where the nodes are; once clearRendering()
		// drops them the moved ranges are gone for good.
		if (this.syncFromDecorations()) {
			this.persist();
		}
		this.clearRendering();
		super.dispose();
	}

	private scheduleSync(): void {
		if (this.syncTimer !== undefined) {
			clearTimeout(this.syncTimer);
		}
		this.syncTimer = setTimeout(() => {
			this.syncTimer = undefined;
			if (this.syncFromDecorations()) {
				this.persist();
			}
		}, SYNC_DEBOUNCE_MS);
	}

	/** Collapses the current selection into a new node. */
	createFromSelection(): void {
		const model = this.editor.getModel();
		const selection = this.editor.getSelection();
		if (!model || !selection) {
			return;
		}

		const startLineNumber = selection.startLineNumber;
		const endLineNumber = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
			? selection.endLineNumber - 1
			: selection.endLineNumber;

		if (this.nodes.some(node => node.startLineNumber <= endLineNumber && startLineNumber <= node.endLineNumber)) {
			return; // overlapping nodes would fight over the same hidden lines
		}

		const ports = this.portsForRange(model, startLineNumber, endLineNumber);

		this.nodes.push({
			id: generateUuid(),
			name: this.suggestName(model, startLineNumber, endLineNumber),
			startLineNumber,
			endLineNumber,
			inputs: ports.inputs,
			outputs: ports.outputs,
			collapsed: true,
		});
		this.nodes.sort((a, b) => a.startLineNumber - b.startLineNumber);

		this.render();
		this.persist();
	}

	/** The nodes of this editor's file, with the line numbers they actually occupy right now. */
	getNodes(): INodeCodeDto[] {
		this.syncFromDecorations();
		return this.nodes.map(toDto);
	}

	/**
	 * Creates a batch of nodes, or none of them. Half a batch applied over a file is worse than
	 * a clean refusal, and the caller is usually acting on a model's proposal.
	 */
	createNodes(specs: readonly INodeCodeCreateSpec[]): INodeCodeCreateResult {
		const model = this.editor.getModel();
		if (!model) {
			return { created: [], rejected: specs.map((_, index) => ({ index, reason: 'no file is open' })) };
		}

		this.syncFromDecorations();
		const rejected = validateCreateSpecs(model.getLineCount(), this.nodes.map(toDto), specs);
		if (rejected.length > 0) {
			return { created: [], rejected };
		}

		const created: string[] = [];
		for (const spec of specs) {
			const ports = spec.inputs && spec.outputs
				? { inputs: [...spec.inputs], outputs: [...spec.outputs] }
				: this.portsForRange(model, spec.startLineNumber, spec.endLineNumber);
			const node: INodeCode = {
				id: generateUuid(),
				name: (spec.name?.trim() || this.suggestName(model, spec.startLineNumber, spec.endLineNumber)).slice(0, MAX_NAME_LENGTH),
				startLineNumber: spec.startLineNumber,
				endLineNumber: spec.endLineNumber,
				inputs: ports.inputs,
				outputs: ports.outputs,
				collapsed: spec.collapsed ?? true,
			};
			this.nodes.push(node);
			created.push(node.id);
		}
		this.nodes.sort((a, b) => a.startLineNumber - b.startLineNumber);

		this.render();
		this.persist();
		return { created, rejected: [] };
	}

	/** Removes nodes by id, returning how many actually went. Backs an undo of createNodes. */
	removeNodes(ids: readonly string[]): number {
		const wanted = new Set(ids);
		const before = this.nodes.length;
		this.nodes = this.nodes.filter(node => !wanted.has(node.id));
		if (this.selectedId && wanted.has(this.selectedId)) {
			this.selectedId = undefined;
		}
		if (this.nodes.length === before) {
			return 0;
		}
		this.render();
		this.persist();
		return before - this.nodes.length;
	}

	/** Expands the node and brings it into view. False when there is no such node. */
	revealNode(id: string): boolean {
		const node = this.nodes.find(candidate => candidate.id === id);
		if (!node) {
			return false;
		}
		if (node.collapsed) {
			this.toggle(node);
		}
		this.editor.revealLineInCenterIfOutsideViewport(node.startLineNumber);
		this.editor.setSelection(new Range(node.startLineNumber, 1, node.startLineNumber, 1));
		return true;
	}

	/** The model this controller is bound to, if any. */
	getModel(): ITextModel | null {
		return this.editor.getModel();
	}

	/** The ports a range would have, without creating anything. */
	portsForRange(model: ITextModel, startLineNumber: number, endLineNumber: number): INodeCodePorts {
		return analyzePorts(
			startLineNumber > 1 ? model.getValueInRange(new Range(1, 1, startLineNumber - 1, model.getLineMaxColumn(startLineNumber - 1))) : '',
			model.getValueInRange(new Range(startLineNumber, 1, endLineNumber, model.getLineMaxColumn(endLineNumber))),
			endLineNumber < model.getLineCount() ? model.getValueInRange(new Range(endLineNumber + 1, 1, model.getLineCount(), model.getLineMaxColumn(model.getLineCount()))) : ''
		);
	}

	/** Expands or collapses the node covering the given line, if any. */
	toggleAtLine(lineNumber: number): void {
		const node = this.nodes.find(candidate => candidate.startLineNumber <= lineNumber && lineNumber <= candidate.endLineNumber);
		if (node) {
			this.toggle(node);
		}
	}

	hasNodes(): boolean {
		return this.nodes.length > 0;
	}

	private toggle(node: INodeCode): void {
		node.collapsed = !node.collapsed;
		this.render();
		this.persist();
		if (!node.collapsed) {
			this.editor.revealLineInCenterIfOutsideViewport(node.startLineNumber);
		}
	}

	private remove(node: INodeCode): void {
		this.nodes = this.nodes.filter(candidate => candidate !== node);
		if (this.selectedId === node.id) {
			this.selectedId = undefined;
		}
		this.render();
		this.persist();
	}

	private rename(node: INodeCode, name: string): void {
		node.name = name.slice(0, MAX_NAME_LENGTH);
		this.render();
		this.persist();
	}

	private async editPorts(node: INodeCode): Promise<void> {
		const inputs = await this.quickInputService.input({
			prompt: localize('nexus.nodeCode.inputsPrompt', "Inputs of \"{0}\", separated by commas", node.name),
			value: node.inputs.join(', '),
		});
		if (inputs === undefined) {
			return;
		}
		const outputs = await this.quickInputService.input({
			prompt: localize('nexus.nodeCode.outputsPrompt', "Outputs of \"{0}\", separated by commas", node.name),
			value: node.outputs.join(', '),
		});
		if (outputs === undefined) {
			return;
		}

		node.inputs = splitPorts(inputs);
		node.outputs = splitPorts(outputs);
		this.render();
		this.persist();
	}

	private suggestName(model: ITextModel, startLineNumber: number, endLineNumber: number): string {
		for (let line = startLineNumber; line <= endLineNumber; line++) {
			const text = model.getLineContent(line).trim();
			if (text && !text.startsWith('//') && !text.startsWith('*') && !text.startsWith('/*')) {
				return text.slice(0, MAX_NAME_LENGTH);
			}
		}
		return localize('nexus.nodeCode.defaultName', "Node");
	}

	private load(): void {
		this.clearRendering();
		this.nodes = [];

		const model = this.editor.getModel();
		if (model) {
			const raw = this.storageService.get(storageKey(model.uri), StorageScope.WORKSPACE);
			if (raw) {
				try {
					const parsed = JSON.parse(raw) as INodeCode[];
					this.nodes = parsed.filter(node => isUsableNode(node, model));
				} catch {
					// unreadable state for this file — start clean rather than block the editor
				}
			}
		}

		this.render();
	}

	private persist(): void {
		const model = this.editor.getModel();
		if (!model) {
			return;
		}
		const key = storageKey(model.uri);
		if (this.nodes.length === 0) {
			this.storageService.remove(key, StorageScope.WORKSPACE);
		} else {
			this.storageService.store(key, JSON.stringify(this.nodes), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		}
	}

	/**
	 * Pulls the live ranges back out of the decorations, dropping nodes whose code is gone.
	 * Returns whether anything moved, so the caller can decide to write it down.
	 */
	private syncFromDecorations(): boolean {
		if (this.ranges.length !== this.nodes.length) {
			return false; // mid-mutation: the collection is rebuilt at the end of render()
		}
		const surviving: INodeCode[] = [];
		let changed = false;
		for (let index = 0; index < this.nodes.length; index++) {
			const range = this.ranges.getRange(index);
			// Deleting every line a node covered leaves an empty range rather than removing the
			// decoration, and an empty range is the one shape a real node can never have.
			if (!range || (range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn)) {
				changed = true;
				continue;
			}
			const node = this.nodes[index];
			if (node.startLineNumber !== range.startLineNumber || node.endLineNumber !== range.endLineNumber) {
				changed = true;
			}
			node.startLineNumber = range.startLineNumber;
			node.endLineNumber = range.endLineNumber;
			surviving.push(node);
		}
		this.nodes = surviving;
		return changed;
	}

	private clearRendering(): void {
		this.blocks.clear();
		if (this.zoneIds.length > 0) {
			this.editor.changeViewZones(accessor => {
				for (const id of this.zoneIds) {
					accessor.removeZone(id);
				}
			});
			this.zoneIds = [];
		}
		this.ranges.clear();
		this.markers.clear();
		this.editor.setHiddenAreas([], this);
	}

	private render(): void {
		this.syncFromDecorations();

		const model = this.editor.getModel();
		if (!model) {
			this.clearRendering();
			return;
		}

		this.blocks.clear();
		this.editor.changeViewZones(accessor => {
			for (const id of this.zoneIds) {
				accessor.removeZone(id);
			}
			this.zoneIds = [];

			for (const node of this.nodes) {
				if (!node.collapsed) {
					continue;
				}
				// Anchored above the hidden lines; the zone still needs showInHiddenAreas because
				// visibility is judged on the line after the anchor, which is hidden.
				const zone = new NodeCodeZone(this.editor, node.startLineNumber - 1, this.createBlock(node));
				this.blocks.add(zone);
				this.zoneIds.push(accessor.addZone(zone.viewZone));
			}
		});

		const hidden: IRange[] = this.nodes
			.filter(node => node.collapsed)
			.map(node => new Range(node.startLineNumber, 1, node.endLineNumber, 1));
		this.editor.setHiddenAreas(hidden, this);

		this.ranges.set(this.nodes.map(node => ({
			range: new Range(node.startLineNumber, 1, node.endLineNumber, model.getLineMaxColumn(node.endLineNumber)),
			options: NODE_TRACKER,
		})));
		const selected = this.nodes.find(candidate => candidate.id === this.selectedId);
		this.markers.set(this.nodes.filter(node => !node.collapsed).map(node => ({
			range: new Range(node.startLineNumber, 1, node.endLineNumber, model.getLineMaxColumn(node.endLineNumber)),
			options: MARKERS_BY_RELATION[relateNodes(node, selected, this.nodes).relation],
		})));
	}

	private createBlock(node: INodeCode): INodeCodeBlock {
		const selected = this.nodes.find(candidate => candidate.id === this.selectedId);
		return renderNodeCodeBlock(node, {
			onExpand: () => this.toggle(node),
			onRemove: () => this.remove(node),
			onEditPorts: () => void this.editPorts(node),
			onRename: name => this.rename(node, name),
			onSelect: () => this.select(node),
		}, relateNodes(node, selected, this.nodes));
	}

	/** Clicking a node lights up the nodes on either side of its data flow; clicking it again clears. */
	private select(node: INodeCode): void {
		this.selectedId = this.selectedId === node.id ? undefined : node.id;
		this.render();
	}

	clearSelection(): void {
		if (this.selectedId !== undefined) {
			this.selectedId = undefined;
			this.render();
		}
	}
}

function storageKey(resource: URI): string {
	return `${STORAGE_PREFIX}${resource.toString()}`;
}

function splitPorts(value: string): string[] {
	return value.split(',').map(part => part.trim()).filter(Boolean);
}

function isUsableNode(node: INodeCode, model: ITextModel): boolean {
	return typeof node?.id === 'string'
		&& typeof node.name === 'string'
		&& Number.isInteger(node.startLineNumber)
		&& Number.isInteger(node.endLineNumber)
		&& node.startLineNumber >= 1
		&& node.startLineNumber <= node.endLineNumber
		&& node.endLineNumber <= model.getLineCount()
		&& Array.isArray(node.inputs)
		&& Array.isArray(node.outputs);
}
