/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the chip beside the composer says about the app.
//
// The chip is about the app, not about the agent's browser. It says whether a dev server is up
// and which, because that is the one fact a reader can act on - open it, or start it - and it is
// the fact detection worked out without asking. What the agent's browser is looking at is on the
// trail, on the row it happened on, with a picture; a chip claiming to show "the agent's page" and
// opening a different browser on click was the design this replaced.
//
// Nothing here moves. The trail's running row already pulses while the agent works, and a second
// pulse on the chip is a second place saying the same thing. The dot is drawn by shape alone:
// hollow when a server is known, filled when the agent holds a page open on it.

import { DevServer, StartCommand } from './devServer';

export interface BrowserChip {
	readonly hidden: boolean;
	/** The word or two on the chip: `:5173`, `no server`, `needs a browser`. */
	readonly text: string;
	/** At the narrow widths, where the model's name is what survives: the port or nothing. */
	readonly short: string;
	/** The hover, and what a screen reader hears. Whole sentences. */
	readonly title: string;
	readonly dot: 'none' | 'hollow' | 'filled';
	/** Drawn dimmed: nothing is running and nothing is wrong. */
	readonly mute: boolean;
	/** What a click does, in words the panel does not compose: nothing, open the app, or nothing yet. */
	readonly action: 'none' | 'open';
	/** A question worth suggesting on the empty screen, where there is a page to ask about. */
	readonly suggest?: string;
}

export interface ChipInput {
	readonly enabled: boolean;
	readonly ready: boolean;
	/** Why the browser is not ready, where it is not. */
	readonly why?: string;
	readonly installing: boolean;
	readonly servers: readonly DevServer[];
	readonly startable?: StartCommand;
	/** Where the agent's browser is, or nothing. */
	readonly pageUrl?: string;
	/** The model that answers, and whether it can see; absent where no model is chosen. */
	readonly model?: { readonly name: string; readonly vision: boolean };
}

const HIDDEN: BrowserChip = { hidden: true, text: '', short: '', title: '', dot: 'none', mute: true, action: 'none' };

export function browserChipOf(input: ChipInput): BrowserChip {
	if (!input.enabled) {
		return HIDDEN;
	}
	const first = input.servers[0];
	if (!first && !input.startable) {
		// A project with no page and no way to start one says nothing at all, however the browser is.
		return HIDDEN;
	}
	const seeing = input.model
		? input.model.vision
			? ` ${input.model.name} can see the pictures the agent takes of it.`
			: ` ${input.model.name} reads the page as text; a model with vision would also see the pictures.`
		: '';
	if (!input.ready) {
		return {
			hidden: false,
			text: input.installing ? 'downloading…' : 'needs a browser',
			short: '',
			title: input.installing
				? 'Playwright\'s Chromium is being downloaded in a terminal. The agent can look at the app once it is there.'
				: `${input.why ?? 'Nexus found no browser to drive.'} "Nexus AI: Download a Browser for the Agent…" in the palette fetches one.`,
			dot: 'none',
			mute: true,
			action: 'none',
		};
	}
	if (!first) {
		return {
			hidden: false,
			text: 'no server',
			short: '',
			title: `No dev server is running. This project starts one with \`${input.startable!.command}\`; the agent can do that itself when a question needs the page.${seeing}`,
			dot: 'none',
			mute: true,
			action: 'none',
		};
	}
	const port = portOf(first.url);
	const from = first.source === 'agent'
		? `started by the agent${first.command ? ` with \`${first.command}\`` : ''}`
		: first.source === 'terminal'
			? `from \`${first.command ?? 'a command'}\`${first.terminal ? ` in the terminal "${first.terminal}"` : ''}`
			: `found answering there${first.title ? ` as "${first.title}"` : ''}`;
	const holding = input.pageUrl ? ` The agent's browser is on ${pathOnly(input.pageUrl)}; the trail shows what it sees.` : '';
	const more = input.servers.length > 1 ? ` ${input.servers.length - 1} more ${input.servers.length === 2 ? 'server is' : 'servers are'} up as well.` : '';
	return {
		hidden: false,
		text: port,
		short: port,
		title: `Dev server at ${first.url} (${from}).${more}${holding}${seeing} Click to open the app beside the code - your own view of it, not the agent's.`,
		dot: input.pageUrl ? 'filled' : 'hollow',
		mute: false,
		action: 'open',
		suggest: 'Ask the agent why the page is blank',
	};
}

function portOf(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.port ? `:${parsed.port}` : parsed.host;
	} catch {
		return url;
	}
}

function pathOnly(url: string): string {
	try {
		return new URL(url).pathname || '/';
	} catch {
		return url;
	}
}
