/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../../base/browser/keyboardEvent.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { INodeCode, INodeCodeRelation } from '../common/nodeCode.js';

/** A card stands in for a collapsed node's lines; a header sits above an expanded node's code. */
export type NodeCodeBlockKind = 'card' | 'header';

/** Past this many pins a side, the rest are named in a hover on a `+N` pin. */
const MAX_PINS = 4;
/** How much of a collapsed node's code its line count previews. */
const PREVIEW_LINES = 30;

export interface INodeCodeBlockCallbacks {
	readonly onToggle: () => void;
	readonly onRemove: () => void;
	readonly onEditPorts: () => void;
	readonly onDetectPorts: () => void;
	readonly onRename: (name: string) => void;
	readonly onSelect: () => void;
	/** The node's code and its language, for the preview. */
	readonly getCode: () => { readonly text: string; readonly languageId: string };
}

/** Everything a block shows, recomputed on every render and handed to the block it belongs to. */
export interface INodeCodeBlockState {
	readonly node: INodeCode;
	readonly relation: INodeCodeRelation;
	readonly selectedName: string | undefined;
	readonly childNames: readonly string[];
}

/**
 * The block drawn for one node. It is built once and told its state on every render, so that what
 * changes - a pin lighting up, a name, a count - moves rather than being swapped for a copy.
 */
export class NodeCodeBlock extends Disposable {

	readonly domNode: HTMLElement;

	private readonly card: HTMLElement;
	private readonly title: HTMLElement;
	private readonly lines: HTMLElement;
	private readonly nested: HTMLElement;
	private readonly relationTag: HTMLElement;
	private readonly sourceTag: HTMLElement;
	private readonly detect: HTMLElement;
	private readonly flow: HTMLElement;
	private readonly flowContent = this._register(new DisposableStore());
	private flowKey: string | undefined;
	private readonly pins = new Map<string, HTMLElement>();
	private readonly renaming = this._register(new MutableDisposable<DisposableStore>());
	private state: INodeCodeBlockState | undefined;

	constructor(
		readonly kind: NodeCodeBlockKind,
		private readonly callbacks: INodeCodeBlockCallbacks,
		@IHoverService private readonly hoverService: IHoverService,
	) {
		super();

		this.domNode = $('.nexus-node-code-overlay');
		this.card = append(this.domNode, $(`.nexus-node-code.is-${kind}`));
		this.card.tabIndex = 0;
		this.card.setAttribute('role', 'group');

		const header = append(this.card, $('.nexus-node-code-header'));
		this.action(header, 'nexus-node-code-toggle', kind === 'card' ? Codicon.chevronRight : Codicon.chevronDown,
			kind === 'card' ? localize('nexus.nodeCode.expand', "Expand Node") : localize('nexus.nodeCode.collapse', "Collapse Node"),
			() => this.callbacks.onToggle());

		this.title = append(header, $('span.nexus-node-code-title'));
		this._register(this.hoverService.setupDelayedHover(this.title, { content: localize('nexus.nodeCode.renameHint', "Double-click to rename") }));
		this._register(addDisposableListener(this.title, EventType.DBLCLICK, event => {
			event.stopPropagation();
			this.rename();
		}));

		this.lines = append(header, $('span.nexus-node-code-meta.is-lines'));
		if (kind === 'card') {
			// A collapsed node's code is a hover away, the way a collapsed graph in Unreal previews its insides.
			this.lines.tabIndex = 0;
			this._register(this.hoverService.setupDelayedHover(this.lines, () => ({ content: this.preview() }), { setupKeyboardEvents: true }));
		}

		this.nested = append(header, $('span.nexus-node-code-meta.is-nested'));
		this._register(this.hoverService.setupDelayedHover(this.nested, () => ({
			content: localize('nexus.nodeCode.nestedHover', "Inside: {0}", this.state?.childNames.join(', ') ?? ''),
		})));

		this.relationTag = append(header, $('span.nexus-node-code-relation'));

		this.sourceTag = append(header, $('span.nexus-node-code-source'));
		this.sourceTag.tabIndex = 0;
		this._register(this.hoverService.setupDelayedHover(this.sourceTag, () => ({
			content: this.state?.node.ports === 'manual'
				? localize('nexus.nodeCode.manualHover', "You set these inputs and outputs yourself, so they stay as they are when the code changes.")
				: localize('nexus.nodeCode.guessedHover', "These inputs and outputs are guessed from the text, not read from a parse of the code, so they may be wrong."),
		}), { setupKeyboardEvents: true }));

		this.flow = append(kind === 'card' ? this.card : header, $('.nexus-node-code-flow'));

		const actions = append(header, $('.nexus-node-code-actions'));
		this.detect = this.action(actions, 'nexus-node-code-detect', Codicon.sync, localize('nexus.nodeCode.detectPorts', "Detect Inputs and Outputs Again"), () => this.callbacks.onDetectPorts());
		this.action(actions, 'nexus-node-code-edit', Codicon.edit, localize('nexus.nodeCode.editPorts', "Edit Inputs and Outputs"), () => this.callbacks.onEditPorts());
		this.action(actions, 'nexus-node-code-remove', Codicon.close, localize('nexus.nodeCode.remove', "Remove Node"), () => this.callbacks.onRemove());

		this._register(addDisposableListener(this.card, EventType.CLICK, () => this.callbacks.onSelect()));
		this._register(addDisposableListener(this.card, EventType.DBLCLICK, () => this.callbacks.onToggle()));
		this._register(addDisposableListener(this.card, EventType.KEY_DOWN, (browserEvent: KeyboardEvent) => {
			if (browserEvent.target !== this.card) {
				return;
			}
			const event = new StandardKeyboardEvent(browserEvent);
			if (event.equals(KeyCode.Enter)) {
				event.preventDefault();
				this.callbacks.onToggle();
			} else if (event.equals(KeyCode.Space)) {
				event.preventDefault();
				this.callbacks.onSelect();
			} else if (event.equals(KeyCode.F2)) {
				event.preventDefault();
				this.rename();
			}
		}));
	}

	update(state: INodeCodeBlockState): void {
		this.state = state;
		const { node, relation, childNames } = state;
		const lineCount = node.endLineNumber - node.startLineNumber + 1;

		this.title.textContent = node.name;
		this.lines.textContent = localize('nexus.nodeCode.lines', "{0} lines", lineCount);
		this.nested.textContent = childNames.length === 1
			? localize('nexus.nodeCode.nestedOne', "1 node inside")
			: localize('nexus.nodeCode.nestedMany', "{0} nodes inside", childNames.length);
		this.nested.classList.toggle('is-hidden', childNames.length === 0);

		for (const name of ['selected', 'upstream', 'downstream']) {
			this.card.classList.toggle(`is-${name}`, relation.relation === name);
		}
		this.relationTag.classList.toggle('is-hidden', relation.relation !== 'upstream' && relation.relation !== 'downstream');
		if (relation.relation === 'upstream') {
			this.relationTag.textContent = localize('nexus.nodeCode.feeds', "feeds {0}", state.selectedName ?? '');
		} else if (relation.relation === 'downstream') {
			this.relationTag.textContent = localize('nexus.nodeCode.readsFrom', "reads from {0}", state.selectedName ?? '');
		}

		const source = node.ports ?? 'guessed';
		this.sourceTag.classList.toggle('is-hidden', source === 'parsed');
		this.sourceTag.textContent = source === 'manual'
			? localize('nexus.nodeCode.manual', "set by hand")
			: localize('nexus.nodeCode.guessed', "guessed");
		this.card.classList.toggle('is-guessed', source === 'guessed');
		this.detect.classList.toggle('is-hidden', source !== 'manual');

		this.renderFlow(node, relation.matchedPorts);

		this.card.setAttribute('aria-label', localize(
			'nexus.nodeCode.ariaLabel',
			"Node {0}, {1} lines. Inputs: {2}. Outputs: {3}.",
			node.name,
			lineCount,
			node.inputs.join(', ') || localize('nexus.nodeCode.none', "none"),
			node.outputs.join(', ') || localize('nexus.nodeCode.none', "none"),
		));
		this.card.setAttribute('aria-expanded', String(!node.collapsed));
	}

	/** The pins are rebuilt only when the names change; lighting one up is told to the pin. */
	private renderFlow(node: INodeCode, matched: ReadonlySet<string>): void {
		const key = JSON.stringify([node.inputs, node.outputs]);
		if (key !== this.flowKey) {
			this.flowKey = key;
			this.flowContent.clear();
			this.pins.clear();
			clearNode(this.flow);

			// What a narrow editor shows in place of the pins, which need more room than it has.
			append(this.flow, $('span.nexus-node-code-counts')).textContent = localize('nexus.nodeCode.counts', "{0} in → {1} out", node.inputs.length, node.outputs.length);
			if (node.inputs.length === 0 && node.outputs.length === 0) {
				append(this.flow, $('span.nexus-node-code-flow-empty')).textContent = localize('nexus.nodeCode.noPorts', "nothing comes in or goes out");
			} else {
				this.renderPins(append(this.flow, $('.nexus-node-code-pins.is-inputs')), node.inputs, 'is-input', localize('nexus.nodeCode.in', "in"));
				const wire = append(this.flow, $('.nexus-node-code-wire'));
				wire.setAttribute('aria-hidden', 'true');
				append(wire, $(ThemeIcon.asCSSSelector(Codicon.arrowRight)));
				this.renderPins(append(this.flow, $('.nexus-node-code-pins.is-outputs')), node.outputs, 'is-output', localize('nexus.nodeCode.out', "out"));
			}
		}
		for (const [name, pin] of this.pins) {
			pin.classList.toggle('is-matched', matched.has(name));
		}
	}

	private renderPins(container: HTMLElement, names: readonly string[], className: string, label: string): void {
		append(container, $('span.nexus-node-code-pins-label')).textContent = label;
		if (names.length === 0) {
			append(container, $('span.nexus-node-code-pins-none')).textContent = localize('nexus.nodeCode.noneShort', "none");
			return;
		}
		const shown = names.length > MAX_PINS ? names.slice(0, MAX_PINS - 1) : names;
		for (const name of shown) {
			const pin = append(container, $(`span.nexus-node-code-pin.${className}`));
			pin.textContent = name;
			this.pins.set(name, pin);
		}
		const rest = names.slice(shown.length);
		if (rest.length > 0) {
			const more = append(container, $(`span.nexus-node-code-pin.is-more.${className}`));
			more.textContent = localize('nexus.nodeCode.more', "+{0}", rest.length);
			more.tabIndex = 0;
			this.flowContent.add(this.hoverService.setupDelayedHover(more, { content: rest.join(', ') }, { setupKeyboardEvents: true }));
		}
	}

	private preview(): MarkdownString {
		const { text, languageId } = this.callbacks.getCode();
		const lines = text.split(/\r?\n/);
		const markdown = new MarkdownString().appendCodeblock(languageId, lines.slice(0, PREVIEW_LINES).join('\n'));
		if (lines.length > PREVIEW_LINES) {
			markdown.appendText(localize('nexus.nodeCode.previewMore', "{0} more lines", lines.length - PREVIEW_LINES));
		}
		return markdown;
	}

	private rename(): void {
		const name = this.state?.node.name ?? '';
		const input = $('input.nexus-node-code-rename') as HTMLInputElement;
		input.value = name;
		input.setAttribute('aria-label', localize('nexus.nodeCode.renameLabel', "Node name"));
		this.title.replaceWith(input);
		input.focus();
		input.select();

		const listeners = new DisposableStore();
		let done = false;
		const commit = (accept: boolean) => {
			if (done) {
				return;
			}
			done = true;
			listeners.dispose();
			const value = input.value.trim();
			input.replaceWith(this.title);
			this.card.focus();
			if (accept && value && value !== name) {
				this.callbacks.onRename(value);
			}
		};
		listeners.add(addDisposableListener(input, EventType.BLUR, () => commit(true)));
		listeners.add(addDisposableListener(input, EventType.CLICK, event => event.stopPropagation()));
		listeners.add(addDisposableListener(input, EventType.DBLCLICK, event => event.stopPropagation()));
		listeners.add(addDisposableListener(input, EventType.KEY_DOWN, (keyEvent: KeyboardEvent) => {
			keyEvent.stopPropagation();
			if (keyEvent.key === 'Enter') {
				keyEvent.preventDefault();
				commit(true);
			} else if (keyEvent.key === 'Escape') {
				keyEvent.preventDefault();
				commit(false);
			}
		}));
		this.renaming.value = listeners;
	}

	private action(container: HTMLElement, className: string, icon: ThemeIcon, label: string, run: () => void): HTMLElement {
		const button = append(container, $(`a.nexus-node-code-action.${className}`));
		button.classList.add(...ThemeIcon.asClassNameArray(icon));
		button.tabIndex = 0;
		button.setAttribute('role', 'button');
		button.setAttribute('aria-label', label);
		this._register(this.hoverService.setupDelayedHover(button, { content: label }));
		this._register(addDisposableListener(button, EventType.CLICK, event => {
			event.stopPropagation();
			run();
		}));
		this._register(addDisposableListener(button, EventType.DBLCLICK, event => event.stopPropagation()));
		this._register(addDisposableListener(button, EventType.KEY_DOWN, (browserEvent: KeyboardEvent) => {
			const event = new StandardKeyboardEvent(browserEvent);
			if (event.equals(KeyCode.Enter) || event.equals(KeyCode.Space)) {
				event.preventDefault();
				event.stopPropagation();
				run();
			}
		}));
		return button;
	}
}
