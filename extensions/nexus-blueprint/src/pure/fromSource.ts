/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reading a function out of real source and into a Blueprint.
//
// Calls, names being set, branches, loops and returns get pins and wires; measured over all 194672
// functions in this repository, that draws 99.99% of them with nothing left over. Whatever remains
// becomes a node showing its own source verbatim, which is the escape hatch that lets this work on
// arbitrary code rather than a toy subset. Every node covers exactly one statement and every pin
// points at the expression it reads, so an edit made on the canvas is a replacement of known bytes
// and nothing else in the file is ever touched.

import * as ts from 'typescript';
import { Blueprint, BlueprintNode, checksumOf, computeCoverage, dataPin, DIRECTIVE, execPin, namePinId, Pin, SourceSpan, Wire } from './model';
import { scriptKindOf } from './scriptKind';

/** Pin labels are drawn in a box, so the source they show is cut to something that fits. */
const PIN_LABEL_LENGTH = 40;
/** Titles have more room than pins, but not much more. */
const TITLE_LENGTH = 30;
/**
 * How far into an expression this will keep making nodes. Measured over this repository the
 * deepest expression nests 13, so nothing real reaches this; it is here so that generated or
 * minified source cannot walk the stack off the end, and what it stops simply stays on the pin.
 */
const MAX_EXPRESSION_DEPTH = 24;

interface Producer {
	readonly node: string;
	readonly pin: string;
}

/** A switch or loop being read, and the breaks that leave it. */
interface Breakable {
	readonly ends: ExecEnd[];
	/** How many trys with a finally, inside it, the reading is within. */
	guarded: number;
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
	/**
	 * One frame per block being read, holding what each name declared in it hid. A `const` inside
	 * an `if` is gone once the `if` ends, and without this the next reading of that name outside it
	 * wired to the one inside - 444 wires across this repository that pointed at a value the line
	 * reading it could never see.
	 */
	private readonly frames: Map<string, Producer | undefined>[] = [];
	/** One collector per switch or loop being read: where each `break` inside it leaves from. */
	private readonly breakables: Breakable[] = [];

	constructor(private readonly source: ts.SourceFile) { }

	/**
	 * Reads a block in a scope of its own. `let`, `const`, a class and the binding of a loop or a
	 * catch are put back the way they were when it ends; a `var`, a nested function and a write to
	 * a name from further out are not, because those outlive the block in the code too.
	 */
	scoped<T>(read: () => T): T {
		this.openScope();
		try {
			return read();
		} finally {
			this.closeScope();
		}
	}

	/** The two halves of `scoped`, for a loop, whose names exist before its node does. */
	openScope(): void {
		this.frames.push(new Map());
	}

	closeScope(): void {
		const frame = this.frames.pop();
		for (const [name, hidden] of frame ?? []) {
			if (hidden) {
				this.scope.set(name, hidden);
			} else {
				this.scope.delete(name);
			}
		}
	}

	/**
	 * Reads the body of a switch or a loop, collecting every `break` that leaves it. What follows
	 * the statement is where a break goes, so those are open ends of the statement as a whole: left
	 * out, the line after a switch whose every case breaks had nothing running into it at all.
	 */
	breakable(read: () => void): ExecEnd[] {
		const breakable: Breakable = { ends: [], guarded: 0 };
		this.breakables.push(breakable);
		try {
			read();
		} finally {
			this.breakables.pop();
		}
		return breakable.ends;
	}

	/**
	 * Whether a plain `break` here goes straight to what follows its switch or loop. Inside a try
	 * with a finally it does not - the finally runs first - and a wire straight past it would draw a
	 * path the code never takes, so such a break is left with nowhere drawn, as a return is.
	 */
	canBreak(): boolean {
		const innermost = this.breakables[this.breakables.length - 1];
		return !!innermost && innermost.guarded === 0;
	}

	leaveBy(end: ExecEnd): void {
		this.breakables[this.breakables.length - 1]?.ends.push(end);
	}

	/** Reads what a finally guards: a break inside it, out of the switch or loop around, runs the finally first. */
	guarded<T>(read: () => T): T {
		const innermost = this.breakables[this.breakables.length - 1];
		if (innermost) {
			innermost.guarded++;
		}
		try {
			return read();
		} finally {
			if (innermost) {
				innermost.guarded--;
			}
		}
	}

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

	spanOfMaybe(node: ts.Node | undefined): SourceSpan | undefined {
		return node ? this.spanOf(node) : undefined;
	}

	/** An execution output pin that starts the body written as this statement or clause. */
	bodyPin(id: string, name: string, written: ts.Statement | ts.CaseOrDefaultClause): Pin {
		if (ts.isCaseClause(written) || ts.isDefaultClause(written)) {
			// The statements of a clause begin right after its colon, which is where the list's own
			// position is: the colon is the last token the clause has before them.
			const start = written.statements.pos;
			const end = written.getEnd();
			return {
				...execPin(id, name),
				body: {
					shape: 'case',
					span: {
						start,
						end,
						startLine: this.source.getLineAndCharacterOfPosition(start).line + 1,
						endLine: this.source.getLineAndCharacterOfPosition(end).line + 1,
					},
				},
			};
		}
		return { ...execPin(id, name), body: { shape: ts.isBlock(written) ? 'block' : 'statement', span: this.spanOf(written) } };
	}

	/**
	 * The room inside a call's brackets. Taken from where the parser put the argument list rather
	 * than by searching for a bracket: the callee may hold any number of them itself, and so may a
	 * type argument - `useState<(() => void) | null>(null)` - and the first one found after the
	 * callee was the one inside `<...>`. The list starts right after its `(`, and a call ends on
	 * its `)`.
	 */
	bracketsOf(call: ts.CallExpression | ts.NewExpression): SourceSpan | undefined {
		if (!call.arguments) {
			return undefined;
		}
		const open = call.arguments.pos;
		const close = call.getEnd() - 1;
		if (this.source.text[open - 1] !== '(' || open > close || this.source.text[close] !== ')') {
			return undefined;
		}
		return this.spanAt(open, close);
	}

	/**
	 * What a call is made on or made of. A method is called on something, which is a pin of its own;
	 * a callee that is worked out rather than named - `factory()(k)`, `handlers[k](k)`, a function
	 * written and called on the spot - is one too, or the part of the line that decides what runs
	 * would be the one part with no drawing. `alwaysTarget` keeps a statement's pin for a free name
	 * such as `console`, which the statement form has always shown.
	 */
	calleePins(call: ts.CallExpression | ts.NewExpression, node: string, depth: number, alwaysTarget: boolean): Pin[] {
		const callee = call.expression;
		if (ts.isPropertyAccessExpression(callee)) {
			return alwaysTarget || !isFreeName(this, callee.expression)
				? [this.input('target', 'target', callee.expression, node, depth)]
				: [];
		}
		return isNamedCallee(callee) ? [] : [this.input('callee', 'callee', callee, node, depth)];
	}

	/**
	 * A pin reading an expression. Anything worked out becomes nodes of its own and the pin is left
	 * saying what it is for; anything written down stays on the pin as a field to type in. That is
	 * the whole of the difference between a Blueprint and a picture of some code.
	 */
	input(id: string, role: string, expression: ts.Expression, node: string, depth = 0): Pin {
		if (ts.isSpreadElement(expression)) {
			// `g(...args)` reads args, so that is what the wire comes from, and the label keeps the
			// dots so the box still says it is spread. The pin itself is the whole argument, dots and
			// all: it is what removing the argument takes out, and pointed at `args` alone, taking it
			// out left `g(...)` behind.
			const inner = this.input(id, role, expression.expression, node, depth);
			const text = this.textOf(expression);
			return { ...inner, name: `...${inner.name}`, span: this.spanOf(expression), text, literal: undefined };
		}
		const text = this.textOf(expression);
		const span = this.spanOf(expression);
		const producer = this.value(expression, depth);
		if (producer) {
			this.wires.push({ from: producer, to: { node, pin: id }, kind: 'data' });
			return dataPin(id, role, undefined, span, text);
		}
		return dataPin(id, label(text), undefined, span, text, isWritten(expression));
	}

	/**
	 * The node that works an expression out, where one is needed. A name already on the canvas
	 * wires back to whatever produced it, and a value written down needs no node at all - so this
	 * answers with nothing for those two, and the pin keeps them.
	 */
	value(expression: ts.Expression, depth = 0): Producer | undefined {
		if (depth > MAX_EXPRESSION_DEPTH) {
			return undefined;
		}
		const inner = peelValue(expression);
		const next = depth + 1;

		if (ts.isIdentifier(inner)) {
			return this.scope.get(inner.text);
		}
		if (isWritten(inner)) {
			return undefined;
		}
		if (ts.isAwaitExpression(inner)) {
			const awaited = peelValue(inner.expression);
			return ts.isCallExpression(awaited) || ts.isNewExpression(awaited)
				? this.callValue(awaited, true, next)
				: this.valueNode('op', 'await', inner, id => [this.input('a', 'a', inner.expression, id, next)]);
		}

		if (ts.isPropertyAccessExpression(inner)) {
			return this.valueNode('get', inner.name.text, inner, id => [this.input('target', 'target', inner.expression, id, next)], undefined, inner.name);
		}
		if (ts.isElementAccessExpression(inner)) {
			return this.valueNode('get', 'item', inner, id => [
				this.input('target', 'target', inner.expression, id, next),
				this.input('index', 'index', inner.argumentExpression, id, next),
			]);
		}
		if (ts.isBinaryExpression(inner) && !isAssignment(inner.operatorToken.kind)) {
			const operator = ts.tokenToString(inner.operatorToken.kind) ?? '?';
			return this.valueNode('op', operator, inner, id => [
				this.input('a', 'a', inner.left, id, next),
				this.input('b', 'b', inner.right, id, next),
			], operatorResult(inner.operatorToken.kind), inner.operatorToken);
		}
		if (ts.isPrefixUnaryExpression(inner) || ts.isPostfixUnaryExpression(inner)) {
			const operator = ts.tokenToString(inner.operator) ?? '?';
			const title = ts.isPrefixUnaryExpression(inner) ? operator : `${operator} after`;
			return this.valueNode('op', title, inner, id => [this.input('a', 'a', inner.operand, id, next)], operatorResult(inner.operator));
		}
		if (ts.isTypeOfExpression(inner) || ts.isDeleteExpression(inner) || ts.isVoidExpression(inner)) {
			const title = ts.isTypeOfExpression(inner) ? 'type of' : ts.isDeleteExpression(inner) ? 'delete' : 'void';
			const produces = ts.isTypeOfExpression(inner) ? 'string' : ts.isDeleteExpression(inner) ? 'boolean' : undefined;
			return this.valueNode('op', title, inner, id => [this.input('a', 'a', inner.expression, id, next)], produces);
		}
		if (ts.isConditionalExpression(inner)) {
			return this.valueNode('select', 'select', inner, id => [
				this.input('condition', 'condition', inner.condition, id, next),
				this.input('true', 'true', inner.whenTrue, id, next),
				this.input('false', 'false', inner.whenFalse, id, next),
			]);
		}
		if (ts.isCallExpression(inner) || ts.isNewExpression(inner)) {
			return this.callValue(inner, false, next);
		}
		if (ts.isArrayLiteralExpression(inner)) {
			return this.valueNode('make', 'make array', inner, id =>
				inner.elements.map((element, index) => this.input(`e${index}`, String(index), element, id, next)), 'array');
		}
		if (ts.isObjectLiteralExpression(inner)) {
			return this.valueNode('make', 'make object', inner, id => objectPins(this, inner, id, next), '{');
		}
		if (ts.isTemplateExpression(inner)) {
			return this.valueNode('format', 'format', inner, id =>
				inner.templateSpans.map((templateSpan, index) => this.input(`h${index}`, String(index), templateSpan.expression, id, next)), 'string');
		}
		if (ts.isJsxElement(inner) || ts.isJsxSelfClosingElement(inner) || ts.isJsxFragment(inner)) {
			return this.elementValue(inner, next);
		}
		if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
			return this.valueNode('lambda', lambdaTitle(inner), inner, () => []);
		}
		return undefined;
	}

	private callValue(call: ts.CallExpression | ts.NewExpression, awaited: boolean, depth: number): Producer {
		const callee = call.expression;
		const written = ts.isNewExpression(call) ? `new ${this.textOf(callee).slice(0, TITLE_LENGTH)}` : callTitle(call as ts.CallExpression);
		// Only a plain call's title is exactly the bytes it stands for. `await f` and `new X` say
		// two things, and a box offering to retype the whole of it would rewrite only half.
		const named = !awaited && !ts.isNewExpression(call) ? calleeToken(callee) : undefined;
		const brackets = this.bracketsOf(call);
		return this.valueNode('call', awaited ? `await ${written}` : written, call, id => [
			...this.calleePins(call, id, depth, false),
			...(call.arguments ?? []).map((argument, index) => this.input(`a${index}`, argumentRole(index), argument, id, depth)),
		], undefined, named, brackets);
	}

	private elementValue(element: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment, depth: number): Producer {
		const opening = ts.isJsxElement(element) ? element.openingElement : ts.isJsxFragment(element) ? undefined : element;
		const attributes = opening ? opening.attributes.properties : [];
		const children = ts.isJsxSelfClosingElement(element) ? [] : element.children;
		return this.valueNode('element', jsxTitle(this, element), element, id => [
			...attributes.flatMap((attribute, index) => {
				if (ts.isJsxSpreadAttribute(attribute)) {
					return [this.input(`s${index}`, '...', attribute.expression, id, depth)];
				}
				const name = attribute.name.getText(this.source);
				if (!attribute.initializer) {
					return [dataPin(`p${index}`, name, undefined, this.spanOf(attribute), name, true)];
				}
				if (ts.isJsxExpression(attribute.initializer)) {
					return attribute.initializer.expression
						? [this.input(`p${index}`, name, attribute.initializer.expression, id, depth)]
						: [];
				}
				const written = this.textOf(attribute.initializer);
				return [dataPin(`p${index}`, label(written), undefined, this.spanOf(attribute.initializer), written, true, name)];
			}),
			...children.flatMap((child, index) => {
				if (ts.isJsxExpression(child)) {
					return child.expression ? [this.input(`c${index}`, 'child', child.expression, id, depth)] : [];
				}
				if (ts.isJsxText(child)) {
					const written = child.getText(this.source).trim();
					return written ? [dataPin(`c${index}`, label(written), undefined, this.spanOf(child), child.getText(this.source), true)] : [];
				}
				return [this.input(`c${index}`, 'child', child, id, depth)];
			}),
		]);
	}

	private valueNode(kind: BlueprintNode['kind'], title: string, expression: ts.Node, build: (id: string) => Pin[], produces?: string, titleToken?: ts.Node, argumentsSpan?: SourceSpan): Producer {
		const id = this.nextId('v');
		const inputs = build(id);
		this.add({
			id,
			kind,
			title,
			titleSpan: titleToken ? this.spanOf(titleToken) : undefined,
			argumentsSpan,
			inputs,
			outputs: [dataPin('value', '', produces)],
			span: this.spanOf(expression),
		});
		return { node: id, pin: 'value' };
	}

	inScope(name: string): boolean {
		return this.scope.has(name);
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
		// A directive is an instruction about the line below it, not prose about it: read into the
		// note, rewording or clearing the note deleted the `// @ts-expect-error` the line needed.
		// The note is the prose above the last directive in the run, when there is any.
		const isDirective = (range: ts.CommentRange) => DIRECTIVE.test(this.source.text.slice(range.pos, range.end));
		const lastDirective = touching.map(isDirective).lastIndexOf(true);
		if (lastDirective >= 0) {
			const prose = touching.slice(0, lastDirective);
			touching.splice(0, touching.length, ...(prose.some(isDirective) ? [] : prose));
		}
		if (touching.length) {
			const start = touching[0].pos;
			const end = touching[touching.length - 1].end;
			return { text: readComment(this.source.text.slice(start, end)), span: this.spanAt(start, end) };
		}

		// `if (a) b(); // only when a` ends where its body does, so the comment after it is after
		// both. It goes to the innermost, the line it is written on: given to both, one comment was
		// two notes, and editing either rewrote the other's.
		if (endsInItsBody(statement)) {
			return undefined;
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

	/**
	 * Says which pin hands out a name from here on. `blockScoped` is for what goes out of sight at
	 * the end of the block it is declared in; anything else stays where the block leaves it.
	 */
	produce(name: string, node: string, pin: string, blockScoped = false): void {
		const frame = this.frames[this.frames.length - 1];
		if (blockScoped && frame && !frame.has(name)) {
			frame.set(name, this.scope.get(name));
		}
		this.scope.set(name, { node, pin });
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

/** A statement whose body is written without braces and is the last thing in it. */
function endsInItsBody(statement: ts.Node): boolean {
	const body = ts.isIfStatement(statement) ? statement.elseStatement ?? statement.thenStatement
		: ts.isIterationStatement(statement, false) ? statement.statement : undefined;
	return !!body && !ts.isBlock(body) && body.getEnd() === statement.getEnd();
}

/**
 * A callee that is a name rather than something worked out, so the title says all there is. Read as
 * written: `cb!(1)` and `(cb as Fn)(2)` are titled `call`, so the name is said by a pin or nowhere.
 */
function isNamedCallee(callee: ts.Expression): boolean {
	return ts.isIdentifier(callee) || ts.isPrivateIdentifier(callee)
		|| callee.kind === ts.SyntaxKind.SuperKeyword || callee.kind === ts.SyntaxKind.ImportKeyword;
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

/**
 * The wrappings that say nothing about what a value is: brackets, a type assertion, a `!`. Taking
 * them off is what lets `(a as string).length` draw as reading `length`, and every span underneath
 * still points at its own bytes, so nothing is lost by ignoring them.
 */
function peelValue(expression: ts.Expression): ts.Expression {
	let current = expression;
	for (; ;) {
		if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)
			|| ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current) || ts.isExpressionWithTypeArguments(current)) {
			current = current.expression;
		} else {
			return current;
		}
	}
}

/** A value written down rather than worked out. A Blueprint gives these a field, not a node. */
function isWritten(expression: ts.Expression): boolean {
	const inner = peelValue(expression);
	return ts.isStringLiteral(inner) || ts.isNumericLiteral(inner) || ts.isBigIntLiteral(inner)
		|| ts.isNoSubstitutionTemplateLiteral(inner) || ts.isRegularExpressionLiteral(inner)
		|| ts.isIdentifier(inner) || ts.isPrivateIdentifier(inner)
		|| inner.kind === ts.SyntaxKind.TrueKeyword || inner.kind === ts.SyntaxKind.FalseKeyword
		|| inner.kind === ts.SyntaxKind.NullKeyword || inner.kind === ts.SyntaxKind.ThisKeyword
		|| inner.kind === ts.SyntaxKind.SuperKeyword;
}

/** A name nothing on this canvas produces: an import, a global, something from an outer scope. */
function isFreeName(builder: Builder, expression: ts.Expression): boolean {
	const inner = peelValue(expression);
	return ts.isIdentifier(inner) && !builder.inScope(inner.text);
}

/**
 * What an operator hands out, as far as a colour is concerned. There is no type checker here, so
 * this is read off the operator itself: a comparison is a boolean whatever it compares, and
 * arithmetic is a number. `+` on two strings is the one that is wrong, and nothing but the colour
 * of the pin depends on it.
 */
function operatorResult(kind: ts.SyntaxKind): string | undefined {
	switch (kind) {
		case ts.SyntaxKind.EqualsEqualsToken:
		case ts.SyntaxKind.EqualsEqualsEqualsToken:
		case ts.SyntaxKind.ExclamationEqualsToken:
		case ts.SyntaxKind.ExclamationEqualsEqualsToken:
		case ts.SyntaxKind.LessThanToken:
		case ts.SyntaxKind.GreaterThanToken:
		case ts.SyntaxKind.LessThanEqualsToken:
		case ts.SyntaxKind.GreaterThanEqualsToken:
		case ts.SyntaxKind.InstanceOfKeyword:
		case ts.SyntaxKind.InKeyword:
		case ts.SyntaxKind.ExclamationToken:
			return 'boolean';
		case ts.SyntaxKind.AsteriskToken:
		case ts.SyntaxKind.AsteriskAsteriskToken:
		case ts.SyntaxKind.SlashToken:
		case ts.SyntaxKind.PercentToken:
		case ts.SyntaxKind.MinusToken:
		case ts.SyntaxKind.PlusPlusToken:
		case ts.SyntaxKind.MinusMinusToken:
		case ts.SyntaxKind.LessThanLessThanToken:
		case ts.SyntaxKind.GreaterThanGreaterThanToken:
			return 'number';
		default:
			return undefined;
	}
}

/** What an argument pin is called, with no types to read a parameter name out of. */
function argumentRole(index: number): string {
	return `arg ${index + 1}`;
}

function lambdaTitle(fn: ts.ArrowFunction | ts.FunctionExpression): string {
	const names = fn.parameters.map(parameter => parameter.name.getText()).join(', ');
	return names ? `function (${names})` : 'function';
}

function jsxTitle(builder: Builder, element: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment): string {
	if (ts.isJsxFragment(element)) {
		return '<>';
	}
	const opening = ts.isJsxElement(element) ? element.openingElement : element;
	return `<${builder.textOf(opening.tagName).slice(0, TITLE_LENGTH)}>`;
}

/** An object literal drawn as what it is built out of: one pin per property, named as written. */
function objectPins(builder: Builder, literal: ts.ObjectLiteralExpression, node: string, depth: number): Pin[] {
	return literal.properties.flatMap((property, index) => {
		const id = `p${index}`;
		if (ts.isPropertyAssignment(property)) {
			return [builder.input(id, property.name.getText(), property.initializer, node, depth)];
		}
		if (ts.isShorthandPropertyAssignment(property)) {
			return [builder.input(id, property.name.text, property.name, node, depth)];
		}
		if (ts.isSpreadAssignment(property)) {
			return [builder.input(id, '...', property.expression, node, depth)];
		}
		return [dataPin(id, label(builder.textOf(property)), undefined, builder.spanOf(property), builder.textOf(property))];
	});
}

/** The token a call's title is: the method name, or the function's own name. */
function calleeToken(callee: ts.Expression): ts.Node | undefined {
	if (ts.isPropertyAccessExpression(callee)) {
		return callee.name;
	}
	return ts.isIdentifier(callee) ? callee : undefined;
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
	if (callee.kind === ts.SyntaxKind.SuperKeyword || callee.kind === ts.SyntaxKind.ImportKeyword) {
		return callee.kind === ts.SyntaxKind.SuperKeyword ? 'super' : 'import';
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
function emitCall(builder: Builder, call: ts.CallExpression | ts.NewExpression, statement: ts.Statement, resultName: string | undefined, awaited: boolean, blockScoped = false): BlueprintNode {
	const id = builder.nextId('n');
	const created = ts.isNewExpression(call);
	// Most calls in real code are made on something rather than free-standing, so what they are
	// called on is a pin of its own: wireable, and editable without retyping the whole statement.
	// `new Worker(compute(), opts)` is a call like any other and gets the same pins; on its own line
	// it used to get none, so what it was given was the one part of it the drawing left out.
	const inputs: Pin[] = [
		execPin('in'),
		...builder.calleePins(call, id, 0, !created),
		...(call.arguments ?? []).map((argument, index) => builder.input(`a${index}`, argumentRole(index), argument, id)),
	];
	const outputs: Pin[] = [execPin('out'), ...(resultName ? [dataPin('result', resultName)] : [])];
	const title = created ? `new ${builder.textOf(call.expression).slice(0, TITLE_LENGTH)}` : callTitle(call);

	const node = builder.add({
		id,
		kind: 'call',
		title: awaited ? `await ${title}` : title,
		// `new X` says two things and only one of them is a token in the file.
		titleSpan: awaited || created ? undefined : builder.spanOfMaybe(calleeToken(call.expression)),
		argumentsSpan: builder.bracketsOf(call),
		inputs,
		outputs,
		span: builder.spanOf(statement),
	});
	if (resultName) {
		builder.produce(resultName, id, 'result', blockScoped);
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
function emitSet(builder: Builder, statement: ts.Statement, title: string, written: readonly string[], value: ts.Expression | undefined, blockScoped = false): BlueprintNode {
	// `var a = 1, a = 2` and `var [a, a] = o` are allowed outside strict mode and bind one name, so
	// they hand out one pin: two of the same id and one would be drawn over the other.
	const names = distinct(written);
	const id = builder.nextId('n');
	const node = builder.add({
		id,
		kind: 'set',
		title,
		inputs: [execPin('in'), ...(value ? [builder.input('value', 'value', value, id)] : [])],
		outputs: [execPin('out'), ...names.map(name => dataPin(namePinId(name), name))],
		span: builder.spanOf(statement),
	});
	for (const name of names) {
		builder.produce(name, id, namePinId(name), blockScoped);
	}
	return node;
}

/** `let`, `const` and `using` end with their block; `var` does not. */
function isBlockScoped(list: ts.VariableDeclarationList): boolean {
	return (list.flags & ts.NodeFlags.BlockScoped) !== 0;
}

/** Each name once, in the order they first appear. */
function distinct(names: readonly string[]): string[] {
	return [...new Set(names)];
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
		if (ts.isBlock(statement)) {
			// A bare block is only a scope; drawing it as a box would say nothing.
			const open = previous;
			previous = builder.scoped(() => emitStatements(builder, statement.statements, open));
			continue;
		}
		const { node, expand } = nodeFor(builder, statement);
		const emitted = withNote(builder, node, statement);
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

/** A body of a branch, a loop or a try: its statements, in a scope of their own. */
function emitBody(builder: Builder, body: ts.Statement, entry: readonly ExecEnd[]): ExecEnd[] {
	return builder.scoped(() => emitStatements(builder, blockStatements(body), entry));
}

/** Whatever the statement turned into, the comment written against it belongs to it. */
function withNote(builder: Builder, node: BlueprintNode, statement: ts.Statement): BlueprintNode {
	const note = builder.noteOn(statement);
	if (!note) {
		return node;
	}
	const noted = { ...node, note };
	builder.nodes[builder.nodes.indexOf(node)] = noted;
	return noted;
}

interface Emitted {
	readonly node: BlueprintNode;
	/**
	 * Set by constructs that contain other statements. Running it is deferred until the incoming
	 * execution wire has been recorded, so a node is always joined to what precedes it before
	 * anything inside it appears. It returns the ends left open.
	 */
	readonly expand?: () => ExecEnd[];
}

/** The node one statement becomes, and how to read what it contains. */
function nodeFor(builder: Builder, statement: ts.Statement): Emitted {
	if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
		const declaration = statement.declarationList.declarations[0];
		const name = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
		const initializer = declaration.initializer;
		const blockScoped = isBlockScoped(statement.declarationList);

		if (name && initializer) {
			const { expression, awaited } = unwrapAwait(initializer);
			return {
				node: ts.isCallExpression(expression)
					? emitCall(builder, expression, statement, name, awaited, blockScoped)
					: emitSet(builder, statement, name, [name], initializer, blockScoped),
			};
		}
		if (name) {
			return { node: emitSet(builder, statement, name, [name], undefined, blockScoped) };
		}
		// A destructuring pattern is one node handing out several names at once.
		const bound = boundNames(declaration.name);
		return {
			node: bound.length
				? emitSet(builder, statement, builder.textOf(declaration.name).slice(0, PIN_LABEL_LENGTH), bound, initializer, blockScoped)
				: emitOpaque(builder, statement, 'a declaration binding no plain names'),
		};
	}

	if (ts.isVariableStatement(statement)) {
		// Several names introduced in one statement: one node handing all of them out. Their
		// initialisers get no pins of their own - a pin has to name exactly the bytes it would
		// rewrite, and there is no one place here that means "the value".
		const names = statement.declarationList.declarations.flatMap(declaration => boundNames(declaration.name));
		return {
			node: names.length
				? emitSet(builder, statement, names.join(', ').slice(0, PIN_LABEL_LENGTH), names, undefined, isBlockScoped(statement.declarationList))
				: emitOpaque(builder, statement, 'a declaration binding no plain names'),
		};
	}

	if (ts.isExpressionStatement(statement)) {
		return { node: expressionNode(builder, statement) };
	}

	if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) {
		const id = builder.nextId('n');
		const value = statement.expression;
		return {
			node: builder.add({
				id,
				kind: ts.isReturnStatement(statement) ? 'return' : 'throw',
				title: ts.isReturnStatement(statement) ? 'return' : 'throw',
				inputs: [execPin('in'), ...(value ? [builder.input('value', 'value', value, id)] : [])],
				outputs: [],
				span: builder.spanOf(statement),
			}),
		};
	}

	if (ts.isIfStatement(statement)) {
		const node = branchNode(builder, statement);
		return { node, expand: () => emitBranches(builder, statement, node.id) };
	}

	if (ts.isTryStatement(statement)) {
		return tryNode(builder, statement);
	}

	if (ts.isSwitchStatement(statement)) {
		return switchNode(builder, statement);
	}

	if (ts.isBreakStatement(statement) || ts.isContinueStatement(statement)) {
		// A plain break goes on to whatever follows the switch or loop it is in, so it has an out
		// pin, and that is where the statement after the switch is run from. A continue goes back
		// round, and a labelled break leaves for a statement this drawing does not reach.
		const id = builder.nextId('n');
		const leaves = ts.isBreakStatement(statement) && !statement.label && builder.canBreak();
		const node = builder.add({
			id,
			kind: 'jump',
			title: ts.isBreakStatement(statement) ? 'break' : 'continue',
			inputs: [execPin('in')],
			outputs: leaves ? [execPin('out')] : [],
			span: builder.spanOf(statement),
		});
		return {
			node,
			expand: () => {
				if (leaves) {
					builder.leaveBy({ node: id, pin: 'out' });
				}
				return [];
			},
		};
	}

	if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
		|| ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isEnumDeclaration(statement)) {
		// A name introduced here. A function, a class and an enum are values, so what they are
		// called becomes an output pin and whatever uses it further down wires back to here; a
		// type and an interface are not, and hand out nothing. The body is not drawn inside this
		// box - a nested function is a function, and gets a drawing of its own in the picker.
		const id = builder.nextId('n');
		const name = declaredName(statement);
		const value = !ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement);
		const node = builder.add({
			id,
			kind: 'declare',
			title: name ? `${declaredWhat(statement)} ${name}` : declaredWhat(statement),
			inputs: [execPin('in')],
			outputs: [execPin('out'), ...(name && value ? [dataPin(namePinId(name), name)] : [])],
			span: builder.spanOf(statement),
		});
		if (name && value) {
			// A nested function is hoisted to the whole function; a class and an enum end with
			// their block, as a `const` does.
			builder.produce(name, id, namePinId(name), !ts.isFunctionDeclaration(statement));
		}
		return { node };
	}

	if (ts.isIterationStatement(statement, false)) {
		return loopNode(builder, statement);
	}

	return { node: emitOpaque(builder, statement, `a ${kindName(statement.kind)}`) };
}

/** A statement that is one expression: a call, a write, or a value worked out for its effect. */
function expressionNode(builder: Builder, statement: ts.ExpressionStatement): BlueprintNode {
	const { expression, awaited } = peel(statement.expression);
	if (ts.isCallExpression(expression) || ts.isNewExpression(expression)) {
		return emitCall(builder, expression, statement, undefined, awaited);
	}
	if (ts.isBinaryExpression(expression) && isAssignment(expression.operatorToken.kind)) {
		// `x = v` and `x += v` alike: a node that writes one place, reading one value.
		const names = ts.isIdentifier(expression.left) ? [expression.left.text] : [];
		return emitSet(builder, statement, builder.textOf(expression.left).slice(0, PIN_LABEL_LENGTH), names, expression.right);
	}
	if (ts.isPrefixUnaryExpression(expression) || ts.isPostfixUnaryExpression(expression)) {
		const names = ts.isIdentifier(expression.operand) ? [expression.operand.text] : [];
		return emitSet(builder, statement, builder.textOf(expression).slice(0, PIN_LABEL_LENGTH), names, expression.operand);
	}
	if (ts.isDeleteExpression(expression)) {
		// Taking a property off an object is a write like any other, and the thing being taken
		// off is the one part of it worth having as a pin.
		const id = builder.nextId('n');
		return builder.add({
			id,
			kind: 'call',
			title: 'delete',
			inputs: [execPin('in'), builder.input('target', 'target', expression.expression, id)],
			outputs: [execPin('out')],
			span: builder.spanOf(statement),
		});
	}
	if (ts.isYieldExpression(expression)) {
		const id = builder.nextId('n');
		const value = expression.expression;
		return builder.add({
			id,
			kind: 'yield',
			title: expression.asteriskToken ? 'yield each' : 'yield',
			inputs: [execPin('in'), ...(value ? [builder.input('value', 'value', value, id)] : [])],
			outputs: [execPin('out')],
			span: builder.spanOf(statement),
		});
	}
	if (awaited) {
		return emitSet(builder, statement, `await ${builder.textOf(expression).slice(0, TITLE_LENGTH)}`, [], expression);
	}
	if (ts.isVoidExpression(statement.expression)) {
		// `void x` where x is not a call is the idiom for "this value is deliberately not used". It
		// reads a value and hands nothing on, which is what a set with no names is.
		return emitSet(builder, statement, `void ${builder.textOf(expression).slice(0, TITLE_LENGTH)}`, [], expression);
	}
	if (ts.isConditionalExpression(expression) || ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
		// `ready ? start() : wait()` as a line of its own runs one of two calls, and `el.offsetWidth`
		// on its own is read for what reading it does. Both are values worked out and dropped, the
		// same as `void x`, and the choice or the read is a node feeding it.
		return emitSet(builder, statement, builder.textOf(expression).slice(0, TITLE_LENGTH), [], expression);
	}
	return emitOpaque(builder, statement, 'an expression that is neither a call nor a write');
}

function branchNode(builder: Builder, statement: ts.IfStatement): BlueprintNode {
	const id = builder.nextId('n');
	return builder.add({
		id,
		kind: 'branch',
		title: 'branch',
		inputs: [execPin('in'), builder.input('condition', 'condition', statement.expression, id)],
		outputs: [
			builder.bodyPin('then', 'then', statement.thenStatement),
			statement.elseStatement ? builder.bodyPin('else', 'else', statement.elseStatement) : execPin('else', 'else'),
		],
		span: builder.spanOf(statement),
		thenSpan: builder.spanOf(statement.thenStatement),
		elseSpan: builder.spanOfMaybe(statement.elseStatement),
	});
}

/**
 * Both arms of a branch, and of every `else if` after it. The chain is walked rather than recursed
 * into: each `else if` is a statement inside the one before, and generated code writes thousands of
 * them in a row, which as recursion ran the stack out before the drawing was made.
 */
function emitBranches(builder: Builder, first: ts.IfStatement, firstId: string): ExecEnd[] {
	const ends: ExecEnd[] = [];
	let branch = first;
	let id = firstId;
	for (; ;) {
		ends.push(...emitBody(builder, branch.thenStatement, [{ node: id, pin: 'then' }]));
		const otherwise = branch.elseStatement;
		if (!otherwise) {
			ends.push({ node: id, pin: 'else' });
			return ends;
		}
		if (!ts.isIfStatement(otherwise)) {
			ends.push(...emitBody(builder, otherwise, [{ node: id, pin: 'else' }]));
			return ends;
		}
		const next = withNote(builder, branchNode(builder, otherwise), otherwise);
		builder.connectExec([{ node: id, pin: 'else' }], next.id);
		branch = otherwise;
		id = next.id;
	}
}

function tryNode(builder: Builder, statement: ts.TryStatement): Emitted {
	const id = builder.nextId('n');
	const clause = statement.catchClause;
	// `catch ({ message })` takes the error apart, and each name it binds is read like any other.
	const errors = clause?.variableDeclaration ? distinct(boundNames(clause.variableDeclaration.name)) : [];
	const errorPin = (index: number) => (index === 0 ? 'error' : `error${index}`);
	const node = builder.add({
		id,
		kind: 'try',
		title: 'try',
		inputs: [execPin('in')],
		outputs: [
			builder.bodyPin('body', 'try', statement.tryBlock),
			...(clause ? [builder.bodyPin('catch', 'catch', clause.block)] : []),
			...(statement.finallyBlock ? [builder.bodyPin('finally', 'finally', statement.finallyBlock)] : []),
			...errors.map((name, index) => dataPin(errorPin(index), name)),
		],
		span: builder.spanOf(statement),
	});
	return {
		node,
		expand: () => {
			const guard = <T>(read: () => T): T => statement.finallyBlock ? builder.guarded(read) : read();
			const bodyEnds = guard(() => emitBody(builder, statement.tryBlock, [{ node: id, pin: 'body' }]));
			const catchEnds = clause
				? guard(() => builder.scoped(() => {
					errors.forEach((name, index) => builder.produce(name, id, errorPin(index), true));
					return emitStatements(builder, clause.block.statements, [{ node: id, pin: 'catch' }]);
				}))
				: [];
			// A finally runs whichever way the body left, so it is the only thing that continues.
			return statement.finallyBlock
				? emitBody(builder, statement.finallyBlock, [{ node: id, pin: 'finally' }])
				: [...bodyEnds, ...catchEnds];
		},
	};
}

function switchNode(builder: Builder, statement: ts.SwitchStatement): Emitted {
	const id = builder.nextId('n');
	const clauses = statement.caseBlock.clauses;
	// With no default clause an unmatched value falls straight through the switch, so that path
	// needs a pin of its own to continue from.
	const hasDefault = clauses.some(clause => ts.isDefaultClause(clause));
	const node = builder.add({
		id,
		kind: 'switch',
		title: 'switch',
		inputs: [execPin('in'), builder.input('value', 'value', statement.expression, id)],
		outputs: [
			...clauses.map((clause, index) =>
				builder.bodyPin(`c${index}`, ts.isCaseClause(clause) ? builder.textOf(clause.expression).slice(0, 24) : 'default', clause)),
			...(hasDefault ? [] : [execPin('unmatched', 'unmatched')]),
		],
		span: builder.spanOf(statement),
	});
	return {
		node,
		// The clauses share one scope, the case block's. A case that does not break runs on into
		// the next, so what it leaves open is part of how the next one is entered: `case 1: case 2:`
		// is two ways into the same statements, and `case 1: first();` runs `second()` after it.
		expand: () => builder.scoped(() => {
			let open: ExecEnd[] = [];
			const broken = builder.breakable(() => {
				clauses.forEach((clause, index) => {
					open = emitStatements(builder, clause.statements, [...open, { node: id, pin: `c${index}` }]);
				});
			});
			return [...open, ...broken, ...(hasDefault ? [] : [{ node: id, pin: 'unmatched' }])];
		}),
	};
}

function loopNode(builder: Builder, statement: ts.IterationStatement): Emitted {
	const id = builder.nextId('n');
	const over = ts.isForOfStatement(statement) || ts.isForInStatement(statement) ? statement.expression : undefined;
	// Read before the loop's own names exist: `for (const x of x.children)` reads the outer x, and
	// so does the start of `for (let i = i0; ...)`.
	const inputs: Pin[] = [execPin('in'), ...(over ? [builder.input('over', 'over', over, id)] : [])];
	if (ts.isForStatement(statement) && statement.initializer) {
		const initializer = statement.initializer;
		if (ts.isVariableDeclarationList(initializer)) {
			initializer.declarations.forEach((declaration, index) => {
				if (declaration.initializer) {
					inputs.push(builder.input(`init${index}`, boundNames(declaration.name).join(', '), declaration.initializer, id));
				}
			});
		} else {
			inputs.push(builder.input('init0', 'start', initializer, id));
		}
	}

	// The names the loop introduces live as long as the loop does, and its condition and step read
	// them: `i < n` and `i++` are about this loop's i, which is the one handed out here.
	builder.openScope();
	const outputs: Pin[] = [builder.bodyPin('body', 'body', statement.statement), execPin('completed', 'completed')];
	const declared = loopDeclaration(statement);
	if (declared) {
		const names = distinct(declared.declarations.flatMap(declaration => boundNames(declaration.name)));
		const blockScoped = isBlockScoped(declared);
		names.forEach((name, index) => {
			// What a for-of or for-in hands out each time round is its element; the counters of a
			// classic for are names like any other.
			const pin = ts.isForStatement(statement) ? namePinId(name) : index === 0 ? 'element' : `element${index}`;
			outputs.push(dataPin(pin, name));
			builder.produce(name, id, pin, blockScoped);
		});
	}
	// What keeps it going round, where the loop says so in one expression. A `for(;;)` with no
	// condition says nothing, and neither does a for-of, which has `over` instead.
	const condition = ts.isWhileStatement(statement) || ts.isDoStatement(statement) ? statement.expression
		: ts.isForStatement(statement) ? statement.condition : undefined;
	if (condition) {
		inputs.push(builder.input('while', 'while', condition, id));
	}
	if (ts.isForStatement(statement) && statement.incrementor) {
		inputs.push(builder.input('step', 'step', statement.incrementor, id));
	}

	const node = builder.add({ id, kind: 'loop', title: loopTitle(statement), inputs, outputs, span: builder.spanOf(statement) });
	return {
		node,
		expand: () => {
			try {
				// A break leaves the loop for what follows it, which is where completed goes too.
				const broken = builder.breakable(() => {
					emitBody(builder, statement.statement, [{ node: id, pin: 'body' }]);
				});
				return [{ node: id, pin: 'completed' }, ...broken];
			} finally {
				builder.closeScope();
			}
		},
	};
}

/** The names a loop declares for itself, written in its own brackets. */
function loopDeclaration(statement: ts.IterationStatement): ts.VariableDeclarationList | undefined {
	const initializer = ts.isForOfStatement(statement) || ts.isForInStatement(statement) || ts.isForStatement(statement)
		? statement.initializer
		: undefined;
	return initializer && ts.isVariableDeclarationList(initializer) ? initializer : undefined;
}

function loopTitle(statement: ts.Statement): string {
	if (ts.isForOfStatement(statement)) { return statement.awaitModifier ? 'for await each' : 'for each'; }
	if (ts.isForInStatement(statement)) { return 'for in'; }
	if (ts.isWhileStatement(statement)) { return 'while'; }
	if (ts.isDoStatement(statement)) { return 'do while'; }
	return 'for';
}

function blockStatements(statement: ts.Statement): readonly ts.Statement[] {
	return ts.isBlock(statement) ? statement.statements : [statement];
}

export type FunctionLike = ts.FunctionDeclaration | ts.MethodDeclaration | ts.FunctionExpression | ts.ArrowFunction
	| ts.ConstructorDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;

/** Turns one function into a Blueprint. Returns undefined when it has no body to draw. */
export function blueprintFromFunction(source: ts.SourceFile, fn: FunctionLike, name: string, anonymous = false, fileNames: readonly string[] = []): Blueprint | undefined {
	const body = fn.body;
	if (!body) {
		return undefined;
	}

	let builder: Builder;
	try {
		builder = readFunction(source, fn, name, body, false);
	} catch (error) {
		// Statements nested thousands deep run the stack out however carefully they are read. The
		// editor must still open the file, so the function is drawn the one way that needs no
		// nesting at all: its top-level statements as code, said to be code, rather than a throw.
		if (!(error instanceof RangeError)) {
			throw error;
		}
		builder = readFunction(source, fn, name, body, true);
	}

	return {
		name,
		anonymous,
		fileName: source.fileName,
		checksum: checksumOf(source.text),
		span: builder.spanOf(fn),
		nodes: builder.nodes,
		wires: builder.wires,
		coverage: computeCoverage(builder.nodes),
		fileNames,
	};
}

function readFunction(source: ts.SourceFile, fn: FunctionLike, name: string, body: ts.ConciseBody, shallow: boolean): Builder {
	const builder = new Builder(source);
	const entryId = builder.nextId('entry');
	// A parameter taken apart on the way in - `function f({ progress, label })` - names just as
	// much as a plain one does, and every one of those names is something the body reads. Left out,
	// each of them is a value nobody on the canvas produces, and the whole of a React component
	// draws with its props written on the pins instead of wired from where they arrive.
	// `function f(a, a)` is legal outside strict mode and still names one value, so one pin.
	const parameterPins = fn.parameters.flatMap(parameter =>
		ts.isIdentifier(parameter.name)
			? [dataPin(namePinId(parameter.name.text), parameter.name.text, parameter.type ? builder.textOf(parameter.type) : undefined)]
			: boundNames(parameter.name).map(bound => dataPin(namePinId(bound), bound)))
		.filter((pin, index, all) => all.findIndex(other => other.id === pin.id) === index);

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

	const entry: ExecEnd[] = [{ node: entryId, pin: 'out' }];
	if (ts.isBlock(body)) {
		if (!shallow) {
			emitStatements(builder, body.statements, entry);
			return builder;
		}
		let previous = entry;
		for (const statement of body.statements) {
			const node = emitOpaque(builder, statement, 'a statement nested too deeply to draw');
			builder.connectExec(previous, node.id);
			previous = [{ node: node.id, pin: 'out' }];
		}
		return builder;
	}

	// `x => x + 1`. A body written without braces is one expression handed straight back, which
	// is a return with no `return` written down; drawn as anything else it would be the one
	// shape of function that has a value but no node saying where the value goes.
	const id = builder.nextId('n');
	builder.add({
		id,
		kind: 'return',
		title: 'return',
		inputs: [execPin('in'), shallow
			? dataPin('value', label(builder.textOf(body)), undefined, builder.spanOf(body), builder.textOf(body))
			: builder.input('value', 'value', body, id)],
		outputs: [],
		span: builder.spanOf(body),
	});
	builder.connectExec(entry, id);
	return builder;
}

/**
 * What the file declares around its functions: what it brings in, and what stands at its top level.
 * Every one of those is in scope inside every function here, and nothing in a drawing of one
 * function can know them - so anything offering a name to read has to be told.
 */
function fileNamesOf(source: ts.SourceFile): string[] {
	const names = new Set<string>();
	const bind = (name: ts.BindingName | ts.Identifier | undefined): void => {
		if (!name) {
			return;
		}
		if (ts.isIdentifier(name)) {
			names.add(name.text);
			return;
		}
		for (const bound of boundNames(name)) {
			names.add(bound);
		}
	};

	for (const statement of source.statements) {
		if (ts.isImportDeclaration(statement) && statement.importClause) {
			bind(statement.importClause.name);
			const bindings = statement.importClause.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) {
				bind(bindings.name);
			} else if (bindings && ts.isNamedImports(bindings)) {
				for (const element of bindings.elements) {
					bind(element.name);
				}
			}
		} else if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				bind(declaration.name);
			}
		} else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
			bind(statement.name);
		}
	}
	return [...names];
}

function isFunctionLike(node: ts.Node): node is FunctionLike {
	return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)
		|| ts.isArrowFunction(node) || ts.isConstructorDeclaration(node)
		|| ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

/**
 * What a function is called, and whether that is a name of its own. A function written where it is
 * passed has none, so it is called after the call it was handed to - `map callback` reads as what
 * it is, where the id it would otherwise be named by reads as nothing.
 */
function nameOf(source: ts.SourceFile, fn: FunctionLike): { name: string; anonymous: boolean } {
	if (ts.isConstructorDeclaration(fn)) {
		return { name: 'constructor', anonymous: false };
	}
	if (ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) {
		return { name: `${ts.isGetAccessorDeclaration(fn) ? 'get' : 'set'} ${fn.name.getText(source)}`, anonymous: false };
	}
	if (ts.isMethodDeclaration(fn)) {
		return { name: fn.name.getText(source), anonymous: false };
	}
	if (ts.isFunctionDeclaration(fn)) {
		return { name: fn.name ? fn.name.text : 'default', anonymous: false };
	}
	// A function expression may carry its own name - `const f = function inner() {}` - and that is
	// the one the stack trace will say, so it wins over the name it was assigned to.
	if (ts.isFunctionExpression(fn) && fn.name) {
		return { name: fn.name.text, anonymous: false };
	}

	const parent = fn.parent;
	if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
		return { name: parent.name.text, anonymous: false };
	}
	if (ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) {
		return { name: parent.name.getText(source), anonymous: false };
	}
	if (ts.isExportAssignment(parent)) {
		return { name: 'default', anonymous: false };
	}
	if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === fn) {
		return { name: parent.left.getText(source).slice(0, TITLE_LENGTH), anonymous: false };
	}
	if (ts.isCallExpression(parent) && parent.arguments.includes(fn)) {
		return { name: `${callTitle(parent)} callback`, anonymous: true };
	}
	return { name: `function (line ${source.getLineAndCharacterOfPosition(fn.getStart(source)).line + 1})`, anonymous: true };
}

/**
 * Every function in a file, in source order, with the name it should be drawn under. Everything
 * with a body counts, named or not: a callback is still a function somebody has to read, and the
 * one written inline is the one they cannot open in any other view.
 */
export function blueprintsFromSource(fileName: string, text: string): Blueprint[] {
	let source: ts.SourceFile;
	try {
		source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
	} catch (error) {
		// Blocks nested some thousands deep run the parser itself out of stack. There is then
		// nothing to draw from, and saying so is better than taking the panel down with it.
		if (error instanceof RangeError) {
			return [];
		}
		throw error;
	}
	const blueprints: Blueprint[] = [];

	const fileNames = fileNamesOf(source);
	// Walked with a list of its own rather than by recursion: `a + a + ... + a` five thousand terms
	// long is five thousand nodes deep, which the parser reads and a recursive walk did not. The
	// children go on reversed, so they come off in source order and the functions stay in it.
	const pending: ts.Node[] = [source];
	while (pending.length) {
		const node = pending.pop()!;
		if (isFunctionLike(node)) {
			const { name, anonymous } = nameOf(source, node);
			const blueprint = blueprintFromFunction(source, node, name, anonymous, fileNames);
			if (blueprint) { blueprints.push(blueprint); }
		}
		const children: ts.Node[] = [];
		ts.forEachChild(node, child => { children.push(child); });
		for (let index = children.length - 1; index >= 0; index--) {
			pending.push(children[index]);
		}
	}

	return blueprints;
}
