/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { INodeCode, INodeCodeRelation, NO_RELATION } from '../common/nodeCode.js';

export interface INodeCodeBlockCallbacks {
	readonly onExpand: () => void;
	readonly onRemove: () => void;
	readonly onEditPorts: () => void;
	readonly onRename: (name: string) => void;
	readonly onSelect: () => void;
}

export interface INodeCodeBlock extends IDisposable {
	readonly domNode: HTMLElement;
	readonly heightInLines: number;
}

function appendPorts(container: HTMLElement, label: string, names: string[], className: string, matched: ReadonlySet<string>): void {
	if (names.length === 0) {
		return;
	}
	const group = append(container, $('.nexus-node-code-ports-group'));
	append(group, $('span.nexus-node-code-ports-label')).textContent = label;
	for (const name of names) {
		const port = append(group, $(`span.nexus-node-code-port.${className}`));
		port.textContent = name;
		port.classList.toggle('is-matched', matched.has(name));
	}
}

/** Builds the block that stands in for a collapsed range: title, ports and its actions. */
export function renderNodeCodeBlock(node: INodeCode, callbacks: INodeCodeBlockCallbacks, relation: INodeCodeRelation = NO_RELATION): INodeCodeBlock {
	const store = new DisposableStore();
	const domNode = $('.nexus-node-code-overlay');
	const card = append(domNode, $('.nexus-node-code'));
	if (relation.relation !== 'none') {
		card.classList.add(`is-${relation.relation}`);
	}

	const header = append(card, $('.nexus-node-code-header'));

	const expand = append(header, $('a.nexus-node-code-action'));
	expand.classList.add(...ThemeIcon.asClassNameArray(Codicon.chevronRight));
	expand.title = localize('nexus.nodeCode.expand', "Expand Node");
	expand.tabIndex = 0;
	store.add(addDisposableListener(expand, EventType.CLICK, event => {
		event.stopPropagation();
		callbacks.onExpand();
	}));

	const title = append(header, $('span.nexus-node-code-title'));
	title.textContent = node.name;
	title.title = localize('nexus.nodeCode.rename', "Double-click to rename");
	store.add(addDisposableListener(title, EventType.DBLCLICK, event => {
		event.stopPropagation();
		const input = $('input.nexus-node-code-rename') as HTMLInputElement;
		input.value = node.name;
		title.replaceWith(input);
		input.focus();
		input.select();
		const commit = (accept: boolean) => {
			const value = input.value.trim();
			input.replaceWith(title);
			if (accept && value && value !== node.name) {
				callbacks.onRename(value);
			}
		};
		store.add(addDisposableListener(input, EventType.BLUR, () => commit(true)));
		store.add(addDisposableListener(input, EventType.KEY_DOWN, (keyEvent: KeyboardEvent) => {
			if (keyEvent.key === 'Enter') {
				keyEvent.preventDefault();
				commit(true);
			} else if (keyEvent.key === 'Escape') {
				keyEvent.preventDefault();
				commit(false);
			}
		}));
	}));

	const lineCount = node.endLineNumber - node.startLineNumber + 1;
	append(header, $('span.nexus-node-code-lines')).textContent = localize('nexus.nodeCode.lines', "{0} lines", lineCount);

	const actions = append(header, $('.nexus-node-code-actions'));

	const edit = append(actions, $('a.nexus-node-code-action'));
	edit.classList.add(...ThemeIcon.asClassNameArray(Codicon.edit));
	edit.title = localize('nexus.nodeCode.editPorts', "Edit Inputs and Outputs");
	edit.tabIndex = 0;
	store.add(addDisposableListener(edit, EventType.CLICK, event => {
		event.stopPropagation();
		callbacks.onEditPorts();
	}));

	const remove = append(actions, $('a.nexus-node-code-action'));
	remove.classList.add(...ThemeIcon.asClassNameArray(Codicon.close));
	remove.title = localize('nexus.nodeCode.remove', "Remove Node");
	remove.tabIndex = 0;
	store.add(addDisposableListener(remove, EventType.CLICK, event => {
		event.stopPropagation();
		callbacks.onRemove();
	}));

	const ports = append(card, $('.nexus-node-code-ports'));
	appendPorts(ports, localize('nexus.nodeCode.inputs', "in"), node.inputs, 'is-input', relation.matchedPorts);
	appendPorts(ports, localize('nexus.nodeCode.outputs', "out"), node.outputs, 'is-output', relation.matchedPorts);
	if (node.inputs.length === 0 && node.outputs.length === 0) {
		append(ports, $('span.nexus-node-code-ports-empty')).textContent = localize('nexus.nodeCode.noPorts', "no detected inputs or outputs");
	}

	store.add(addDisposableListener(card, EventType.CLICK, () => callbacks.onSelect()));
	store.add(addDisposableListener(card, EventType.DBLCLICK, () => callbacks.onExpand()));

	return {
		domNode,
		heightInLines: 2.4,
		dispose: () => store.dispose(),
	};
}
