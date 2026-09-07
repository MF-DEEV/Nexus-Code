/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// How the browser server is started, and with which browser.
//
// The server is Microsoft's Playwright MCP, and it ships *inside this extension* as an ordinary
// dependency rather than being fetched with `npx` at first use. That was measured before it was
// decided: `npx -y @playwright/mcp@0.0.80 --version` with the registry unreachable hangs for
// seventy seconds and then fails although the version is in the npx cache, every start is a
// registry round trip, and it needs a Node on the PATH that a Django or Rails reader may not
// have. Run from the extension's own `node_modules` through the editor's own Node - the Electron
// binary with `ELECTRON_RUN_AS_NODE`, which is how the built-in git extension runs its helpers -
// it answers in a fifth of a second, offline, on a machine with no Node at all, and nothing is
// downloaded or executed from a registry on the model's say-so. Eighteen megabytes of product for
// that, and no native module in any of it.
//
// Pinned to one version, because the tool names, the shape of a console answer and the required
// arguments are all read by code written against one version and tested against a recording of
// it (`test/fixtures/playwright-mcp-<version>.json`); a bump that changes any of them fails a
// test rather than a reader.
//
// Which browser it drives is asked of the disk before the server is started, because that is the
// only moment a missing browser can be said plainly rather than as a stack trace thirty seconds
// into the first tool call. Nearly every developer's machine has Chrome or Edge, and Playwright
// drives either as a channel; where there is neither, the panel says so and offers Playwright's
// own Chromium as a button with the size on it - the same explicit gesture the model library
// uses for a download.

export const PLAYWRIGHT_MCP_VERSION = '0.0.80';

/** Where the server's command line lives, relative to the extension. */
export const PLAYWRIGHT_MCP_CLI = 'node_modules/@playwright/mcp/cli.js';

/** Where Playwright's own command line lives, for installing a browser. */
export const PLAYWRIGHT_CLI = 'node_modules/playwright/cli.js';

/** Where the vendored Playwright names the browser revisions it launches, relative to the extension. */
export const PLAYWRIGHT_BROWSERS_JSON = 'node_modules/playwright-core/browsers.json';

/** The channels Playwright MCP accepts on `--browser`, in the order they are looked for. */
export type BrowserChannel = 'chrome' | 'msedge' | 'chromium';

export type BrowserChoice = 'auto' | BrowserChannel;

export interface LaunchSettings {
	/** The editor's own executable, run as Node. */
	readonly execPath: string;
	/** The absolute path of `PLAYWRIGHT_MCP_CLI`. */
	readonly cli: string;
	readonly headless: boolean;
	readonly channel: BrowserChannel;
	/** Where the server writes the files it makes. Never the workspace: it litters `.playwright-mcp` there otherwise. */
	readonly outputDir: string;
	/** `1280x800` and the like. */
	readonly viewport: string;
	readonly navigationTimeoutMs: number;
}

export interface Launch {
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
}

/**
 * The command line, from the settings.
 *
 * `--isolated` keeps the profile in memory: nothing the agent's browser does - a cookie, a login,
 * a form - survives the server, and nothing of the reader's own browsing is ever in it.
 * `--snapshot-mode none` and `--codegen none` take two things out of every answer that a model
 * would otherwise read as instructions: a page tree after every click, and the Playwright code
 * the server ran, which a model copies into its answer as if that were the tool.
 */
export function launchFor(settings: LaunchSettings): Launch {
	return {
		command: settings.execPath,
		args: [
			settings.cli,
			'--isolated',
			...(settings.headless ? ['--headless'] : []),
			'--browser', settings.channel,
			'--output-dir', settings.outputDir,
			'--viewport-size', settings.viewport,
			'--timeout-navigation', String(settings.navigationTimeoutMs),
			'--snapshot-mode', 'none',
			'--codegen', 'none',
			// A local https dev server signs its own certificate, every one of them. The probe already
			// accepts that; the browser refusing it answered "the server may not be running" about a
			// server that was, and the model started a second one on the same port.
			'--ignore-https-errors',
		],
		env: { ELECTRON_RUN_AS_NODE: '1' },
	};
}

/** `1280x800` is a size; `wide` is not. What the setting says is checked before it is passed on. */
export function viewportOrDefault(said: string, fallback = '1280x800'): string {
	return /^\d{3,4}x\d{3,4}$/.test(said.trim()) ? said.trim() : fallback;
}

export interface Platform {
	readonly platform: 'win32' | 'darwin' | 'linux';
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly home: string;
}

/**
 * Where each browser lives when it is installed, per platform.
 *
 * Playwright keeps a list of its own for the same purpose; this one exists so the decision can be
 * made *before* the server is started, which is the only moment a missing browser can be said
 * plainly rather than as a stack trace. It is a hint and not a verdict: a browser found here is
 * one Playwright will find too, and a browser it finds that is not here only costs the reader a
 * setting.
 */
export function browserPaths(where: Platform): Record<BrowserChannel, readonly string[]> {
	const { platform, env, home } = where;
	if (platform === 'darwin') {
		return {
			chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`],
			msedge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', `${home}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`],
			chromium: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
		};
	}
	if (platform === 'win32') {
		const roots = [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']].filter((one): one is string => !!one);
		const under = (tail: string) => roots.map(root => `${root}\\${tail}`);
		return {
			chrome: under('Google\\Chrome\\Application\\chrome.exe'),
			msedge: under('Microsoft\\Edge\\Application\\msedge.exe'),
			chromium: under('Chromium\\Application\\chrome.exe'),
		};
	}
	return {
		chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/snap/bin/chromium'],
		msedge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'],
		chromium: ['/usr/bin/chromium', '/usr/bin/chromium-browser'],
	};
}

/**
 * Where Playwright keeps the browsers it downloaded itself, so a reader who already ran
 * `playwright install` - every Playwright user has - is not asked to download Chromium twice.
 */
/**
 * The Chromium revision the vendored Playwright will launch, read off its own `browsers.json`.
 *
 * A cache folder holds one folder per revision ever installed, and Playwright launches exactly
 * the one its bundle names: measured on this machine, `chromium-1194` and `chromium-1234` on
 * disk, `1243` pinned, so a check for "any Chromium" said ready and the first open_page failed
 * with "Executable doesn't exist" - with no download button, since ready hides it.
 */
export function chromiumRevisionIn(browsersJson: string): string | undefined {
	try {
		const parsed = JSON.parse(browsersJson) as { browsers?: { name?: string; revision?: string }[] };
		return parsed.browsers?.find(one => one.name === 'chromium')?.revision;
	} catch {
		return undefined;
	}
}

/** Whether a Playwright cache listing holds the Chromium of that revision. Any revision where none is known. */
export function holdsChromium(names: readonly string[], revision: string | undefined): boolean {
	return names.some(name => revision ? name === `chromium-${revision}` : /^chromium-\d+$/.test(name));
}

export function playwrightCacheDirs(where: Platform): readonly string[] {
	const { platform, env, home } = where;
	const said = env['PLAYWRIGHT_BROWSERS_PATH'];
	if (said && said !== '0') {
		return [said];
	}
	if (platform === 'win32') {
		return env['LOCALAPPDATA'] ? [`${env['LOCALAPPDATA']}\\ms-playwright`] : [];
	}
	if (platform === 'darwin') {
		return [`${home}/Library/Caches/ms-playwright`];
	}
	return [`${home}/.cache/ms-playwright`];
}

/** The order a browser is chosen in when the setting says `auto`. Chrome first: it is what the pages were written for. */
export const CHANNEL_ORDER: readonly BrowserChannel[] = ['chrome', 'msedge', 'chromium'];

/**
 * The channel to drive, given which browsers are actually there.
 *
 * A channel the reader named is taken as said even when it cannot be found - the setting is
 * theirs, and the server's own error names the missing browser; `auto` takes the first installed
 * one in the order above, and nothing at all where there is nothing, so the caller can say so.
 */
export function chooseChannel(choice: BrowserChoice, installed: ReadonlySet<BrowserChannel>): BrowserChannel | undefined {
	if (choice !== 'auto') {
		return choice;
	}
	return CHANNEL_ORDER.find(one => installed.has(one));
}

/** What the reader reads when there is nothing to drive. Names the way out, with its cost. */
export function noBrowserFound(): string {
	return 'Nexus needs a browser to look at your app and found neither Chrome nor Edge on this machine. Install one of them, or let Nexus download Playwright\'s own Chromium (about 150 MB).';
}

/**
 * The command that downloads Playwright's Chromium, run in a terminal the reader can see.
 *
 * Through the copy of Playwright the server ships with, run by the editor's own Node: it is that
 * copy that will drive the browser, and a Chromium installed by a different version is a Chromium
 * that version refuses to launch.
 */
export function installChromiumLaunch(execPath: string, playwrightCli: string): Launch {
	return { command: execPath, args: [playwrightCli, 'install', 'chromium'], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

/** What the server is called in the MCP window and on every card. */
export const BROWSER_SERVER_LABEL = 'Nexus Browser';

/** The id under `contributes.mcpServerDefinitionProviders`, and the second half of the collection id. */
export const BROWSER_PROVIDER_ID = 'nexusAi.browser';

/**
 * Whether a server the editor lists is the one this extension provides.
 *
 * The editor names an extension's collection `<publisher>.<name>/<provider id>` and its server
 * `<publisher>.<name>/<label>`; both halves are checked so a reader who adds their own server
 * called "Nexus Browser" to mcp.json does not have it mistaken for this one.
 */
export function isNexusBrowserServer(server: { readonly id: string; readonly collectionId: string }): boolean {
	return server.collectionId.endsWith(`/${BROWSER_PROVIDER_ID}`) && server.id.endsWith(`/${BROWSER_SERVER_LABEL}`);
}
