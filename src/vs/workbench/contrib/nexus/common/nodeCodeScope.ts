/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The ports of a node read from a parse of the file rather than guessed from its text: every name
// is resolved through the scopes it sits in, so a shadowed name, a property that shares a name
// with a variable, or a global the code merely calls is never mistaken for data crossing the
// node's boundary. The tree comes from tree-sitter; the rules that say what declares, reads and
// writes a name in each language are in nodeCodeScopeRules.ts.

import { INodeCodePorts } from './nodeCode.js';

/** One node of a syntax tree, copied out of tree-sitter so the analysis is plain JavaScript. */
export interface ISyntaxNode {
	readonly type: string;
	/** The field this node fills in its parent, if any. */
	readonly field: string | undefined;
	readonly start: number;
	readonly end: number;
	readonly named: boolean;
	readonly children: ISyntaxNode[];
	readonly parent: ISyntaxNode | undefined;
}

/** The part of tree-sitter's TreeCursor that copying a tree needs. */
export interface ISyntaxCursor {
	readonly nodeType: string;
	readonly nodeIsNamed: boolean;
	readonly currentFieldName: string | null;
	readonly startIndex: number;
	readonly endIndex: number;
	gotoFirstChild(): boolean;
	gotoNextSibling(): boolean;
	gotoParent(): boolean;
}

/**
 * Copies the tree under `cursor` into plain objects in one walk. Reading a tree-sitter node
 * crosses into wasm on every property, and the analysis visits most nodes more than once.
 */
export function readSyntaxTree(cursor: ISyntaxCursor): ISyntaxNode {
	const make = (parent: ISyntaxNode | undefined): ISyntaxNode => ({
		type: cursor.nodeType,
		field: cursor.currentFieldName ?? undefined,
		start: cursor.startIndex,
		end: cursor.endIndex,
		named: cursor.nodeIsNamed,
		children: [],
		parent,
	});

	const root = make(undefined);
	if (!cursor.gotoFirstChild()) {
		return root;
	}
	let parent = root;
	while (true) {
		const node = make(parent);
		parent.children.push(node);
		if (cursor.gotoFirstChild()) {
			parent = node;
			continue;
		}
		while (!cursor.gotoNextSibling()) {
			cursor.gotoParent();
			if (!parent.parent) {
				return root;
			}
			parent = parent.parent;
		}
	}
}

export const enum Access {
	Read = 1,
	Write = 2,
	ReadWrite = 3,
}

export const enum BindingKind {
	Variable,
	Parameter,
	Function,
	Class,
	Import,
	/** A field of a class, read bare inside its methods: state of the object, not of the code. */
	Member,
}

export type ScopeKind = 'module' | 'function' | 'class' | 'block';

/** What a name does where it stands. */
export interface IRole {
	readonly declare?: {
		readonly kind: BindingKind;
		/**
		 * `current` is the innermost scope; `function` the nearest function, class or module,
		 * skipping blocks; `outside` the scope around the one the declaring node opens, as a
		 * function's own name lives outside its body.
		 */
		readonly target: 'current' | 'function' | 'outside';
		/** A new binding even when the scope has one of this name (Rust's `let`). */
		readonly shadow?: boolean;
		/** Where the binding starts to be visible, when that is after its declaration. */
		readonly visibleFrom?: number;
	};
	/** How the name is used; a declaration is a write unless this says otherwise. */
	readonly access?: Access;
	/**
	 * Where a write takes effect, when that is after the name: `x = x + 1` reads `x` before it
	 * writes it, though the written `x` comes first in the text.
	 */
	readonly writtenAt?: number;
	/** The name is not a variable here: a property, a label, a path, an alias of something else. */
	readonly ignore?: true;
	/** Python's `global` and `nonlocal`: the name lives in another scope from here on. */
	readonly redirect?: 'global' | 'nonlocal';
}

export interface IScopeRules {
	/** The scope a node opens, if it opens one. */
	scopeOf(node: ISyntaxNode): ScopeKind | undefined;
	/** Whether a node is a name that can be declared, read or written. */
	isName(node: ISyntaxNode): boolean;
	/** Whether a subtree holds no values at all: types, import paths, labels, member names. */
	skips(node: ISyntaxNode): boolean;
	/** Whether a node sits in a binding position of a destructuring pattern. */
	inPattern(node: ISyntaxNode): boolean;
	/**
	 * What the name does, judged on `top`: the name itself or the outermost pattern it is part
	 * of. `name` is the name, for rules that need to look at the name itself.
	 */
	roleOf(top: ISyntaxNode, name: ISyntaxNode, source: string): IRole | undefined;
	/** Python: a class body's names are not visible to the functions defined inside it. */
	readonly classScopesHidden?: boolean;
	/**
	 * Whether a subtree inside a function's own scope is evaluated outside it, as Python reads a
	 * parameter's default where the function is defined.
	 */
	evaluatedOutside?(node: ISyntaxNode): boolean;
}

interface IScope {
	readonly node: ISyntaxNode;
	readonly kind: ScopeKind;
	readonly parent: IScope | undefined;
	readonly bindings: Map<string, IBinding[]>;
	readonly redirects: Map<string, 'global' | 'nonlocal'>;
}

interface IReference {
	readonly start: number;
	readonly access: Access;
}

export interface IBinding {
	readonly name: string;
	readonly kind: BindingKind;
	readonly declaredAt: number;
	readonly visibleFrom: number;
	/** Every use of the binding, declarations included, in source order once analysis is done. */
	readonly references: IReference[];
}

export interface IScopeAnalysis {
	readonly bindings: readonly IBinding[];
}

const INPUT_KINDS = new Set([BindingKind.Variable, BindingKind.Parameter]);
const OUTPUT_KINDS = new Set([BindingKind.Variable, BindingKind.Parameter, BindingKind.Function, BindingKind.Class]);

/** Resolves every name in the tree to the binding it means. */
export function analyzeScopes(root: ISyntaxNode, source: string, rules: IScopeRules): IScopeAnalysis {
	const bindings: IBinding[] = [];
	const pending: { name: string; scope: IScope; start: number; access: Access; at: number }[] = [];

	const newScope = (node: ISyntaxNode, kind: ScopeKind, parent: IScope | undefined): IScope =>
		({ node, kind, parent, bindings: new Map(), redirects: new Map() });

	const functionScope = (scope: IScope): IScope => {
		let current = scope;
		while (current.kind === 'block' && current.parent) {
			current = current.parent;
		}
		return current;
	};

	const moduleScope = (scope: IScope): IScope => {
		let current = scope;
		while (current.parent) {
			current = current.parent;
		}
		return current;
	};

	const declare = (scope: IScope, name: string, at: number, role: NonNullable<IRole['declare']>, access: Access, writtenAt: number): void => {
		let target = role.target === 'function' ? functionScope(scope) : scope;
		if (role.target === 'outside' && target.parent) {
			target = target.parent;
		}
		const redirect = target.redirects.get(name);
		if (redirect === 'global') {
			target = moduleScope(target);
		} else if (redirect === 'nonlocal' && target.parent) {
			pending.push({ name, scope: target.parent, start: at, access, at: writtenAt });
			return;
		}

		const existing = target.bindings.get(name);
		if (existing && !role.shadow) {
			existing[0].references.push({ start: writtenAt, access });
			return;
		}
		const binding: IBinding = {
			name,
			kind: role.kind,
			declaredAt: at,
			visibleFrom: role.visibleFrom ?? target.node.start,
			references: [{ start: writtenAt, access }],
		};
		bindings.push(binding);
		if (existing) {
			existing.push(binding);
		} else {
			target.bindings.set(name, [binding]);
		}
	};

	const visitName = (node: ISyntaxNode, scope: IScope): void => {
		let top = node;
		while (top.parent && rules.inPattern(top)) {
			top = top.parent;
		}
		const role = rules.roleOf(top, node, source);
		if (role?.ignore) {
			return;
		}
		const name = source.slice(node.start, node.end);
		if (role?.redirect) {
			functionScope(scope).redirects.set(name, role.redirect);
			return;
		}
		if (role?.declare) {
			declare(scope, name, node.start, role.declare, role.access ?? Access.Write, role.writtenAt ?? node.start);
			return;
		}
		pending.push({ name, scope, start: node.start, access: role?.access ?? Access.Read, at: role?.writtenAt ?? node.start });
	};

	// Iterative, because generated code nests deeper than the stack would like.
	const stack: { node: ISyntaxNode; scope: IScope }[] = [];
	const rootScope = newScope(root, 'module', undefined);
	for (let index = root.children.length - 1; index >= 0; index--) {
		stack.push({ node: root.children[index], scope: rootScope });
	}
	while (stack.length > 0) {
		const { node, scope: outer } = stack.pop()!;
		if (!node.named || rules.skips(node)) {
			continue;
		}
		const kind = rules.scopeOf(node);
		const scope = kind ? newScope(node, kind, outer) : (rules.evaluatedOutside?.(node) && outer.parent ? outer.parent : outer);
		if (rules.isName(node)) {
			visitName(node, scope);
		}
		for (let index = node.children.length - 1; index >= 0; index--) {
			stack.push({ node: node.children[index], scope });
		}
	}

	for (const reference of pending) {
		resolve(reference.scope, reference.name, reference.start, rules)?.references.push({ start: reference.at, access: reference.access });
	}
	for (const binding of bindings) {
		binding.references.sort((a, b) => a.start - b.start);
	}
	return { bindings };
}

function resolve(from: IScope, name: string, at: number, rules: IScopeRules): IBinding | undefined {
	for (let scope: IScope | undefined = from; scope; scope = scope.parent) {
		if (rules.classScopesHidden && scope.kind === 'class' && scope !== from) {
			continue;
		}
		const redirect = scope.redirects.get(name);
		if (redirect === 'global') {
			let module = scope;
			while (module.parent) {
				module = module.parent;
			}
			return lastVisible(module.bindings.get(name), at);
		}
		if (redirect === 'nonlocal') {
			continue;
		}
		const found = lastVisible(scope.bindings.get(name), at);
		if (found) {
			return found;
		}
	}
	return undefined;
}

function lastVisible(candidates: readonly IBinding[] | undefined, at: number): IBinding | undefined {
	if (!candidates) {
		return undefined;
	}
	let found: IBinding | undefined;
	for (const candidate of candidates) {
		if (candidate.visibleFrom <= at) {
			found = candidate;
		}
	}
	return found;
}

/**
 * The data crossing the boundary of `[start, end)`. An input is a variable declared before the
 * range whose first use inside it reads it. An output is anything the range writes - declares or
 * assigns - that the code after the range reads before writing it again. A name can be both: a
 * running total comes in, is added to and goes on.
 */
export function portsFromScopes(analysis: IScopeAnalysis, start: number, end: number): INodeCodePorts {
	const inputs: { name: string; at: number }[] = [];
	const outputs: { name: string; at: number }[] = [];
	const inside = (offset: number) => offset >= start && offset < end;

	for (const binding of analysis.bindings) {
		const within = binding.references.filter(reference => inside(reference.start));
		if (within.length === 0) {
			continue;
		}

		if (INPUT_KINDS.has(binding.kind) && binding.declaredAt < start && (within[0].access & Access.Read)) {
			inputs.push({ name: binding.name, at: within[0].start });
		}

		const firstWrite = within.find(reference => reference.access & Access.Write);
		const firstAfter = binding.references.find(reference => reference.start >= end);
		if (OUTPUT_KINDS.has(binding.kind) && firstWrite && firstAfter && (firstAfter.access & Access.Read)) {
			outputs.push({ name: binding.name, at: firstWrite.start });
		}
	}

	return {
		inputs: unique(inputs),
		outputs: unique(outputs),
	};
}

/** Names in the order the code first meets them; two bindings can share a name across scopes. */
function unique(entries: { name: string; at: number }[]): string[] {
	return [...new Set(entries.sort((a, b) => a.at - b.at).map(entry => entry.name))];
}
