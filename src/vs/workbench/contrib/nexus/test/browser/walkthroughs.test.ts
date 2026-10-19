/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { walkthroughs } from '../../../welcomeGettingStarted/common/gettingStartedContent.js';

suite('Nexus - the welcome walkthroughs', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	// A walkthrough is the first thing somebody new reads, and a link out of it to VS Code's videos or
	// its documentation teaches them a different product. Every step's description is read, in every
	// walkthrough, so one brought back by an upstream merge fails here.
	test('no step sends the reader to VS Code, and Setup is the steps this product chose', () => {
		const steps = walkthroughs.flatMap(walkthrough => walkthrough.content.type === 'steps' ? walkthrough.content.steps.map(step => ({ walkthrough: walkthrough.id, step })) : []);
		const toVsCode = steps
			.filter(({ step }) => /aka\.ms\/vscode|code\.visualstudio\.com|vscode-getting-started-video/.test(step.description))
			.map(({ walkthrough, step }) => `${walkthrough}/${step.id}`);
		const setup = walkthroughs.find(walkthrough => walkthrough.id === 'Setup');
		assert.deepStrictEqual({
			toVsCode,
			setup: setup?.content.type === 'steps' ? setup.content.steps.map(step => step.id) : [],
		}, {
			toVsCode: [],
			setup: ['nexusAiSetup', 'nexusNextEdit', 'pickColorTheme', 'nexusProfileTransfer'],
		});
	});
});
