/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { extractJavaScript } from '../languages/javascript';

function specifiers(source: string): string[] {
	return extractJavaScript(source).imports.map(raw => `${raw.kind}${raw.typeOnly ? ' type' : ''} ${raw.specifier}`);
}

suite('Nexus Graph - JavaScript and TypeScript imports', () => {

	test('reads every import form, in source order, relative or not', () => {
		const source = [
			`import a from './a';`,
			`import './side-effect';`,
			`import { b as c } from "../b";`,
			`import * as ns from '@/lib/ns';`,
			`import def, { named } from 'react';`,
			`export { d } from './d';`,
			`export * from './star';`,
			`export * as all from './all';`,
			`const e = require('./e');`,
			`const f = await import('./f');`,
			`import x = require('./ts-equals');`,
			`const g = import('./with-options', { with: { type: 'json' } });`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), [
			'import ./a',
			'import ./side-effect',
			'import ../b',
			'import @/lib/ns',
			'import react',
			'export-from ./d',
			'export-from ./star',
			'export-from ./all',
			'require ./e',
			'dynamic ./f',
			'require ./ts-equals',
			'dynamic ./with-options',
		]);
	});

	test('an import inside a comment, a string, a template or a regex is not an import', () => {
		const source = [
			`// import a from './line-comment';`,
			`/* import b from './block-comment'; */`,
			`/**`,
			` * require('./doc-comment')`,
			` */`,
			`const s = "import c from './in-string'";`,
			`const t = \`import d from './in-template'\`;`,
			`const r = /import e from '.\\/in-regex'/;`,
			`const q = /[/'"]/g; import real from './after-regex';`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), ['import ./after-regex']);
	});

	test('a template literal\'s substitutions are code', () => {
		const source = 'const view = `${await import(\'./lazy\')} and ${ { a: 1 }.a }`; import after from \'./after\';';
		assert.deepStrictEqual(specifiers(source), ['dynamic ./lazy', 'import ./after']);
	});

	test('tells imports of types alone from imports of values', () => {
		const source = [
			`import type { A } from './type-clause';`,
			`import type B from './type-default';`,
			`import { type C, type D } from './all-named-types';`,
			`import { type E, f } from './mixed';`,
			`import G, { type H } from './default-and-type';`,
			`import type * as I from './type-namespace';`,
			`export type { J } from './type-reexport';`,
			`export { type K } from './named-type-reexport';`,
			`import type from './default-named-type';`,
			`import { type } from './binding-named-type';`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), [
			'import type ./type-clause',
			'import type ./type-default',
			'import type ./all-named-types',
			'import ./mixed',
			'import ./default-and-type',
			'import type ./type-namespace',
			'export-from type ./type-reexport',
			'export-from type ./named-type-reexport',
			'import ./default-named-type',
			'import ./binding-named-type',
		]);
	});

	test('leaves alone what only looks like an import', () => {
		const source = [
			`const url = import.meta.url;`,
			`loader.require('./member-require');`,
			`config?.import('./optional-member');`,
			`export const value = 1;`,
			`export default function () { }`,
			`export { local };`,
			`export type Alias = string;`,
			`const ratio = total / count; import kept from './after-division';`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), ['import ./after-division']);
	});

	test('a lone apostrophe in JSX text costs its own line only', () => {
		const source = [
			`import a from './before';`,
			`const view = <p>Don't panic</p>;`,
			`import b from './after';`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), ['import ./before', 'import ./after']);
	});

	test('import() where a type is written is a type, and where a value is, a dynamic import', () => {
		const source = [
			`type Api = typeof import('./typeof');`,
			`let b: import('./annotation').B;`,
			`export type Lazy = import('./alias').Lazy;`,
			`type U = string | import('./union').U;`,
			`const routes = { home: import('./value-in-object') };`,
			`const page = cached || import('./after-or');`,
			`const ready = flag ? one : import('./ternary').then(m => m);`,
		].join('\n');

		assert.deepStrictEqual(specifiers(source), [
			'dynamic type ./typeof',
			'dynamic type ./annotation',
			'dynamic type ./alias',
			'dynamic type ./union',
			'dynamic ./value-in-object',
			'dynamic ./after-or',
			'dynamic ./ternary',
		]);
	});

	test('what only looked like a regex, a comment or a template costs its own line, not the next or the rest', () => {
		const source = [
			`const Title = () => <h1>Hi</h1>`,
			`import('./after-jsx-close')`,
			`const hint = <p>Matches src/*.ts files</p>;`,
			`import b from './after-unclosed-comment';`,
			`if (s) /\`/.test(s)`,
			`const c = require('./after-lone-backtick');`,
		].join('\r\n');

		assert.deepStrictEqual(specifiers(source), ['dynamic ./after-jsx-close', 'import ./after-unclosed-comment', 'require ./after-lone-backtick']);
	});
});
