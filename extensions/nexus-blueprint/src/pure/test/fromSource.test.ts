/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Blueprint } from '../model';
import { blueprintsFromSource } from '../fromSource';

function only(code: string): Blueprint {
	const blueprints = blueprintsFromSource('sample.ts', code);
	assert.strictEqual(blueprints.length, 1, `expected one function, got ${blueprints.length}`);
	return blueprints[0];
}

/** The outer function, for samples that declare another one inside it. */
function outer(code: string): Blueprint {
	return blueprintsFromSource('sample.ts', code)[0];
}

/** Nodes as `kind:title`, entry first, in emission order. */
function shape(blueprint: Blueprint): string[] {
	return blueprint.nodes.map(node => `${node.kind}:${node.title}`);
}

/** Wires as `fromNode.pin -> toNode.pin`, resolved to titles so the assertion reads. */
function wires(blueprint: Blueprint, kind: 'exec' | 'data'): string[] {
	const title = (id: string) => blueprint.nodes.find(node => node.id === id)?.title ?? id;
	return blueprint.wires
		.filter(wire => wire.kind === kind)
		.map(wire => `${title(wire.from.node)}.${wire.from.pin} -> ${title(wire.to.node)}.${wire.to.pin}`);
}

suite('Nexus Blueprint - reading a function', () => {

	test('a call chain becomes call nodes joined by execution, with the results wired on', () => {
		const blueprint = only(`
			async function loadUser(id: string) {
				const row = await db.query(id);
				const user = parse(row);
				return user;
			}
		`);

		assert.deepStrictEqual({
			nodes: shape(blueprint),
			exec: wires(blueprint, 'exec'),
			data: wires(blueprint, 'data'),
			coverage: blueprint.coverage,
		}, {
			nodes: ['entry:loadUser', 'call:await query', 'call:parse', 'return:return'],
			exec: [
				'loadUser.out -> await query.in',
				'await query.out -> parse.in',
				'parse.out -> return.in',
			],
			data: [
				'loadUser.id -> await query.a0',
				'await query.result -> parse.a0',
				'parse.result -> return.value',
			],
			coverage: 1,
		});
	});

	test('what a call is made on is a pin of its own, wired when the canvas produces it', () => {
		const blueprint = only(`
			function f(client) {
				client.send(1);
				console.log(2);
			}
		`);

		assert.deepStrictEqual({
			pins: blueprint.nodes.slice(1).map(node => node.inputs.map(pin => `${pin.id}=${pin.name}`).join(' ')),
			data: wires(blueprint, 'data'),
		}, {
			pins: ['in= target=client a0=1', 'in= target=console a0=2'],
			data: ['f.client -> send.target'],
		});
	});

	test('both arms of a branch continue into what follows it', () => {
		const blueprint = only(`
			function pick(flag) {
				if (flag) {
					warn();
				} else {
					note();
				}
				done();
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'exec'), [
			'pick.out -> branch.in',
			'branch.then -> warn.in',
			'branch.else -> note.in',
			'warn.out -> done.in',
			'note.out -> done.in',
		]);
	});

	test('an arm that returns does not rejoin, and a missing else is itself an open end', () => {
		const blueprint = only(`
			function guard(value) {
				if (!value) {
					return 0;
				}
				use(value);
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'exec'), [
			'guard.out -> branch.in',
			'branch.then -> return.in',
			'branch.else -> use.in',
		]);
	});

	test('a for-of names its element, and the loop continues on completed', () => {
		const blueprint = only(`
			function total(items) {
				for (const item of items) {
					add(item);
				}
				report();
			}
		`);

		assert.deepStrictEqual({
			exec: wires(blueprint, 'exec'),
			data: wires(blueprint, 'data'),
		}, {
			exec: [
				'total.out -> for each.in',
				'for each.body -> add.in',
				'for each.completed -> report.in',
			],
			data: [
				'total.items -> for each.over',
				'for each.element -> add.a0',
			],
		});
	});

	test('a catch hands the error on, and a finally is the only path that continues', () => {
		const blueprint = only(`
			function guarded() {
				try {
					risky();
				} catch (error) {
					log(error);
				} finally {
					close();
				}
				after();
			}
		`);

		assert.deepStrictEqual({
			exec: wires(blueprint, 'exec'),
			data: wires(blueprint, 'data'),
		}, {
			exec: [
				'guarded.out -> try.in',
				'try.body -> risky.in',
				'try.catch -> log.in',
				'try.finally -> close.in',
				'close.out -> after.in',
			],
			data: ['try.error -> log.a0'],
		});
	});

	test('without a finally, both the body and the handler continue', () => {
		const blueprint = only(`
			function guarded() {
				try { risky(); } catch { recover(); }
				after();
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'exec').slice(-2), [
			'risky.out -> after.in',
			'recover.out -> after.in',
		]);
	});

	test('a switch forks once per case, and a value matching none of them falls through', () => {
		const blueprint = only(`
			function route(kind) {
				switch (kind) {
					case 'a': first(); break;
					case 'b': second(); break;
				}
				done();
			}
		`);

		assert.deepStrictEqual({
			pins: blueprint.nodes[1].outputs.map(pin => pin.name),
			exec: wires(blueprint, 'exec'),
			data: wires(blueprint, 'data'),
		}, {
			pins: [`'a'`, `'b'`, 'unmatched'],
			exec: [
				'route.out -> switch.in',
				'switch.c0 -> first.in',
				'first.out -> break.in',
				'switch.c1 -> second.in',
				'second.out -> break.in',
				'switch.unmatched -> done.in',
			],
			data: ['route.kind -> switch.value'],
		});
	});

	test('a destructuring hands out every name it binds', () => {
		const blueprint = only(`
			function unpack(payload) {
				const { user, items: [first] } = payload;
				send(user, first);
			}
		`);

		assert.deepStrictEqual({
			outputs: blueprint.nodes[1].outputs.map(pin => `${pin.kind}:${pin.name}`),
			data: wires(blueprint, 'data'),
		}, {
			outputs: ['exec:', 'data:user', 'data:first'],
			data: [
				'unpack.payload -> { user, items: [first] }.value',
				'{ user, items: [first] }.user -> send.a0',
				'{ user, items: [first] }.first -> send.a1',
			],
		});
	});

	test('a compound assignment and an increment both count as writing a name', () => {
		const blueprint = only(`
			function tally(items) {
				let total = 0;
				let index = 0;
				total += weight(index);
				index++;
				return total;
			}
		`);

		// A call nested inside a value stays on the pin as text rather than becoming its own node:
		// only statements are drawn, so the span of every node is a whole statement and an edit
		// made on the canvas always maps back to a replaceable range.
		assert.deepStrictEqual({
			kinds: blueprint.nodes.map(node => `${node.kind}:${node.title}`),
			valuePins: blueprint.nodes.filter(node => node.kind === 'set').map(node => node.inputs[1]?.name),
			lastRead: wires(blueprint, 'data').filter(wire => wire.endsWith('return.value')),
		}, {
			kinds: ['entry:tally', 'set:total', 'set:index', 'set:total', 'set:index++', 'return:return'],
			valuePins: ['0', '0', 'weight(index)', 'index'],
			lastRead: ['total.total -> return.value'],
		});
	});

	// Measured over 9954 real functions, nothing in them lands here any more. It stays because the
	// answer to a statement this file cannot read has to be "here it is, and here is why", never a
	// statement quietly missing from the drawing.
	test('what still has no pin-and-wire form becomes a code node that says why', () => {
		const blueprint = only(`
			function messy(a) {
				debugger;
				use(a);
			}
		`);

		assert.deepStrictEqual({
			kinds: blueprint.nodes.map(node => node.kind),
			reasons: blueprint.nodes.filter(node => node.kind === 'code').map(node => node.opaqueReason),
			coverage: blueprint.coverage,
		}, {
			kinds: ['entry', 'code', 'call'],
			reasons: ['a DebuggerStatement'],
			coverage: 0.5,
		});
	});

	// The tail this used to be: every one of these was a verbatim code box before.
	test('the statements that used to have no form now have one', () => {
		const cases: [string, string[]][] = [
			['delete a.b;', ['entry', 'call']],
			['void ping(a);', ['entry', 'call']],
			['void a;', ['entry', 'set']],
			['yield a;', ['entry', 'yield']],
			['do { step(); } while (a);', ['entry', 'loop', 'call']],
			['let x, y;', ['entry', 'set']],
			['const p = 1, q = 2;', ['entry', 'set']],
			['({ x: a } = read());', ['entry', 'set']],
			['type T = number;', ['entry', 'declare']],
			['interface I { a: number }', ['entry', 'declare']],
			['enum E { a }', ['entry', 'declare']],
			['function inner() { }', ['entry', 'declare']],
		];

		assert.deepStrictEqual(
			cases.map(([statement]) => outer(`function* f(a) {\n\t${statement}\n}`).nodes.map(node => node.kind)),
			cases.map(([, kinds]) => kinds));
	});

	// A function declared here is a value, so what it is called comes out of the box and whatever
	// reads it further down is wired back to it. A type is not a value and hands out nothing.
	test('a name declared inside a function is wired to whatever reads it', () => {
		const blueprint = outer('function f() {\n\tfunction inner() { }\n\tregister(inner);\n\ttype T = number;\n}');

		assert.deepStrictEqual({
			titles: blueprint.nodes.map(node => node.title),
			handedOut: wires(blueprint, 'data'),
			typesHandOutNothing: blueprint.nodes.find(node => node.title === 'type T')!.outputs.map(pin => pin.id),
		}, {
			titles: ['f', 'function inner', 'register', 'type T'],
			handedOut: ['function inner.inner -> register.a0'],
			typesHandOutNothing: ['out'],
		});
	});

	test('a loop says what keeps it going round', () => {
		const conditions = ['while (a) { step(); }', 'do { step(); } while (a);', 'for (let i = 0; i < a; i++) { step(); }', 'for (const x of a) { step(); }'];

		assert.deepStrictEqual(
			conditions.map(code => {
				const loop = only(`function f(a) {\n\t${code}\n}`).nodes.find(node => node.kind === 'loop')!;
				return [loop.title, loop.inputs.filter(pin => pin.kind === 'data').map(pin => `${pin.id}=${pin.text}`)];
			}),
			[
				['while', ['while=a']],
				['do while', ['while=a']],
				['for', ['while=i < a']],
				['for each', ['over=a']],
			]);
	});

	test('a code node keeps its source verbatim so the canvas can show exactly what is there', () => {
		const code = [
			'function keep(a) {',
			'\touter: for (const x of a) {',
			'\t\tbreak outer;',
			'\t}',
			'}',
		].join('\n');

		const node = only(code).nodes.find(candidate => candidate.kind === 'code')!;

		assert.deepStrictEqual({
			text: node.text,
			fromSource: code.slice(node.span.start, node.span.end),
			lines: [node.span.startLine, node.span.endLine],
		}, {
			text: 'outer: for (const x of a) {\n\t\tbreak outer;\n\t}',
			fromSource: 'outer: for (const x of a) {\n\t\tbreak outer;\n\t}',
			lines: [2, 4],
		});
	});

	test('every node points at the exact bytes it came from', () => {
		const code = 'function f(a) {\n\tconst b = g(a);\n\treturn b;\n}';
		const blueprint = only(code);

		assert.deepStrictEqual(
			blueprint.nodes.slice(1).map(node => code.slice(node.span.start, node.span.end)),
			['const b = g(a);', 'return b;'],
		);
	});

	test('a value that no node on the canvas produces is left as a pin label, not a wire', () => {
		const blueprint = only(`
			function f() {
				send(SOME_CONSTANT, 42);
			}
		`);

		assert.deepStrictEqual({
			pins: blueprint.nodes[1].inputs.map(pin => `${pin.kind}:${pin.name}`),
			data: wires(blueprint, 'data'),
		}, {
			pins: ['exec:', 'data:SOME_CONSTANT', 'data:42'],
			data: [],
		});
	});

	test('methods are read too, and a function with no body is skipped', () => {
		const blueprints = blueprintsFromSource('sample.ts', `
			declare function ambient(): void;
			interface Shape { area(): number; }
			class Box {
				area() { return this.w * this.h; }
			}
		`);

		assert.deepStrictEqual(blueprints.map(blueprint => blueprint.name), ['area']);
	});
});
