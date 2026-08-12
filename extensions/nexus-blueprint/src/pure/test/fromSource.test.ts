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

	test('what still has no pin-and-wire form becomes a code node that says why', () => {
		const blueprint = only(`
			function messy(a) {
				do { step(); } while (a);
				use(a);
			}
		`);

		assert.deepStrictEqual({
			kinds: blueprint.nodes.map(node => node.kind),
			reasons: blueprint.nodes.filter(node => node.kind === 'code').map(node => node.opaqueReason),
			coverage: blueprint.coverage,
		}, {
			kinds: ['entry', 'code', 'call'],
			reasons: ['a DoStatement'],
			coverage: 0.5,
		});
	});

	test('a code node keeps its source verbatim so the canvas can show exactly what is there', () => {
		const code = [
			'function keep(a) {',
			'\tdo {',
			'\t\tstep();',
			'\t} while (a);',
			'}',
		].join('\n');

		const node = only(code).nodes.find(candidate => candidate.kind === 'code')!;

		assert.deepStrictEqual({
			text: node.text,
			fromSource: code.slice(node.span.start, node.span.end),
			lines: [node.span.startLine, node.span.endLine],
		}, {
			text: 'do {\n\t\tstep();\n\t} while (a);',
			fromSource: 'do {\n\t\tstep();\n\t} while (a);',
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
