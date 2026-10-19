/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { allowMcpSignInPage, consentToMcpSignIn, takeMcpSignInConsent, takeMcpSignInPage } from '../../common/mcpSignIn.js';

suite('Nexus - a sign-in the reader asked for is not asked about again', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	// The click is the consent for the sign-in it leads to, and for nothing after it: a server that
	// asks again on its own, or long after, is asked about the way upstream asks.
	test('consent is spent by the sign-in it was given for, and goes stale', () => {
		consentToMcpSignIn('linear', 1000);
		consentToMcpSignIn('notion', 1000);
		assert.deepStrictEqual({
			first: takeMcpSignInConsent('linear', 2000),
			again: takeMcpSignInConsent('linear', 2000),
			other: takeMcpSignInConsent('github', 2000),
			stale: takeMcpSignInConsent('notion', 1000 + 3 * 60 * 1000),
		}, { first: true, again: false, other: false, stale: false });
	});

	test('the sign-in page is let through once, by its host in any case', () => {
		allowMcpSignInPage('MCP.Linear.app', 0);
		assert.deepStrictEqual({
			elsewhere: takeMcpSignInPage('evil.example', 1),
			page: takeMcpSignInPage('mcp.linear.app', 1),
			again: takeMcpSignInPage('mcp.linear.app', 1),
		}, { elsewhere: false, page: true, again: false });
	});
});
