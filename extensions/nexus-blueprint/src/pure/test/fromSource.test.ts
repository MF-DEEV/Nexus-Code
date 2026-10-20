/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Blueprint, isValueNode } from '../model';
import { blueprintsFromSource } from '../fromSource';
import { applyEdits, planEdit } from '../toEdits';
import { pinText } from '../layout';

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
				'loadUser.=id -> await query.a0',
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
			pins: ['in= target=target a0=1', 'in= target=console a0=2'],
			data: ['f.=client -> send.target'],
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
				'total.=items -> for each.over',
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

	test('a switch forks once per case, a break goes on past it, and a value matching none of them falls through', () => {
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
				'break.out -> done.in',
				'break.out -> done.in',
				'switch.unmatched -> done.in',
			],
			data: ['route.=kind -> switch.value'],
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
				'unpack.=payload -> { user, items: [first] }.value',
				'{ user, items: [first] }.=user -> send.a0',
				'{ user, items: [first] }.=first -> send.a1',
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

		// A call nested inside a value becomes a node of its own, sitting to the left of whatever
		// reads it, and the pin it feeds is left saying only what it is for. A pin still showing an
		// expression is one nothing worked out: `0` is written down, and stays written down.
		assert.deepStrictEqual({
			kinds: blueprint.nodes.map(node => `${node.kind}:${node.title}`),
			valuePins: blueprint.nodes.filter(node => node.kind === 'set').map(node => node.inputs[1]?.name),
			lastRead: wires(blueprint, 'data').filter(wire => wire.endsWith('return.value')),
		}, {
			kinds: ['entry:tally', 'set:total', 'set:index', 'call:weight', 'set:total', 'set:index++', 'return:return'],
			valuePins: ['0', '0', 'value', 'value'],
			lastRead: ['total.=total -> return.value'],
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
			['delete a.b;', ['entry', 'get', 'call']],
			['void ping(a);', ['entry', 'call']],
			['void a;', ['entry', 'set']],
			['yield a;', ['entry', 'yield']],
			['do { step(); } while (a);', ['entry', 'loop', 'call']],
			['let x, y;', ['entry', 'set']],
			['const p = 1, q = 2;', ['entry', 'set']],
			['({ x: a } = read());', ['entry', 'call', 'set']],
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
			handedOut: ['function inner.=inner -> register.a0'],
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
				['for', ['init0=0', 'while=i < a', 'step=i++']],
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

suite('Nexus Blueprint - an expression drawn as nodes', () => {

	// The whole of the difference between a Blueprint and a picture of some code. Unreal has no
	// node that holds an expression as text: `a * (1 - b)` is a multiply reading a subtract, the
	// numbers written into the pins that read them, and the parameter wired in from where it
	// arrives. Everything below is that, on the function this was first found wrong on.
	test('arithmetic becomes operator nodes, with what is written down left on the pins', () => {
		const blueprint = only(`
			function ring(progress) {
				const offset = CIRCUMFERENCE * (1 - progress);
				return offset;
			}
		`);
		const multiply = blueprint.nodes.find(node => node.title === '*')!;

		assert.deepStrictEqual({
			shape: shape(blueprint),
			data: wires(blueprint, 'data'),
			written: multiply.inputs.map(pin => `${pin.name}${pin.literal ? ' (typed in)' : ''}`),
			noneHoldsCode: blueprint.nodes.every(node => node.kind !== 'code'),
		}, {
			shape: ['entry:ring', 'op:-', 'op:*', 'set:offset', 'return:return'],
			data: [
				'ring.=progress -> -.b',
				'-.value -> *.b',
				'*.value -> offset.value',
				'offset.=offset -> return.value',
			],
			written: ['CIRCUMFERENCE (typed in)', 'b'],
			noneHoldsCode: true,
		});
	});

	// An expression node stands for its own bytes, so retyping one of its pins is still a span
	// replacement and the invariant that makes the write direction safe is untouched.
	test('every expression node points back at the expression it was read from', () => {
		const source = 'function f(a) {\n\treturn a.b[0] + 1;\n}';
		const blueprint = blueprintsFromSource('sample.ts', source)[0];

		assert.deepStrictEqual(
			blueprint.nodes
				.filter(node => node.kind === 'op' || node.kind === 'get')
				.map(node => `${node.title} = ${source.slice(node.span.start, node.span.end)}`),
			['b = a.b', 'item = a.b[0]', '+ = a.b[0] + 1']);
	});

	test('markup, objects, arrays and templates all have a node form', () => {
		const cases: [string, string[]][] = [
			['return { id, size: 2 };', ['make:make object']],
			['return [first, 2];', ['make:make array']],
			['return `a ${first} b`;', ['format:format']],
			['return first ? 1 : 2;', ['select:select']],
			['return items.map(x => x);', ['lambda:function (x)', 'call:map']],
			['return typeof first;', ['op:type of']],
		];

		// outer(), not only(): a callback written inline is now a function of its own, so the case
		// with `map(x => x)` reads two of them out of the file.
		assert.deepStrictEqual(
			cases.map(([statement]) => outer(`function f(first, items) {\n\t${statement}\n}`)
				.nodes.filter(node => node.kind !== 'entry' && node.kind !== 'return').map(node => `${node.kind}:${node.title}`)),
			cases.map(([, expected]) => expected));
	});

	// A whole React component used to arrive as one pin reading `( <div className=...`, cut off at
	// forty characters. It is markup built out of attributes and children, which is a node.
	test('a JSX element is one node with a pin per attribute and per child', () => {
		// Read as .tsx: in a .ts file the same characters are not markup at all.
		const blueprint = blueprintsFromSource('sample.tsx', `
			function Ring({ label, size }) {
				return <div className="ring" title={label}><svg width={size} /></div>;
			}
		`)[0];
		const div = blueprint.nodes.find(node => node.title === '<div>')!;

		assert.deepStrictEqual({
			shape: shape(blueprint),
			pins: div.inputs.map(pin => pinText(pin)),
			propsWiredFromWhereTheyArrive: wires(blueprint, 'data'),
		}, {
			shape: ['entry:Ring', 'element:<svg>', 'element:<div>', 'return:return'],
			pins: ['className "ring"', 'title', 'child'],
			propsWiredFromWhereTheyArrive: [
				'Ring.=label -> <div>.p1',
				'Ring.=size -> <svg>.p0',
				'<svg>.value -> <div>.c0',
				'<div>.value -> return.value',
			],
		});
	});

	// Taken apart on the way in, a parameter still names what the body reads. Left out of the entry
	// node, every prop of a React component is a value nobody on the canvas produces, and the whole
	// drawing arrives with its props written on the pins instead of wired from where they come in.
	test('a parameter taken apart on the way in still hands out its names', () => {
		const blueprint = only('function f({ a, b: [c] }, plain) {\n\tuse(a, c, plain);\n}');

		assert.deepStrictEqual({
			handsOut: blueprint.nodes[0].outputs.filter(pin => pin.kind === 'data').map(pin => pin.name),
			allWired: wires(blueprint, 'data'),
		}, {
			handsOut: ['a', 'c', 'plain'],
			allWired: ['f.=a -> use.a0', 'f.=c -> use.a1', 'f.=plain -> use.a2'],
		});
	});

	test('a value node carries no execution pin, which is what makes it one', () => {
		const blueprint = only('function f(a) {\n\tsend(a + 1);\n}');

		assert.deepStrictEqual(
			blueprint.nodes.map(node => `${node.title}:${isValueNode(node) ? 'value' : 'step'}`),
			['f:step', '+:value', 'send:step']);
	});
});

suite('Nexus Blueprint - which functions there are to draw', () => {

	/** Every function the file offers, as `name` or `name (anonymous)`. */
	function offered(code: string): string[] {
		return blueprintsFromSource('sample.ts', code).map(one => one.anonymous ? `${one.name} (anonymous)` : one.name);
	}

	// Taking only declarations and methods left 39% of the functions in this repository with no
	// drawing at all - and in code where a component is `const Foo = () => {}`, most of it.
	test('every kind of function with a body is there to be drawn', () => {
		assert.deepStrictEqual(offered([
			'function plain() { a(); }',
			'const arrow = () => { b(); };',
			'const concise = (x: number) => x + 1;',
			'const expression = function named() { c(); };',
			'export default () => { d(); };',
			'const holder = { method() { e(); }, arrow: () => { f(); } };',
			'class Thing {',
			'\tconstructor() { g(); }',
			'\tget size() { return 1; }',
			'\tset size(v: number) { h(v); }',
			'\tmethod() { i(); }',
			'\tfield = () => { j(); };',
			'}',
		].join('\n')), [
			'plain',
			'arrow',
			'concise',
			'named',
			'default',
			'method',
			'arrow',
			'constructor',
			'get size',
			'set size',
			'method',
			'field',
		]);
	});

	// A callback is a function somebody has to read, and the one written inline is the one they
	// cannot open anywhere else. It is drawn - but named after where it was handed in, and kept out
	// of the picker, because one file of real code holds hundreds of them.
	test('a function written where it is passed is drawn, named after the call, and not listed', () => {
		assert.deepStrictEqual(offered([
			'function report(items) {',
			'\titems.map(x => x * 2);',
			'\tsetTimeout(function () { tick(); }, 10);',
			'}',
		].join('\n')), [
			'report',
			'map callback (anonymous)',
			'setTimeout callback (anonymous)',
		]);
	});

	// A body written without braces is one expression handed straight back. Rejected outright, it
	// took a fifth of every function in this repository out of the drawing.
	test('a body written without braces is a return', () => {
		const concise = blueprintsFromSource('sample.ts', 'const twice = (x: number) => x * 2;')[0];

		assert.deepStrictEqual({
			shape: concise.nodes.map(node => `${node.kind}:${node.title}`),
			wired: concise.wires.map(wire => `${wire.from.node}.${wire.from.pin} -> ${wire.to.node}.${wire.to.pin}`),
		}, {
			shape: ['entry:twice', 'op:*', 'return:return'],
			wired: ['entry1.=x -> v3.a', 'v3.value -> n2.value', 'entry1.out -> n2.in'],
		});
	});

	test('a function with no body at all is not a drawing', () => {
		assert.deepStrictEqual(offered('declare function missing(): void;\ninterface I { method(): void }'), []);
	});

	// There were three copies of the extension-to-language rule and they disagreed: this module read
	// `.jsx` as TypeScript while toEdits read it as JSX. Measured on the sample below, the TS reading
	// has 4 parse errors, so the return came apart into `return <div className`, `total` and
	// `>{total}</div>;` - and a `remove` on the middle one was accepted, because the parse guard read
	// the file as JSX and saw no errors either side of writing `className={}` into it.
	test('a file is read as the language its name says, so JSX is markup rather than wreckage', () => {
		const jsx = 'function host(total) {\n\treturn <div className={total}>{total}</div>;\n}\n';

		assert.deepStrictEqual({
			asJsx: shape(blueprintsFromSource('f.jsx', jsx)[0]),
			asTsx: shape(blueprintsFromSource('f.tsx', jsx)[0]),
			opaque: blueprintsFromSource('f.jsx', jsx)[0].nodes.filter(node => node.kind === 'code').length,
			plainJs: shape(blueprintsFromSource('f.js', 'function host(total) {\n\treturn total;\n}\n')[0]),
		}, {
			asJsx: ['entry:host', 'element:<div>', 'return:return'],
			asTsx: ['entry:host', 'element:<div>', 'return:return'],
			opaque: 0,
			plainJs: ['entry:host', 'return:return'],
		});
	});
});

suite('Nexus Blueprint - where execution goes on to', () => {

	// A case that does not break runs on into the next one. Both shapes of that were drawn as if
	// every case stood alone: the empty `case 1:` led nowhere, and `first()` led nowhere either.
	test('a case without a break runs on into the next one', () => {
		const shared = only(`
			function f(x) {
				switch (x) {
					case 1:
					case 2: shared(); break;
				}
			}
		`);
		const onward = only(`
			function f(x) {
				switch (x) {
					case 1: first();
					case 2: second(); break;
				}
			}
		`);

		assert.deepStrictEqual({ shared: wires(shared, 'exec'), onward: wires(onward, 'exec') }, {
			shared: [
				'f.out -> switch.in',
				'switch.c0 -> shared.in',
				'switch.c1 -> shared.in',
				'shared.out -> break.in',
			],
			onward: [
				'f.out -> switch.in',
				'switch.c0 -> first.in',
				'first.out -> second.in',
				'switch.c1 -> second.in',
				'second.out -> break.in',
			],
		});
	});

	// The out pin is where the wire leaves from, not a place to write: right after `break;` is the
	// one line in the case that never runs, so a step pulled from there is refused.
	test('nothing is written after a break from its out pin', () => {
		const text = 'function f(x) {\n\tswitch (x) {\n\t\tcase 1: a(); break;\n\t}\n\tdone();\n}';
		const blueprint = only(text);
		const jump = blueprint.nodes.find(node => node.kind === 'jump')!.id;
		const done = blueprint.nodes.find(node => node.title === 'done')!.id;
		const verdict = (edit: Parameters<typeof planEdit>[2]) => {
			const plan = planEdit(blueprint, text, edit);
			return plan.ok ? 'accepted' : plan.reason;
		};

		assert.deepStrictEqual([
			verdict({ op: 'insertAfter', node: jump, pin: 'out', text: 'extra();' }),
			verdict({ op: 'move', node: done, after: jump, pin: 'out' }),
		], [
			'nothing after a break runs; put the step before it, or after what it leaves',
			'nothing after a break runs; put the step before it, or after what it leaves',
		]);
	});

	// A finally runs before a break leaves, so a wire straight from the break to the line after the
	// loop would be a path the code never takes. It is left undrawn, as a return inside one is.
	test('a break inside a try with a finally does not skip the finally', () => {
		const blueprint = only(`
			function f(xs) {
				for (const x of xs) {
					try { if (x) break; a(); } finally { fin(); }
					switch (x) { case 1: try { break; } catch { } }
				}
				after();
			}
		`);

		assert.deepStrictEqual(blueprint.nodes.filter(node => node.kind === 'jump').map(node => node.outputs.length), [0, 1]);
	});

	// A break in a loop goes where completed goes; one inside a switch inside the loop leaves only
	// the switch, and a continue goes back round rather than on.
	test('a break leaves the innermost switch or loop and nothing further', () => {
		const blueprint = only(`
			function f(items) {
				for (const item of items) {
					switch (item) {
						case 1: break;
					}
					if (item) continue;
					if (!item) break;
					step();
				}
				after();
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'exec').filter(wire => /break|continue|after|step/.test(wire)), [
			'switch.c0 -> break.in',
			'break.out -> branch.in',
			'branch.then -> continue.in',
			'branch.then -> break.in',
			'branch.else -> step.in',
			'for each.completed -> after.in',
			'break.out -> after.in',
		]);
	});
});

suite('Nexus Blueprint - which value a name reads', () => {

	test('a name declared inside a block is gone when the block ends', () => {
		const shadowed = only(`
			function f(c) {
				const x = outer();
				if (c) {
					const x = inner();
					log(x);
				}
				use(x);
			}
		`);
		const otherArm = only(`
			function f(c) {
				if (c) {
					const y = thenOnly();
				} else {
					use(y);
				}
			}
		`);

		assert.deepStrictEqual({ shadowed: wires(shadowed, 'data'), otherArm: wires(otherArm, 'data') }, {
			shadowed: ['f.=c -> branch.condition', 'inner.result -> log.a0', 'outer.result -> use.a0'],
			otherArm: ['f.=c -> branch.condition'],
		});
	});

	// A `var` and a nested function outlive the block they are written in, and so does a write to
	// a name from further out: those three are what the code itself reads after the block.
	test('what outlives a block in the code outlives it in the drawing', () => {
		const blueprint = outer(`
			function f(c) {
				let total = 0;
				if (c) {
					var kept = start();
					total = more();
					function helper() {}
				}
				use(kept, total, helper);
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'data').filter(wire => /use\.a\d$/.test(wire)), [
			'start.result -> use.a0',
			'total.=total -> use.a1',
			'function helper.=helper -> use.a2',
		]);
	});

	test('every name a loop or a catch takes apart is handed out', () => {
		const blueprint = only(`
			function f(m) {
				for (const [k, v] of m) {
					use(k, v);
				}
				try { a(); } catch ({ message, code }) { log(message, code); }
			}
		`);

		assert.deepStrictEqual(wires(blueprint, 'data'), [
			'f.=m -> for each.over',
			'for each.element -> use.a0',
			'for each.element1 -> use.a1',
			'try.error -> log.a0',
			'try.error1 -> log.a1',
		]);
	});

	// A classic for is the loop with the most written in its brackets, and all of it was left out:
	// where the counter starts, how it steps, and the counter itself for the body to read.
	test('a classic for has a start and a step, and hands its counter to the body', () => {
		const blueprint = only(`
			function f(n) {
				for (let i = 0; i < n; i++) {
					use(i);
				}
				use(i);
			}
		`);
		const loop = blueprint.nodes.find(node => node.kind === 'loop')!;

		assert.deepStrictEqual({
			inputs: loop.inputs.map(pin => `${pin.id}=${pin.text ?? ''}`),
			outputs: loop.outputs.map(pin => `${pin.id}:${pin.name}`),
			data: wires(blueprint, 'data'),
		}, {
			inputs: ['in=', 'init0=0', 'while=i < n', 'step=i++'],
			outputs: ['body:body', 'completed:completed', '=i:i'],
			data: ['for.=i -> <.a', 'f.=n -> <.b', '<.value -> for.while', 'for.=i -> ++ after.a', '++ after.value -> for.step', 'for.=i -> use.a0'],
		});
	});
});

suite('Nexus Blueprint - pins that cannot be mistaken for each other', () => {

	// A pin handing out a name had the name as its id, so a parameter called `out` was a second
	// `out` beside the execution output, and `const value` a second `value` facing the input that
	// reads it. A wire addressed to one of them landed on whichever came first.
	test('a name that is also a pin of the node does not take that pin over', () => {
		const parameter = only('function f(out: string[], value: number) {\n\tout.push(value);\n}');
		const set = only('function f(a: number) {\n\tconst value = a + 1;\n\tconst out = value;\n\treturn out;\n}');
		const clashes = (blueprint: Blueprint) => blueprint.nodes.flatMap(node => {
			const ids = [...node.inputs, ...node.outputs].map(pin => pin.id);
			return ids.filter((id, index) => ids.indexOf(id) !== index).map(id => `${node.title}.${id}`);
		});

		assert.deepStrictEqual({
			clashes: [...clashes(parameter), ...clashes(set)],
			entry: parameter.nodes[0].outputs.map(pin => `${pin.kind}:${pin.id}`),
			parameterData: wires(parameter, 'data'),
			setData: wires(set, 'data'),
		}, {
			clashes: [],
			entry: ['exec:out', 'data:=out', 'data:=value'],
			parameterData: ['f.=out -> push.target', 'f.=value -> push.a0'],
			setData: ['f.=a -> +.a', '+.value -> value.value', 'value.=value -> out.value', 'out.=out -> return.value'],
		});
	});

	test('a name called out is renamed end to end', () => {
		const text = 'function f() {\n\tconst out = [] as number[];\n\tout.push(1);\n\treturn out;\n}';
		const blueprint = only(text);
		const node = blueprint.nodes.find(candidate => candidate.outputs.some(pin => pin.name === 'out'))!;
		const pin = node.outputs.find(candidate => candidate.name === 'out')!;
		const plan = planEdit(blueprint, text, { op: 'rename', node: node.id, pin: pin.id, text: 'sink' });

		assert.deepStrictEqual(plan.ok ? applyEdits(text, plan.edits) : plan, {
			ok: true,
			text: 'function f() {\n\tconst sink = [] as number[];\n\tsink.push(1);\n\treturn sink;\n}',
		});
	});
});

suite('Nexus Blueprint - every part of a line has a drawing', () => {

	test('a constructor called on its own line is given its arguments', () => {
		const blueprint = only('function f() {\n\tnew Worker(compute(), opts);\n}');

		assert.deepStrictEqual({
			nodes: shape(blueprint),
			pins: blueprint.nodes.find(node => node.title === 'new Worker')!.inputs.map(pin => `${pin.id}=${pin.text ?? ''}`),
			data: wires(blueprint, 'data'),
		}, {
			nodes: ['entry:f', 'call:compute', 'call:new Worker'],
			pins: ['in=', 'a0=compute()', 'a1=opts'],
			data: ['compute.value -> new Worker.a0'],
		});
	});

	// What decides which function runs is part of the line too. A function written and called on
	// the spot is a lambda node like any other, so it opens into a drawing of its own.
	test('a callee that is worked out rather than named is a pin of its own', () => {
		const blueprints = blueprintsFromSource('sample.ts', 'function f(k) {\n\tfactory()(k);\n\thandlers[k](k);\n\t(() => { inner(); })();\n}');
		const [blueprint] = blueprints;
		const lambda = blueprint.nodes.find(node => node.kind === 'lambda')!;

		assert.deepStrictEqual({
			callees: wires(blueprint, 'data').filter(wire => wire.endsWith('.callee')),
			opens: blueprints.filter(other => other.span.start === lambda.span.start && other.span.end === lambda.span.end).map(shape),
		}, {
			callees: ['factory.value -> call.callee', 'item.value -> call.callee', 'function.value -> call.callee'],
			opens: [['entry:function (line 4)', 'call:inner']],
		});
	});

	// The pin is the whole argument, dots included, because that is what taking it out removes:
	// pointed at the name alone, removing it left `g(...)` and the edit was refused.
	test('a spread reads what is spread, still says it is spread, and can be taken out', () => {
		const text = 'function f() {\n\tconst args = make();\n\tg(...args);\n\treturn [...args];\n}';
		const blueprint = only(text);
		const call = blueprint.nodes.find(node => node.title === 'g')!;
		const removed = planEdit(blueprint, text, { op: 'removeArgument', node: call.id, pin: 'a0' });

		assert.deepStrictEqual({
			data: wires(blueprint, 'data'),
			labels: blueprint.nodes.flatMap(node => node.inputs.filter(pin => pin.kind === 'data').map(pin => `${pin.name}=${pin.text}`)),
			removed: removed.ok ? applyEdits(text, removed.edits) : removed,
		}, {
			data: ['make.result -> g.a0', 'make.result -> make array.e0', 'make array.value -> return.value'],
			labels: ['...arg 1=...args', '...0=...args', 'value=[...args]'],
			removed: { ok: true, text: 'function f() {\n\tconst args = make();\n\tg();\n\treturn [...args];\n}' },
		});
	});

	// Brackets, a cast or a `!` round a name make it something worked out as far as the title is
	// concerned, so the name has to be on a pin or it is in no drawing at all.
	test('a callee written with brackets, a cast or a ! round it still reaches its name', () => {
		const blueprint = only('function f(cb) {\n\tcb!(1);\n\t(cb)(2);\n\tsuper.x();\n}');

		assert.deepStrictEqual(wires(blueprint, 'data'), ['f.=cb -> call.callee', 'f.=cb -> call.callee']);
	});

	// Legal outside strict mode, and one name each time: two pins of the same id would be drawn as one.
	test('a name bound twice is handed out once', () => {
		const blueprints = blueprintsFromSource('sample.js', 'function f(a, a) {\n\tvar b = 1, b = 2;\n\tvar [c, c] = a;\n}');

		assert.deepStrictEqual(blueprints[0].nodes.map(node => node.outputs.filter(pin => pin.kind === 'data').map(pin => pin.id)), [
			['=a'], ['=b'], ['=c'],
		]);
	});

	// The bracket after the callee was taken to open the arguments, and a type argument holds
	// brackets of its own: `useState<(() => void) | null>(null)` had arguments starting inside it.
	test('the arguments are found where the parser put them, whatever the type arguments hold', () => {
		const text = 'function f() {\n\tconst s = useState<(() => void) | null>(null);\n\tgo<(x: number) => void>(cb, 2);\n}';
		const blueprint = only(text);

		assert.deepStrictEqual(
			blueprint.nodes.filter(node => node.argumentsSpan).map(node => text.slice(node.argumentsSpan!.start, node.argumentsSpan!.end)),
			['null', 'cb, 2']);
	});

	test('a choice made on a line of its own, and a for await, are drawn as what they are', () => {
		const blueprint = only('async function f(s) {\n\tfor await (const x of s) { use(x); }\n\tready ? start() : wait();\n}');

		assert.deepStrictEqual(shape(blueprint), [
			'entry:f', 'loop:for await each', 'call:use', 'call:start', 'call:wait', 'select:select', 'set:ready ? start() : wait()',
		]);
	});

	// `if (a) b(); // only when a` ends where b() does, so the comment is after both of them. Given
	// to both, it was one comment shown as two notes, and editing one rewrote the other.
	test('a comment after a body written without braces belongs to the body', () => {
		const blueprint = only('function f(a) {\n\tif (a) b(); // only when a\n\tfor (const x of a) c(x); // each\n}');

		assert.deepStrictEqual(blueprint.nodes.filter(node => node.note).map(node => `${node.title}: ${node.note!.text}`), [
			'b: only when a',
			'c: each',
		]);
	});
});

suite('Nexus Blueprint - input the editor must survive', () => {

	// Generated code reaches depths no person writes. Each of these ran the stack out, and a throw
	// here is a panel that never opens.
	test('very long expressions, very long else-if chains and very deep nesting never throw', () => {
		const sum = `function f(a) {\n\treturn ${Array.from({ length: 5000 }, () => 'a').join(' + ')};\n}`;
		const chain = `function f(x) {\n${Array.from({ length: 3000 }, (_, index) => `${index ? 'else ' : ''}if (x === ${index}) { a${index}(); }`).join('\n')}\n}`;
		const read = (text: string) => blueprintsFromSource('deep.ts', text).map(blueprint => ({
			nodes: blueprint.nodes.length,
			code: blueprint.nodes.filter(node => node.kind === 'code').length,
		}));

		// The sum stops making nodes at the depth cap and keeps the rest on the pin; the chain is
		// drawn in full, a branch, a test and a call for each of its links.
		assert.deepStrictEqual({ sum: read(sum), chain: read(chain) }, {
			sum: [{ nodes: 27, code: 0 }],
			chain: [{ nodes: 9001, code: 0 }],
		});
	});

	// How deep is too deep depends on the stack the editor was given, so this says only what must
	// hold at any depth: a drawing or nothing, never a throw. Nested deep enough, the parser itself
	// gives out and there is nothing to draw from; less deep, the function falls back to its
	// top-level statements as code rather than taking the panel down.
	test('nesting deep enough to run any stack out is read as nothing or as code', () => {
		const nested = (depth: number) => `function f(a) {\n${'if (a) {\n'.repeat(depth)}x();\n${'}\n'.repeat(depth)}}`;
		const outcome = (depth: number) => {
			const drawn = blueprintsFromSource('deep.ts', nested(depth));
			if (!drawn.length) {
				return 'nothing';
			}
			const [entry, first] = drawn[0].nodes;
			return entry.kind === 'entry' && (first.kind === 'branch' || first.opaqueReason === 'a statement nested too deeply to draw') ? 'drawn' : 'broken';
		};

		assert.deepStrictEqual([100, 2000, 4000, 8000].map(outcome).filter(result => result === 'broken'), []);
	});
});
