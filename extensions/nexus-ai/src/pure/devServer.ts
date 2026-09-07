/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where the app is running, worked out rather than asked.
//
// A dev server announces itself: Vite prints `Local: http://localhost:5173/`, Next.js prints
// `- Local: http://localhost:3000`, Django prints `Starting development server at
// http://127.0.0.1:8000/`, Rails prints `Listening on http://127.0.0.1:3000`. Every one of them
// says a URL, and the whole of the detection here is reading it out of what a command printed.
// Two things in the output are *not* the server and have to be told apart from it: a line that
// names the machine's LAN address beside the local one (`On Your Network: http://192.168.1.10:3000`)
// - which is the same server and is dropped in favour of the local line - and the documentation
// links every tool prints on startup (`https://vitejs.dev/config/`), which are not on this machine
// at all and are never the answer.
//
// What this file decides is only what a URL *would* be. Whether anything answers there is decided
// by whoever calls it, by connecting: a banner in a terminal that was closed an hour ago is text,
// not a server, and the panel must never tell a model that a page is up when it is not.

/** A URL read out of a command's output, with the parts a probe and a prompt each need. */
export interface ServerUrl {
	/** Always with a trailing slash on a bare origin, so two spellings of one server read as one. */
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly secure: boolean;
}

/**
 * Where the answer came from, in the order it is trusted. A server the agent started is known
 * exactly; one read out of the reader's own terminal is known well; one found by knocking on a
 * well-known port is only a guess that something answered.
 */
export type ServerSource = 'agent' | 'terminal' | 'port';

export interface DevServer {
	readonly url: string;
	readonly source: ServerSource;
	/** The command that started it, where that is known. */
	readonly command?: string;
	/** The terminal it is running in, where it is the reader's own. */
	readonly terminal?: string;
	/** The `<title>` the probe read, where the page had one. */
	readonly title?: string;
}

/** The command that would start a server here, and where that was read from. */
export interface StartCommand {
	readonly command: string;
	readonly from: string;
}

/**
 * The ports the tools people actually use choose when nobody has chosen for them.
 *
 * Vite 5173 (and 5174 when 5173 is taken, which it is whenever two projects are open), Next, CRA,
 * Rails, Nuxt and Docusaurus 3000, Angular 4200, Astro 4321, Flask 5000, Django and uvicorn 8000,
 * webpack-dev-server and http-server 8080, Parcel 1234, Storybook 6006, Hugo 1313, Jekyll 4000,
 * Vite preview 4173. Knocked on only where nothing printed a URL, and in this order.
 */
export const KNOWN_PORTS: readonly number[] = [5173, 3000, 8080, 4200, 8000, 5174, 3001, 4321, 5000, 1234, 4173, 6006, 8081, 1313, 4000, 9000];

/**
 * Ports that answer HTTP on a developer's machine and are not the app. Ollama is the one this
 * product knows about for certain: it answers `Ollama is running` on 11434, and a probe that
 * reported it as the reader's dev server would have the agent opening it in a browser.
 */
const NOT_THE_APP = new Set([11434]);

const HOSTS_HERE = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]', '::1', '::']);

/**
 * A URL in prose. The host may be a name, an IPv4 address or a bracketed IPv6 one; the port is
 * optional; the path stops at whitespace, a quote, a bracket or the trailing punctuation a
 * sentence puts after a link.
 */
const URL_IN_TEXT = /https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?(?:\/[^\s"'<>)\]]*)?/gi;

/**
 * `listening on port 3000`, `listening on :8080`, `Tomcat started on port(s): 8080 (http)`,
 * `Server running at port 4000`: a server that says which port without saying which scheme.
 */
const PORT_IN_TEXT = /\b(?:listening|running|started|available|serving)\b[^\n]*?\b(?:port(?:\(s\))?\s*:?\s*|on\s+(?:\[[0-9a-f:]*\]|[0-9.]+|localhost)?:)(\d{2,5})\b/gi;

/** Trailing punctuation a sentence leaves on a link. `http://localhost:3000.` is a sentence, not a path. */
/**
 * `localhost:5173` → `http://localhost:5173`. A model writes what it would type in the address
 * bar, and `new URL` reads `localhost:` as a scheme; refused, that read as a decision about the
 * address rather than about its spelling. A real scheme is left alone, `file:` included, so the
 * refusal of those is still the refusal it was.
 */
export function withScheme(url: string): string {
	const said = url.trim();
	if (/^[a-z][a-z0-9+.-]*:(?:\/\/|[^0-9])/i.test(said)) {
		return said;
	}
	return /^(?:\[[0-9a-f:.]+\]|[\w.-]+)(?::\d{1,5})?(?:[/?#].*)?$/i.test(said) ? `http://${said}` : said;
}

function untrimmed(url: string): string {
	return url.replace(/[.,;:!?]+$/, '');
}

function isLocalHost(host: string): boolean {
	const lower = host.toLowerCase();
	return HOSTS_HERE.has(lower) || lower.endsWith('.localhost');
}

/**
 * The one URL out of a line of text, or nothing.
 *
 * Only servers on this machine count. A LAN address (`192.168.1.10`) is the same server as the
 * loopback line printed beside it and is dropped; anything with a real hostname is documentation.
 * A server bound to every interface announces itself as `0.0.0.0` or `[::]`, which is not an
 * address a browser can open, so those become `localhost`.
 */
export function serverUrlFrom(text: string): ServerUrl | undefined {
	const trimmed = untrimmed(text.trim());
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return undefined;
	}
	// `URL` keeps the brackets on an IPv6 host (`[::1]`), which is also how a browser wants it back.
	const host = parsed.hostname;
	if (!isLocalHost(host)) {
		return undefined;
	}
	const secure = parsed.protocol === 'https:';
	const port = parsed.port ? Number(parsed.port) : (secure ? 443 : 80);
	if (!Number.isInteger(port) || port < 1 || port > 65535 || NOT_THE_APP.has(port)) {
		return undefined;
	}
	const shownHost = host === '0.0.0.0' || host === '[::]' || host === '::' ? 'localhost' : host;
	const path = parsed.pathname === '' ? '/' : parsed.pathname;
	const url = `${parsed.protocol}//${shownHost}${parsed.port ? `:${parsed.port}` : ''}${path}${parsed.search}`;
	return { url, host: shownHost, port, secure };
}

/**
 * Every server URL a command's output announces, first said first, each once.
 *
 * Read from the URLs the output prints, and where it printed only a port (`listening on port
 * 3000`) from that. A path on the URL is kept - a framework that serves the app under `/app/`
 * says so - but the same origin said twice with two paths is still two lines about one server,
 * and only the first is kept.
 */
export function serverUrlsIn(output: string): ServerUrl[] {
	const found: ServerUrl[] = [];
	const seen = new Set<string>();
	const take = (one: ServerUrl | undefined) => {
		if (one && !seen.has(`${one.host}:${one.port}`)) {
			seen.add(`${one.host}:${one.port}`);
			found.push(one);
		}
	};
	for (const match of output.matchAll(URL_IN_TEXT)) {
		take(serverUrlFrom(match[0]));
	}
	for (const match of output.matchAll(PORT_IN_TEXT)) {
		take(serverUrlFrom(`http://localhost:${match[1]}/`));
	}
	return found;
}

/** Whether a browser opened on this address stays on this machine. */
export function isLocalUrl(url: string): boolean {
	return serverUrlFrom(url) !== undefined;
}

/**
 * Where an address would take the agent's browser: `local` stays on this machine and may be
 * opened without asking, `ask` is somebody else's site and a person decides, `refuse` is not a
 * web page at all.
 *
 * Only `http:` and `https:` are pages. `file:` is the disk - a headless browser reading
 * `~/.ssh/config` into a snapshot is the reader's files leaving through a side door - and
 * `javascript:`, `data:`, `blob:` and `chrome:` are ways of running something rather than of
 * looking at something. A URL carrying a user name is refused too: `http://user:pw@localhost` is
 * a credential on a command line. A LAN address (`192.168.1.20`) is another machine, and is asked
 * about like any other; a `.localhost` name is matched on the dot, so `localhost.evil.com` is not
 * local. The origins handed in are the servers detection found, and they are trusted because
 * something answering there was verified to be here.
 */
export function classifyUrl(url: string, knownOrigins: readonly string[] = []): 'local' | 'ask' | 'refuse' {
	let parsed: URL;
	try {
		parsed = new URL(untrimmed(withScheme(url)));
	} catch {
		return 'refuse';
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return 'refuse';
	}
	if (parsed.username || parsed.password) {
		return 'refuse';
	}
	const host = parsed.hostname.toLowerCase();
	if (isLocalHost(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
		return 'local';
	}
	const origin = originOf(url);
	if (origin && knownOrigins.includes(origin)) {
		return 'local';
	}
	return knownOrigins.some(one => one === `${parsed.protocol}//${parsed.host}`) ? 'local' : 'ask';
}

/** `http://localhost:5173/` and `http://localhost:5173/app?x=1` are the same server. */
export function originOf(url: string): string | undefined {
	const parsed = serverUrlFrom(url);
	return parsed ? `${parsed.secure ? 'https' : 'http'}://${parsed.host}:${parsed.port}` : undefined;
}

/**
 * Commands that run a server, by the look of the command line alone.
 *
 * Used to decide which of the reader's still-running terminal commands is worth reading for a
 * URL. Generous on purpose: a still-running command that printed a local URL is a server whatever
 * it is called, and this list only decides which ones are read *first*.
 */
const SERVER_COMMANDS = /\b(dev|start|serve|preview|storybook|runserver|rails\s+s(erver)?|flask\s+run|uvicorn|gunicorn|hugo\s+server|jekyll\s+serve|php\s+-S|dotnet\s+(run|watch)|vite|next|nuxt|astro|ng\s+serve|webpack[\s-]serve|parcel|http-server|live-server|remix|expo\s+start)\b/i;

export function looksLikeServerCommand(command: string): boolean {
	return SERVER_COMMANDS.test(command);
}

/**
 * How this project starts its server, read from what is on disk, or nothing.
 *
 * The one thing a model is told when nothing is running - so it reaches for `start_server` with
 * the right command rather than inventing `npm start` for a pnpm project with a `dev` script.
 * package.json scripts in the order people name them (`dev`, then `start`, `serve`, `preview`),
 * run through whichever package manager left a lockfile; then the two frameworks whose start
 * command is a convention rather than a script.
 */
export function startCommandFrom(project: {
	readonly packageJson?: string;
	readonly has: (relativePath: string) => boolean;
}): StartCommand | undefined {
	if (project.packageJson) {
		const scripts = scriptsOf(project.packageJson);
		const manager = project.has('pnpm-lock.yaml') ? 'pnpm'
			: project.has('yarn.lock') ? 'yarn'
				: (project.has('bun.lockb') || project.has('bun.lock')) ? 'bun'
					: 'npm';
		for (const name of ['dev', 'start', 'serve', 'preview']) {
			if (scripts[name] !== undefined) {
				return { command: `${manager} run ${name}`, from: `package.json (the "${name}" script)` };
			}
		}
	}
	if (project.has('manage.py')) {
		return { command: 'python manage.py runserver', from: 'manage.py' };
	}
	if (project.has('bin/rails') || project.has('config.ru')) {
		return { command: project.has('bin/rails') ? 'bin/rails server' : 'bundle exec rackup', from: project.has('bin/rails') ? 'bin/rails' : 'config.ru' };
	}
	return undefined;
}

function scriptsOf(packageJson: string): Record<string, string> {
	try {
		const parsed = JSON.parse(packageJson) as { scripts?: unknown };
		const scripts = parsed && typeof parsed === 'object' ? parsed.scripts : undefined;
		return scripts && typeof scripts === 'object' ? scripts as Record<string, string> : {};
	} catch {
		return {};
	}
}

/**
 * The paragraph the model is given about the app, or nothing where there is no app to speak of.
 *
 * Says what is known and no more: a server that is running is named with where it came from, so
 * a wrong guess is a guess the reader can see; a project that could start one is told the exact
 * command; a project with neither gets no paragraph at all, because a Rust command-line tool has
 * no page and a model told about a browser anyway goes looking for one.
 */
export function describeApp(servers: readonly DevServer[], startable: StartCommand | undefined, tools: { readonly open: string; readonly start?: string }): string | undefined {
	const lines: string[] = [];
	if (servers.length > 0) {
		const first = servers[0];
		lines.push(`The app is running: its dev server is at ${first.url}${fromWhere(first)}. Open it with ${tools.open} and read what the page shows and logs before guessing at a runtime problem.`);
		for (const more of servers.slice(1)) {
			lines.push(`Another server is up at ${more.url}${fromWhere(more)}.`);
		}
	} else if (startable && tools.start) {
		lines.push(`No dev server is running. This project starts one with \`${startable.command}\` (from ${startable.from}); ${tools.start} runs it and keeps it running, and tells you the address it serves.`);
	} else {
		return undefined;
	}
	return lines.join('\n');
}

function fromWhere(server: DevServer): string {
	switch (server.source) {
		case 'agent':
			return server.command ? ` (started by you with \`${server.command}\`)` : ' (started by you)';
		case 'terminal':
			return server.command
				? ` (from \`${server.command}\`${server.terminal ? ` in the terminal "${server.terminal}"` : ''})`
				: server.terminal ? ` (from the terminal "${server.terminal}")` : '';
		case 'port':
			return server.title ? ` (something answering there calls itself "${server.title}")` : ' (something is answering there)';
		default:
			return '';
	}
}

/**
 * Ports that answer on a machine and are never the app, per platform.
 *
 * On every Mac since Monterey, AirPlay Receiver answers `403 Forbidden` on 5000 and 7000 with a
 * `Server: AirTunes` header - measured on this one. A port probe that counted an answer as a
 * server told the model "the app's dev server is at http://localhost:5000/" in a project with
 * no server at all, and the agent spent its first three steps at the wrong door.
 */
export function portsToSkip(platform: string): ReadonlySet<number> {
	return platform === 'darwin' ? new Set([5000, 7000]) : new Set();
}

/** What a page served by a dev server looks like: the client script of the tool that serves it. */
const APP_MARKERS = [
	/\/@vite\/client/, /\/_next\//, /static\/js\/bundle\.js/, /ng-version=/, /__NUXT__/, /\/@fs\//, /astro-island|astro-dev-toolbar/i,
	/\/__parcel|parcel-dev/i, /webpack|__webpack/i, /<script[^>]+type="module"/i, /_app\.js|\/app\.js|\/main\.(js|ts)/i, /csrfmiddlewaretoken/, /data-turbo|rails-ujs/i,
];

/**
 * Whether something that answered on a well-known port is this project's app, and not merely
 * something answering.
 *
 * A bare answer proves only that a port is taken - Jenkins on 8080, Grafana on 3000, AirPlay on
 * 5000. So a port found by knocking is believed only where the response is a success, is a page,
 * and either carries the markers a dev server puts in one (its own client script, a module
 * script) or is titled with the project's own name. Anything else is not said at all: a wrong
 * server named as the app is worse than no server named, because the model goes there first.
 */
export function looksLikeApp(response: { readonly status?: number; readonly contentType?: string; readonly html?: string }, projectName?: string): boolean {
	if (response.status === undefined || response.status < 200 || response.status >= 300) {
		return false;
	}
	if (!/html/i.test(response.contentType ?? '')) {
		return false;
	}
	const html = response.html ?? '';
	if (APP_MARKERS.some(one => one.test(html))) {
		return true;
	}
	const title = titleOf(html);
	return !!projectName && !!title && title.toLowerCase().includes(projectName.toLowerCase());
}

/** The `<title>` of a page, out of its markup, or nothing. */
export function titleOf(html: string): string | undefined {
	const match = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(html);
	const title = match ? match[1].replace(/\s+/g, ' ').trim() : '';
	return title || undefined;
}

/** Whether a command that is still running has said where it serves. */
export function announcedUrl(output: string): ServerUrl | undefined {
	return serverUrlsIn(output)[0];
}
