/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { MODES } from '../modes';

const ROOT = join(__dirname, '../../..');

function read(...parts: string[]): string {
	return readFileSync(join(ROOT, ...parts), 'utf8');
}

suite('Nexus AI - the panel\'s own chrome', () => {

	// There is one row of chrome above the panel and it is the view's own title bar. A control drawn
	// in the webview as well lands a second button a few pixels below the one already there, which
	// is what shipped once: two plus signs, one above the other.
	//
	// The list is exhaustive on purpose, so a third button has to be argued for here rather than
	// simply appearing. The background-tasks pair is one button in two states: a menu item cannot
	// carry a number, so the count is the container's badge and the icon is all this can change -
	// a list when nothing wants the reader, a bell when something does. Only one is ever drawn,
	// which is what the opposed `when` clauses are for.
	test('the conversation controls are contributed to the view title, and drawn nowhere else', () => {
		const markup = read('media', 'panel.html');
		const manifest: { contributes?: { menus?: Record<string, { command?: string; group?: string }[]> } } = JSON.parse(read('package.json'));

		assert.deepStrictEqual({
			drawnInThePanel: ['id="bar"', 'id="chat-title"', 'id="history"', 'id="new-chat"'].filter(one => markup.includes(one)),
			contributed: (manifest.contributes?.menus?.['view/title'] ?? []).map(one => `${one.command} ${one.group}`),
		}, {
			drawnInThePanel: [],
			contributed: [
				'nexusAi.newChat navigation@1',
				'nexusAi.showHistory navigation@2',
				'nexusAi.tasks.show navigation@3',
				'nexusAi.tasks.showAttention navigation@3',
			],
		});
	});

	// That title is the one row: with nothing asked yet it is the container's own name, and the
	// workbench writes "<container>: <view>" the moment the two differ. Renaming either one alone
	// is how the panel comes to be called "Nexus AI: Chat".
	test('the view carries the container\'s name, and every contributed command exists', () => {
		type Manifest = {
			contributes: {
				viewsContainers: { secondarySidebar: { title: string }[] };
				views: Record<string, { name: string }[]>;
				commands: { command: string }[];
				menus: Record<string, { command: string }[]>;
			};
		};
		const { contributes } = JSON.parse(read('package.json')) as Manifest;
		const declared = new Set(contributes.commands.map(one => one.command));
		// Activation and the files it builds its own surfaces from: a command registered in one of
		// those is registered, and looking only at the entry point would make a working button a
		// failure the day one moved.
		const entry = ['extension.ts', 'tasksIndicator.ts', 'tasksWindow.ts'].map(one => read('src', one)).join('\n');

		assert.deepStrictEqual({
			container: contributes.viewsContainers.secondarySidebar[0].title,
			view: contributes.views['nexus-ai'][0].name,
			undeclared: contributes.menus['view/title'].filter(one => !declared.has(one.command)).map(one => one.command),
			unregistered: contributes.menus['view/title'].filter(one => !entry.includes(`'${one.command}'`)).map(one => one.command),
		}, {
			container: 'Nexus AI',
			view: 'Nexus AI',
			undeclared: [],
			unregistered: [],
		});
	});

	// The mark on the empty screen and the one behind it are the product's own drawing, from the
	// same file - not a redrawing of it in code, which is what was there and looked like it.
	test('the product mark is the artwork, named where the CSP allows it', () => {
		const style = read('media', 'main.css');
		const named = ['#watermark {', '#empty-mark {'].filter(head => {
			const start = style.indexOf(head);
			return start >= 0 && style.slice(start, style.indexOf('}', start)).includes(`url('nexus-mark.png')`);
		});

		assert.deepStrictEqual({
			named,
			leftToTheStylesheet: read('media', 'panel.html').includes('<div id="empty-mark" aria-hidden="true"></div>'),
			artworkIsThere: statSync(join(ROOT, 'media', 'nexus-mark.png')).size > 1024,
		}, {
			named: ['#watermark {', '#empty-mark {'],
			leftToTheStylesheet: true,
			artworkIsThere: true,
		});
	});

	// media/main.js is read off disk every time a view is built, while the markup around it is a
	// template the extension fills in and caches. An element renamed on one side and not the other
	// is therefore not a compile error and not a missing file: it is drawPicker() throwing partway,
	// which reads as "the picker is broken" rather than as a typo. The same trap the Blueprint
	// panel's own chrome test was written for.
	test('every element the script reaches for is in the markup', () => {
		const markup = read('media', 'panel.html');
		const wanted = [...read('media', 'main.js').matchAll(/\$\('([a-z0-9-]+)'\)/g)].map(one => one[1]);
		const missing = [...new Set(wanted)].filter(id => !markup.includes(`id="${id}"`));

		assert.deepStrictEqual(missing, []);
	});

	// Choosing a model and installing one are two different jobs, and the popup used to draw two
	// identical-looking fields for them one above the other. The tabs are what separate them now:
	// installing belongs to the half where there is something to install, connecting to the other.
	test('the picker has its two halves, and a footer for each', () => {
		const markup = read('media', 'panel.html');
		const script = read('media', 'main.js');

		assert.deepStrictEqual({
			inTheMarkup: ['id="picker-tabs"', 'id="picker-columns"', 'id="connect-service"', 'role="tablist"'].filter(one => markup.includes(one)),
			bothFootersAreSwitched: script.includes(`installPanel.hidden = pickerTab !== 'local'`)
				&& script.includes(`connectPanel.hidden = pickerTab !== 'cloud'`),
			// Every decision about a model is made in src/pure/picker.ts and pushed over; the panel
			// draws what it is given. A tab worked out here would be a second answer to the question.
			drawnFromWhatWasSent: script.includes('pickerViews[pickerTab]'),
		}, {
			inTheMarkup: ['id="picker-tabs"', 'id="picker-columns"', 'id="connect-service"', 'role="tablist"'],
			bothFootersAreSwitched: true,
			drawnFromWhatWasSent: true,
		});
	});

	// The panel's CSP is style-src ${cspSource} with no 'unsafe-inline', so a style attribute is
	// dropped without a word. That is how the watermark shipped invisible once.
	test('nothing in the markup carries a style attribute', () => {
		const offending = (read('media', 'panel.html').match(/\sstyle="/g) ?? []).length;

		assert.strictEqual(offending, 0);
	});

	// How the panel moves is Animate UI's, shared with every other webview: the tokens and the
	// helpers load before the panel's own, under the same nonce and the same stylesheet source, so
	// the CSP needs nothing new. What moves honours both switches, since the iframe cannot see the
	// workbench's setting and the host sends it as a class.
	test('the panel loads the motion every webview shares, and stills it on both switches', () => {
		const markup = read('media', 'panel.html');
		const provider = read('src', 'chatViewProvider.ts');
		const sheet = read('media', 'main.css');
		const shared = read('media', 'nexusMotion.css');
		const at = (needle: string) => markup.indexOf(needle);

		assert.deepStrictEqual({
			styleFirst: at('href="{{motionStyle}}"') !== -1 && at('href="{{motionStyle}}"') < at('href="{{style}}"'),
			scriptFirst: at('src="{{motionScript}}"') !== -1 && at('src="{{motionScript}}"') < at('src="{{script}}"'),
			scriptHasNonce: markup.includes('<script nonce="{{nonce}}" src="{{motionScript}}"></script>'),
			filled: ['motionStyle', 'motionScript'].every(one => provider.includes(`{\\{${one}\\}\\}`)),
			gatedOnTheSystem: sheet.includes('@media (prefers-reduced-motion: no-preference)'),
			gatedOnTheHost: sheet.includes('body:not(.vscode-reduce-motion)'),
			highlightStandsDown: shared.includes('body.vscode-reduce-motion .nexus-motion-highlight'),
		}, {
			styleFirst: true,
			scriptFirst: true,
			scriptHasNonce: true,
			filled: true,
			gatedOnTheSystem: true,
			gatedOnTheHost: true,
			highlightStandsDown: true,
		});
	});

	// `execCommand('insertText')` returns false and does nothing on a contenteditable that has never
	// held anything - not an error, nothing - so pasting into the empty composer lost the paste
	// entirely while typing and Shift+Enter both worked. Measured: click the empty field, Ctrl+V,
	// and the clipboard arrives in the event and goes nowhere.
	test('pasting does not depend on execCommand succeeding', () => {
		const drawn = read('media', 'main.js');
		const handler = /addEventListener\('paste'[\s\S]{0,400}?\n\t\}\);/.exec(drawn)?.[0] ?? '';

		assert.deepStrictEqual({
			interceptsPaste: handler.includes('preventDefault'),
			goesThroughTheHelper: handler.includes('insertAtCaret'),
			// The helper is what holds the fallback, and the fallback is the whole point.
			fallsBackToARange: /if \(document\.execCommand\('insertText'[\s\S]{0,600}?insertNode/.test(drawn),
			saysItChanged: handler.includes('new Event(\'input\''),
		}, {
			interceptsPaste: true,
			goesThroughTheHelper: true,
			fallsBackToARange: true,
			saysItChanged: true,
		});
	});

	// Left in the inline flow, the generated box is something the caret can sit *after*: type a
	// word, delete it, and the caret is drawn at the end of the placeholder rather than at the
	// start of an empty field.
	test('the placeholder is out of the inline flow, so nothing can sit after it', () => {
		const styles = read('media', 'main.css');
		const rule = /#prompt\.is-blank::before \{[^}]*\}/.exec(styles)?.[0] ?? '';

		assert.deepStrictEqual({
			outOfFlow: /position:\s*absolute/.test(rule),
			// Absolute positioning needs something to be absolute against, or it escapes to the page.
			anchored: /#prompt \{[^}]*position:\s*relative/.test(styles),
			notSelectable: /user-select:\s*none/.test(rule),
		}, {
			outOfFlow: true,
			anchored: true,
			notSelectable: true,
		});
	});

	// A mode names its glyph, the panel draws it, and a name the panel has never heard of falls
	// back to the general mark without a word - so a new mode arrives looking like a placeholder
	// and nothing says why. The two lists are held against each other here instead.
	test('every mode names a glyph the panel can actually draw', () => {
		const drawn = read('media', 'main.js');
		const known = new Set([...drawn.matchAll(/^\t\t(\w+): '[^']+',$/gm)].map(one => one[1]));

		assert.deepStrictEqual(MODES.filter(mode => !known.has(mode.glyph)).map(mode => mode.glyph), []);
	});

	test('no two modes share a glyph, which is the only thing telling them apart at 14px', () => {
		const used = MODES.map(mode => mode.glyph);

		assert.deepStrictEqual(used, [...new Set(used)]);
	});

	// A pill goes in through insertHTML, which re-parses it from markup, and the panel's CSP refuses
	// a style attribute there (a style-src-attr violation, seen in the running window) - so the icon
	// colour set on the element never arrived, and every @ file wore its icon in the text colour. It
	// is set again, as a property, on every input.
	test('a pill that went in through markup gets its icon colour back as a property', () => {
		const drawn = read('media', 'main.js');
		const listens = drawn.indexOf(`prompt.addEventListener('input', () => {`);
		const paint = drawn.slice(drawn.indexOf('function paintPills('), listens);
		const onInput = drawn.slice(listens, drawn.indexOf('});', listens));

		assert.deepStrictEqual({
			fromTheData: paint.includes('JSON.parse(pill.dataset.icon)'),
			asAProperty: paint.includes('mark.style.color = icon.color'),
			onEveryInput: onInput.includes('paintPills();'),
		}, { fromTheData: true, asAProperty: true, onEveryInput: true });
	});

	// The row under the composer is the one every editor with an assistant has converged on: add,
	// mode, model, send. It once grew a chip per feature - the tools, the app, a picture button -
	// until it held eight things and cut the model's name to a letter at the width people use. What
	// a message can carry, and what the model can reach, live under the plus; a ninth thing in the
	// row has to be argued for here. Every scope names its row there, or the row says "undefined".
	test('the row under the composer is add, mode, model and send, and the rest is under the plus', () => {
		const markup = read('media', 'panel.html').replace(/<!--[\s\S]*?-->/g, '');
		const between = (from: string, to: string) => markup.slice(markup.indexOf(from), markup.indexOf(to, markup.indexOf(from)));
		const ids = (html: string) => [...html.matchAll(/\sid="([\w-]+)"/g)].map(one => one[1]);
		const drawn = read('media', 'main.js');
		const scopes = drawn.slice(drawn.indexOf('const SCOPES = {'), drawn.indexOf('\n\t};', drawn.indexOf('const SCOPES = {')));

		assert.deepStrictEqual({
			row: ids(between('<div id="composer-row">', '<input id="attach-input"')),
			plus: ids(between('<div id="add-menu"', '<div id="send-menu"')),
			labelled: (scopes.match(/^\t\t\tlabel: '[^']+',$/gm) ?? []).length === (scopes.match(/^\t\t\w+: \{$/gm) ?? []).length,
		}, {
			row: ['composer-row', 'add', 'mode', 'model', 'composer-spacer', 'stop', 'send-group', 'send', 'background'],
			plus: ['add-menu', 'attach', 'add-mention', 'add-scopes', 'add-tools-sep', 'tools', 'browser'],
			labelled: true,
		});
	});

	// The plus and the send caret's menu rise from the same composer as the modes and the models, so
	// opening any one of them closes the others, or two are drawn one over the other. The two ways to
	// start a task - the caret while an answer streams, and the row under it - are one switch: both
	// are disabled while a start is under way and both come back, or the one left enabled starts a
	// second task.
	test('the composer\'s menus close each other, and the two ways to start a task are one switch', () => {
		const drawn = read('media', 'main.js');
		const body = (name: string) => {
			const from = drawn.indexOf(`function ${name}(`);
			return drawn.slice(from, drawn.indexOf('\n\t}\n', from));
		};
		const closes = (name: string) => [...body(name).matchAll(/\b(close(?:AddMenu|SendMenu|Modes|Picker))\(\);/g)].map(one => one[1]).sort();
		const started = drawn.slice(drawn.indexOf(`case 'backgroundStarted': {`), drawn.indexOf('\n\t\t\t}\n', drawn.indexOf(`case 'backgroundStarted': {`)));
		const both = (source: string, value: boolean) => ['backgroundButton', 'sendBackground'].every(one => source.includes(`${one}.disabled = ${value};`));

		assert.deepStrictEqual({
			openAddMenu: closes('openAddMenu'),
			openSendMenu: closes('openSendMenu'),
			openModes: closes('openModes'),
			openPicker: closes('openPicker'),
			disabledTogether: both(body('runInBackground'), true),
			backTogether: both(started, false),
		}, {
			openAddMenu: ['closeModes', 'closePicker', 'closeSendMenu'],
			openSendMenu: ['closeAddMenu', 'closeModes', 'closePicker'],
			openModes: ['closeAddMenu', 'closePicker', 'closeSendMenu'],
			openPicker: ['closeAddMenu', 'closeSendMenu'],
			disabledTogether: true,
			backTogether: true,
		});
	});

	// Four things found by driving the real markup under the real CSP, each of which a reader would
	// hit: Tab out of a menu went from a row about to disappear (Shift+Tab reached the Send caret,
	// Tab left the panel); a selection was overwritten by what the plus added; a menu taller than
	// the room above the composer put its first rows above the window, which never scrolls; and the
	// offered file's icon was thrown away if the reader moved on before it arrived, and kept the old
	// theme's colour after a switch.
	test('the menus hand the focus on, keep a selection, fit the panel, and the offered icon keeps up', () => {
		const drawn = read('media', 'main.js');
		const body = (name: string) => {
			const from = drawn.indexOf(`function ${name}(`);
			return drawn.slice(from, drawn.indexOf('\n\t}\n', from));
		};
		const tab = body('menuKeys').slice(body('menuKeys').indexOf(`event.key === 'Tab'`));
		const font = drawn.slice(drawn.indexOf(`case 'iconFont':`), drawn.indexOf('break;', drawn.indexOf(`case 'iconFont':`)));
		const icons = drawn.slice(drawn.indexOf(`case 'icons': {`), drawn.indexOf('\n\t\t\t}\n', drawn.indexOf(`case 'icons': {`)));

		assert.deepStrictEqual({
			tabGoesOnFromTheOpener: /close\(\);\s*opener\.focus\(\);/.test(tab),
			selectionKept: body('openAddMenu').includes('caretBeforeMenu?.collapse(false);'),
			fitted: ['openAddMenu', 'openSendMenu'].every(one => body(one).includes('fitMenu(')),
			iconsKeptWhateverIsOffered: icons.includes('for (const [path, icon] of Object.entries(message.icons || {}))'),
			askedAgainOnATheme: font.includes('offeredIcons.clear();') && font.includes('drawAttachments();'),
		}, {
			tabGoesOnFromTheOpener: true,
			selectionKept: true,
			fitted: true,
			iconsKeptWhateverIsOffered: true,
			askedAgainOnATheme: true,
		});
	});
});

suite('Nexus AI - pasting a picture into the composer', () => {

	// The page and the extension are separate compilations, so a message one side sends and the
	// other has never heard of is not a type error - it is a picture that silently never arrives.
	test('both halves of the picture protocol are handled on the other side', () => {
		const drawn = read('media', 'main.js');
		const extension = read('src', 'chatViewProvider.ts');

		assert.deepStrictEqual({
			// Sent by the page.
			sent: ['attachImage', 'dropImage'].filter(one => drawn.includes(`type: '${one}'`)),
			handled: ['attachImage', 'dropImage'].filter(one => extension.includes(`case '${one}':`)),
			// Sent by the extension.
			posted: ['draftImages', 'imageRefused'].filter(one => extension.includes(`type: '${one}'`)),
			drawnBack: ['draftImages', 'imageRefused'].filter(one => drawn.includes(`case '${one}':`)),
		}, {
			sent: ['attachImage', 'dropImage'],
			handled: ['attachImage', 'dropImage'],
			posted: ['draftImages', 'imageRefused'],
			drawnBack: ['draftImages', 'imageRefused'],
		});
	});

	// The page is the only place in this product with an image decoder, so the scaling has to happen
	// there - but what "too big" means is decided in `pure/images.ts`, and a second copy of those
	// numbers in a script nothing type-checks is a second answer that drifts in silence.
	test('the limits the page scales against are sent to it, not written down twice', () => {
		const drawn = read('media', 'main.js');
		const extension = read('src', 'chatViewProvider.ts');

		assert.deepStrictEqual({
			sentOnRestore: /imageLimits: \{ enabled: [^,]+, most: MOST_IMAGES, mostBytes: MOST_IMAGE_BYTES, mostEdge: MOST_IMAGE_EDGE, types: IMAGE_TYPES \}/.test(extension),
			takenOnRestore: drawn.includes('imageLimits = message.imageLimits || imageLimits'),
			// Read through the object every time rather than copied into locals at load, or the
			// values that hold before the first `restore` are the values that hold forever.
			// Every field that is sent is read, or it is a field nobody noticed stopped arriving.
			readFromIt: ['imageLimits.most', 'imageLimits.mostBytes', 'imageLimits.mostEdge', 'imageLimits.types', 'imageLimits.enabled'].every(one => drawn.includes(one)),
		}, {
			sentOnRestore: true,
			takenOnRestore: true,
			readFromIt: true,
		});
	});

	// A picture the reader attached has no URL anywhere - it came off a clipboard - so a data URL is
	// the only way it reaches the page. `img-src` is the one directive widened for it: `data:` on
	// script-src or style-src is the classic way to lose a strict CSP entirely, and what a CSP drops
	// it drops silently, which is how the watermark shipped invisible.
	test('the CSP allows a data URL for images and for nothing else', () => {
		const csp = /const csp = `([^`]+)`/.exec(read('src', 'chatViewProvider.ts'))?.[1] ?? '';
		const directives = Object.fromEntries(csp.slice(csp.indexOf('content="') + 9, csp.lastIndexOf('"'))
			.split(';').map(one => one.trim()).filter(Boolean)
			.map(one => [one.slice(0, one.indexOf(' ')), one.slice(one.indexOf(' ') + 1)]));

		assert.deepStrictEqual({
			images: directives['img-src']?.includes('data:'),
			elsewhere: ['default-src', 'style-src', 'font-src', 'script-src'].filter(one => directives[one]?.includes('data:')),
			stillNoInlineStyle: !csp.includes('unsafe-inline'),
		}, {
			images: true,
			elsewhere: [],
			stillNoInlineStyle: true,
		});
	});

	// Pasting from a browser regularly carries an image file *and* the HTML around it, and a
	// screenshot tool carries an image and nothing else. Both halves are read; `text/html` never is.
	test('a paste is read for words and for pictures, and never for markup', () => {
		const handler = /addEventListener\('paste'[\s\S]{0,600}?\n\t\}\);/.exec(read('media', 'main.js'))?.[0] ?? '';

		assert.deepStrictEqual({
			words: handler.includes(`getData('text/plain')`),
			pictures: handler.includes('takeImages(clipboard.files)'),
			noMarkup: !handler.includes('text/html'),
		}, {
			words: true,
			pictures: true,
			noMarkup: true,
		});
	});
});
