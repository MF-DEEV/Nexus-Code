/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogger } from '../../../../platform/log/common/log.js';
import { LoopbackAuthServer } from '../../node/loopbackServer.js';

suite('Nexus - the page a sign-in comes back to', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	function page(appName: string): string {
		return new LoopbackAuthServer(new NullLogger(), URI.parse('nexus-code://vscode.github-authentication/did-authenticate'), appName).getHtml();
	}

	// Upstream's page fetched its fonts from Microsoft's CDN on every sign-in. A local-first editor's
	// page fetches nothing: no stylesheet, script, font or image from anywhere.
	test('nothing on it is fetched from anywhere', () => {
		const html = page('Nexus Code');
		assert.deepStrictEqual({
			urls: [...html.matchAll(/https?:\/\/[^\s"')]+/g)].map(one => one[0]),
			links: /<link\b/i.test(html),
			sources: [...html.matchAll(/\ssrc=/gi)].length,
		}, { urls: [], links: false, sources: 0 });
	});

	test('it names the editor, safely, and goes back to it', () => {
		const html = page('Nexus <Code>');
		assert.deepStrictEqual({
			named: html.includes('Back to Nexus &#60;Code&#62;'),
			raw: html.includes('<Code>'),
			back: html.includes('href="nexus-code://vscode.github-authentication/did-authenticate"'),
		}, { named: true, raw: false, back: true });
	});
});
