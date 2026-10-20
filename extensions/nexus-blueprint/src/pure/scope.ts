/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What a name means at a point in a function.
//
// The graph already knows which names there are. Every name a function introduces leaves as a
// named data output pin: a parameter on the entry node, a `const` on the node that sets it, the
// result of a call, the element of a loop, the error a catch receives. So "what could this pin read
// instead" is a question the drawing can answer without a type checker behind it - which is what
// makes the palette able to offer real names rather than a placeholder nobody declared.
//
// What the drawing does not know is where each name stops. `for (const x of xs) { ... }` hands out
// `x`, and below the loop there is no `x` any more; a `catch (e)` hands out `e` to its own block and
// to nothing else. Offered there, either parses and then throws the moment the line runs. So the
// file is read once more for the one thing a checker would be needed for, done by hand: which block
// each declaration belongs to, and which declaration each written name is about.
//
// Three questions are asked of this - what is in scope by a point, what is introduced after it,
// and which places are the same name - and they share one reading of the file here so they cannot
// drift into disagreeing about what a name is.

import * as ts from 'typescript';
import { Blueprint, BlueprintNode, isValueNode } from './model';
import { scriptKindOf } from './scriptKind';

export interface AvailableName {
	readonly name: string;
	/** Where it comes from, shown beside it so two names of the same shape can be told apart. */
	readonly from: string;
}

/** The names a node hands out. Anything with a name on a data output pin introduces that name. */
export function namesFrom(node: BlueprintNode): AvailableName[] {
	return node.outputs
		.filter(pin => pin.kind === 'data' && pin.name)
		.map(pin => ({ name: pin.name, from: whereFrom(node, pin.id) }));
}

function whereFrom(node: BlueprintNode, pinId: string): string {
	if (node.kind === 'entry') {
		return 'parameter';
	}
	// These two are the names that appear with no declaration written anywhere a reader can see, so
	// saying only the line would point at a `for` or a `catch` and leave them to work out which.
	if (node.kind === 'loop' && pinId === 'element') {
		return `loop element, line ${node.span.startLine}`;
	}
	if (node.kind === 'try' && pinId === 'error') {
		return `caught error, line ${node.span.startLine}`;
	}
	return `line ${node.span.startLine}`;
}

/**
 * What a pin at this offset could read: every name handed out before it whose block is still open
 * there, plus what the file itself declares. Only what is already there - a name introduced further
 * down parses perfectly well here and then throws the moment the line runs, which is the break the
 * parser cannot see. `text` is the file the drawing was made from.
 */
export function namesInScopeAt(blueprint: Blueprint, text: string, before: number): AvailableName[] {
	const scope = scopeOf(blueprint.fileName, text);
	const seen = new Set<string>();
	const found: AvailableName[] = [];
	for (const node of blueprint.nodes) {
		if (node.kind !== 'entry' && node.span.start >= before) {
			continue;
		}
		for (const available of namesFrom(node)) {
			if (!seen.has(available.name) && (node.kind === 'entry' || readableAt(scope, blueprint, node, available.name, before))) {
				seen.add(available.name);
				found.push(available);
			}
		}
	}
	for (const name of blueprint.fileNames) {
		if (!seen.has(name)) {
			seen.add(name);
			found.push({ name, from: 'from this file' });
		}
	}
	return found;
}

/**
 * The first name `written` reads that is declared in this function but not yet set by this point,
 * if there is one. Only a declaration counts: `n = a` further down is the same `n` as the `let`
 * above it, and a later loop's own element is out of scope here rather than too late. What `reads`
 * names is what the pin reads now, which an edit did not bring in and so is never its fault.
 */
export function nameIntroducedAfter(blueprint: Blueprint, text: string, written: string, before: number, reads = ''): string | undefined {
	const scope = scopeOf(blueprint.fileName, text);
	const already = new Set(namesRead(blueprint.fileName, reads));
	for (const name of namesRead(blueprint.fileName, written)) {
		const meaning = resolve(scope, name, before);
		// Declared outside this function - an enclosing one, or the file - it is set by the time this
		// body runs, whatever order the file is written in.
		if (meaning && meaning.ready > before && !already.has(name)
			&& blueprint.span.start <= meaning.at && meaning.at < blueprint.span.end) {
			return name;
		}
	}
	return undefined;
}

/**
 * The first name `written` reads that this function declares only inside blocks this point is not
 * in: `y` from an `if` that has closed, the element of a loop that has finished. Read here it is a
 * `ReferenceError` that parses. `reads` is what the pin reads now, as for `nameIntroducedAfter`.
 */
export function nameClosedOffAt(blueprint: Blueprint, text: string, written: string, before: number, reads = ''): string | undefined {
	const scope = scopeOf(blueprint.fileName, text);
	const already = new Set(namesRead(blueprint.fileName, reads));
	return namesRead(blueprint.fileName, written).find(name => !already.has(name) && !resolve(scope, name, before)
		&& scope.declarations.some(declaration => declaration.name === name
			&& blueprint.span.start <= declaration.at && declaration.at < blueprint.span.end));
}

/**
 * The statement a worked-out value is written inside: the smallest step whose span covers it. What
 * a value node belongs to, for everything that has to talk about the line rather than the value -
 * where a name for it would go, and which names were already in scope by the time it was read.
 */
export function enclosingStatement(blueprint: Blueprint, node: BlueprintNode): BlueprintNode | undefined {
	return blueprint.nodes
		.filter(candidate => candidate.kind !== 'entry' && !isValueNode(candidate)
			&& candidate.span.start <= node.span.start && node.span.end <= candidate.span.end)
		.sort((left, right) => (left.span.end - left.span.start) - (right.span.end - right.span.start))[0];
}

/**
 * Whether a name can be given to something at all. The shape is the easy half; the other half is
 * every word that has that shape and still cannot be declared - `const let = 1` and `const eval = 1`
 * are both refused by the engine, the second only once the file is a module, which is exactly the
 * kind of break that waits for someone else to find it.
 */
export function isBindableName(name: string): boolean {
	return /^[A-Za-z_$][\w$]*$/.test(name) && !RESERVED.has(name);
}

const RESERVED = new Set([
	'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
	'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
	'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
	'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface',
	'package', 'private', 'protected', 'public', 'await', 'eval', 'arguments',
]);

/**
 * Names that mean something everywhere without being declared in the file. Giving a local one of
 * these hides the real one from every line after it, so `Math.max(x)` would start calling a method
 * on a number. The check for a name read here and declared nowhere catches the rest of them, but
 * only where they are read: these are refused before anyone is left wondering why.
 */
const WELL_KNOWN_GLOBALS = new Set([
	'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Date',
	'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'Proxy', 'Reflect', 'Intl',
	'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError',
	'AggregateError', 'Function', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Int32Array', 'Float64Array',
	'console', 'window', 'document', 'globalThis', 'self', 'global', 'process', 'require', 'module',
	'exports', 'Buffer', 'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
	'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'structuredClone',
	'fetch', 'navigator', 'location', 'localStorage', 'sessionStorage', 'URL', 'URLSearchParams',
	'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
]);

/**
 * Whether declaring `name` just above the statement starting at `at` would change what anything
 * already means: a name already readable there (a second `const` of it is an error, or it hides the
 * one outside), a name the file or JavaScript gives everyone, or one read further down this block
 * that nothing here declares - which the new `const` would quietly start answering.
 */
export function nameTakenAt(blueprint: Blueprint, text: string, name: string, at: number): boolean {
	if (WELL_KNOWN_GLOBALS.has(name) || blueprint.fileNames.includes(name)) {
		return true;
	}
	const scope = scopeOf(blueprint.fileName, text);
	if (scope.declarations.some(declaration => declaration.name === name && declaration.start <= at && at < declaration.end)) {
		return true;
	}
	const block = blockAt(scope.source, at);
	return scope.references.some(reference => reference.name === name
		&& at <= reference.start && reference.start < block.end && !resolve(scope, name, reference.start));
}

/** One place a name is written, and how it has to be written when the name changes. */
export interface Occurrence {
	readonly start: number;
	readonly end: number;
	/** What goes there instead. Usually the new name; a shorthand property needs both halves. */
	readonly replacement: (name: string) => string;
}

export type Renaming =
	| { readonly ok: true; readonly places: readonly Occurrence[] }
	| { readonly ok: false; readonly reason: string };

/**
 * Every place that is about the name `node` hands out, and whether it can be called `written`
 * instead without anything changing meaning.
 *
 * A place counts when it is the same declaration, not the same spelling: a block or a callback
 * that declares the name again is about a different value inside it and only inside it, and
 * `user.total`, `<Bar total={...}>`, `{ total() {} }` and a `total:` label are names of other
 * things that share the spelling. A shorthand is both at once: `{ total }` reads the name and names
 * the key, so renaming it has to write `{ total: renamed }` or the object quietly changes shape -
 * and `const { total } = obj` the same the other way round, or it reads a field that is not there.
 *
 * Refused where the new name would collide: declared again anywhere one of these places can see
 * it (an inner `const y` around a reading of `x` would capture it), already read inside the
 * renamed one's block from further out, or a name the file or JavaScript itself gives everyone.
 */
export function renamingOf(blueprint: Blueprint, text: string, node: BlueprintNode, name: string, written: string): Renaming {
	const scope = scopeOf(blueprint.fileName, text);
	// An assignment hands out a name without declaring it, and `n = a` is about whichever `n` is
	// visible where it is written.
	const assigned = scope.references.find(reference => reference.name === name
		&& node.span.start <= reference.start && reference.start < node.span.end);
	const target = declarationOf(scope, blueprint, node, name) ?? (assigned && resolve(scope, name, assigned.start));
	if (!target || target.at < blueprint.span.start || target.at >= blueprint.span.end) {
		return { ok: false, reason: `${name} is declared outside this function, so renaming it here would leave everything else reading the old name` };
	}
	const places = scope.references.filter(reference => reference.name === name && resolve(scope, name, reference.start) === target);
	if (!places.length) {
		return { ok: false, reason: `nothing here reads ${name}` };
	}
	if (WELL_KNOWN_GLOBALS.has(written)) {
		return { ok: false, reason: `${written} already means something everywhere in JavaScript, and this would hide it` };
	}
	const declaredWhereItIsRead = scope.declarations.some(declaration => declaration.name === written
		&& places.some(place => declaration.start <= place.start && place.start < declaration.end));
	// Read inside the renamed one's block and about something from further out - an outer variable,
	// or a global nobody declared: once renamed, the nearer declaration answers instead.
	const capturesAReading = scope.references.some(reference => {
		if (reference.name !== written || reference.start < target.start || reference.start >= target.end) {
			return false;
		}
		const meaning = resolve(scope, written, reference.start);
		return !meaning || (meaning.start <= target.start && target.end <= meaning.end);
	});
	if (blueprint.fileNames.includes(written) || declaredWhereItIsRead || capturesAReading) {
		return { ok: false, reason: `${written} is already the name of something here` };
	}
	return {
		ok: true,
		places: places.map(place => ({
			start: place.start,
			end: place.end,
			replacement: renamed => place.shorthand ? `${name}: ${renamed}` : renamed,
		})),
	};
}

/** A stretch of the file, as offsets. */
interface Region {
	readonly start: number;
	readonly end: number;
}

/** One name a declaration introduces, and the stretch of the file it can be read in. */
interface Declaration extends Region {
	readonly name: string;
	/** Where the name itself is written. */
	readonly at: number;
	/**
	 * From where reading it gives its value: past the end of a `const`, a `let`, a class or a
	 * parameter, and the start of the block for a function declaration, which is set before
	 * anything in its block runs.
	 */
	readonly ready: number;
}

/** One place an identifier stands for a value: read, assigned, or declared. */
interface Reference extends Region {
	readonly name: string;
	/** `{ total }` or `const { total } = o`: the identifier is the key as well as the value. */
	readonly shorthand: boolean;
}

interface FileScope {
	readonly source: ts.SourceFile;
	readonly declarations: readonly Declaration[];
	readonly references: readonly Reference[];
}

/**
 * The last file read. The three questions above are asked several times over one edit - a rename
 * asks which places, then whether the new name is free - and every one of them would otherwise
 * parse the whole file again.
 */
let lastRead: { readonly fileName: string; readonly text: string; readonly scope: FileScope } | undefined;

function scopeOf(fileName: string, text: string): FileScope {
	if (lastRead?.fileName === fileName && lastRead.text === text) {
		return lastRead.scope;
	}
	const scope = readScope(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName)));
	lastRead = { fileName, text, scope };
	return scope;
}

/**
 * The names an expression reads from outside itself, in the order it reads them. Parsed rather than
 * matched with a pattern: `user.total` reads `user`, `'total'` reads nothing, `{ total: 1 }` names a
 * key, and `items.map(item => item)` reads `items` and declares the `item` it reads.
 */
function namesRead(fileName: string, written: string): string[] {
	if (written.trim() === '') {
		return [];
	}
	// The newline before the bracket is for an expression ending in a `//` comment, which would
	// otherwise comment the bracket out.
	const snippet = readScope(ts.createSourceFile(fileName, `(${written}\n)`, ts.ScriptTarget.Latest, true, scriptKindOf(fileName)));
	return [...new Set(snippet.references
		.filter(reference => !resolve(snippet, reference.name, reference.start))
		.map(reference => reference.name))];
}

/** The declaration a name written at this offset is about: the nearest one whose region holds it. */
function resolve(scope: FileScope, name: string, at: number): Declaration | undefined {
	let nearest: Declaration | undefined;
	for (const declaration of scope.declarations) {
		if (declaration.name === name && declaration.start <= at && at < declaration.end
			&& (!nearest || declaration.end - declaration.start < nearest.end - nearest.start)) {
			nearest = declaration;
		}
	}
	return nearest;
}

function readableAt(scope: FileScope, blueprint: Blueprint, node: BlueprintNode, name: string, before: number): boolean {
	const meaning = resolve(scope, name, before);
	const own = declarationOf(scope, blueprint, node, name);
	if (own) {
		// Its own declaration has to be the one the name means here: closed off in a block that has
		// ended, it means nothing; hidden by a nearer one of the same name, it means that one.
		return own === meaning && own.ready <= before;
	}
	// Handed out without being declared, as `n = a` hands out `n`: about whatever `n` is here, if
	// anything is, and the file does not declare it at all if nothing is.
	return !meaning || meaning.ready <= before;
}

/**
 * The declaration a node itself writes for this name. A loop's span holds its body too, and a
 * `const` of the same name in there belongs to the statement it is written on, so a declaration
 * belongs to the smallest node around it.
 */
function declarationOf(scope: FileScope, blueprint: Blueprint, node: BlueprintNode, name: string): Declaration | undefined {
	return scope.declarations.find(declaration => {
		if (declaration.name !== name || declaration.at < node.span.start || declaration.at >= node.span.end) {
			return false;
		}
		const owner = smallestNodeAt(blueprint, declaration.at);
		return owner === node || (owner?.span.start === node.span.start && owner.span.end === node.span.end);
	});
}

function smallestNodeAt(blueprint: Blueprint, at: number): BlueprintNode | undefined {
	let smallest: BlueprintNode | undefined;
	for (const node of blueprint.nodes) {
		if (node.kind !== 'entry' && node.span.start <= at && at < node.span.end
			&& (!smallest || node.span.end - node.span.start < smallest.span.end - smallest.span.start)) {
			smallest = node;
		}
	}
	return smallest ?? blueprint.nodes.find(node => node.kind === 'entry');
}

/** Every declaration and every reading of a value in a file, in the order they are written. */
function readScope(source: ts.SourceFile): FileScope {
	const declarations: Declaration[] = [];
	const references: Reference[] = [];
	const regionOf = (node: ts.Node): Region => ({ start: node.getStart(source), end: node.getEnd() });

	const declare = (name: ts.BindingName, region: Region, ready: number): void => {
		for (const identifier of bindingIdentifiers(name)) {
			declarations.push({ name: identifier.text, at: identifier.getStart(source), start: region.start, end: region.end, ready });
		}
	};

	/** The block a `let`, a `const` or a nested function declaration belongs to. */
	const blockFrom = (from: ts.Node): Region => {
		let current: ts.Node = from;
		while (!ts.isBlock(current) && !ts.isCaseBlock(current) && !ts.isModuleBlock(current) && !ts.isSourceFile(current)) {
			current = current.parent;
		}
		return regionOf(current);
	};

	/** The function a `var` belongs to, or the file. */
	const functionFrom = (from: ts.Node): Region => {
		let current: ts.Node = from;
		while (!hasBody(current) && !ts.isSourceFile(current)) {
			current = current.parent;
		}
		return hasBody(current) ? functionRegion(current) : regionOf(current);
	};

	const variableRegion = (declaration: ts.VariableDeclaration): Region => {
		const list = declaration.parent;
		if (ts.isCatchClause(list)) {
			return regionOf(list);
		}
		const holder = list.parent;
		if (!(list.flags & ts.NodeFlags.BlockScoped)) {
			return functionFrom(holder);
		}
		// `for (const x of xs)` declares `x` for the loop, not for the block the loop is written in.
		if (ts.isForStatement(holder) || ts.isForInStatement(holder) || ts.isForOfStatement(holder)) {
			return regionOf(holder);
		}
		return blockFrom(holder.parent);
	};

	const walk = (node: ts.Node, inType: boolean): void => {
		if (ts.isIdentifier(node)) {
			if (!inType && standsForAValue(node)) {
				references.push({ name: node.text, ...regionOf(node), shorthand: isShorthand(node) });
			}
			return;
		}

		if (ts.isParameter(node) && hasBody(node.parent)) {
			declare(node.name, functionRegion(node.parent), node.getEnd());
		} else if (ts.isVariableDeclaration(node)) {
			declare(node.name, variableRegion(node), node.getEnd());
		} else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
			const region = blockFrom(node.parent);
			declare(node.name, region, ts.isFunctionDeclaration(node) ? region.start : node.getEnd());
		} else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) {
			// Named inside itself only: `const f = function g() {}` gives the file an `f`, not a `g`.
			const region = regionOf(node);
			declare(node.name, region, region.start);
		} else if ((ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportSpecifier(node) || ts.isImportEqualsDeclaration(node)) && node.name) {
			declare(node.name, regionOf(source), 0);
		}

		// A name in a type is a type, not a value, with two exceptions that read a value from inside
		// one: `typeof total`, and the class a class extends.
		if (ts.isTypeQueryNode(node)) {
			walk(node.exprName, false);
			node.typeArguments?.forEach(argument => walk(argument, true));
			return;
		}
		if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)
			&& node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent)) {
			walk(node.expression, false);
			node.typeArguments?.forEach(argument => walk(argument, true));
			return;
		}
		const typeHere = inType || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node)
			|| ts.isTypeAliasDeclaration(node) || ts.isTypeParameterDeclaration(node);
		ts.forEachChild(node, child => walk(child, typeHere));
	};
	walk(source, false);
	return { source, declarations, references };
}

/** The innermost block, case block or file around this offset. */
function blockAt(source: ts.SourceFile, at: number): Region {
	let found: Region = { start: 0, end: source.getEnd() };
	const look = (node: ts.Node): void => {
		if (node.getStart(source) <= at && at < node.getEnd()) {
			if (ts.isBlock(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node)) {
				found = { start: node.getStart(source), end: node.getEnd() };
			}
			ts.forEachChild(node, look);
		}
	};
	ts.forEachChild(source, look);
	return found;
}

type FunctionWithBody = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration
	| ts.ConstructorDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;

/** A function that runs code, as opposed to the signature of one in a type or an interface. */
function hasBody(node: ts.Node): node is FunctionWithBody {
	return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
		|| ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
		|| ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

/**
 * Where a function's parameters and `var`s can be read: from its opening bracket on. Not from its
 * start, which holds its own name - `function total(total)` names two different things.
 */
function functionRegion(node: FunctionWithBody): Region {
	return { start: node.parameters.pos, end: node.getEnd() };
}

/**
 * Whether an identifier stands for a value here rather than naming something else that shares the
 * spelling: a field read off something, a key, a member, a JSX attribute, a label, `new.target`.
 */
function standsForAValue(identifier: ts.Identifier): boolean {
	const parent = identifier.parent;
	if ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent) || ts.isMetaProperty(parent))
		&& (ts.isQualifiedName(parent) ? parent.right : parent.name) === identifier) {
		return false;
	}
	if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)
		|| ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent)
		|| ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent) || ts.isJsxAttribute(parent))
		&& parent.name === identifier) {
		return false;
	}
	if ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === identifier) {
		return false;
	}
	if ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && parent.label === identifier) {
		return false;
	}
	if (ts.isJsxNamespacedName(parent)) {
		return false;
	}
	// `<div>` is a string to JSX, `<Bar>` a reading of `Bar`; the case of the first letter says which.
	if ((ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent))
		&& parent.tagName === identifier && /^[a-z]/.test(identifier.text)) {
		return false;
	}
	return true;
}

function isShorthand(identifier: ts.Identifier): boolean {
	const parent = identifier.parent;
	return ts.isShorthandPropertyAssignment(parent)
		|| (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent)
			&& parent.name === identifier && !parent.propertyName && !parent.dotDotDotToken);
}

/** The identifiers a binding introduces, patterns walked. */
function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] {
	if (ts.isIdentifier(name)) {
		return [name];
	}
	const found: ts.Identifier[] = [];
	for (const element of name.elements) {
		if (ts.isBindingElement(element)) {
			found.push(...bindingIdentifiers(element.name));
		}
	}
	return found;
}
