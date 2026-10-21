/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { BUILT_IN_AGENTS, parseAgent, AGENT_FOLDERS, TaskAgent } from '../../agents';
import { agentPin, DELEGATE_TOOL, delegateBody, delegateDetail, delegateLabel, delegatesOf, delegateSpec, MOST_DELEGATIONS, whyNotDelegate } from '../delegation';

function agent(id: string, raw: string): TaskAgent {
	const parsed = parseAgent(AGENT_FOLDERS[0], `${id}.md`, raw);
	assert.ok(parsed);
	return parsed;
}

const CODER = agent('coder', '---\ndescription: Writes the change.\ndelegates: reviewer, coder, ghost\n---\nWrite code.');
const CATALOG = [CODER, ...BUILT_IN_AGENTS];

suite('Nexus AI - one agent handing work to another', () => {

	test('an agent may hand work to the agents it lists that exist, never to itself', () => {
		assert.deepStrictEqual({
			coder: delegatesOf(CODER, CATALOG).map(one => one.id),
			testFixer: delegatesOf(BUILT_IN_AGENTS[0], CATALOG).map(one => one.id),
			reviewer: delegatesOf(BUILT_IN_AGENTS[1], CATALOG).map(one => one.id),
			none: delegatesOf(undefined, CATALOG),
		}, {
			coder: ['reviewer'],
			testFixer: ['reviewer'],
			reviewer: [],
			none: [],
		});
	});

	test('a routine is pinned to the agent and to every agent it may hand work to', () => {
		const projectReviewer = agent('reviewer', '---\ntools: Read, Bash\n---\nOur own reviewer.');
		const before = agentPin(BUILT_IN_AGENTS[0], CATALOG);
		const after = agentPin(BUILT_IN_AGENTS[0], [projectReviewer, ...CATALOG]);
		assert.deepStrictEqual([before === after, before.startsWith(BUILT_IN_AGENTS[0].hash), agentPin(BUILT_IN_AGENTS[1], CATALOG)], [false, true, BUILT_IN_AGENTS[1].hash]);
	});

	test('the tool names the agents it can reach and what each is for, so the model picks by description', () => {
		const spec = delegateSpec(delegatesOf(CODER, CATALOG));
		assert.deepStrictEqual({
			name: spec.name,
			summary: spec.summary,
			params: spec.params.map(one => `${one.name}${one.required ? '!' : ''}`),
			example: spec.example.startsWith(`<${DELEGATE_TOOL}>\n<agent>reviewer</agent>`),
		}, {
			name: 'delegate_task',
			summary: 'Hand part of this task to another agent and wait for its answer. It works in this same copy of the repository. Agents you can ask: reviewer (Reads the code and reports problems in order of how much they matter. Changes nothing.; changes no file).',
			params: ['agent!', 'task!'],
			example: true,
		});
	});

	test('what stops a delegation, said to the model', () => {
		const targets = delegatesOf(CODER, CATALOG);
		assert.deepStrictEqual([
			whyNotDelegate('reviewer', 'Look at src/a.ts', targets, 0),
			whyNotDelegate('Reviewer ', 'Look at src/a.ts', targets, 0),
			whyNotDelegate('reviewer', '  ', targets, 0),
			whyNotDelegate('ghost', 'Look', targets, 0),
			whyNotDelegate('reviewer', 'Look', targets, MOST_DELEGATIONS),
			whyNotDelegate('reviewer', 'Look', [], 0),
		], [
			undefined,
			undefined,
			'Say what the other agent should do.',
			'There is no agent called ghost you can ask. You can ask: reviewer.',
			'You have already handed work on 3 times in this turn, which is the most a turn may. Finish the rest yourself.',
			'There is no agent called reviewer you can ask. You can ask: nobody.',
		]);
	});

	test('what the trail and the caller are told', () => {
		const long = 'Review every change in the checkout module for bugs and say what to fix first, with lines';
		assert.deepStrictEqual({
			labels: [
				delegateLabel('Reviewer', 'Look at src/a.ts', 'running'),
				delegateLabel('Reviewer', 'Look at src/a.ts', 'running', 'Read src/a.ts'),
				delegateLabel('Reviewer', long, 'done'),
				delegateLabel('Reviewer', 'Look', 'failed'),
			],
			bodies: [
				delegateBody('Reviewer', 'Line 4 divides by zero.', []),
				delegateBody('Documenter', 'Done.', ['README.md']),
				delegateBody('Reviewer', 'I read a.ts', [], 'it was stopped'),
				delegateBody('Reviewer', '', []),
			],
			detail: delegateDetail([{ label: 'Read src/a.ts', state: 'done' }, { label: 'Ran `npm test`', state: 'failed' }], 'Line 4 divides by zero.'),
		}, {
			labels: [
				'Asking Reviewer: Look at src/a.ts',
				'Reviewer: Read src/a.ts',
				'Asked Reviewer: Review every change in the checkout module for bugs and say…',
				'Reviewer could not finish: Look',
			],
			bodies: [
				'Reviewer answered:\n\nLine 4 divides by zero.',
				'Documenter answered:\n\nDone.\n\n(Documenter changed: README.md.)',
				'Reviewer stopped before it finished: it was stopped\n\nWhat it said before that:\nI read a.ts',
				'Reviewer answered:\n\n(nothing)',
			],
			detail: '✓ Read src/a.ts\n× Ran `npm test`\n\nLine 4 divides by zero.',
		});
	});
});
