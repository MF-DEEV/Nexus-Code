/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which server is up, verified rather than remembered.
//
// `pure/devServer.ts` reads a URL out of what a command printed. This file decides whether to
// believe it, by connecting. Three places can know about a server, and they are trusted in that
// order: a server the agent itself started, one the reader started in their own terminal (read
// through shell integration, which is why the banner is there to read), and one found by knocking
// on the ports the tools default to. The third is only tried when the first two found nothing,
// because it is the one that can be wrong - something answering on 8080 is not necessarily this
// project - and when it is used, the paragraph the model reads says so.
//
// Every candidate is probed with a real request before it is said to be running. The alternative
// - reporting a URL because a terminal once printed it - tells the model a page is up when the
// server was killed an hour ago, and the first tool call then fails with a message about a refused
// connection that the model reads as the app being broken.

import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import { DevServer, KNOWN_PORTS, looksLikeApp, looksLikeServerCommand, portsToSkip, serverUrlFrom, serverUrlsIn, StartCommand, startCommandFrom, titleOf } from './pure/devServer';
import { RanCommand } from './pure/terminal';

/** How long one address gets to answer. A local server answers in a few milliseconds or not at all. */
const PROBE_MS = 800;

/** The most of a page read for its title. */
const MOST_HTML = 16 * 1024;

/** The most servers reported from knocking on ports. Three is already two more than most people run. */
const MOST_GUESSED = 3;

export interface Probe {
	readonly url: string;
	readonly answered: boolean;
	readonly status?: number;
	readonly title?: string;
	readonly contentType?: string;
	/** The first few kilobytes of a page, for telling an app from something merely answering. */
	readonly html?: string;
}

/** A process the agent started and is keeping alive, as much of it as detection needs. */
export interface StartedServer {
	readonly command: string;
	readonly url?: string;
	readonly alive: boolean;
}

export interface Detected {
	readonly servers: readonly DevServer[];
	readonly startable?: StartCommand;
}

/**
 * One request to one address.
 *
 * A GET rather than a HEAD, because several dev servers answer HEAD with 404 or nothing while
 * serving GET perfectly well, and the first few kilobytes are wanted anyway for the title. Any
 * status counts as an answer: a 404 on `/` is still a server that is up. A certificate that no
 * authority signed is what every local HTTPS dev server has, so it is not held against it.
 */
export function probe(url: string, timeoutMs = PROBE_MS): Promise<Probe> {
	return new Promise(resolve => {
		let settled = false;
		const done = (outcome: Probe) => {
			if (!settled) {
				settled = true;
				resolve(outcome);
			}
		};
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			done({ url, answered: false });
			return;
		}
		const client = parsed.protocol === 'https:' ? https : http;
		const request = client.request(parsed, {
			method: 'GET',
			headers: { accept: 'text/html,*/*;q=0.8', 'user-agent': 'Nexus Code' },
			timeout: timeoutMs,
			...(parsed.protocol === 'https:' ? { rejectUnauthorized: false } : {}),
		}, response => {
			const type = String(response.headers['content-type'] ?? '');
			let html = '';
			if (!/html/i.test(type)) {
				response.resume();
				done({ url, answered: true, status: response.statusCode, contentType: type });
				return;
			}
			const finish = () => {
				const title = titleOf(html);
				done({ url, answered: true, status: response.statusCode, contentType: type, html, ...(title ? { title } : {}) });
			};
			response.setEncoding('utf8');
			response.on('data', (chunk: string) => {
				if (html.length < MOST_HTML) {
					html += chunk;
				}
				if (html.length >= MOST_HTML) {
					request.destroy();
					finish();
				}
			});
			response.on('end', finish);
			response.on('error', finish);
		});
		request.on('timeout', () => {
			request.destroy();
			done({ url, answered: false });
		});
		request.on('error', () => done({ url, answered: false }));
		request.end();
	});
}

export class DevServers {

	constructor(
		private readonly root: () => string | undefined,
		private readonly started: () => readonly StartedServer[],
		private readonly terminals?: { all(): RanCommand[] },
	) { }

	/**
	 * What is running, and failing that what could be.
	 *
	 * Capped at about a second whatever it finds, because it runs before every question in Agent
	 * mode and a question is not the moment to wait on a port that will never answer.
	 */
	async detect(): Promise<Detected> {
		const servers: DevServer[] = [];
		const seen = new Set<string>();
		const take = (one: DevServer) => {
			const key = serverUrlFrom(one.url);
			const id = key ? `${key.host}:${key.port}` : one.url;
			if (!seen.has(id)) {
				seen.add(id);
				servers.push(one);
			}
		};

		const mine = this.started().filter(one => one.alive && one.url);
		const theirs = this.terminalCandidates();
		const candidates: DevServer[] = [
			...mine.map(one => ({ url: one.url!, source: 'agent' as const, command: one.command })),
			...theirs.map(one => ({ url: one.url, source: 'terminal' as const, command: one.command, terminal: one.terminal })),
		];
		const checks = await Promise.all(candidates.map(async one => ({ one, answered: await probe(one.url) })));
		for (const { one, answered } of checks) {
			if (answered.answered) {
				take({ ...one, ...(answered.title ? { title: answered.title } : {}) });
			}
		}

		// Knocking on the well-known ports, only where nothing printed a URL and only where this
		// project has a server to knock for - a start command is the hint. What answers is believed
		// only where the page proves it is an app: on this Mac, 5000 answered 403 from AirPlay.
		if (servers.length === 0 && this.startable()) {
			const skip = portsToSkip(process.platform);
			const guessed = await Promise.all(KNOWN_PORTS.filter(port => !skip.has(port)).map(port => probe(`http://localhost:${port}/`)));
			const name = this.projectName();
			for (const one of guessed.filter(one => one.answered && looksLikeApp(one, name)).slice(0, MOST_GUESSED)) {
				take({ url: one.url, source: 'port', ...(one.title ? { title: one.title } : {}) });
			}
		}

		return { servers, ...(this.startable() ? { startable: this.startable() } : {}) };
	}

	/**
	 * The reader's own servers: commands still running in a terminal whose output announced a URL.
	 *
	 * Commands that look like servers are read first, but any still-running command that printed
	 * a local address counts - a server is what it does, not what it is called.
	 */
	private terminalCandidates(): { url: string; command: string; terminal: string }[] {
		const running = (this.terminals?.all() ?? []).filter(one => one.endedAt === undefined && one.command.trim().length > 0);
		const ordered = [...running.filter(one => looksLikeServerCommand(one.command)), ...running.filter(one => !looksLikeServerCommand(one.command))];
		const found: { url: string; command: string; terminal: string }[] = [];
		for (const one of ordered) {
			const first = serverUrlsIn(one.output)[0];
			if (first) {
				found.push({ url: first.url, command: one.command, terminal: one.terminal });
			}
		}
		return found;
	}

	/** Whether a workspace-relative path is a file here. For mapping what a page logged to a source. */
	exists(relative: string): boolean {
		const root = this.root();
		if (!root || !relative || relative.includes('..')) {
			return false;
		}
		try {
			return fs.statSync(path.join(root, relative)).isFile();
		} catch {
			return false;
		}
	}

	/** The name in package.json, for telling a page titled with it from a page that is not this project's. */
	private projectName(): string | undefined {
		try {
			const parsed = JSON.parse(this.packageJson() ?? '') as { name?: unknown };
			return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
		} catch {
			return undefined;
		}
	}

	/** The project's package.json as text, or nothing. Read each time: a script may have just been added. */
	packageJson(): string | undefined {
		const root = this.root();
		if (!root) {
			return undefined;
		}
		try {
			return fs.readFileSync(path.join(root, 'package.json'), 'utf8');
		} catch {
			return undefined;
		}
	}

	/** How this project would start a server, read off the disk each time it is asked. */
	startable(): StartCommand | undefined {
		const root = this.root();
		if (!root) {
			return undefined;
		}
		const has = (relative: string) => {
			try {
				return fs.existsSync(path.join(root, relative));
			} catch {
				return false;
			}
		};
		let packageJson: string | undefined;
		try {
			packageJson = has('package.json') ? fs.readFileSync(path.join(root, 'package.json'), 'utf8') : undefined;
		} catch {
			packageJson = undefined;
		}
		return startCommandFrom({ packageJson, has });
	}
}
