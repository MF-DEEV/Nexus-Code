/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reading a function out of real source and into a Blueprint.
//
// Calls, names being set, branches, loops and returns get pins and wires; measured over 9946 real
// functions in this repository, that draws 97.6% of them with nothing left over. Whatever remains
// becomes a node showing its own source verbatim, which is the escape hatch that lets this work on
// arbitrary code rather than a toy subset. Every node covers exactly one statement and every pin
// points at the expression it reads, so an edit made on the canvas is a replacement of known bytes
// and nothing else in the file is ever touched.

import * as ts from 'typescript';
import { Blueprint, BlueprintNode, checksumOf, computeCoverage, dataPin, execPin, Pin, SourceSpan, Wire } from './model';

/** Pin labels are drawn in a box, so the source they show is cut to something that fits. */
const PIN_LABEL_LENGTH = 40;
/** Titles have more room than pins, but not much more. */
const TITLE_LENGTH = 30;

interface Producer {
	readonly node: string;
	readonly pin: string;
}

/** An execution pin left dangling, waiting for whatever runs next. */
interface ExecEnd {
	readonly node: string;
	readonly pin: string;
}

class Builder {
	private counter = 0;
	readonly nodes: BlueprintNode[] = [];
	readonly wires: Wire[] = [];
	/** Which node currently produces each visible name. Shadowing simply overwrites. */
	private readonly scope = new Map<string, Producer>();

	constructor(private readonly source: ts.SourceFile) { }

	nextId(prefix: string): string {
		return `${prefix}${++this.counter}`;
	}

	spanOf(node: ts.Node): SourceSpan {
		const start = node.getStart(this.source);
		const end = node.getEnd();
		return {
			start,
			end,
			startLine: this.source.getLineAndCharacterOfPosition(start).line + 1,
			endLine: this.source.getLineAndCharacterOfPosition(end).line + 1,
		};
	}

	textOf(node: ts.Node): string {
		return this.source.text.slice(node.getStart(this.source), node.getEnd());
	}

	/**
	 * A pin reading an expression: labelled with as much of its source as fits, carrying all of it,
	 * and pointing back at where it lives.
	 */
	valuePin(id: string, expression: ts.Expression): Pin {
		const text = this.textOf(expression);
		return dataPin(id, label(text), undefined, this.spanOf(expression), text);
	}

	add(node: BlueprintNode): BlueprintNode {
		this.nodes.push(node);
		return node;
	}

	/**
	 * The comment a statement was written with: the run of `//` lines directly above it, or the
	 * one after it on its own line. Comments further up belong to the block, not to this line, so
	 * only a run that touches the statement counts.
	 */
	noteOn(statement: ts.Node): BlueprintNode['note'] {
		const ranges = ts.getLeadingCommentRanges(this.source.text, statement.getFullStart()) ?? [];
		const above = ranges.filter(range => range.kind === ts.SyntaxKind.SingleLineCommentTrivia);
		const touching: ts.CommentRange[] = [];
		for (let index = above.length - 1; index >= 0; index--) {
			const next = touching.length ? touching[0].pos : statement.getStart(this.source);
			const between = this.source.text.slice(above[index].end, next);
			// One line ending means the comment is on the line above. Two means a blank line was
			// left between them, and a comment set apart like that is about the block, not the line.
			if (between.trim() !== '' || (between.match(/\n/g) ?? []).length > 1) {
				break;
			}
			touching.unshift(above[index]);
		}
		if (touching.length) {
			const start = touching[0].pos;
			const end = touching[touching.length - 1].end;
			return { text: readComment(this.source.text.slice(start, end)), span: this.spanAt(start, end) };
		}

		const lineEnd = this.source.text.indexOf('\n', statement.getEnd());
		const rest = lineEnd < 0 ? this.source.text.slice(statement.getEnd()) : this.source.text.slice(statement.getEnd(), lineEnd);
		const trailing = /^[ \t]*(\/\/[^\r\n]*)/.exec(rest);
		if (trailing) {
			const start = statement.getEnd() + rest.indexOf('//');
			return { text: readComment(trailing[1]), span: this.spanAt(start, start + trailing[1].length) };
		}
		return undefined;
	}

	spanAt(start: number, end: number): SourceSpan {
		return {
			start,
			end,
			startLine: this.source.getLineAndCharacterOfPosition(start).line + 1,
			endLine: this.source.getLineAndCharacterOfPosition(end).line + 1,
		};
	}

	produce(name: string, node: string, pin: string): void {
		this.scope.set(name, { node, pin });
	}

	/** Wires an argument to whatever produces it, when that is something on this canvas. */
	connectData(expression: ts.Expression, target: { node: string; pin: string }): void {
		const root = rootIdentifier(expression);
		const producer = root && this.scope.get(root);
		if (producer) {
			this.wires.push({ from: producer, to: target, kind: 'data' });
		}
	}

	/**
	 * Joins every open end of the preceding execution to a node. There is more than one end
	 * whenever a branch rejoins: both arms continue into whatever follows the `if`.
	 */
	connectExec(ends: readonly ExecEnd[], toNode: string): void {
		for (const end of ends) {
			this.wires.push({ from: end, to: { node: toNode, pin: 'in' }, kind: 'exec' });
		}
	}
}

/** A comment as prose: the slashes and the indentation between lines are punctuation, not words. */
function readComment(source: string): string {
	return source
		.split('\n')
		.map(line => line.trim().replace(/^\/\/\s?/, ''))
		.join(' ')
		.trim();
}

/** What a pin says on the canvas: one line, short enough for a box. */
function label(text: string): string {
	const single = text.replace(/\s*\r?\n\s*/g, ' ');
	return single.length > PIN_LABEL_LENGTH ? `${single.slice(0, PIN_LABEL_LENGTH - 3)}...` : single;
}

/** The name an expression ultimately reads from: `a`, `a.b`, `a.b()` all root at `a`. */
function rootIdentifier(expression: ts.Expression): string | undefined {
	let current: ts.Node = expression;
	while (true) {
		if (ts.isIdentifier(current)) {
			return current.text;
		}
		if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
			current = current.expression;
			continue;
		}
		if (ts.isCallExpression(current) || ts.isAwaitExpression(current) || ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current)) {
			current = current.expression;
			continue;
		}
		return undefined;
	}
}

/** What to call a call node: the method name, not the whole expression. */
function callTitle(call: ts.CallExpression): string {
	const callee = call.expression;
	if (ts.isPropertyAccessExpression(callee)) {
		return callee.name.text;
	}
	if (ts.isIdentifier(callee)) {
		return callee.text;
	}
	return 'call';
}

/** `=` and every compound form of it: all of them write to their left-hand side. */
function isAssignment(kind: ts.SyntaxKind): boolean {
	return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function unwrapAwait(expression: ts.Expression): { expression: ts.Expression; awaited: boolean } {
	return ts.isAwaitExpression(expression)
		? { expression: expression.expression, awaited: true }
		: { expression, awaited: false };
}

/**
 * What a statement is really doing, with the wrappings that say nothing about it taken off. `void`
 * is a call whose result is deliberately dropped, and brackets around a destructuring assignment
 * are only there to stop the line starting with a brace. Measured over 9949 real functions, those
 * two accounted for 151 of the 245 statements this file could not draw.
 */
function peel(expression: ts.Expression): { expression: ts.Expression; awaited: boolean } {
	let current = expression;
	let awaited = false;
	for (; ;) {
		if (ts.isParenthesizedExpression(current)) {
			current = current.expression;
		} else if (ts.isVoidExpression(current)) {
			current = current.expression;
		} else if (ts.isAwaitExpression(current)) {
			current = current.expression;
			awaited = true;
		} else {
			return { expression: current, awaited };
		}
	}
}

/**
 * What a statement is called. SyntaxKind's reverse lookup hands back whichever name was declared
 * last against that number, so a `debugger;` would tell the reader it is "a LastStatement".
 */
function kindName(kind: ts.SyntaxKind): string {
	switch (kind) {
		case ts.SyntaxKind.DebuggerStatement: return 'DebuggerStatement';
		case ts.SyntaxKind.VariableStatement: return 'VariableStatement';
		default: return ts.SyntaxKind[kind];
	}
}

/** The name a declaration introduces, where it has one written down. */
function declaredName(statement: ts.Statement): string | undefined {
	if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
		return statement.name?.text;
	}
	if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement)) {
		return statement.name.text;
	}
	return undefined;
}

/** What a declaration is called on the box, since `declare` alone would say nothing. */
function declaredWhat(statement: ts.Statement): string {
	if (ts.isFunctionDeclaration(statement)) { return 'function'; }
	if (ts.isClassDeclaration(statement)) { return 'class'; }
	if (ts.isInterfaceDeclaration(statement)) { return 'interface'; }
	if (ts.isEnumDeclaration(statement)) { return 'enum'; }
	return 'type';
}

/** A call becomes one node whose arguments are input pins and whose result is an output pin. */
function emitCall(builder: Builder, call: ts.CallExpression, statement: ts.Statement, resultName: string | undefined, awaited: boolean): BlueprintNode {
	const id = builder.nextId('n');
	const inputs: Pin[] = [execPin('in')];
	const outputs: Pin[] = [execPin('out')];

	// Most calls in real code are made on something rather than free-standing, so what they are
	// called on is a pin of its own: wireable, and editable without retyping the whole statement.
	const callee = call.expression;
	if (ts.isPropertyAccessExpression(callee)) {
		inputs.push(builder.valuePin('target', callee.expression));
		builder.connectData(callee.expression, { node: id, pin: 'target' });
	}

	call.arguments.forEach((argument, index) => {
		const pin = builder.valuePin(`a${index}`, argument);
		inputs.push(pin);
		builder.connectData(argument, { node: id, pin: pin.id });
	});

	if (resultName) {
		outputs.push(dataPin('result', resultName));
	}

	const node = builder.add({
		id,
		kind: 'call',
		title: awaited ? `await ${callTitle(call)}` : callTitle(call),
		inputs,
		outputs,
		span: builder.spanOf(statement),
	});
	if (resultName) {
		builder.produce(resultName, id, 'result');
	}
	return node;
}

function emitOpaque(builder: Builder, statement: ts.Statement, reason: string): BlueprintNode {
	return builder.add({
		id: builder.nextId('n'),
		kind: 'code',
		title: builder.textOf(statement).split('\n')[0].slice(0, 60),
		inputs: [execPin('in')],
		outputs: [execPin('out')],
		span: builder.spanOf(statement),
		text: builder.textOf(statement),
		opaqueReason: reason,
	});
}

/** A node that gives names values: one input for the value, one output pin per name bound. */
function emitSet(builder: Builder, statement: ts.Statement, title: string, names: readonly string[], value: ts.Expression | undefined): BlueprintNode {
	const id = builder.nextId('n');
	const node = builder.add({
		id,
		kind: 'set',
		title,
		inputs: [execPin('in'), ...(value ? [builder.valuePin('value', value)] : [])],
		outputs: [execPin('out'), ...names.map(name => dataPin(name, name))],
		span: builder.spanOf(statement),
	});
	if (value) {
		builder.connectData(value, { node: id, pin: 'value' });
	}
	for (const name of names) {
		builder.produce(name, id, name);
	}
	return node;
}

/** The plain names a binding pattern introduces. Nested patterns are walked; rest included. */
function boundNames(name: ts.BindingName): string[] {
	if (ts.isIdentifier(name)) {
		return [name.text];
	}
	const names: string[] = [];
	for (const element of name.elements) {
		if (ts.isBindingElement(element)) {
			names.push(...boundNames(element.name));
		}
	}
	return names;
}

/**
 * Emits a run of statements, chaining their execution pins. Returns the ends left open, which is
 * empty after a `return` and more than one where a branch rejoins.
 */
function emitStatements(builder: Builder, statements: readonly ts.Statement[], entry: readonly ExecEnd[]): ExecEnd[] {
	let previous: ExecEnd[] = [...entry];

	for (const statement of statements) {
		let emitted: BlueprintNode;
		/**
		 * Set by constructs that contain other statements. Running it is deferred until the
		 * incoming execution wire has been recorded, so a node is always joined to what precedes
		 * it before anything inside it appears. It returns the ends left open.
		 */
		let expand: (() => ExecEnd[]) | undefined;

		if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
			const declaration = statement.declarationList.declarations[0];
			const name = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
			const initializer = declaration.initializer;

			if (name && initializer) {
				const { expression, awaited } = unwrapAwait(initializer);
				if (ts.isCallExpression(expression)) {
					emitted = emitCall(builder, expression, statement, name, awaited);
				} else {
					emitted = emitSet(builder, statement, name, [name], initializer);
				}
			} else if (name) {
				emitted = emitSet(builder, statement, name, [name], undefined);
			} else {
				// A destructuring pattern is one node handing out several names at once.
				const bound = boundNames(declaration.name);
				emitted = bound.length
					? emitSet(builder, statement, builder.textOf(declaration.name).slice(0, PIN_LABEL_LENGTH), bound, initializer)
					: emitOpaque(builder, statement, 'a declaration binding no plain names');
			}

		} else if (ts.isVariableStatement(statement)) {
			// Several names introduced in one statement: one node handing all of them out. Their
			// initialisers get no pins of their own - a pin has to name exactly the bytes it would
			// rewrite, and there is no one place here that means "the value".
			const names = statement.declarationList.declarations.flatMap(declaration => boundNames(declaration.name));
			emitted = names.length
				? emitSet(builder, statement, names.join(', ').slice(0, PIN_LABEL_LENGTH), names, undefined)
				: emitOpaque(builder, statement, 'a declaration binding no plain names');

		} else if (ts.isExpressionStatement(statement)) {
			const { expression, awaited } = peel(statement.expression);
			if (ts.isCallExpression(expression)) {
				emitted = emitCall(builder, expression, statement, undefined, awaited);
			} else if (ts.isBinaryExpression(expression) && isAssignment(expression.operatorToken.kind)) {
				// `x = v` and `x += v` alike: a node that writes one place, reading one value.
				const names = ts.isIdentifier(expression.left) ? [expression.left.text] : [];
				emitted = emitSet(builder, statement, builder.textOf(expression.left).slice(0, PIN_LABEL_LENGTH), names, expression.right);
			} else if (ts.isPrefixUnaryExpression(expression) || ts.isPostfixUnaryExpression(expression)) {
				const names = ts.isIdentifier(expression.operand) ? [expression.operand.text] : [];
				emitted = emitSet(builder, statement, builder.textOf(expression).slice(0, PIN_LABEL_LENGTH), names, expression.operand);
			} else if (ts.isNewExpression(expression)) {
				emitted = builder.add({
					id: builder.nextId('n'),
					kind: 'call',
					title: `new ${builder.textOf(expression.expression).slice(0, TITLE_LENGTH)}`,
					inputs: [execPin('in')],
					outputs: [execPin('out')],
					span: builder.spanOf(statement),
				});
			} else if (ts.isDeleteExpression(expression)) {
				// Taking a property off an object is a write like any other, and the thing being
				// taken off is the one part of it worth having as a pin.
				const id = builder.nextId('n');
				emitted = builder.add({
					id,
					kind: 'call',
					title: 'delete',
					inputs: [execPin('in'), builder.valuePin('target', expression.expression)],
					outputs: [execPin('out')],
					span: builder.spanOf(statement),
				});
				builder.connectData(expression.expression, { node: id, pin: 'target' });

			} else if (ts.isYieldExpression(expression)) {
				const id = builder.nextId('n');
				const value = expression.expression;
				emitted = builder.add({
					id,
					kind: 'yield',
					title: expression.asteriskToken ? 'yield each' : 'yield',
					inputs: [execPin('in'), ...(value ? [builder.valuePin('value', value)] : [])],
					outputs: [execPin('out')],
					span: builder.spanOf(statement),
				});
				if (value) {
					builder.connectData(value, { node: id, pin: 'value' });
				}

			} else if (awaited) {
				emitted = emitSet(builder, statement, `await ${builder.textOf(expression).slice(0, TITLE_LENGTH)}`, [], expression);
			} else if (ts.isVoidExpression(statement.expression)) {
				// `void x` where x is not a call is the idiom for "this value is deliberately not
				// used". It reads a value and hands nothing on, which is what a set with no names is.
				emitted = emitSet(builder, statement, `void ${builder.textOf(expression).slice(0, TITLE_LENGTH)}`, [], expression);
			} else {
				emitted = emitOpaque(builder, statement, 'an expression that is neither a call nor a write');
			}

		} else if (ts.isReturnStatement(statement)) {
			const id = builder.nextId('n');
			emitted = builder.add({
				id,
				kind: 'return',
				title: 'return',
				inputs: [execPin('in'), ...(statement.expression ? [builder.valuePin('value', statement.expression)] : [])],
				outputs: [],
				span: builder.spanOf(statement),
			});
			if (statement.expression) {
				builder.connectData(statement.expression, { node: id, pin: 'value' });
			}

		} else if (ts.isThrowStatement(statement)) {
			emitted = builder.add({
				id: builder.nextId('n'),
				kind: 'throw',
				title: 'throw',
				inputs: [execPin('in'), builder.valuePin('value', statement.expression)],
				outputs: [],
				span: builder.spanOf(statement),
			});

		} else if (ts.isIfStatement(statement)) {
			const id = builder.nextId('n');
			emitted = builder.add({
				id,
				kind: 'branch',
				title: 'branch',
				inputs: [execPin('in'), builder.valuePin('condition', statement.expression)],
				outputs: [execPin('then', 'then'), execPin('else', 'else')],
				span: builder.spanOf(statement),
			});
			builder.connectData(statement.expression, { node: id, pin: 'condition' });
			const branch = statement;
			expand = () => [
				...emitStatements(builder, blockStatements(branch.thenStatement), [{ node: id, pin: 'then' }]),
				...(branch.elseStatement
					? emitStatements(builder, blockStatements(branch.elseStatement), [{ node: id, pin: 'else' }])
					: [{ node: id, pin: 'else' }]),
			];

		} else if (ts.isTryStatement(statement)) {
			const id = builder.nextId('n');
			const clause = statement.catchClause;
			const error = clause?.variableDeclaration && ts.isIdentifier(clause.variableDeclaration.name)
				? clause.variableDeclaration.name.text
				: undefined;
			emitted = builder.add({
				id,
				kind: 'try',
				title: 'try',
				inputs: [execPin('in')],
				outputs: [
					execPin('body', 'try'),
					...(clause ? [execPin('catch', 'catch')] : []),
					...(statement.finallyBlock ? [execPin('finally', 'finally')] : []),
					...(error ? [dataPin('error', error)] : []),
				],
				span: builder.spanOf(statement),
			});
			const attempt = statement;
			expand = () => {
				const bodyEnds = emitStatements(builder, attempt.tryBlock.statements, [{ node: id, pin: 'body' }]);
				if (error) {
					builder.produce(error, id, 'error');
				}
				const catchEnds = attempt.catchClause
					? emitStatements(builder, attempt.catchClause.block.statements, [{ node: id, pin: 'catch' }])
					: [];
				// A finally runs whichever way the body left, so it is the only thing that continues.
				return attempt.finallyBlock
					? emitStatements(builder, attempt.finallyBlock.statements, [{ node: id, pin: 'finally' }])
					: [...bodyEnds, ...catchEnds];
			};

		} else if (ts.isSwitchStatement(statement)) {
			const id = builder.nextId('n');
			const clauses = statement.caseBlock.clauses;
			// With no default clause an unmatched value falls straight through the switch, so that
			// path needs a pin of its own to continue from.
			const hasDefault = clauses.some(clause => ts.isDefaultClause(clause));
			emitted = builder.add({
				id,
				kind: 'switch',
				title: 'switch',
				inputs: [execPin('in'), builder.valuePin('value', statement.expression)],
				outputs: [
					...clauses.map((clause, index) =>
						execPin(`c${index}`, ts.isCaseClause(clause) ? builder.textOf(clause.expression).slice(0, 24) : 'default')),
					...(hasDefault ? [] : [execPin('unmatched', 'unmatched')]),
				],
				span: builder.spanOf(statement),
			});
			builder.connectData(statement.expression, { node: id, pin: 'value' });
			expand = () => {
				const ends = clauses.flatMap((clause, index) =>
					emitStatements(builder, clause.statements, [{ node: id, pin: `c${index}` }]));
				return hasDefault ? ends : [...ends, { node: id, pin: 'unmatched' }];
			};

		} else if (ts.isBlock(statement)) {
			// A bare block is only a scope; drawing it as a box would say nothing.
			previous = emitStatements(builder, statement.statements, previous);
			continue;

		} else if (ts.isBreakStatement(statement) || ts.isContinueStatement(statement)) {
			emitted = builder.add({
				id: builder.nextId('n'),
				kind: 'jump',
				title: ts.isBreakStatement(statement) ? 'break' : 'continue',
				inputs: [execPin('in')],
				outputs: [],
				span: builder.spanOf(statement),
			});

		} else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
			|| ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement)) {
			// A name introduced here. A function, a class and an enum are values, so what they are
			// called becomes an output pin and whatever uses it further down wires back to here; a
			// type and an interface are not, and hand out nothing. The body is not drawn inside this
			// box - a nested function is a function, and gets a drawing of its own in the picker.
			const id = builder.nextId('n');
			const name = declaredName(statement);
			const value = !ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement);
			emitted = builder.add({
				id,
				kind: 'declare',
				title: name ? `${declaredWhat(statement)} ${name}` : declaredWhat(statement),
				inputs: [execPin('in')],
				outputs: [execPin('out'), ...(name && value ? [dataPin(name, name)] : [])],
				span: builder.spanOf(statement),
			});
			if (name && value) {
				builder.produce(name, id, name);
			}

		} else if (ts.isForOfStatement(statement) || ts.isForInStatement(statement) || ts.isWhileStatement(statement)
			|| ts.isForStatement(statement) || ts.isDoStatement(statement)) {
			const id = builder.nextId('n');
			const over = ts.isForOfStatement(statement) || ts.isForInStatement(statement) ? statement.expression : undefined;
			// What keeps it going round, where the loop says so in one expression. A `for(;;)` with
			// no condition says nothing, and neither does a for-of, which has `over` instead.
			const condition = ts.isWhileStatement(statement) || ts.isDoStatement(statement) ? statement.expression
				: ts.isForStatement(statement) ? statement.condition : undefined;
			const element = loopElementName(statement);
			emitted = builder.add({
				id,
				kind: 'loop',
				title: loopTitle(statement),
				inputs: [execPin('in'), ...(over ? [builder.valuePin('over', over)] : []), ...(condition ? [builder.valuePin('while', condition)] : [])],
				outputs: [execPin('body', 'body'), execPin('completed', 'completed'), ...(element ? [dataPin('element', element)] : [])],
				span: builder.spanOf(statement),
			});
			if (over) {
				builder.connectData(over, { node: id, pin: 'over' });
			}
			if (condition) {
				builder.connectData(condition, { node: id, pin: 'while' });
			}
			if (element) {
				builder.produce(element, id, 'element');
			}
			const loop = statement;
			expand = () => {
				emitStatements(builder, blockStatements(loop.statement), [{ node: id, pin: 'body' }]);
				return [{ node: id, pin: 'completed' }];
			};

		} else {
			emitted = emitOpaque(builder, statement, `a ${kindName(statement.kind)}`);
		}

		// Whatever the statement turned into, the comment written against it belongs to it.
		const note = builder.noteOn(statement);
		if (note) {
			const index = builder.nodes.indexOf(emitted);
			emitted = { ...emitted, note };
			builder.nodes[index] = emitted;
		}

		builder.connectExec(previous, emitted.id);
		if (expand) {
			previous = expand();
		} else {
			const outPin = emitted.outputs.find(pin => pin.kind === 'exec' && pin.id === 'out');
			previous = outPin ? [{ node: emitted.id, pin: outPin.id }] : [];
		}
	}

	return previous;
}

function loopElementName(statement: ts.Statement): string | undefined {
	if (!ts.isForOfStatement(statement) && !ts.isForInStatement(statement)) {
		return undefined;
	}
	if (!ts.isVariableDeclarationList(statement.initializer)) {
		return undefined;
	}
	const declaration = statement.initializer.declarations[0];
	return declaration && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
}

function loopTitle(statement: ts.Statement): string {
	if (ts.isForOfStatement(statement)) { return 'for each'; }
	if (ts.isForInStatement(statement)) { return 'for in'; }
	if (ts.isWhileStatement(statement)) { return 'while'; }
	if (ts.isDoStatement(statement)) { return 'do while'; }
	return 'for';
}

function blockStatements(statement: ts.Statement): readonly ts.Statement[] {
	return ts.isBlock(statement) ? statement.statements : [statement];
}

export type FunctionLike = ts.FunctionDeclaration | ts.MethodDeclaration | ts.FunctionExpression | ts.ArrowFunction;

/** Turns one function into a Blueprint. Returns undefined when it has no body to draw. */
export function blueprintFromFunction(source: ts.SourceFile, fn: FunctionLike, name: string): Blueprint | undefined {
	if (!fn.body || !ts.isBlock(fn.body)) {
		return undefined;
	}

	const builder = new Builder(source);
	const entryId = builder.nextId('entry');
	const parameterPins = fn.parameters
		.filter(parameter => ts.isIdentifier(parameter.name))
		.map(parameter => {
			const name = parameter.name as ts.Identifier;
			return dataPin(name.text, name.text, parameter.type ? builder.textOf(parameter.type) : undefined);
		});

	builder.nodes.push({
		id: entryId,
		kind: 'entry',
		title: name,
		inputs: [],
		outputs: [execPin('out'), ...parameterPins],
		span: builder.spanOf(fn),
	});
	for (const pin of parameterPins) {
		builder.produce(pin.name, entryId, pin.id);
	}

	emitStatements(builder, fn.body.statements, [{ node: entryId, pin: 'out' }]);

	return {
		name,
		fileName: source.fileName,
		checksum: checksumOf(source.text),
		span: builder.spanOf(fn),
		nodes: builder.nodes,
		wires: builder.wires,
		coverage: computeCoverage(builder.nodes),
	};
}

/** Every function in a file, in source order, with the name it should be drawn under. */
export function blueprintsFromSource(fileName: string, text: string): Blueprint[] {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const blueprints: Blueprint[] = [];

	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name) {
			const blueprint = blueprintFromFunction(source, node, node.name.text);
			if (blueprint) { blueprints.push(blueprint); }
		} else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
			const blueprint = blueprintFromFunction(source, node, node.name.text);
			if (blueprint) { blueprints.push(blueprint); }
		}
		ts.forEachChild(node, visit);
	};
	ts.forEachChild(source, visit);

	return blueprints;
}
