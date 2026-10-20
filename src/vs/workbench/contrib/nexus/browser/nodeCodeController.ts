/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isHTMLElement } from '../../../../base/browser/dom.js';
import { accordionEnter, accordionExit, removeWithExit } from '../../../../base/browser/ui/nexusMotion/nexusMotion.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableMap } from '../../../../base/common/lifecycle.js';
import { firstNonWhitespaceIndex } from '../../../../base/common/strings.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { CursorColumns } from '../../../../editor/common/core/cursorColumns.js';
import { IRange, Range } from '../../../../editor/common/core/range.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../editor/common/editorCommon.js';
import { EndOfLinePreference, ITextModel, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { ITreeSitterLibraryService } from '../../../../editor/common/services/treeSitter/treeSitterLibraryService.js';
import { MessageController } from '../../../../editor/contrib/message/browser/messageController.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { localize } from '../../../../nls.js';
import { containsLines, crossesLines, INodeCode, INodeCodeLines, INodeCodePorts, NodeCodeRelation, parentsOf, relateNodes } from '../common/nodeCode.js';
import { locateLines } from '../common/nodeCodeAnchor.js';
import { INodeCodeCreateResult, INodeCodeCreateSpec, INodeCodeDto, MIN_NODE_LINES, toDto, validateCreateSpecs } from '../common/nodeCodeApi.js';
import { NodeCodeBlock, NodeCodeBlockKind } from './nodeCodeBlock.js';
import { MAX_PARSED_LENGTH, NodeCodePortAnalyzer } from './nodeCodePorts.js';
import { NodeCodeZone } from './nodeCodeZone.js';

const STORAGE_PREFIX = 'nexus.nodeCode:';
const MAX_NAME_LENGTH = 48;
/** Long enough that a burst of typing settles into one write and one parse, short enough to survive a crash. */
const SETTLE_DELAY_MS = 500;
/** How many levels of nesting the margin tells apart; deeper nodes share the last. */
const MAX_MARGIN_DEPTH = 3;
/** Measuring a node's indentation stops after this many lines: the first ones decide it. */
const INDENT_SAMPLE_LINES = 200;
/** A card holds two rows - name and actions, then the flow of data - at the UI's own sizes. */
const CARD_HEIGHT = 64;
const HEADER_HEIGHT = 22;

const marginMarkers = new Map<string, ModelDecorationOptions>();

function marginMarker(relation: NodeCodeRelation, depth: number): ModelDecorationOptions {
	const key = `${relation}:${depth}`;
	let options = marginMarkers.get(key);
	if (!options) {
		options = ModelDecorationOptions.register({
			description: 'nexus-node-code-marker',
			stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
			linesDecorationsClassName: `nexus-node-code-margin depth-${depth}${relation === 'none' ? '' : ` is-${relation}`}`,
		});
		marginMarkers.set(key, options);
	}
	return options;
}

const NODE_TRACKER = ModelDecorationOptions.register({
	description: 'nexus-node-code-range',
	stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
});

/** A change in the lines it covered before and after it was made. */
interface IChangedLines {
	readonly before: INodeCodeLines;
	readonly after: INodeCodeLines;
}

/**
 * Turns a selected range into a visual node: the lines are hidden from the view and a block
 * describing the node is drawn in their place. Nodes nest; each is kept per resource in workspace
 * storage with the text it covers, so it can find that text again when the file changes in ways
 * the editor did not see line by line.
 */
export class NodeCodeController extends Disposable implements IEditorContribution {

	static readonly ID = 'nexus.nodeCodeController';

	static get(editor: ICodeEditor): NodeCodeController | null {
		return editor.getContribution<NodeCodeController>(NodeCodeController.ID);
	}

	/** Ordered by first line, and a node before the nodes inside it. */
	private nodes: INodeCode[] = [];
	private selectedId: string | undefined;
	private portsRequest = 0;
	/** The model the nodes belong to; the editor's model has already changed when it says so. */
	private boundModel: ITextModel | undefined;
	private readonly ranges: IEditorDecorationsCollection;
	private readonly markers: IEditorDecorationsCollection;
	private readonly zones = this._register(new DisposableMap<string, NodeCodeZone>());
	private readonly analyzer: NodeCodePortAnalyzer;
	private readonly settler = this._register(new RunOnceScheduler(() => this.settle(), SETTLE_DELAY_MS));

	constructor(
		private readonly editor: ICodeEditor,
		@IStorageService private readonly storageService: IStorageService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@ITreeSitterLibraryService treeSitterLibraryService: ITreeSitterLibraryService,
	) {
		super();

		this.analyzer = this._register(new NodeCodePortAnalyzer(treeSitterLibraryService));
		this.ranges = this.editor.createDecorationsCollection();
		this.markers = this.editor.createDecorationsCollection();

		this._register(this.editor.onDidChangeModel(() => this.load()));
		this._register(this.editor.onDidChangeModelContent(event => this.onContentChanged(event)));
		this._register(this.editor.onDidChangeModelLanguage(() => void this.refreshPorts()));
		this._register(this.editor.onDidChangeConfiguration(event => {
			if (event.hasChanged(EditorOption.fontInfo) || event.hasChanged(EditorOption.lineHeight)) {
				this.render(false, true);
			}
		}));
		this.load();
	}

	override dispose(): void {
		// The live ranges and the text they cover go to storage before the rendering that tracks them does.
		if (this.settler.isScheduled()) {
			this.settler.cancel();
			this.takeSnapshots();
			this.persist();
		}
		this.clearRendering();
		super.dispose();
	}

	// --- creating and removing ----------------------------------------------------------------

	/** Collapses the current selection into a new node, or says why it cannot. */
	async createFromSelection(): Promise<void> {
		const model = this.editor.getModel();
		const selection = this.editor.getSelection();
		if (!model || !selection) {
			return;
		}

		const startLineNumber = selection.startLineNumber;
		const endLineNumber = selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
			? selection.endLineNumber - 1
			: selection.endLineNumber;
		const lines = { startLineNumber, endLineNumber };

		if (endLineNumber - startLineNumber + 1 < MIN_NODE_LINES) {
			this.explain(localize('nexus.nodeCode.tooShort', "Select at least two lines to make a node."), startLineNumber);
			return;
		}
		const same = this.nodes.find(node => node.startLineNumber === startLineNumber && node.endLineNumber === endLineNumber);
		if (same) {
			this.explain(localize('nexus.nodeCode.same', "These lines are already the node \"{0}\".", same.name), startLineNumber);
			return;
		}
		const crossed = this.nodes.find(node => crossesLines(node, lines));
		if (crossed) {
			this.explain(localize('nexus.nodeCode.crosses', "This would cut \"{0}\" in half. Select all of it, or lines inside it.", crossed.name), startLineNumber);
			return;
		}

		const versionId = model.getVersionId();
		const { ports: [ports], source } = await this.analyzer.analyze(model, [lines]);
		if (this.editor.getModel() !== model || model.getVersionId() !== versionId || this.nodes.some(node => crossesLines(node, lines))) {
			return; // the file moved on while the ports were being read
		}

		const node: INodeCode = {
			id: generateUuid(),
			name: this.suggestName(model, startLineNumber, endLineNumber, ports),
			startLineNumber,
			endLineNumber,
			inputs: ports.inputs,
			outputs: ports.outputs,
			collapsed: true,
			text: this.textOf(model, lines),
			ports: source,
		};
		this.add([node]);
		this.render(true);
		this.persist();
	}

	/**
	 * Creates a batch of nodes, or none of them. Half a batch applied over a file is worse than
	 * a clean refusal, and the caller is usually acting on a model's proposal.
	 */
	async createNodes(specs: readonly INodeCodeCreateSpec[]): Promise<INodeCodeCreateResult> {
		const model = this.editor.getModel();
		if (!model) {
			return { created: [], rejected: specs.map((_, index) => ({ index, reason: 'no file is open' })) };
		}

		const rejected = validateCreateSpecs(model.getLineCount(), this.nodes.map(toDto), specs);
		if (rejected.length > 0) {
			return { created: [], rejected };
		}

		const versionId = model.getVersionId();
		const inferred = await this.analyzer.analyze(model, specs);
		if (this.editor.getModel() !== model || model.getVersionId() !== versionId) {
			return { created: [], rejected: specs.map((_, index) => ({ index, reason: 'the file changed while the nodes were being made' })) };
		}
		const recheck = validateCreateSpecs(model.getLineCount(), this.nodes.map(toDto), specs);
		if (recheck.length > 0) {
			return { created: [], rejected: recheck };
		}

		const created = specs.map((spec, index): INodeCode => {
			const given = spec.inputs && spec.outputs;
			const ports = given ? { inputs: [...spec.inputs!], outputs: [...spec.outputs!] } : inferred.ports[index];
			return {
				id: generateUuid(),
				name: (spec.name?.trim() || this.suggestName(model, spec.startLineNumber, spec.endLineNumber, ports)).slice(0, MAX_NAME_LENGTH),
				startLineNumber: spec.startLineNumber,
				endLineNumber: spec.endLineNumber,
				inputs: ports.inputs,
				outputs: ports.outputs,
				collapsed: spec.collapsed ?? true,
				text: this.textOf(model, spec),
				ports: given ? 'manual' : inferred.source,
			};
		});
		this.add(created);
		this.render(true);
		this.persist();
		return { created: created.map(node => node.id), rejected: [] };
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

	private add(nodes: readonly INodeCode[]): void {
		this.nodes = normalize([...this.nodes, ...nodes]);
	}

	// --- reading ---------------------------------------------------------------------------------

	/** The nodes of this editor's file, with the line numbers they actually occupy right now. */
	getNodes(): INodeCodeDto[] {
		return this.nodes.map(toDto);
	}

	/** The model this controller is bound to, if any. */
	getModel(): ITextModel | null {
		return this.editor.getModel();
	}

	/** The ports a range would have, without creating anything. */
	async portsForRange(startLineNumber: number, endLineNumber: number): Promise<INodeCodePorts> {
		const model = this.editor.getModel();
		if (!model) {
			return { inputs: [], outputs: [] };
		}
		const { ports: [ports] } = await this.analyzer.analyze(model, [{ startLineNumber, endLineNumber }]);
		return ports;
	}

	hasNodes(): boolean {
		return this.nodes.length > 0;
	}

	// --- folding ---------------------------------------------------------------------------------

	/** Expands the node and whatever holds it, and brings it into view. False when there is no such node. */
	revealNode(id: string): boolean {
		const node = this.find(id);
		if (!node) {
			return false;
		}
		for (const other of this.nodes) {
			if ((other === node || containsLines(other, node)) && other.collapsed) {
				other.collapsed = false;
			}
		}
		this.render(true);
		this.persist();
		this.editor.revealLineInCenterIfOutsideViewport(node.startLineNumber);
		this.editor.setSelection(new Range(node.startLineNumber, 1, node.startLineNumber, 1));
		return true;
	}

	/**
	 * Expands or collapses the innermost node covering the line. On the line just above a
	 * collapsed node, which is where its block is drawn, that node is the one meant.
	 */
	toggleAtLine(lineNumber: number): void {
		const visible = this.visibleNodes();
		let target: INodeCode | undefined;
		for (const node of this.nodes) {
			if (visible.has(node.id) && node.startLineNumber <= lineNumber && lineNumber <= node.endLineNumber) {
				target = node; // later nodes sit inside earlier ones
			}
		}
		target ??= this.nodes.find(node => visible.has(node.id) && node.collapsed && node.startLineNumber === lineNumber + 1);
		if (target) {
			this.toggle(target);
		}
	}

	private toggle(node: INodeCode): void {
		node.collapsed = !node.collapsed;
		this.render(true);
		this.persist();
		if (!node.collapsed) {
			this.editor.revealLineInCenterIfOutsideViewport(node.startLineNumber);
		}
	}

	// --- editing a node --------------------------------------------------------------------------

	private remove(node: INodeCode): void {
		// The block sinks away where it was; its zone, and the overlay it sits in, go at once.
		const block = this.zones.get(node.id)?.block.domNode.firstElementChild;
		if (isHTMLElement(block)) {
			removeWithExit(block, copy => [accordionExit(copy)], { lift: true });
		}
		this.removeNodes([node.id]);
	}

	private rename(node: INodeCode, name: string): void {
		node.name = name.slice(0, MAX_NAME_LENGTH);
		this.render();
		this.persist();
	}

	private async editPorts(node: INodeCode): Promise<void> {
		const inputs = await this.quickInputService.input({
			prompt: localize('nexus.nodeCode.inputsPrompt', "What comes into \"{0}\", separated by commas", node.name),
			value: node.inputs.join(', '),
		});
		if (inputs === undefined) {
			return;
		}
		const outputs = await this.quickInputService.input({
			prompt: localize('nexus.nodeCode.outputsPrompt', "What goes out of \"{0}\", separated by commas", node.name),
			value: node.outputs.join(', '),
		});
		if (outputs === undefined || !this.find(node.id)) {
			return;
		}

		node.inputs = splitPorts(inputs);
		node.outputs = splitPorts(outputs);
		node.ports = 'manual';
		this.render();
		this.persist();
	}

	private detectPorts(node: INodeCode): void {
		node.ports = undefined;
		void this.refreshPorts();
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

	/**
	 * A node is named after what it makes, which is what the code after it cares about; a node
	 * that makes nothing is named after its first line of code.
	 */
	private suggestName(model: ITextModel, startLineNumber: number, endLineNumber: number, ports: INodeCodePorts): string {
		if (ports.outputs.length > 0) {
			return (ports.outputs.length > 2 ? `${ports.outputs.slice(0, 2).join(', ')}, …` : ports.outputs.join(', ')).slice(0, MAX_NAME_LENGTH);
		}
		for (let line = startLineNumber; line <= endLineNumber; line++) {
			const text = model.getLineContent(line).trim();
			if (text && !text.startsWith('//') && !text.startsWith('*') && !text.startsWith('/*') && !text.startsWith('#')) {
				return text.slice(0, MAX_NAME_LENGTH);
			}
		}
		return localize('nexus.nodeCode.defaultName', "Node");
	}

	private explain(message: string, lineNumber: number): void {
		MessageController.get(this.editor)?.showMessage(message, { lineNumber, column: 1 });
	}

	// --- following the file ----------------------------------------------------------------------

	/**
	 * Keeps every node on its code as the file changes. Edits the editor makes line by line move
	 * the decorations that track the nodes; a change that replaces a node's code whole - a file
	 * reloaded after a checkout or written by an agent, which the model service applies as one
	 * edit from the first changed line to the last - is followed by looking for the node's text
	 * in what replaced it.
	 */
	private onContentChanged(event: IModelContentChangedEvent): void {
		const model = this.editor.getModel();
		if (!model || this.nodes.length === 0) {
			return;
		}

		if (event.isFlush) {
			// A new value for the whole model, and decorations with it: only the text can tell.
			const relocated = this.relocate(model, this.nodes.map(node => ({ node, region: { startLineNumber: 1, endLineNumber: model.getLineCount() } })));
			this.nodes = normalize(relocated);
			this.render();
			this.settler.schedule();
			return;
		}

		const changes = changedLines(event);
		const hits = new Map<INodeCode, INodeCodeLines[]>();
		for (const node of this.nodes) {
			for (const change of changes) {
				const covers = change.before.startLineNumber <= node.startLineNumber && change.before.endLineNumber >= node.endLineNumber;
				// A change across a node's edge leaves the decoration holding only the part of the node
				// outside it, wherever the rest of the code went: the node's text says where that is.
				const cuts = crossesLines(change.before, node);
				if (covers || cuts) {
					hits.set(node, [...(hits.get(node) ?? []), change.after]);
				}
			}
		}

		let structural = false;
		const tracked = this.trackedRanges();
		const kept: INodeCode[] = [];
		this.nodes.forEach((node, index) => {
			const range = tracked[index];
			const regions = hits.get(node);
			if (regions) {
				const region = regions.reduce((union, next) => ({
					startLineNumber: Math.min(union.startLineNumber, next.startLineNumber),
					endLineNumber: Math.max(union.endLineNumber, next.endLineNumber),
				}), range ?? regions[0]);
				const [found] = this.relocate(model, [{ node, region }]);
				structural = true;
				if (found) {
					kept.push(found);
					return;
				}
			}
			if (!range) {
				structural = true; // its lines were deleted
				return;
			}
			node.startLineNumber = range.startLineNumber;
			node.endLineNumber = range.endLineNumber;
			kept.push(node);
		});

		// An edit can leave a node too short to be one, or two nodes on the same lines.
		this.nodes = normalize(kept);
		if (structural || this.nodes.length !== kept.length) {
			this.render();
		} else {
			this.keepZonesOnTheirLines();
		}
		this.settler.schedule();
	}

	/**
	 * Finds each node's text within its region, nearest where it was. A node without stored text
	 * - kept by an older Nexus - or whose text is gone is dropped.
	 */
	private relocate(model: ITextModel, entries: readonly { node: INodeCode; region: INodeCodeLines }[]): INodeCode[] {
		const lines = model.getLinesContent();
		const found: INodeCode[] = [];
		for (const { node, region } of entries) {
			if (node.text === undefined) {
				continue;
			}
			const start = Math.max(1, region.startLineNumber);
			const end = Math.min(lines.length, region.endLineNumber);
			const located = locateLines(lines.slice(start - 1, end), node.text.split('\n'), node.startLineNumber - start + 1);
			if (located) {
				node.startLineNumber = located.startLineNumber + start - 1;
				node.endLineNumber = located.endLineNumber + start - 1;
				found.push(node);
			}
		}
		return found;
	}

	/** The ranges the decorations have followed the nodes to; undefined where a node's lines are gone. */
	private trackedRanges(): (Range | undefined)[] {
		if (this.ranges.length !== this.nodes.length) {
			return this.nodes.map(node => new Range(node.startLineNumber, 1, node.endLineNumber, 1));
		}
		return this.nodes.map((_, index) => {
			const range = this.ranges.getRange(index);
			// Deleting every line a node covered leaves an empty range rather than removing the
			// decoration, and an empty range is the one shape a real node can never have.
			return range && !range.isEmpty() ? range : undefined;
		});
	}

	/**
	 * The editor moves a view zone with the lines above it, but recomputes it from the line it was
	 * given whenever hidden areas change; the line it was given has to move with it.
	 */
	private keepZonesOnTheirLines(): void {
		for (const node of this.nodes) {
			const zone = this.zones.get(node.id);
			if (zone) {
				zone.viewZone.afterLineNumber = node.startLineNumber - 1;
			}
		}
	}

	/** After a pause: the text each node covers is written down with it, and its ports read again. */
	private settle(): void {
		this.takeSnapshots();
		this.persist();
		void this.refreshPorts();
	}

	private takeSnapshots(model = this.editor.getModel()): void {
		if (model) {
			for (const node of this.nodes) {
				node.text = this.textOf(model, node);
			}
		}
	}

	/**
	 * Reads the ports of every node that has not been given its own. A file too large to parse on
	 * every pause is only read for nodes that ask for it: guessing over it costs as much per node.
	 */
	private async refreshPorts(): Promise<void> {
		const model = this.editor.getModel();
		const large = !!model && model.getValueLength() > MAX_PARSED_LENGTH;
		const targets = this.nodes.filter(node => node.ports !== 'manual' && (!large || node.ports === undefined));
		if (!model || targets.length === 0) {
			return;
		}
		const request = ++this.portsRequest;
		const versionId = model.getVersionId();
		const result = await this.analyzer.analyze(model, targets);
		if (request !== this.portsRequest || this.editor.getModel() !== model || model.getVersionId() !== versionId) {
			return; // a newer read is coming
		}

		let changed = false;
		targets.forEach((node, index) => {
			const ports = result.ports[index];
			if (node.ports === 'manual' || !this.find(node.id)) {
				return;
			}
			if (node.ports !== result.source || !sameNames(node.inputs, ports.inputs) || !sameNames(node.outputs, ports.outputs)) {
				node.inputs = ports.inputs;
				node.outputs = ports.outputs;
				node.ports = result.source;
				changed = true;
			}
		});
		if (changed) {
			this.render();
			this.persist();
		}
	}

	// --- storage ---------------------------------------------------------------------------------

	private load(): void {
		// A file left within the settle delay of an edit keeps where its nodes moved to.
		if (this.settler.isScheduled() && this.boundModel && !this.boundModel.isDisposed()) {
			this.takeSnapshots(this.boundModel);
			this.persist(this.boundModel);
		}
		this.clearRendering();
		this.settler.cancel();
		this.nodes = [];
		this.selectedId = undefined;

		const model = this.editor.getModel();
		this.boundModel = model ?? undefined;
		if (!model) {
			return;
		}

		let stored: INodeCode[] = [];
		const raw = this.storageService.get(storageKey(model.uri), StorageScope.WORKSPACE);
		if (raw) {
			try {
				const parsed: unknown = JSON.parse(raw);
				stored = Array.isArray(parsed) ? parsed.filter(isStoredNode) : [];
			} catch {
				// unreadable state for this file — start clean rather than block the editor
			}
		}

		// The file may have changed while no editor had it open: a node whose text is no longer at
		// its lines looks for it.
		let moved = false;
		const lines = model.getLinesContent();
		const placed: INodeCode[] = [];
		for (const node of stored) {
			const inBounds = node.endLineNumber <= lines.length;
			if (node.text === undefined) {
				if (inBounds) {
					placed.push(node);
				}
				continue;
			}
			const here = inBounds && sameLines(lines.slice(node.startLineNumber - 1, node.endLineNumber), node.text.split('\n'));
			if (here) {
				placed.push(node);
				continue;
			}
			moved = true;
			const [found] = this.relocate(model, [{ node, region: { startLineNumber: 1, endLineNumber: lines.length } }]);
			if (found) {
				placed.push(found);
			}
		}

		this.add(placed);
		this.render();
		if (moved || this.nodes.length !== stored.length || this.nodes.some(node => node.text === undefined)) {
			this.takeSnapshots();
			this.persist();
		}
		void this.refreshPorts();
	}

	private persist(model = this.editor.getModel()): void {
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

	// --- drawing ---------------------------------------------------------------------------------

	/** Nodes not inside a collapsed node: the ones the reader can see something of. */
	private visibleNodes(): Set<string> {
		const visible = new Set<string>();
		for (const node of this.nodes) {
			if (!this.nodes.some(other => other.collapsed && containsLines(other, node))) {
				visible.add(node.id);
			}
		}
		return visible;
	}

	private clearRendering(): void {
		if (this.zones.size > 0) {
			this.editor.changeViewZones(accessor => {
				for (const zone of this.zones.values()) {
					if (zone.zoneId) {
						accessor.removeZone(zone.zoneId);
					}
				}
			});
			this.zones.clearAndDisposeAll();
		}
		this.ranges.clear();
		this.markers.clear();
		this.editor.setHiddenAreas([], this);
	}

	/**
	 * Draws the nodes. A collapsed node the reader can see is a card over its hidden lines; an
	 * expanded one is a slim header over its code and a bar in the margin. Blocks are kept between
	 * renders and told their new state, and only a block that appears because a node was folded or
	 * unfolded (`arriving`) plays the accordion's entrance.
	 */
	private render(arriving = false, relayout = false): void {
		const model = this.editor.getModel();
		if (!model) {
			this.clearRendering();
			return;
		}

		const visible = this.visibleNodes();
		const parents = parentsOf(this.nodes);
		const selected = this.find(this.selectedId);
		const depthOf = (node: INodeCode) => {
			let depth = 0;
			for (let parent = parents.get(node.id); parent; parent = parents.get(parent.id)) {
				depth++;
			}
			return depth;
		};
		const kindOf = (node: INodeCode): NodeCodeBlockKind | undefined => visible.has(node.id) ? (node.collapsed ? 'card' : 'header') : undefined;
		const lineHeight = this.editor.getOption(EditorOption.lineHeight);

		const entering: HTMLElement[] = [];
		this.editor.changeViewZones(accessor => {
			for (const [id, zone] of [...this.zones]) {
				const node = this.find(id);
				if (!node || kindOf(node) !== zone.block.kind || relayout) {
					if (zone.zoneId) {
						accessor.removeZone(zone.zoneId);
					}
					this.zones.deleteAndDispose(id);
				}
			}

			for (const node of this.nodes) {
				const kind = kindOf(node);
				if (!kind) {
					continue;
				}
				const depth = depthOf(node);
				let zone = this.zones.get(node.id);
				if (!zone) {
					const block = this.instantiationService.createInstance(NodeCodeBlock, kind, this.callbacksFor(node.id));
					const height = kind === 'card' ? Math.max(CARD_HEIGHT, Math.round(lineHeight * 3.2)) : Math.max(HEADER_HEIGHT, lineHeight + 4);
					zone = new NodeCodeZone(this.editor, node.startLineNumber - 1, block, height, 10000 + depth);
					zone.zoneId = accessor.addZone(zone.viewZone);
					this.zones.set(node.id, zone);
					if (arriving) {
						entering.push(block.domNode.firstElementChild as HTMLElement);
					}
				} else if (zone.viewZone.afterLineNumber !== node.startLineNumber - 1) {
					zone.viewZone.afterLineNumber = node.startLineNumber - 1;
					if (zone.zoneId) {
						accessor.layoutZone(zone.zoneId);
					}
				}
				zone.setIndent(this.indentOf(model, node));
				zone.block.domNode.classList.toggle('is-nested', depth > 0);
				zone.block.update({
					node,
					relation: relateNodes(node, selected, this.nodes),
					selectedName: selected?.name,
					childNames: this.nodes.filter(other => parents.get(other.id) === node).map(other => other.name),
				});
			}
		});

		const hidden: IRange[] = this.nodes
			.filter(node => node.collapsed && visible.has(node.id))
			.map(node => new Range(node.startLineNumber, 1, node.endLineNumber, 1));
		this.editor.setHiddenAreas(hidden, this);

		this.ranges.set(this.nodes.map(node => ({
			range: new Range(node.startLineNumber, 1, node.endLineNumber, model.getLineMaxColumn(node.endLineNumber)),
			options: NODE_TRACKER,
		})));
		this.markers.set(this.nodes.filter(node => kindOf(node) === 'header').map(node => ({
			range: new Range(node.startLineNumber, 1, node.endLineNumber, model.getLineMaxColumn(node.endLineNumber)),
			options: marginMarker(relateNodes(node, selected, this.nodes).relation, Math.min(depthOf(node), MAX_MARGIN_DEPTH)),
		})));

		for (const element of entering) {
			accordionEnter(element);
		}
	}

	private callbacksFor(id: string) {
		const withNode = (run: (node: INodeCode) => void) => () => {
			const node = this.find(id);
			if (node) {
				run(node);
			}
		};
		return {
			onToggle: withNode(node => this.toggle(node)),
			onRemove: withNode(node => this.remove(node)),
			onEditPorts: withNode(node => void this.editPorts(node)),
			onDetectPorts: withNode(node => this.detectPorts(node)),
			onSelect: withNode(node => this.select(node)),
			onRename: (name: string) => withNode(node => this.rename(node, name))(),
			getCode: () => {
				const model = this.editor.getModel();
				const node = this.find(id);
				return model && node
					? { text: this.textOf(model, node), languageId: model.getLanguageId() }
					: { text: '', languageId: 'plaintext' };
			},
		};
	}

	/** How far in the node's code starts, in pixels: its least indented line that has any code. */
	private indentOf(model: ITextModel, node: INodeCodeLines): number {
		const tabSize = model.getOptions().tabSize;
		let columns = Number.MAX_SAFE_INTEGER;
		const last = Math.min(node.endLineNumber, node.startLineNumber + INDENT_SAMPLE_LINES);
		for (let line = node.startLineNumber; line <= last; line++) {
			const content = model.getLineContent(line);
			const first = firstNonWhitespaceIndex(content);
			if (first !== -1) {
				columns = Math.min(columns, CursorColumns.visibleColumnFromColumn(content, first + 1, tabSize));
			}
		}
		return columns === Number.MAX_SAFE_INTEGER ? 0 : columns * this.editor.getOption(EditorOption.fontInfo).spaceWidth;
	}

	private textOf(model: ITextModel, lines: INodeCodeLines): string {
		const end = Math.min(lines.endLineNumber, model.getLineCount());
		return model.getValueInRange(new Range(lines.startLineNumber, 1, end, model.getLineMaxColumn(end)), EndOfLinePreference.LF);
	}

	private find(id: string | undefined): INodeCode | undefined {
		return id === undefined ? undefined : this.nodes.find(node => node.id === id);
	}
}

/**
 * The nodes in the order the controller keeps them - by first line, a node before those inside
 * it - without any too short to be a node or crossing one before it.
 */
function normalize(nodes: readonly INodeCode[]): INodeCode[] {
	const sorted = nodes
		.filter(node => node.endLineNumber - node.startLineNumber + 1 >= MIN_NODE_LINES)
		.sort((a, b) => a.startLineNumber - b.startLineNumber || b.endLineNumber - a.endLineNumber);
	const kept: INodeCode[] = [];
	for (const node of sorted) {
		if (!kept.some(other => crossesLines(other, node))) {
			kept.push(node);
		}
	}
	return kept;
}

/** The lines each change covered before it, and the lines its text covers after all of them. */
function changedLines(event: IModelContentChangedEvent): IChangedLines[] {
	const sorted = [...event.changes].sort((a, b) => a.range.startLineNumber - b.range.startLineNumber);
	let delta = 0;
	return sorted.map(change => {
		const removed = change.range.endLineNumber - change.range.startLineNumber;
		const inserted = countLineBreaks(change.text);
		const startLineNumber = change.range.startLineNumber + delta;
		delta += inserted - removed;
		return {
			before: { startLineNumber: change.range.startLineNumber, endLineNumber: change.range.endLineNumber },
			after: { startLineNumber, endLineNumber: startLineNumber + inserted },
		};
	});
}

function countLineBreaks(text: string): number {
	let count = 0;
	for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
		count++;
	}
	return count;
}

function storageKey(resource: URI): string {
	return `${STORAGE_PREFIX}${resource.toString()}`;
}

function splitPorts(value: string): string[] {
	return value.split(',').map(part => part.trim()).filter(Boolean);
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((name, index) => name === b[index]);
}

/** Whether lines read the same once indentation is set aside, which is how a node recognises its code. */
function sameLines(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((line, index) => line.trim() === b[index].trim());
}

function isStoredNode(value: unknown): value is INodeCode {
	const node = value as Partial<INodeCode> | undefined;
	return typeof node?.id === 'string'
		&& typeof node.name === 'string'
		&& Number.isInteger(node.startLineNumber)
		&& Number.isInteger(node.endLineNumber)
		&& node.startLineNumber! >= 1
		&& node.startLineNumber! <= node.endLineNumber!
		&& Array.isArray(node.inputs)
		&& Array.isArray(node.outputs)
		&& (node.text === undefined || typeof node.text === 'string')
		&& (node.ports === undefined || node.ports === 'parsed' || node.ports === 'guessed' || node.ports === 'manual');
}
