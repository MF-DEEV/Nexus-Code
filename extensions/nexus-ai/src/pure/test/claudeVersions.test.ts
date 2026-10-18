/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CLAUDE_PROBE_ENV, initModelOf, probeArgs, versionLabel } from '../claudeVersions';
import { serviceOf, spawnable } from '../cloud';
import { faceOf } from '../models';
import { pickerViews } from '../picker';

suite('Nexus AI - which release each of Claude Code\'s aliases stands for', () => {

	// Read off claude 2.1.302's own `init` events for each alias, the day this was written.
	test('a full model name is said as the version a reader would say', () => {
		assert.deepStrictEqual(
			['claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-opus-4', 'gpt-5', 'opus', ''].map(versionLabel),
			['5.5', '5.5', '5.1', '4.5', '4', undefined, undefined, undefined],
		);
	});

	test('only the init event names the model, and nothing else on the stream is mistaken for it', () => {
		assert.deepStrictEqual([
			'{"type":"system","subtype":"hook_started","hook_name":"SessionStart"}',
			'{"type":"system","subtype":"init","model":"claude-opus-5-5[1m]","tools":[]}',
			'{"type":"assistant","model":"claude-sonnet-5-5"}',
			'{"type":"system","subtype":"init"}',
			'not json at all',
			'{ broken',
		].map(initModelOf), [undefined, 'claude-opus-5-5[1m]', undefined, undefined, undefined, undefined]);
	});

	// The probe must not be able to spend anything or run anything of the reader's: it is pointed at
	// a loopback port nothing listens on, told to make no other traffic, and run bare so the reader's
	// hooks stay out of it. Every alias in the catalogue has to pass the same check a real run does.
	test('the probe goes nowhere, runs none of the reader\'s hooks, and every alias passes as a command', () => {
		const aliases = serviceOf('claude-cli')!.models.map(one => one.id);

		assert.deepStrictEqual({
			to: CLAUDE_PROBE_ENV.ANTHROPIC_BASE_URL,
			quiet: CLAUDE_PROBE_ENV.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
			bare: probeArgs('opus').includes('--bare'),
			readOnly: probeArgs('opus').slice(probeArgs('opus').indexOf('--permission-mode'), probeArgs('opus').indexOf('--permission-mode') + 2),
			refused: aliases.filter(alias => probeArgs(alias).some(one => !spawnable(one))),
		}, {
			to: 'http://127.0.0.1:1',
			quiet: '1',
			bare: true,
			readOnly: ['--permission-mode', 'plan'],
			refused: [],
		});
	});

	test('the version goes with the model into the picker, where it is shown and said', () => {
		const face = faceOf({ name: 'claude-cli/opus[1m]', family: 'anthropic', contextTokens: 1000000, remote: true, via: 'Claude Code', kind: 'cli', version: '5.5' });
		const row = pickerViews([face], face.name).cloud.groups[0].rows[0];

		assert.deepStrictEqual({ version: face.version, spoken: row.spoken.startsWith('claude-cli/opus[1m], version 5.5') }, { version: '5.5', spoken: true });
	});
});
