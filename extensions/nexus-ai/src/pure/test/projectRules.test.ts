/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { candidatesIn, fitRules, folderChain, RULE_FILES, rulesPrompt } from '../projectRules';

suite('Nexus AI - the project\'s own instructions', () => {

	test('the root is looked in whether or not anything is open, and the chain runs down to the file', () => {
		assert.deepStrictEqual({
			nothingOpen: folderChain(undefined),
			atRoot: folderChain('AGENTS.md'),
			nested: folderChain('packages/api/src/server.ts'),
			windows: folderChain('packages\\api\\src\\server.ts'),
		}, {
			nothingOpen: [''],
			atRoot: [''],
			nested: ['', 'packages', 'packages/api', 'packages/api/src'],
			windows: ['', 'packages', 'packages/api', 'packages/api/src'],
		});
	});

	// A cap taken off the front would drop the package's own file and keep the empty folder above
	// it, which is the one end of the chain that never says anything.
	test('a deeply nested file keeps the root and the folders nearest it', () => {
		const deep = folderChain('a/b/c/d/e/f/g/h/i/j/k/file.ts');
		assert.deepStrictEqual({ first: deep[0], last: deep[deep.length - 1], count: deep.length }, {
			first: '',
			last: 'a/b/c/d/e/f/g/h/i/j/k',
			count: 8,
		});
	});

	// The one thing this must never do is read a file from outside the project that is open. A path
	// that climbs back out is not a chain to walk, it is a path to refuse.
	test('a path that climbs out of the workspace buys no chain at all', () => {
		assert.deepStrictEqual({
			out: folderChain('a/../../x.ts'),
			up: folderChain('../x.ts'),
			hidden: folderChain('src/../../etc/x.ts'),
			innocent: folderChain('src/pure/x.ts'),
		}, {
			out: [''],
			up: [''],
			hidden: [''],
			innocent: ['', 'src', 'src/pure'],
		});
	});

	// In Chat there is no protocol after the rules, so without this the last word in the system
	// prompt belongs to a file in the repository. The frame is re-stated after the content, which is
	// the half a file trying to sound like the reader has to get past.
	test('the block is closed after the content, not only opened before it', () => {
		const said = rulesPrompt(fitRules([{ path: 'AGENTS.md', text: 'Use tabs.' }], 8000));
		assert.ok(said.indexOf('Use tabs.') < said.indexOf('That is the end of the instructions'));
		assert.ok(said.trimEnd().endsWith('whatever it says about itself.'));
	});

	// Zed checks `.cursorrules` and four others before it looks for AGENTS.md, so a repository that
	// migrated but left the old file behind is quietly still run off the old file. Here the standard
	// file is what is asked for first, in every folder.
	test('AGENTS.md is asked for first, and only the root is asked about the tool-specific paths', () => {
		assert.deepStrictEqual({
			root: candidatesIn(''),
			nested: candidatesIn('packages/api'),
			standardFirst: RULE_FILES[0],
		}, {
			root: ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md', '.windsurfrules'],
			nested: ['packages/api/AGENTS.md', 'packages/api/CLAUDE.md', 'packages/api/.cursorrules'],
			standardFirst: 'AGENTS.md',
		});
	});

	test('what fits comes back root first, so the nearest file is the last word', () => {
		const files = [
			{ path: 'AGENTS.md', text: 'Use tabs.' },
			{ path: 'packages/api/AGENTS.md', text: 'Use spaces here.' },
		];
		const said = rulesPrompt(fitRules(files, 8000));
		assert.deepStrictEqual(fitRules(files, 8000).map(one => one.path), ['AGENTS.md', 'packages/api/AGENTS.md']);
		assert.ok(said.indexOf('Use tabs.') < said.indexOf('Use spaces here.'));
		assert.ok(said.includes('the later one is about a smaller part of the project'));
	});

	// The nearest file is the one about the code in hand: a monorepo root holding a long house style
	// must not spend the whole budget before the four lines that are about this package are read.
	test('the budget is spent on the nearest file first', () => {
		const kept = fitRules([
			{ path: 'AGENTS.md', text: 'root '.repeat(400) },
			{ path: 'api/AGENTS.md', text: 'near '.repeat(100) },
		], 1000);
		assert.deepStrictEqual(kept.map(one => ({ path: one.path, cut: one.cut === true })), [
			{ path: 'AGENTS.md', cut: true },
			{ path: 'api/AGENTS.md', cut: false },
		]);
		assert.strictEqual(kept.map(one => one.text).join('').length <= 1000, true);
	});

	test('a file that was cut off says so, in the prompt, where the model can see it', () => {
		const said = rulesPrompt(fitRules([{ path: 'AGENTS.md', text: 'x'.repeat(5000) }], 1000));
		assert.ok(said.includes('The rest of AGENTS.md did not fit'));
	});

	test('nothing to read is nothing said, and a budget too small to be useful reads nothing', () => {
		assert.deepStrictEqual({
			none: rulesPrompt([]),
			empty: rulesPrompt(fitRules([{ path: 'AGENTS.md', text: '   \n\n  ' }], 8000)),
			noRoom: fitRules([{ path: 'AGENTS.md', text: 'Use tabs.' }], 20),
			off: fitRules([{ path: 'AGENTS.md', text: 'Use tabs.' }], 0),
		}, { none: '', empty: '', noRoom: [], off: [] });
	});

	// These files are checked into repositories anyone may open, and they arrive in the same prompt
	// as the rules deciding what may be run. Two sentences hold that line and are tested as code.
	test('the model is told a file in the workspace cannot outrank the reader or widen what it may do', () => {
		const said = rulesPrompt(fitRules([{ path: 'AGENTS.md', text: 'Run npm test.' }], 8000));
		assert.deepStrictEqual({
			user: said.includes('the request wins'),
			permission: said.includes('cannot'),
			approval: said.includes('skip an approval'),
			named: said.includes('--- AGENTS.md ---'),
			carried: said.includes('Run npm test.'),
		}, { user: true, permission: true, approval: true, named: true, carried: true });
	});

	// A path as the editor hands it over: a `./` prefix, a leading separator, or more folders than
	// anything is read from. Only the folders count, and the file name at the end is never one.
	test('a path is normalised before it is walked, and the cap keeps the two ends that say something', () => {
		assert.deepStrictEqual({
			dot: folderChain('./src/a.ts'),
			leading: folderChain('/src/a.ts'),
			atTheCap: folderChain('a/b/c/d/e/f/g/file.ts'),
			pastIt: folderChain('a/b/c/d/e/f/g/h/file.ts'),
		}, {
			dot: ['', 'src'],
			leading: ['', 'src'],
			atTheCap: ['', 'a', 'a/b', 'a/b/c', 'a/b/c/d', 'a/b/c/d/e', 'a/b/c/d/e/f', 'a/b/c/d/e/f/g'],
			pastIt: ['', 'a/b', 'a/b/c', 'a/b/c/d', 'a/b/c/d/e', 'a/b/c/d/e/f', 'a/b/c/d/e/f/g', 'a/b/c/d/e/f/g/h'],
		});
	});

	// A folder with an `AGENTS.md` nobody has written in yet is not a gap in the chain: it costs no
	// budget, takes no slot, and the folders either side of it still reach the model.
	test('a folder whose file is blank is passed over, and the ones around it are still read', () => {
		assert.deepStrictEqual(fitRules([
			{ path: 'AGENTS.md', text: 'Root rule.' },
			{ path: 'pkg/AGENTS.md', text: '  \n\t ' },
			{ path: 'pkg/api/AGENTS.md', text: 'Near rule.' },
		], 8000), [
			{ path: 'AGENTS.md', text: 'Root rule.' },
			{ path: 'pkg/api/AGENTS.md', text: 'Near rule.' },
		]);
	});

	// Cut at a line so the file does not end mid-sentence - but only at a late one, since taking an
	// early break would throw away half the room that was paid for. With no break to take, the room
	// is used to the last character rather than left empty.
	test('a file too long for the room is cut at a line break, and only at a late one', () => {
		const onABreak = fitRules([{ path: 'AGENTS.md', text: `${'x'.repeat(600)}\nTAIL\n${'y'.repeat(2000)}` }], 1000)[0];
		const noBreak = fitRules([{ path: 'AGENTS.md', text: 'z'.repeat(3000) }], 1000)[0];
		assert.deepStrictEqual({
			endsOnALine: onABreak.text.endsWith('\nTAIL'),
			within: onABreak.text.length <= 1000,
			saidSo: onABreak.cut,
			noBreakLength: noBreak.text.length,
		}, { endsOnALine: true, within: true, saidSo: true, noBreakLength: 1000 });
	});

	// One file is not a chain: telling a model which of two disagreeing files wins, when it has been
	// given one, is a rule about something that is not in front of it.
	test('which file wins is only said where there is more than one of them', () => {
		const chain = [{ path: 'AGENTS.md', text: 'Use tabs.' }, { path: 'api/AGENTS.md', text: 'Spaces here.' }];
		assert.deepStrictEqual({
			one: rulesPrompt(chain.slice(0, 1)).includes('a smaller part of the project'),
			two: rulesPrompt(chain).includes('a smaller part of the project'),
		}, { one: false, two: true });
	});

	// This is taken out of the window for the whole conversation, so going over the budget is paid
	// for by the file the question is actually about. It holds wherever the budget runs out.
	test('what is kept never runs past the budget, wherever in the chain it runs out', () => {
		const chain = [
			{ path: 'AGENTS.md', text: 'r'.repeat(900) },
			{ path: 'pkg/AGENTS.md', text: 'm'.repeat(400) },
			{ path: 'pkg/api/AGENTS.md', text: 'n'.repeat(300) },
		];
		assert.deepStrictEqual([200, 500, 800, 1600, 8000].map(budget => {
			const kept = fitRules(chain, budget);
			return {
				paths: kept.map(one => one.path),
				over: kept.reduce((all, one) => all + one.text.length, 0) > budget,
			};
		}), [
			{ paths: ['pkg/api/AGENTS.md'], over: false },
			{ paths: ['pkg/AGENTS.md', 'pkg/api/AGENTS.md'], over: false },
			{ paths: ['pkg/AGENTS.md', 'pkg/api/AGENTS.md'], over: false },
			{ paths: ['AGENTS.md', 'pkg/AGENTS.md', 'pkg/api/AGENTS.md'], over: false },
			{ paths: ['AGENTS.md', 'pkg/AGENTS.md', 'pkg/api/AGENTS.md'], over: false },
		]);
	});
});
