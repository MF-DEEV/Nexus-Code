/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A function or a class named by its name, without knowing which file it is in.
//
// The editor's language servers already know every declaration in the workspace - it is what
// "Go to Symbol in Workspace" reads - so this asks them rather than parsing anything, and decides
// only which of their answers are worth offering and, later, which declaration a pill still means.
// No part of this file touches the editor, which is what lets each of those rules be a test.

/**
 * The kinds worth pinning, by the numbers `vscode.SymbolKind` gives them, and what each is called
 * on the row. What somebody means by "this function" or "this class": the things with a body. A
 * property or an enum member is a line, and every `const` in a workspace is a flood - except that
 * `const handler = () => {}` is how half of all functions are written now, so a variable is kept
 * and ranked after the declarations that are certainly code.
 */
export const WORTH_PINNING: { readonly [kind: number]: string } = {
	2: 'namespace',
	4: 'class',
	5: 'method',
	8: 'constructor',
	9: 'enum',
	10: 'interface',
	11: 'function',
	12: 'variable',
	13: 'constant',
	22: 'struct',
};

/** Offered after the declarations that are certainly code; see `WORTH_PINNING`. */
const LATER = new Set([12, 13]);

/** One declaration a language server reported, workspace-relative, lines counting from 1. */
export interface FoundSymbol {
	readonly name: string;
	readonly kind: number;
	readonly container?: string;
	readonly path: string;
	readonly line: number;
}

/** Never offered, for the reason the gatherer never reads them: they are not the reader's code. */
const NEVER = /(?:^|\/)(?:node_modules|\.git|out|dist|\.build)\//;

/**
 * The symbols worth offering for what was typed after `@`, best first.
 *
 * A name that is exactly what was typed, then one that starts with it, then one that holds it -
 * a language server matches fuzzily, and `@cart` answered with `calculateRemainingTax` first is a
 * list nobody reads. Declarations before variables, and the one nearest the root before one buried
 * in a fixture.
 */
export function rankSymbols(query: string, found: readonly FoundSymbol[], most = 5): FoundSymbol[] {
	const asked = query.trim().toLowerCase();
	if (!asked) {
		return [];
	}
	const how = (name: string) => {
		// TypeScript labels every function and method `name()`, so compared as written an exact
		// `total()` ranked below a variable called `total`.
		const lower = bareName(name).toLowerCase();
		return lower === asked ? 0 : lower.startsWith(asked) ? 1 : lower.includes(asked) ? 2 : 3;
	};
	const depth = (path: string) => (path.match(/\//g) ?? []).length;
	const seen = new Set<string>();
	return found
		.filter(one => WORTH_PINNING[one.kind] !== undefined && how(one.name) < 3 && !NEVER.test(one.path.replace(/\\/g, '/')))
		// A server may report the same declaration twice - an overload, or a file open in two roots.
		.filter(one => {
			const key = `${one.path}\0${one.line}\0${one.name}`;
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		})
		.sort((a, b) => how(a.name) - how(b.name)
			|| Number(LATER.has(a.kind)) - Number(LATER.has(b.kind))
			|| depth(a.path) - depth(b.path)
			|| a.path.localeCompare(b.path)
			|| a.line - b.line)
		.slice(0, Math.max(0, most));
}

/**
 * A declaration's name without the signature some servers write into it - `total()`, `total(int)`,
 * `Map<K, V>` - so the same declaration named two ways is one name. Only a name with something in
 * front of its bracket: `(anonymous)` and `<unknown>` are whole names, and stripped to nothing they
 * would all be the same one.
 */
export function bareName(written: string): string {
	return written.replace(/^(?<name>.+?)\s*[(<].*$/, '$<name>').trim();
}

/** One declaration in one file, as the file's own outline reports it, lines counting from 1. */
export interface Declared {
	readonly name: string;
	readonly container?: string;
	readonly start: number;
	readonly end: number;
}

/**
 * Which declaration a pill still means, in the file as it is now.
 *
 * The pill remembers a name and the line it was on when it was chosen, never the lines themselves:
 * the file may have changed since, and reading the lines it used to occupy is how a question about
 * `checkout` comes to be answered from the middle of whatever moved into its place. So the name
 * decides, the container breaks a tie (`Cart.total` and `Order.total`), and the old line only picks
 * between declarations that are otherwise the same. A name gone from the file is gone - `undefined`,
 * which the caller says out loud - and nothing is read in its place.
 *
 * Some servers write a signature into the name (`total()`, `total(int)`), so a name is compared up
 * to its first bracket.
 */
export function nearestSymbol(declared: readonly Declared[], name: string, container: string | undefined, line: number): Declared | undefined {
	const named = declared.filter(one => bareName(one.name) === bareName(name));
	const inside = container ? named.filter(one => one.container === container) : [];
	const candidates = inside.length ? inside : named;
	let best: Declared | undefined;
	for (const one of candidates) {
		if (!best || Math.abs(one.start - line) < Math.abs(best.start - line)) {
			best = one;
		}
	}
	return best;
}
