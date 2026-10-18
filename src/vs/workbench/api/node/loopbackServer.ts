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
	 * and the product's monochrome, light or dark as the system is, with the step the browser is
	 * about to ask for said before it asks. Nothing on it is fetched from anywhere - upstream's loaded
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
		.brand svg { width: 22px; height: 22px; color: var(--text); }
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
		<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
			<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
				<path d="M13.6 5.2C9.8 3.2 4.9 5 4 9c-.7 3.2 1.3 6.1 4.3 6.8l.9 5.4"/>
				<path d="M14 7.2l8.2 3-6.8 2.4c-1 1.8-3.4 3-6 2.8"/>
			</g>
			<circle cx="10.9" cy="8.3" r="1.35" fill="currentColor"/>
		</svg>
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
				<p>${name} has what it needs. Head back to the editor; this tab can be closed.</p>
				<p class="hint">If your browser asks to open ${name}, choose <b>Open</b>.</p>
			</div>
			<div class="failed">
				<h1>Sign-in didn't finish</h1>
				<p>The service sent back this reason:</p>
				<div class="why"></div>
				<p class="hint">Go back to ${name} and try signing in again.</p>
			</div>
			<a class="back" href="${escapeHtml(appUri)}">Back to ${name}</a>
		</section>
	</main>
	<script>
		const error = (/[?&^]error=([^&]+)/.exec(window.location.search) || [])[1];
		if (error) {
			document.querySelector('.why').textContent = decodeURIComponent(error);
			document.body.classList.add('error');
			document.title = 'Sign-in failed - ' + ${scriptString(this._appName)};
		} else {
			// Back to the app a second after the page shows, so the reader sees it worked.
			setTimeout(function () {
				window.location.href = ${scriptString(appUri)};
			}, 1000);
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
