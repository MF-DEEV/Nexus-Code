/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The names a function works with, listed the way Unreal's My Blueprint panel lists variables.
//
// Every one of them is already on the canvas as a named output pin, so the list is read off the
// drawing; the one thing the drawing does not say is whether the name can be given a new value,
// which is what the declaration's keyword says - so that alone is read from the file.

import * as ts from 'typescript';
import { Blueprint } from './model';
import { namesFrom } from './scope';
import { scriptKindOf } from './scriptKind';

export interface Variable {
	readonly name: string;
	/** Where it comes from, as the palette says it: a parameter, a line, a loop's element. */
	readonly from: string;
	/** The node handing it out and the pin it leaves by; absent for a name the file declares. */
	readonly node?: string;
	readonly pin?: string;
	/** Whether it can be written to: a parameter, a `let`, a `var` or a caught error, never a `const`. */
	readonly settable: boolean;
}

/**
 * The function's own names first, in the order they are introduced, then the file's. A name the
 * function introduces more than once is listed each time, because each is a different value.
 */
export function variablesOf(blueprint: Blueprint, text: string): Variable[] {
	const source = ts.createSourceFile(blueprint.fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(blueprint.fileName));
	const own: Variable[] = [];
	for (const node of [...blueprint.nodes].sort((left, right) => left.span.start - right.span.start)) {
		const names = namesFrom(node);
		const pins = node.outputs.filter(pin => pin.kind === 'data' && pin.name);
		names.forEach((name, index) => {
			// `seen += item` hands `seen` on as well, but it is the same variable given a new value,
			// not a new one: only a node that declares the name lists it.
			const where = declaredIn(source, node);
			const settable = assignable(source, name.name, where.start, where.end);
			if (settable !== undefined) {
				own.push({ name: name.name, from: name.from, node: node.id, pin: pins[index].id, settable });
			}
		});
	}
	const taken = new Set(own.map(variable => variable.name));
	const file = blueprint.fileNames
		.filter(name => !taken.has(name))
		.map(name => ({ name, from: 'from the file', settable: false }));
	return [...own, ...file];
}

/**
 * Where the declaration a pin's name comes from is written. For most nodes that is the node itself;
 * a loop's element is declared in its header and a try's error in its catch, and their bodies may
 * declare the same name again - `try { const e = 1; } catch (e) {}` - which is a different value.
 */
function declaredIn(source: ts.SourceFile, node: Blueprint['nodes'][number]): { start: number; end: number } {
	let found: { start: number; end: number } | undefined;
	const visit = (candidate: ts.Node): void => {
		if (found || candidate.getEnd() < node.span.end || candidate.getStart(source) > node.span.start) {
			return;
		}
		if (candidate.getStart(source) === node.span.start && candidate.getEnd() === node.span.end) {
			if (ts.isTryStatement(candidate) && candidate.catchClause?.variableDeclaration && node.kind === 'try') {
				const declaration = candidate.catchClause.variableDeclaration;
				found = { start: declaration.getStart(source), end: declaration.getEnd() };
			} else if ((ts.isForOfStatement(candidate) || ts.isForInStatement(candidate) || ts.isForStatement(candidate)) && candidate.initializer && node.kind === 'loop') {
				found = { start: candidate.initializer.getStart(source), end: candidate.initializer.getEnd() };
			} else if (ts.isFunctionLike(candidate) && node.kind === 'entry' && candidate.parameters.length) {
				// A parameter, not the function's own name: `function x(x)` takes a new x.
				found = { start: candidate.parameters.pos, end: candidate.parameters.end };
			}
			// A function that is the whole file shares its bytes with the file itself, which is not it.
			if (found) {
				return;
			}
		}
		ts.forEachChild(candidate, visit);
	};
	if (node.kind === 'try' || node.kind === 'loop' || node.kind === 'entry') {
		visit(source);
	}
	return found ?? { start: node.span.start, end: node.span.end };
}

/**
 * Whether the declaration of this name, written somewhere in these bytes, takes a new value - or
 * nothing when the bytes hold no declaration of it at all.
 */
function assignable(source: ts.SourceFile, name: string, start: number, end: number): boolean | undefined {
	let found: boolean | undefined;
	const visit = (node: ts.Node): void => {
		if (found !== undefined || node.getEnd() < start || node.getStart(source) > end) {
			return;
		}
		if (ts.isIdentifier(node) && node.text === name) {
			const declaration = declarationOf(node);
			if (declaration !== undefined) {
				found = declaration;
				return;
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

/** For an identifier that is the name a declaration introduces, whether that declaration can be assigned to. */
function declarationOf(identifier: ts.Identifier): boolean | undefined {
	let binding: ts.Node = identifier.parent;
	// Destructuring: `const { a, b: [c] } = o` - climb to what declares the whole pattern.
	while (ts.isBindingElement(binding) || ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
		binding = binding.parent;
	}
	if (ts.isParameter(binding)) {
		return true;
	}
	if (ts.isVariableDeclaration(binding)) {
		if (ts.isCatchClause(binding.parent)) {
			return true;
		}
		const list = binding.parent;
		return ts.isVariableDeclarationList(list) && (list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing)) === 0;
	}
	if ((ts.isFunctionDeclaration(binding) || ts.isClassDeclaration(binding) || ts.isEnumDeclaration(binding)) && binding.name === identifier) {
		return false;
	}
	return undefined;
}
