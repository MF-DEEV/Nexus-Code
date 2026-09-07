/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { announcedUrl, classifyUrl, describeApp, isLocalUrl, KNOWN_PORTS, looksLikeApp, looksLikeServerCommand, originOf, portsToSkip, serverUrlFrom, serverUrlsIn, startCommandFrom, titleOf, withScheme } from '../devServer';

suite('Nexus AI - dev server detection', () => {

	// The banners as the tools print them, copied from real runs rather than written from memory,
	// because the whole feature is reading these and a regex written against an imagined banner
	// matches an imagined banner.
	const BANNERS: Record<string, string> = {
		vite: '\n  VITE v5.4.2  ready in 312 ms\n\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose\n  ➜  press h + enter to show help\n',
		next: '   ▲ Next.js 15.0.3\n   - Local:        http://localhost:3000\n   - Network:      http://192.168.1.24:3000\n\n ✓ Starting...\n ✓ Ready in 1213ms\n',
		cra: 'Compiled successfully!\n\nYou can now view my-app in the browser.\n\n  Local:            http://localhost:3000\n  On Your Network:  http://192.168.1.24:3000\n\nNote that the development build is not optimized.\n',
		angular: '  ➜  Local:   http://localhost:4200/\n  ➜  press h + enter to show help\n',
		angularOld: '** Angular Live Development Server is listening on localhost:4200, open your browser on http://localhost:4200/ **\n',
		webpack: '<i> [webpack-dev-server] Project is running at:\n<i> [webpack-dev-server] Loopback: http://localhost:8080/\n<i> [webpack-dev-server] On Your Network (IPv4): http://192.168.1.24:8080/\n',
		astro: ' astro  v4.15.1 ready in 420 ms\n\n ┃ Local    http://localhost:4321/\n ┃ Network  use --host to expose\n',
		django: 'Watching for file changes with StatReloader\nPerforming system checks...\n\nSystem check identified no issues (0 silenced).\nSeptember 07, 2026 - 08:12:01\nDjango version 5.1, using settings \'site.settings\'\nStarting development server at http://127.0.0.1:8000/\nQuit the server with CONTROL-C.\n',
		flask: ' * Serving Flask app \'app\'\n * Debug mode: on\nWARNING: This is a development server. Do not use it in a production deployment.\n * Running on http://127.0.0.1:5000\nPress CTRL+C to quit\n',
		rails: '=> Booting Puma\n=> Rails 7.2.1 application starting in development\n* Puma version: 6.4.2 ("The Eagle of Durango")\n*  Min threads: 3\n* Listening on http://127.0.0.1:3000\n* Listening on http://[::1]:3000\nUse Ctrl-C to stop\n',
		uvicorn: 'INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)\nINFO:     Started reloader process [4242] using WatchFiles\n',
		express: 'Server listening on port 3000\n',
		spring: '2026-09-07T08:12:01.000+02:00  INFO 4242 --- [  main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port(s): 8080 (http) with context path \'\'\n',
		dotnet: 'info: Microsoft.Hosting.Lifetime[14]\n      Now listening on: https://localhost:7043\ninfo: Microsoft.Hosting.Lifetime[14]\n      Now listening on: http://localhost:5043\n',
		everyInterface: 'Listening on http://0.0.0.0:8080\n',
		httpServer: 'Starting up http-server, serving ./\n\nAvailable on:\n  http://127.0.0.1:8080\n  http://192.168.1.24:8080\nHit CTRL-C to stop the server\n',
	};

	test('reads the local URL out of every banner and never the LAN one', () => {
		const read = Object.fromEntries(Object.entries(BANNERS).map(([name, banner]) => [name, serverUrlsIn(banner).map(one => one.url)]));
		assert.deepStrictEqual(read, {
			vite: ['http://localhost:5173/'],
			next: ['http://localhost:3000/'],
			cra: ['http://localhost:3000/'],
			angular: ['http://localhost:4200/'],
			angularOld: ['http://localhost:4200/'],
			webpack: ['http://localhost:8080/'],
			astro: ['http://localhost:4321/'],
			django: ['http://127.0.0.1:8000/'],
			flask: ['http://127.0.0.1:5000/'],
			rails: ['http://127.0.0.1:3000/', 'http://[::1]:3000/'],
			uvicorn: ['http://127.0.0.1:8000/'],
			express: ['http://localhost:3000/'],
			spring: ['http://localhost:8080/'],
			dotnet: ['https://localhost:7043/', 'http://localhost:5043/'],
			everyInterface: ['http://localhost:8080/'],
			httpServer: ['http://127.0.0.1:8080/'],
		});
	});

	test('documentation links and remote hosts are not servers', () => {
		const output = 'See https://vitejs.dev/config/ and http://example.com:3000/ for details.\nAlso https://github.com/vitejs/vite/issues/1234.\n';
		assert.deepStrictEqual(serverUrlsIn(output), []);
	});

	test('Ollama is not the app', () => {
		assert.deepStrictEqual(serverUrlsIn('Listening on 127.0.0.1:11434 (version 0.32.15)\n'), []);
		assert.strictEqual(serverUrlFrom('http://localhost:11434/'), undefined);
	});

	test('a URL is parsed into the parts a probe needs, and a sentence\'s full stop is not part of it', () => {
		assert.deepStrictEqual(serverUrlFrom('http://localhost:5173/app?x=1.'), { url: 'http://localhost:5173/app?x=1', host: 'localhost', port: 5173, secure: false });
		assert.deepStrictEqual(serverUrlFrom('https://localhost/'), { url: 'https://localhost/', host: 'localhost', port: 443, secure: true });
		assert.deepStrictEqual(serverUrlFrom('http://app.localhost:3000'), { url: 'http://app.localhost:3000/', host: 'app.localhost', port: 3000, secure: false });
		assert.strictEqual(serverUrlFrom('ftp://localhost:21/'), undefined);
		assert.strictEqual(serverUrlFrom('not a url'), undefined);
	});

	test('the same origin printed twice is one server', () => {
		const output = 'Local: http://localhost:3000\nAlso serving http://localhost:3000/admin/\n';
		assert.deepStrictEqual(serverUrlsIn(output).map(one => one.url), ['http://localhost:3000/']);
	});

	test('local is loopback, every-interface and .localhost, and nothing else', () => {
		assert.deepStrictEqual(
			['http://localhost:3000/', 'http://127.0.0.1:3000/', 'http://[::1]:3000/', 'http://0.0.0.0:3000/', 'http://app.localhost/', 'http://192.168.1.24:3000/', 'https://example.com/', 'http://10.0.0.5:8080/']
				.map(isLocalUrl),
			[true, true, true, true, true, false, false, false]);
	});

	test('an address is local, somebody else\'s, or not a page at all', () => {
		const known = ['http://192.168.1.20:3000'];
		assert.deepStrictEqual(
			[
				'http://localhost:5173/', 'http://127.0.0.1:8000/x', 'http://127.4.4.4:8000/', 'http://[::1]:3000/', 'http://0.0.0.0:5173/', 'http://app.localhost:3000/',
				'http://192.168.1.20:3000/admin', 'http://192.168.1.21:3000/', 'https://accounts.google.com/', 'http://localhost.evil.com/', 'http://10.0.0.5/',
				'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,<b>x</b>', 'chrome://settings', 'http://user:pw@localhost:3000/', 'not a url',
			].map(one => classifyUrl(one, known)),
			['local', 'local', 'local', 'local', 'local', 'local', 'local', 'ask', 'ask', 'ask', 'ask', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse']);
	});

	test('an address written without its scheme is the address, not a refusal', () => {
		assert.strictEqual(withScheme('localhost:5173'), 'http://localhost:5173');
		assert.strictEqual(withScheme('127.0.0.1:3000/admin'), 'http://127.0.0.1:3000/admin');
		assert.strictEqual(withScheme('[::1]:5173'), 'http://[::1]:5173');
		assert.strictEqual(withScheme('example.com/path?x=1'), 'http://example.com/path?x=1');
		assert.strictEqual(withScheme(' http://localhost:5173/ '), 'http://localhost:5173/');
		assert.strictEqual(withScheme('file:///etc/passwd'), 'file:///etc/passwd');
		assert.strictEqual(withScheme('javascript:alert(1)'), 'javascript:alert(1)');
		assert.strictEqual(withScheme('mailto:x@y'), 'mailto:x@y');
		assert.strictEqual(withScheme(''), '');
		assert.strictEqual(withScheme('not a url'), 'not a url');
		assert.strictEqual(classifyUrl('localhost:5173'), 'local');
		assert.strictEqual(classifyUrl('example.com'), 'ask');
		assert.strictEqual(classifyUrl('javascript:alert(1)'), 'refuse');
	});

	test('origin folds the path away', () => {
		assert.strictEqual(originOf('http://localhost:5173/checkout?step=2'), 'http://localhost:5173');
		assert.strictEqual(originOf('https://localhost/'), 'https://localhost:443');
		assert.strictEqual(originOf('https://example.com/'), undefined);
	});

	test('the well-known ports are the ones the tools default to, each once', () => {
		assert.strictEqual(new Set(KNOWN_PORTS).size, KNOWN_PORTS.length);
		assert.ok(KNOWN_PORTS.includes(5173) && KNOWN_PORTS.includes(3000) && KNOWN_PORTS.includes(8000) && KNOWN_PORTS.includes(4200));
		assert.ok(!KNOWN_PORTS.includes(11434));
	});

	test('a command that serves is recognised by its name, and a build is not', () => {
		assert.deepStrictEqual(
			['npm run dev', 'pnpm dev', 'yarn start', 'npx vite', 'next dev', 'ng serve', 'python manage.py runserver', 'bin/rails s', 'flask run', 'uvicorn app:app --reload', 'hugo server', 'php -S localhost:8000', 'dotnet watch', 'npm run build', 'npm test', 'git status', 'cargo build']
				.map(looksLikeServerCommand),
			[true, true, true, true, true, true, true, true, true, true, true, true, true, false, false, false, false]);
	});

	test('the start command follows the scripts and the lockfile', () => {
		const project = (scripts: Record<string, string>, files: string[]) => ({
			packageJson: JSON.stringify({ name: 'x', scripts }),
			has: (path: string) => files.includes(path),
		});
		assert.deepStrictEqual(startCommandFrom(project({ dev: 'vite', build: 'vite build' }, ['pnpm-lock.yaml'])), { command: 'pnpm run dev', from: 'package.json (the "dev" script)' });
		assert.deepStrictEqual(startCommandFrom(project({ start: 'node server.js' }, ['yarn.lock'])), { command: 'yarn run start', from: 'package.json (the "start" script)' });
		assert.deepStrictEqual(startCommandFrom(project({ serve: 'http-server' }, ['bun.lockb'])), { command: 'bun run serve', from: 'package.json (the "serve" script)' });
		assert.deepStrictEqual(startCommandFrom(project({ dev: 'next dev', start: 'next start' }, [])), { command: 'npm run dev', from: 'package.json (the "dev" script)' });
		assert.strictEqual(startCommandFrom(project({ build: 'tsc' }, [])), undefined);
		assert.strictEqual(startCommandFrom({ packageJson: '{ not json', has: () => false }), undefined);
	});

	test('Django and Rails start by convention rather than by script', () => {
		assert.deepStrictEqual(startCommandFrom({ has: path => path === 'manage.py' }), { command: 'python manage.py runserver', from: 'manage.py' });
		assert.deepStrictEqual(startCommandFrom({ has: path => path === 'bin/rails' }), { command: 'bin/rails server', from: 'bin/rails' });
		assert.deepStrictEqual(startCommandFrom({ has: path => path === 'config.ru' }), { command: 'bundle exec rackup', from: 'config.ru' });
		assert.strictEqual(startCommandFrom({ has: () => false }), undefined);
	});

	test('the paragraph says what is running and where that was learned', () => {
		const tools = { open: 'open_page', start: 'start_server' };
		assert.strictEqual(
			describeApp([{ url: 'http://localhost:5173/', source: 'terminal', command: 'npm run dev', terminal: 'zsh' }], undefined, tools),
			'The app is running: its dev server is at http://localhost:5173/ (from `npm run dev` in the terminal "zsh"). Open it with open_page and read what the page shows and logs before guessing at a runtime problem.');
		assert.strictEqual(
			describeApp([{ url: 'http://localhost:3000/', source: 'agent', command: 'npm run dev' }, { url: 'http://localhost:8000/', source: 'port', title: 'Admin' }], undefined, tools),
			'The app is running: its dev server is at http://localhost:3000/ (started by you with `npm run dev`). Open it with open_page and read what the page shows and logs before guessing at a runtime problem.\nAnother server is up at http://localhost:8000/ (something answering there calls itself "Admin").');
		assert.strictEqual(
			describeApp([], { command: 'pnpm run dev', from: 'package.json (the "dev" script)' }, tools),
			'No dev server is running. This project starts one with `pnpm run dev` (from package.json (the "dev" script)); start_server runs it and keeps it running, and tells you the address it serves.');
		assert.strictEqual(describeApp([], undefined, tools), undefined);
		// A start command with no tool to run it is not offered as one.
		assert.strictEqual(describeApp([], { command: 'npm run dev', from: 'package.json (the "dev" script)' }, { open: 'open_page' }), undefined);
	});

	test('something answering on a port is the app only when the page proves it', () => {
		const vite = { status: 200, contentType: 'text/html; charset=utf-8', html: '<html><head><script type="module" src="/@vite/client"></script></head><body></body></html>' };
		assert.strictEqual(looksLikeApp(vite), true);
		assert.strictEqual(looksLikeApp({ status: 200, contentType: 'text/html', html: '<html><head><title>Orders</title></head><body><script type="module" src="/src/main.js"></script></body></html>' }), true);
		assert.strictEqual(looksLikeApp({ status: 200, contentType: 'text/html', html: '<html><head><title>Orders</title></head></html>' }, 'orders-app'), false);
		assert.strictEqual(looksLikeApp({ status: 200, contentType: 'text/html', html: '<html><head><title>Orders App</title></head></html>' }, 'orders app'), true);
		// AirPlay on a Mac: 403 and no page.
		assert.strictEqual(looksLikeApp({ status: 403, contentType: '', html: '' }), false);
		// Ollama: 200, but not a page.
		assert.strictEqual(looksLikeApp({ status: 200, contentType: 'text/plain', html: 'Ollama is running' }), false);
		// Something serving JSON on 8080.
		assert.strictEqual(looksLikeApp({ status: 200, contentType: 'application/json', html: '{}' }), false);
		assert.strictEqual(looksLikeApp({}), false);
	});

	test('the ports a Mac answers on by itself are never knocked on there', () => {
		assert.deepStrictEqual([...portsToSkip('darwin')].sort(), [5000, 7000]);
		assert.deepStrictEqual([...portsToSkip('win32')], []);
		assert.deepStrictEqual([...portsToSkip('linux')], []);
	});

	test('a title is read out of markup and tidied', () => {
		assert.strictEqual(titleOf('<html><head><title>  My\n  App </title></head></html>'), 'My App');
		assert.strictEqual(titleOf('<html><head></head></html>'), undefined);
		assert.strictEqual(titleOf('<title></title>'), undefined);
	});

	test('a still-running command has announced itself once its first URL is printed', () => {
		assert.strictEqual(announcedUrl('  VITE v5.4.2  ready in 312 ms\n')?.url, undefined);
		assert.strictEqual(announcedUrl(BANNERS['vite'])?.url, 'http://localhost:5173/');
	});
});
