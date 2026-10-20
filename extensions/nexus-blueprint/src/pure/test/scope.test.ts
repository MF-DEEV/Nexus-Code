/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { blueprintsFromSource } from '../fromSource';
import { Blueprint } from '../model';
import { enclosingStatement, isBindableName, nameClosedOffAt, nameIntroducedAfter, namesInScopeAt } from '../scope';

const SOURCE = [
	`import { format } from './format';`,
	'',
	'const RATE = 3;',
	'',
	'function bill(items, customer) {',
	'\tconst total = sum(items);',
	'\tfor (const item of items) {',
	'\t\tnote(item);',
	'\t}',
	'\ttry {',
	'\t\tsend(total);',
	'\t} catch (failure) {',
	'\t\treport(failure);',
	'\t}',
	'\tconst tax = total * RATE;',
	'\treturn tax;',
	'}',
].join('\n');

function billing(): Blueprint {
	return blueprintsFromSource('sample.ts', SOURCE).find(one => one.name === 'bill')!;
}

/** What could be read at the statement whose node says this. */
function atStatement(title: string): string[] {
	const blueprint = billing();
	const node = blueprint.nodes.find(one => one.title === title)!;
	return namesInScopeAt(blueprint, SOURCE, node.span.start).map(one => `${one.name} (${one.from})`);
}

suite('Nexus Blueprint - what a name means at a point', () => {

	// The graph already knows every name the function introduces: a parameter leaves the entry node,
	// a const leaves the node that sets it, an element leaves the loop, an error leaves the catch.
	// So this needs no type checker - and it is what lets the palette offer real names.
	test('everything handed out before a statement can be read at it', () => {
		assert.deepStrictEqual(atStatement('tax'), [
			'items (parameter)',
			'customer (parameter)',
			'total (line 6)',
			'format (from this file)',
			'RATE (from this file)',
			'bill (from this file)',
		]);
	});

	// A loop's element and a catch's error are handed out before `tax` too, and neither exists by
	// then: offered there, they parse and throw. Each is a name for its own block and nothing else -
	// the error not even for the try block written before it.
	test('a name declared in a block is offered inside that block and nowhere else', () => {
		const names = (title: string) => atStatement(title).map(one => one.split(' ')[0])
			.filter(name => name === 'item' || name === 'failure');

		assert.deepStrictEqual({
			inTheLoop: names('note'),
			inTheTryBlock: names('send'),
			inTheCatchBlock: names('report'),
			afterBoth: names('tax'),
		}, {
			inTheLoop: ['item'],
			inTheTryBlock: [],
			inTheCatchBlock: ['failure'],
			afterBoth: [],
		});
	});

	// A name introduced further down parses perfectly well where it is not yet a value, and then
	// throws the moment the line runs. That is the break the parser cannot see, so it is refused
	// here instead.
	test('a name introduced later is not in scope yet, and is reported when read', () => {
		const blueprint = billing();
		// `const total = sum(items)` draws as the call that produces it, so the node is `sum` and
		// `total` is the name on its output pin.
		const early = blueprint.nodes.find(one => one.title === 'sum')!;

		assert.deepStrictEqual({
			atTheFirstStatement: atStatement('sum').map(one => one.split(' ')[0]),
			readingOneFromLater: nameIntroducedAfter(blueprint, SOURCE, 'tax + 1', early.span.start),
			readingOneFromBefore: nameIntroducedAfter(blueprint, SOURCE, 'items', early.span.start),
		}, {
			atTheFirstStatement: ['items', 'customer', 'format', 'RATE', 'bill'],
			readingOneFromLater: 'tax',
			readingOneFromBefore: undefined,
		});
	});

	// Only a declaration further down is too late. Assigning to a name later is the same name as
	// the one already there; a word in a string, a field read off something and a key are not
	// readings of anything; and a function declaration is set before anything in its block runs.
	test('what counts as reading a name that is introduced later', () => {
		const source = [
			'function f(user) {',
			'\tlet n = 0;',
			'\tlog(n);',
			'\tn = user;',
			'\tconst total = 1;',
			'\tfunction helper() {}',
			'\treturn total;',
			'}',
		].join('\n');
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const log = blueprint.nodes.find(one => one.title === 'log')!.span.start;
		const later = (written: string, reads?: string) => nameIntroducedAfter(blueprint, source, written, log, reads) ?? 'fine';

		assert.deepStrictEqual({
			reassignedLater: later('n'),
			aField: later('user.total'),
			aString: later(`'total' + \`\${n} total\``),
			aKey: later('{ total: n }'),
			aShorthand: later('{ total }'),
			aParameterOfItsOwn: later('total => total + 1'),
			hoisted: later('helper()'),
			declaredLater: later('total + 1'),
			whatThePinAlreadyReads: later('total + 1', 'total'),
		}, {
			reassignedLater: 'fine',
			aField: 'fine',
			aString: 'fine',
			aKey: 'fine',
			aShorthand: 'total',
			aParameterOfItsOwn: 'fine',
			hoisted: 'fine',
			declaredLater: 'total',
			whatThePinAlreadyReads: 'fine',
		});
	});

	test('a name from a block that has closed is reported when read after it', () => {
		const source = 'function f(xs) {\n\tfor (const x of xs) {\n\t\tconst doubled = x * 2;\n\t}\n\treturn 0;\n}';
		const blueprint = blueprintsFromSource('sample.ts', source)[0];
		const after = blueprint.nodes.find(one => one.kind === 'return')!.span.start;

		assert.deepStrictEqual(['x', 'doubled + 1', 'xs', 'elsewhere'].map(written => nameClosedOffAt(blueprint, source, written, after)),
			['x', 'doubled', undefined, undefined]);
	});

	// Inside `const tax = total * RATE` the name `tax` is not yet a value: offering it would offer
	// something that does not exist until the line it is on has finished running.
	test('a statement does not offer the name it is itself introducing', () => {
		const blueprint = billing();
		const multiply = blueprint.nodes.find(one => one.title === '*')!;
		const statement = enclosingStatement(blueprint, multiply)!;

		assert.deepStrictEqual({
			statementIs: statement.title,
			offered: namesInScopeAt(blueprint, SOURCE, statement.span.start).map(one => one.name).includes('tax'),
		}, {
			statementIs: 'tax',
			offered: false,
		});
	});

	// Every one of these has the shape of a name and is refused by the engine as one, some of them
	// only once the file is a module.
	test('a word that cannot be declared is not a name', () => {
		assert.deepStrictEqual(['sum', '_x', '$', 'let', 'await', 'yield', 'eval', 'arguments', 'enum', 'static', '2x', 'a-b', ''].filter(isBindableName),
			['sum', '_x', '$']);
	});

	test('what the file brings in and declares is in scope in every function of it', () => {
		assert.deepStrictEqual(
			billing().fileNames,
			['format', 'RATE', 'bill']);
	});
});
