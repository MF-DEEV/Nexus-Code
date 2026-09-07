/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The browser, as the agent is taught it.
//
// The browser itself is Microsoft's Playwright MCP server, launched by this extension and reached
// through the same bridge every other server is reached through. What it is *not* is offered to
// the model the way every other server is. That server has twenty-four tools - exactly the cap -
// named, once qualified, `nexus-code_nexus-ai_Nexus_Browser__browser_navigate`; its console tool
// requires a `level` and its screenshot a `scale`; and it declares navigate, click and type as
// `destructiveHint: true`, which under the rules in `toolPolicy.ts` puts an approval card in front
// of every step of looking at a page. All of that is right for a server nobody here wrote and
// wrong for the one thing this product wants a 7b model to do with it, which is open the page,
// read what it logged, and fix the file it names.
//
// So the server is hidden from the generic offer, and the model is taught six tools in the house
// voice - `verb_noun`, in the one tag protocol, each with one line saying when to reach for it -
// that this file maps onto the server's own. The names the server uses are aliases, because they
// are what a model trained on Playwright MCP writes anyway. `start_server` is the seventh and is
// not the browser's at all: it is how the app gets to be running in the first place.
//
// **Agent mode's alone.** In Chat, Edit and Auto a question is answered once and a tool answers
// as a `tool` turn, which on all three wires is text - a screenshot taken there would be
// described to a model that never saw it. Agent works in steps and hands a result back as a user
// turn, which is the one place a picture can ride. The browser is the mode that looks in steps.

import { classifyUrl } from './devServer';
import { ToolSpec, ToolParam } from './tools';

export type BrowserToolName = 'open_page' | 'read_page' | 'read_console' | 'take_screenshot' | 'click_element' | 'type_text' | 'start_server';

/** A tool of the browser's, with what the trail shows while it runs and which server tool answers it. */
export interface BrowserToolSpec extends ToolSpec {
	readonly name: BrowserToolName;
	/** The row while it is running: "Opening the page", never the bare identifier. */
	readonly running: string;
	/** The Playwright MCP tool underneath, where there is one. */
	readonly playwright?: string;
	/** Whether it only looks. What only looks is never asked about. */
	readonly reads: boolean;
}

/**
 * The target of a click or a keystroke, as the model may name it.
 *
 * A ref such as `e12` is what `read_page` prints beside every element and is exact; the text on
 * the thing is what a model has before it has read the page at all, which is why the worked
 * example shows a label. Read under `ref` and `element` as well, because those are the names the
 * same argument has had in Playwright's own tools.
 */
const TARGET: ToolParam = { name: 'target', required: true, note: 'a ref from read_page such as e12, or the text on the thing, such as Save', aliases: ['ref', 'element'] };

export const BROWSER_TOOLS: readonly BrowserToolSpec[] = [
	{
		name: 'open_page',
		summary: 'Open a page of the running app in Nexus\'s own browser and read the errors it logs. With no url it opens the dev server. Reach for it first for a blank page, a wrong layout or an error in the browser.',
		params: [{ name: 'url', required: false, note: 'the address to open; the app\'s dev server when left out' }],
		// No URL in the example, deliberately: measured on the listing, the model copies what it is
		// shown, and an example port is a port it opens in place of the real one.
		example: '<open_page>\n</open_page>',
		aliases: ['browser_navigate', 'navigate'],
		running: 'Opening the page',
		playwright: 'browser_navigate',
		reads: false,
		repeatable: true,
	},
	{
		name: 'read_page',
		summary: 'Read what is on the page: every element, each with a ref such as e12 you can click or type into. Call it before click_element or type_text.',
		params: [],
		example: '<read_page>\n</read_page>',
		aliases: ['browser_snapshot', 'snapshot'],
		running: 'Reading the page',
		playwright: 'browser_snapshot',
		reads: true,
		repeatable: true,
	},
	{
		name: 'read_console',
		summary: 'Read what the page logged since it was opened: its errors and warnings in full. Ask for log lines only when you need them.',
		params: [{ name: 'level', required: false, note: 'error, warning or log; errors and warnings unless you ask for log' }],
		example: '<read_console>\n</read_console>',
		aliases: ['browser_console_messages', 'console'],
		running: 'Reading the console',
		playwright: 'browser_console_messages',
		reads: true,
		repeatable: true,
	},
	{
		name: 'take_screenshot',
		summary: 'Look at the page as a picture. Use it for layout and appearance; read_page is the one for finding what to click.',
		params: [],
		example: '<take_screenshot>\n</take_screenshot>',
		aliases: ['browser_take_screenshot', 'screenshot'],
		running: 'Taking a screenshot',
		playwright: 'browser_take_screenshot',
		reads: true,
		repeatable: true,
	},
	{
		name: 'click_element',
		summary: 'Click something on the page, then read what the page logs and shows after it.',
		params: [TARGET],
		example: '<click_element>\n<target>Save</target>\n</click_element>',
		aliases: ['browser_click', 'click'],
		running: 'Clicking',
		playwright: 'browser_click',
		reads: false,
	},
	{
		name: 'type_text',
		summary: 'Type into a field on the page.',
		params: [
			TARGET,
			{ name: 'text', required: true, note: 'what to type' },
			{ name: 'submit', required: false, note: 'true to press Enter afterwards' },
		],
		example: '<type_text>\n<target>Email</target>\n<text>ada@example.com</text>\n</type_text>',
		aliases: ['browser_type'],
		running: 'Typing',
		playwright: 'browser_type',
		reads: false,
	},
	{
		name: 'start_server',
		summary: 'Start the app\'s dev server and keep it running. It tells you the address it serves. Use run_command for commands that finish.',
		params: [{ name: 'command', required: true, note: 'the command that starts the server, such as the one named above' }],
		example: '<start_server>\n<command>npm run dev</command>\n</start_server>',
		aliases: ['run_server', 'start_dev_server'],
		running: 'Starting a server',
		reads: false,
	},
];

export function browserTool(name: string): BrowserToolSpec | undefined {
	const wanted = name.toLowerCase();
	return BROWSER_TOOLS.find(one => one.name === wanted || one.aliases?.some(alias => alias.toLowerCase() === wanted));
}

/** Every name and alias here, so the guard against a server taking one of them has the whole list. */
export function browserToolNames(): string[] {
	return BROWSER_TOOLS.flatMap(one => [one.name, ...(one.aliases ?? [])]);
}

export interface BrowserOffer {
	/** Whether the browser server can be started: set up, and a browser found. */
	readonly browserReady: boolean;
	/** Whether a dev server is running, or the project knows how to start one. */
	readonly hasApp: boolean;
	/** Whether the project knows how to start a server. */
	readonly startable: boolean;
	/** Whether the model can look at a picture, and pictures may leave the composer at all. */
	readonly vision: boolean;
}

/**
 * Which of these are taught this run.
 *
 * Nothing that cannot help. A taught tool that refuses costs a small model a step and leaves the
 * refusal in its history, which it then reaches for again - the rule `search_codebase` is dropped
 * by. So the browser is taught only where there is a page to look at and a browser to look with,
 * `take_screenshot` only to a model that can see, and `start_server` only where a start command
 * is known.
 */
export function browserToolsFor(offer: BrowserOffer): BrowserToolSpec[] {
	return BROWSER_TOOLS.filter(one => {
		if (one.name === 'start_server') {
			return offer.startable;
		}
		if (!offer.browserReady || !offer.hasApp) {
			return false;
		}
		return one.name !== 'take_screenshot' || offer.vision;
	});
}

export type BrowserVerdict = 'allow' | 'ask' | 'refuse';

export interface BrowserJudged {
	readonly verdict: BrowserVerdict;
	readonly because: string;
}

export interface BrowserJudgeInput {
	readonly name: BrowserToolName;
	readonly args: Readonly<Record<string, string>>;
	/** The dev servers detection verified, as origins. Anything answering there is on this machine. */
	readonly knownOrigins: readonly string[];
	/** Where the agent's browser is now, or nothing if no page is open. */
	readonly currentUrl: string | undefined;
}

/**
 * Whether a call may run without a person, decided on the address rather than on the tool.
 *
 * The rule is the one Antigravity ships and the one this product's own `safety.ts` would write:
 * the reader's own app, on this machine, is the agent's to look at and click on; anybody else's
 * site is a question. Reading never asks. Opening asks when the address is not local and refuses
 * when it is not a page at all. Clicking and typing follow the page the browser is *on* - a local
 * page that sent the browser to somebody else's site takes the agent's hands off the keyboard
 * until a local page is opened again, because a redirect is a navigation nobody was asked about.
 */
export function judgeBrowserCall(input: BrowserJudgeInput): BrowserJudged {
	switch (input.name) {
		case 'open_page': {
			const url = (input.args['url'] ?? '').trim();
			if (!url) {
				return { verdict: 'allow', because: '' };
			}
			const where = classifyUrl(url, input.knownOrigins);
			if (where === 'refuse') {
				return { verdict: 'refuse', because: `${url} is not a web page the browser may open` };
			}
			return where === 'local'
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: `${url} is not on this machine` };
		}
		case 'click_element':
		case 'type_text': {
			if (!input.currentUrl) {
				return { verdict: 'allow', because: '' };
			}
			return classifyUrl(input.currentUrl, input.knownOrigins) === 'local'
				? { verdict: 'allow', because: '' }
				: { verdict: 'ask', because: `the page is on ${input.currentUrl}, which is not your app` };
		}
		default:
			return { verdict: 'allow', because: '' };
	}
}

/**
 * Whether the page the browser ended up on is still the reader's app.
 *
 * Asked after every step that can move the page. Not local means the model is told, the after-
 * change check stops, and the next click asks.
 */
export function stillLocal(url: string | undefined, knownOrigins: readonly string[]): boolean {
	return url === undefined || classifyUrl(url, knownOrigins) === 'local';
}

/** The names a server's tool may not take as a bare alias while these are offered. */
export function reservedBrowserNames(offered: readonly ToolSpec[]): string[] {
	const names = offered.flatMap(one => [one.name, ...(one.aliases ?? [])]);
	const params = offered.flatMap(one => one.params.flatMap(param => [param.name, ...(param.aliases ?? [])]));
	return [...names, ...params];
}
