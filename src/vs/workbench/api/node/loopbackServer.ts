/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { randomBytes } from 'crypto';
import type * as http from 'http';
import { URL } from 'url';
import { DeferredPromise } from '../../../base/common/async.js';
import { nexusMotionCssVariables } from '../../../base/common/nexusMotion.js';
import { DEFAULT_AUTH_FLOW_PORT } from '../../../base/common/oauth.js';
import { URI } from '../../../base/common/uri.js';
import { ILogger } from '../../../platform/log/common/log.js';

export interface IOAuthResult {
	code: string;
	state: string;
}

export interface ILoopbackServer {
	/**
	 * The state parameter used in the OAuth flow.
	 */
	readonly state: string;

	/**
	 * Starts the server.
	 * @throws If the server fails to start.
	 * @throws If the server is already started.
	 */
	start(): Promise<void>;

	/**
	 * Stops the server.
	 * @throws If the server is not started.
	 * @throws If the server fails to stop.
	 */
	stop(): Promise<void>;

	/**
	 * Returns a promise that resolves to the result of the OAuth flow.
	 */
	waitForOAuthResponse(): Promise<IOAuthResult>;
}

export class LoopbackAuthServer implements ILoopbackServer {
	private readonly _server: Promise<http.Server>;
	private readonly _resultPromise: Promise<IOAuthResult>;

	private _state = randomBytes(16).toString('base64');
	private _port: number | undefined;

	constructor(
		private readonly _logger: ILogger,
		private readonly _appUri: URI,
		private readonly _appName: string
	) {
		const deferredPromise = new DeferredPromise<IOAuthResult>();
		this._resultPromise = deferredPromise.p;

		this._server = (async () => {
			const http = await import('http');

			return http.createServer((req, res) => {
				const reqUrl = new URL(req.url!, `http://${req.headers.host}`);
				switch (reqUrl.pathname) {
					case '/': {
						const code = reqUrl.searchParams.get('code') ?? undefined;
						const state = reqUrl.searchParams.get('state') ?? undefined;
						const error = reqUrl.searchParams.get('error') ?? undefined;
						if (error) {
							res.writeHead(302, { location: `/done?error=${reqUrl.searchParams.get('error_description') || error}` });
							res.end();
							deferredPromise.error(new Error(error));
							break;
						}
						if (!code || !state) {
							res.writeHead(400);
							res.end();
							break;
						}
						if (this.state !== state) {
							res.writeHead(302, { location: `/done?error=${encodeURIComponent('State does not match.')}` });
							res.end();
							deferredPromise.error(new Error('State does not match.'));
							break;
						}
						deferredPromise.complete({ code, state });
						res.writeHead(302, { location: '/done' });
						res.end();
						break;
					}
					// Serve the static files
					case '/done':
						this._sendPage(res);
						break;
					default:
						res.writeHead(404);
						res.end();
						break;
				}
			});
		})();
	}

	get state(): string { return this._state; }
	get redirectUri(): string {
		if (this._port === undefined) {
			throw new Error('Server is not started yet');
		}
		return `http://127.0.0.1:${this._port}/`;
	}

	private _sendPage(res: http.ServerResponse): void {
		const html = this.getHtml();
		res.writeHead(200, {
			'Content-Type': 'text/html',
			'Content-Length': Buffer.byteLength(html, 'utf8')
		});
		res.end(html);
	}

	async start(): Promise<void> {
		const server = await this._server;
		const deferredPromise = new DeferredPromise<void>();
		if (server.listening) {
			throw new Error('Server is already started');
		}
		const portTimeout = setTimeout(() => {
			deferredPromise.error(new Error('Timeout waiting for port'));
		}, 5000);
		server.on('listening', () => {
			const address = server.address();
			if (typeof address === 'string') {
				this._port = parseInt(address);
			} else if (address instanceof Object) {
				this._port = address.port;
			} else {
				throw new Error('Unable to determine port');
			}

			clearTimeout(portTimeout);
			deferredPromise.complete();
		});
		server.on('error', err => {
			if ('code' in err && err.code === 'EADDRINUSE') {
				this._logger.error('Address in use, retrying with a different port...');
				// Best effort to use a specific port, but fallback to a random one if it is in use
				server.listen(0, '127.0.0.1');
				return;
			}
			clearTimeout(portTimeout);
			deferredPromise.error(new Error(`Error listening to server: ${err}`));
		});
		server.on('close', () => {
			deferredPromise.error(new Error('Closed'));
		});
		// Best effort to use a specific port, but fallback to a random one if it is in use
		server.listen(DEFAULT_AUTH_FLOW_PORT, '127.0.0.1');
		return deferredPromise.p;
	}

	async stop(): Promise<void> {
		const deferredPromise = new DeferredPromise<void>();
		const server = await this._server;
		if (!server.listening) {
			deferredPromise.complete();
			return deferredPromise.p;
		}
		server.close((err) => {
			if (err) {
				deferredPromise.error(err);
			} else {
				deferredPromise.complete();
			}
		});
		// If the server is not closed within 5 seconds, reject the promise
		setTimeout(() => {
			if (!deferredPromise.isResolved) {
				deferredPromise.error(new Error('Timeout waiting for server to close'));
			}
		}, 5000);
		return deferredPromise.p;
	}

	waitForOAuthResponse(): Promise<IOAuthResult> {
		return this._resultPromise;
	}

	/**
	 * NEXUS PATCH: the page the browser shows when a sign-in comes back. Nexus Code's own: the goose
	 * and the product's monochrome, light or dark as the system is. It does not send the browser on
	 * to the editor's own URL, which upstream's did to bring the editor to the front and which every
	 * browser stops to ask about ("Open Nexus Code?"): the editor brings itself back once the server
	 * it was signing in for has connected, and the reader is told the tab can go. Nothing on it is fetched from anywhere - upstream's loaded
	 * its fonts from Microsoft's CDN on every sign-in, which a local-first editor does not do. It
	 * moves as Animate UI's dialog and buttons do, from the same springs as the workbench.
	 */
	getHtml(): string {
		const appUri = this._appUri.toString(true);
		const name = escapeHtml(this._appName);
		const motion = nexusMotionCssVariables().map(([property, value]) => `${property}: ${value};`).join('\n\t\t\t');
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<meta name="color-scheme" content="dark light" />
	<title>Signed in - ${name}</title>
	<style>
		:root {
			${motion}
			--ground: #0b0b0c;
			--card: #141416;
			--line: #26262a;
			--text: #f4f4f5;
			--muted: #a1a1aa;
			--button: #f4f4f5;
			--button-text: #0b0b0c;
			--ok: #4ade80;
			--bad: #f87171;
		}
		@media (prefers-color-scheme: light) {
			:root {
				--ground: #f6f6f7;
				--card: #ffffff;
				--line: #e4e4e7;
				--text: #18181b;
				--muted: #52525b;
				--button: #18181b;
				--button-text: #fafafa;
				--ok: #15803d;
				--bad: #b91c1c;
			}
		}
		* { box-sizing: border-box; }
		html, body { height: 100%; margin: 0; }
		body {
			display: flex;
			flex-direction: column;
			background: var(--ground);
			color: var(--text);
			font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
			-webkit-font-smoothing: antialiased;
		}
		.brand {
			display: flex;
			align-items: center;
			gap: 10px;
			padding: 20px 24px;
			color: var(--muted);
			font-size: 14px;
			font-weight: 500;
		}
		/* The product's own mark - the goose with the ringed eye, the drawing the app icon is made from -
		inked in the text colour through its alpha, as the AI panel draws it. */
		.logo {
			width: 28px;
			height: 28px;
			background: var(--text);
			-webkit-mask: url('${NEXUS_MARK_PNG}') center / contain no-repeat;
			mask: url('${NEXUS_MARK_PNG}') center / contain no-repeat;
		}
		main {
			flex: 1;
			display: flex;
			align-items: center;
			justify-content: center;
			padding: 24px 16px 64px;
		}
		.card {
			width: min(420px, 100%);
			padding: 32px 28px 28px;
			background: var(--card);
			border: 1px solid var(--line);
			border-radius: 14px;
			box-shadow: 0 1px 2px rgba(0, 0, 0, .12), 0 12px 32px rgba(0, 0, 0, .18);
			text-align: center;
		}
		.mark {
			display: grid;
			place-items: center;
			width: 48px;
			height: 48px;
			margin: 0 auto 18px;
			border: 1px solid var(--line);
			border-radius: 50%;
			color: var(--ok);
		}
		.mark svg { width: 24px; height: 24px; }
		h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
		p { margin: 0; color: var(--muted); text-wrap: balance; }
		.hint {
			margin-top: 16px;
			padding: 10px 12px;
			border: 1px dashed var(--line);
			border-radius: 8px;
			font-size: 13px;
		}
		.hint b { color: var(--text); font-weight: 600; }
		.why {
			margin-top: 14px;
			padding: 10px 12px;
			border-radius: 8px;
			background: color-mix(in srgb, var(--bad) 10%, transparent);
			color: var(--text);
			font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
			text-align: left;
			overflow-wrap: anywhere;
		}
		.back {
			display: inline-flex;
			align-items: center;
			justify-content: center;
			min-height: 44px;
			margin-top: 22px;
			padding: 0 20px;
			border-radius: 10px;
			background: var(--button);
			color: var(--button-text);
			font-weight: 600;
			text-decoration: none;
		}
		.back:focus-visible { outline: 2px solid var(--text); outline-offset: 3px; }
		.failed, body.error .done { display: none; }
		body.error .failed { display: block; }
		body.error a.failed { display: inline-flex; }
		body.error .mark { color: var(--bad); }

		/* Animate UI's dialog: the card tips forward out of a blur on the dialog spring; the tick
		draws itself once it is there. The button grows and presses as every Animate UI button does. */
		@media (prefers-reduced-motion: no-preference) {
			.card {
				animation: arrive var(--nexus-motion-spring-dialog-duration) var(--nexus-motion-spring-dialog) both;
			}
			.tick {
				stroke-dasharray: 24;
				stroke-dashoffset: 24;
				animation: draw 420ms cubic-bezier(.65, 0, .35, 1) 220ms forwards;
			}
			.back {
				transition: scale var(--nexus-motion-spring-press-duration) var(--nexus-motion-spring-press);
			}
			.back:hover { scale: var(--nexus-motion-scale-hover); }
			.back:active { scale: var(--nexus-motion-scale-tap); }
		}
		@keyframes arrive {
			from { opacity: 0; scale: var(--nexus-motion-scale-dialog); filter: blur(var(--nexus-motion-blur)); }
			to { opacity: 1; scale: 1; filter: blur(0); }
		}
		@keyframes draw { to { stroke-dashoffset: 0; } }
	</style>
</head>
<body>
	<header class="brand">
		<span class="logo" aria-hidden="true"></span>
		${name}
	</header>
	<main>
		<section class="card" role="status" aria-live="polite">
			<div class="mark" aria-hidden="true">
				<svg class="done" viewBox="0 0 24 24" fill="none"><path class="tick" d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
				<svg class="failed" viewBox="0 0 24 24" fill="none"><path d="M12 7.5v6M12 16.8v.2" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
			</div>
			<div class="done">
				<h1>You're signed in</h1>
				<p>${name} is connecting and comes back to the front on its own. You can close this tab.</p>
			</div>
			<div class="failed">
				<h1>Sign-in didn't finish</h1>
				<p>The service sent back this reason:</p>
				<div class="why"></div>
				<p class="hint">Go back to ${name} and try signing in again.</p>
			</div>
			<a class="back failed" href="${escapeHtml(appUri)}">Back to ${name}</a>
		</section>
	</main>
	<script>
		const error = (/[?&^]error=([^&]+)/.exec(window.location.search) || [])[1];
		if (error) {
			document.querySelector('.why').textContent = decodeURIComponent(error);
			document.body.classList.add('error');
			document.title = 'Sign-in failed - ' + ${scriptString(this._appName)};
		}
	</script>
</body>
</html>`;
	}
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

/** A string written into an inline script: quoted, and with no `<` that could close the script. */
function scriptString(value: string): string {
	return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * NEXUS PATCH: the product mark, `extensions/nexus-ai/media/nexus-mark.png` at 256px, used only for its
 * alpha. Inline because the page fetches nothing; the panel draws the same file.
 */
const NEXUS_MARK_PNG = 'data:image/png;base64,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';
