/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The Nexus AI panel.
//
// This file draws and nothing else. What a word matches, what a model is called, how a reply
// breaks into blocks - all of that is worked out on the other side of the protocol, in src/pure,
// where it can be tested. The rule is the one the Blueprint canvas already follows: one set of
// rules, not a second copy in the webview that drifts from the first.
//
// A view like this is destroyed the moment the sidebar hides it and rebuilt from cached HTML when
// it comes back, so everything the reader would miss - the transcript, the draft they were part
// way through typing, which model they picked - goes through setState.

// @ts-check
(function () {
	'use strict';

	const vscode = acquireVsCodeApi();
	const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

	const transcript = $('transcript');
	const prompt = $('prompt');
	const composer = $('composer');
	const attachmentsEl = $('attachments');
	const blueprintTargetEl = $('blueprint-target');
	/** The function on the Blueprint the conversation is aimed at, or nothing. */
	let blueprintTarget;
	const imagesEl = $('images');
	const imagesBlind = $('images-blind');
	const attachButton = $('attach');
	const attachInput = /** @type {HTMLInputElement} */ ($('attach-input'));
	const addButton = $('add');
	const addMenu = $('add-menu');
	const addMention = $('add-mention');
	const addScopes = $('add-scopes');
	const addToolsSep = $('add-tools-sep');
	const sendMenu = $('send-menu');
	// Their rows carry tooltips, which go beside the menu rather than over the rows around them: out
	// past the panel's edge, drawn by the workbench, and beside or over the menu where it cannot.
	for (const menu of [addMenu, sendMenu]) {
		menu.setAttribute('data-nexus-tip-around', '');
		menu.setAttribute('data-nexus-tip-outside', '');
	}
	/** The motion helpers (`nexusMotion.js`), loaded before this script, or nothing where they are not. */
	const motion = /** @type {any} */ (window).nexusMotion;
	if (motion) {
		motion.outsideTip = {
			/** @param {DOMRect} row @param {string} text */
			show: (row, text) => vscode.postMessage({ type: 'sideTip', top: row.top, bottom: row.bottom, text }),
			hide: () => vscode.postMessage({ type: 'sideTipHide' }),
		};
	}
	const sendNow = $('send-now');
	const sendBackground = $('send-background');
	const statusEl = $('status');
	const sendButton = $('send');
	const stopButton = $('stop');
	const backgroundButton = $('background');
	const taskStrip = $('task-strip');
	/** What the composer's placeholder says while this conversation is a task, or '' where it is not. */
	let taskPlaceholder = '';
	const modelButton = $('model');
	const toolsButton = $('tools');
	const browserButton = $('browser');
	const modeButton = $('mode');
	const modesPanel = $('modes');
	const modesList = $('modes-list');
	const filesPanel = $('files');
	const filesList = $('files-list');
	const filesEmpty = $('files-empty');
	const picker = $('picker');
	const pickerTabs = $('picker-tabs');
	const pickerSearch = /** @type {HTMLInputElement} */ ($('picker-search'));
	const pickerColumns = $('picker-columns');
	const pickerList = $('picker-list');
	const pickerEmpty = $('picker-empty');
	const installPanel = $('install');
	const installSuggestions = $('install-suggestions');
	const connectPanel = $('connect');
	const installCancel = $('install-cancel');
	const installProgress = $('install-progress');
	const installBar = $('install-bar');
	const installBarFill = $('install-bar-fill');
	const installStatus = $('install-status');
	const toBottom = $('to-bottom');

	/**
	 * The glyph set, drawn in the hand the rest of the product uses: a 14x14 grid, stroke 1.5,
	 * round cap and join, no fill except where the shape means the thing itself. The old panel
	 * borrowed filled 16x16 codicon paths, which is the single clearest reason it read as a
	 * different product to everything around it.
	 */
	const GLYPHS = {
		send: 'M2 12L12 7L2 2L3.4 7L2 12Z',
		background: 'M2.2 4.6h6.6v6.6H2.2zM5.2 1.8h6.6v6.6',
		tasks: 'M2.2 3.4h9.6M2.2 7h9.6M2.2 10.6h9.6',
		stop: 'M4 4h6v6H4z',
		copy: 'M5 5h6.5v6.5H5zM2.5 9V2.5H9',
		check: 'M2.5 7.5L5.5 10.5L11.5 3.5',
		retry: 'M11.6 4.6A5 5 0 1 0 12 8M11.6 1.6v3.2H8.4',
		insert: 'M7 2v7M4.4 6.4L7 9l2.6-2.6M2.5 12h9',
		close: 'M3.5 3.5l7 7M10.5 3.5l-7 7',
		chevron: 'M3.5 5.5L7 9l3.5-3.5',
		// A row that opens somewhere else: the chevron turned to point where it goes.
		// Leaving the panel: an arrow out of the corner of a frame, the mark every link outward wears.
		away: 'M8.2 2.2h3.6v3.6M11.8 2.2L6.8 7.2M10.2 8.4v3.4H2.2V3.8h3.4',
		right: 'M5.5 3.5L9 7l-3.5 3.5',
		// The whole workspace, searched: a magnifier, which is the one shape nobody mistakes.
		search: 'M6.2 2.4a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6zM9.1 9.1l2.7 2.7',
		down: 'M7 3v8M3.6 7.6L7 11l3.4-3.4',
		// An arrow turning back on itself: the files as they were before this was asked.
		undo: 'M5.2 3.2L2.2 6.2l3 3M2.2 6.2h5.4a3 3 0 0 1 0 6H5.4',
		// One per purpose, because a monochrome theme cannot tell them apart by colour.
		code: 'M5 3.5L2 7l3 3.5M9 3.5L12 7l-3 3.5',
		reasoning: 'M7 1.8a3.4 3.4 0 0 0-3 5v1.6h6V6.8a3.4 3.4 0 0 0-3-5zM5.4 10.6h3.2M6 12.2h2',
		vision: 'M1.6 7S3.6 3.4 7 3.4 12.4 7 12.4 7 10.4 10.6 7 10.6 1.6 7 1.6 7z M7 5.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8z',
		// The same eye, struck through: something the editor offered that this message leaves out.
		eyeOff: 'M1.6 7S3.6 3.4 7 3.4 12.4 7 12.4 7 10.4 10.6 7 10.6 1.6 7 1.6 7zM2.4 11.6l9.2-9.2',
		// The function the cursor is in: the italic f every maths book writes one with.
		fn: 'M9.6 2.3c-1.5-.3-2.4.3-2.7 1.8L5.7 9.9c-.3 1.5-1.2 2.1-2.7 1.8M4.3 5.5h4.6',
		embedding: 'M7 2.2v9.6M2.6 4.6l8.8 4.8M11.4 4.6l-8.8 4.8',
		general: 'M7 1.9l4.4 2.55v5.1L7 12.1 2.6 9.55v-5.1L7 1.9z',
		// One per mode. They have to be told apart at 14px in a monochrome theme, so each is a
		// different silhouette rather than a variation on one: a bubble, a pencil, a bolt, a list.
		chat: 'M3.6 2.9h6.8A1.4 1.4 0 0 1 11.8 4.3v3.4a1.4 1.4 0 0 1-1.4 1.4H6.2L3.6 11.4V9.1A1.4 1.4 0 0 1 2.2 7.7V4.3A1.4 1.4 0 0 1 3.6 2.9z',
		edit: 'M9.3 2.4l2.3 2.3-6.4 6.4-2.9.6.6-2.9zM8.2 3.5l2.3 2.3',
		auto: 'M7.9 1.9L3.5 7.6h3.1L6.1 12.1l4.4-5.9H7.4z',
		plan: 'M5.6 3.6h6.2M5.6 7h6.2M5.6 10.4h6.2M2.2 3.4l.9.9 1.4-1.6M2.2 6.8l.9.9 1.4-1.6M2.2 10.2l.9.9 1.4-1.6',
		// A prompt and a caret. Agent is the mode that runs things, and it has to be told from the
		// bolt next to it at 14px in a theme with no colour to help.
		agent: 'M2.6 3.4l3.2 3.4-3.2 3.4M7.4 10.6h4',
		// The terminal. The same prompt-and-caret as `agent` would be, so it is drawn inside a frame:
		// at 14px in a monochrome theme a shape is told from its neighbour by silhouette or not at all.
		terminal: 'M2 3.2h10v7.6H2zM4.4 6.2l1.5 1.3-1.5 1.3M7.6 8.8h2.4',
		// The three things this panel can do that a chat box cannot.
		blueprint: 'M2.2 3.4h4.2v3H2.2zM7.6 7.6h4.2v3H7.6zM4.3 6.4v2.7h3.3',
		graph: 'M3.4 3.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM10.6 7.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM4.7 5.6l4.8 2.6',
		bug: 'M4.6 5.4a2.4 2.4 0 0 1 4.8 0v2.8a2.4 2.4 0 0 1-4.8 0zM4.6 6.6H2.4M9.4 6.6h2.2M4.6 8.8H2.6M9.4 8.8h2M5.4 4.4L4.4 3.2M8.6 4.4l1-1.2',
		file: 'M3.4 1.9h4.3l3 3v7.2H3.4zM7.6 1.9v3.1h3',
		// A folder, drawn as the tree draws one: a tab on the left and a body under it.
		folder: 'M2 3.4h3.4l1.2 1.4h5.4v6.4H2z',
		// An open book: two pages meeting at the spine. The documentation `@docs` reads.
		docs: 'M7 3.6C5.8 2.7 4.1 2.4 1.9 2.6v7.9c2.2-.2 3.9.1 5.1 1 1.2-.9 2.9-1.2 5.1-1V2.6c-2.2-.2-3.9.1-5.1 1zM7 3.6v7.9',
		// A branch: two commits on one line and a third that left it. What `@git` reads is what has
		// happened since the last commit, and this is the shape every git tool draws that with.
		git: 'M4 1.9a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM4 9.5a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM10 3.3a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zM4 4.5v5M10 5.9c0 2.3-6 1.3-6 3.6',
		// A globe: an outline, the equator and one meridian. What `@web` searches is somewhere else.
		web: 'M7 1.9a5.1 5.1 0 1 0 0 10.2 5.1 5.1 0 0 0 0-10.2zM1.9 7h10.2M7 1.9C5.4 3.5 4.8 5.2 4.8 7s.6 3.5 2.2 5.1M7 1.9c1.6 1.6 2.2 3.3 2.2 5.1s-.6 3.5-2.2 5.1',
		slash: 'M9.2 2.2L4.8 11.8',
		plus: 'M7 2.6v8.8M2.6 7h8.8',
		// A picture: a frame with a horizon and a sun in it. Told apart from `file` next to it at
		// 14px by having something inside the box rather than a corner folded off it.
		image: 'M2.2 3.2h9.6v7.6H2.2zM2.2 9l2.9-2.7 2.3 2.1 1.9-1.6 2.7 2.4M9.3 5.4a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6z',
		// What a conversation has used. A gauge: the one shape that means "how much of something",
		// and the only arc-and-needle in this set, so it is told from its neighbours at 14px in a
		// theme with no colour to help.
		meter: 'M2.4 9.8a4.6 4.6 0 0 1 9.2 0M7 9.8l2.7-3.3',
		// Over a threshold the reader set. The strip it sits on is the only place in this panel
		// where a hue means something, so the shape has to mean it too.
		warn: 'M7 2.4l5.1 8.9H1.9zM7 6.1v2.7M7 10.3v.01',
		// A tool the assistant reached for. A plug rather than a spanner: what this means is that
		// something outside the editor was asked, not that something was repaired.
		tools: 'M5.2 2.2v3.1M8.8 2.2v3.1M3.6 5.3h6.8v2.1a3.4 3.4 0 0 1-3.4 3.4 3.4 3.4 0 0 1-3.4-3.4zM7 10.8v1.4',
		window: 'M2 3.6a.8.8 0 0 1 .8-.8h8.4a.8.8 0 0 1 .8.8v6.8a.8.8 0 0 1-.8.8H2.8a.8.8 0 0 1-.8-.8zM2 5.8h10M3.8 4.5v.01M5.4 4.5v.01',
		// The picker's two halves. A screen and a cloud, because at 170px the tab labels go and
		// these are what is left to tell them apart.
		machine: 'M2.4 3.2h9.2v5.6H2.4zM7 8.8v2.2M5 11.4h4',
		cloud: 'M4.5 10.6h5.3a2.3 2.3 0 0 0 .2-4.6 3.3 3.3 0 0 0-6.3.5 2.2 2.2 0 0 0 .8 4.1z',
	};

	/** Shapes that mean the thing itself are filled, as in the Blueprint's entry and throw glyphs. */
	const FILLED = new Set(['stop', 'send', 'auto']);

	function glyph(name, extraClass) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', `glyph${extraClass ? ` ${extraClass}` : ''}`);
		svg.setAttribute('viewBox', '0 0 14 14');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', GLYPHS[name] || GLYPHS.general);
		path.setAttribute('fill', FILLED.has(name) ? 'currentColor' : 'none');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', '1.5');
		path.setAttribute('stroke-linecap', 'round');
		path.setAttribute('stroke-linejoin', 'round');
		svg.appendChild(path);
		return svg;
	}

	/**
	 * The mark of whoever made a model: their own logo, as they publish it, from media/logos.js.
	 * A model is chosen by recognising who made it, and an approximation is not recognisable.
	 * A family nobody has a mark for falls back to the shape that means "a model".
	 *
	 * The markup is a constant in a file of ours, never anything a model wrote, which is why it can
	 * be set as markup at all - everything that comes from a reply goes through textContent.
	 */
	function familyGlyph(family, extraClass) {
		const logos = window.NEXUS_MODEL_LOGOS || {};
		const name = typeof family === 'string' ? family : (family && family.family);
		// Looked up as an own key, not through the prototype: a model called `constructor:latest`
		// parses to a family of that name, and plain indexing hands back Object's constructor.
		const mark = Object.prototype.hasOwnProperty.call(logos, name) ? logos[name] : undefined;
		if (!mark) {
			return glyph('general', extraClass);
		}
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', `glyph is-logo${extraClass ? ` ${extraClass}` : ''}`);
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.innerHTML = mark;
		return svg;
	}

	// --- state -----------------------------------------------------------------------------------

	// The draft is the one thing the extension does not know about, so it is the one thing kept
	// here. The conversation itself arrives in a `restore` message: a view is destroyed whenever
	// the sidebar hides it, and the extension is the only side that saw what happened meanwhile.
	const saved = vscode.getState() || {};
	/** @type {{ role: string, text: string, blocks?: any[], model?: string, usage?: any, error?: string }[]} */
	let messages = [];
	/** @type {any[]} */
	let models = [];
	/**
	 * The picker's two halves, built in src/pure/picker.ts and pushed with the models: which tab a
	 * model belongs on, how its rows group, what its cells hold and what an empty tab should say.
	 * Null until the first list has arrived, which is not the same as two empty tabs.
	 * @type {{ local: any, cloud: any, opening: string } | null}
	 */
	let pickerViews = null;
	/** Which half is showing. Set from `opening` every time the picker is opened. */
	let pickerTab = 'local';
	/**
	 * Animate UI's tabs (`primitives-animate-tabs`): the line under the chosen half slides to the
	 * other one. Made with the other marks below, once the motion helper is known to be there.
	 * @type {any}
	 */
	let pickerTabIndicator;
	/** The picker moving from one half's height to the other's, while it is. @type {Animation | undefined} */
	let pickerHeight;
	let current = saved.current || '';
	/** @type {{ id: string, label: string, detail?: string, off?: boolean }[]} */
	let attachments = [];
	/**
	 * The pictures the composer is holding, as the extension has them.
	 *
	 * Not in `getState`, deliberately, and it is the one draft part that is not. `save()` runs on
	 * every keystroke and `setState` serialises what it is given: a screenshot in there is a
	 * megabyte of base64 written again on every character typed. The extension owns these instead -
	 * it owns the transcript for the same reason - and sends them back with every `restore`.
	 *
	 * @type {{ id: string, name: string, mediaType: string, bytes: number, url?: string }[]}
	 */
	let draftImages = [];
	/** Why the chosen model cannot look at them, where it cannot. Decided extension-side. */
	let blindTo = '';
	/**
	 * What a picture may be before it is sent, from `pure/images.ts`.
	 *
	 * Sent rather than written down here, because the page is the only place in this product with an
	 * image decoder - so the scaling has to happen here - while what "too big" means is decided in
	 * one place over there. The values below are only what holds until the first `restore` arrives.
	 */
	let imageLimits = { enabled: true, most: 8, mostBytes: 3500000, mostEdge: 1568, types: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] };

	let working = false;
	/** The element being streamed into, and the blocks already drawn in it. */
	let live = null;
	/** True while the reader is at the bottom, which is the only time the view follows the text. */
	let atBottom = true;
	/** False until the first list of models has arrived, so the panel does not say there are none. */
	let listed = false;
	/** What the panel may do with an answer, and the modes it could be in. Both come from the
	 * extension: what a mode allows is decided there, and drawing a mode it does not have would be
	 * a second answer to the same question. */
	let mode = 'chat';
	/** @type {{ id: string, label: string, detail: string, glyph: string }[]} */
	let modes = [];
	/** The icon theme's font, once the extension has said where it is. */
	let iconFont = '';
	/** Whether the step being thought through opens itself while it is still being thought. */
	let expandThoughts = true;

	function save() {
		vscode.setState({ current, draft: promptParts() });
	}

	// What kind of file it is, drawn the way an icon theme draws it: the extension itself, which is
	// the only mark that tells a reader apart at this size without inventing a picture per language.
	// A name with no usable extension keeps the page glyph rather than an empty box.
	function fileKind(name) {
		const at = String(name || '').lastIndexOf('.');
		const extension = at > 0 ? name.slice(at + 1) : '';
		return /^[A-Za-z0-9]{1,4}$/.test(extension) ? extension.toUpperCase() : '';
	}

	// The icon the file tree draws for this file, when the editor has told us what it is: the icon
	// theme's own glyph, in the icon theme's own colour. What it is is decided extension-side, where
	// the theme lives; a file the theme has nothing for, or a font that has not loaded, keeps the
	// letters of its extension rather than an empty box.
	function kindMark(name, icon) {
		if (icon && icon.char) {
			const mark = text('file-icon', icon.char);
			if (icon.color) {
				mark.style.color = icon.color;
			}
			return mark;
		}
		const kind = fileKind(name);
		return kind ? text('file-kind', kind) : glyph('file');
	}

	function loadIconFont(uri) {
		if (!uri || iconFont === uri || !window.FontFace) {
			return;
		}
		iconFont = uri;
		const face = new FontFace('nexus-file-icons', `url("${uri}") format("woff")`);
		face.load().then(loaded => {
			document.fonts.add(loaded);
			document.body.classList.add('has-file-icons');
		}).catch(() => {
			// No font, no icons. The letters of the extension are already what is drawn.
		});
	}

	/** Icons for the files a draft still carries, asked for again whenever they could have changed. */
	function refreshIcons() {
		// The pinned ones as well, or a pill put there by Add to Chat is the only one in the box
		// wearing the letters of its extension while the ones beside it wear the real icon.
		const paths = [...promptFiles(), ...promptPinned().filter(one => !one.folder && !one.symbol).map(one => one.path)];
		if (paths.length) {
			vscode.postMessage({ type: 'icons', paths: [...new Set(paths)] });
		}
	}

	function mentionElement(one) {
		const pill = document.createElement('span');
		pill.className = 'mention';
		pill.contentEditable = 'false';
		pill.dataset.path = one.path;
		pill.dataset.name = one.name;
		pill.title = one.path;
		if (one.icon && one.icon.char) {
			pill.dataset.icon = JSON.stringify(one.icon);
		}
		pill.append(kindMark(one.name, one.icon));
		pill.append(text('mention-name', one.name));
		// A file the reader pointed at rather than picked off the `@` list carries the resource it
		// was pointed at, and is read by opening that rather than by searching for its name. It looks
		// exactly like any other file pill, because it is one.
		if (one.uri) {
			pill.dataset.uri = one.uri;
		}
		return pill;
	}

	/**
	 * A range of lines, pointed at in the editor and held still.
	 *
	 * The lines are not copied in. What is held is where they were - the resource and the two line
	 * numbers - and they are read from the file as it is now when the message is sent, so a pill
	 * made this morning cannot hand over this morning's copy of a file somebody has since changed.
	 * The range is in the pill's own text so that what it says and what its accessible name says are
	 * the same sentence.
	 */
	function linesElement(one) {
		const pill = document.createElement('span');
		pill.className = 'mention mention-lines';
		pill.contentEditable = 'false';
		pill.dataset.uri = one.uri;
		pill.dataset.path = one.path;
		pill.dataset.name = one.name || fileName(one.path);
		pill.dataset.start = String(one.start);
		// `end` is optional on the type - one line is a start and nothing else - and `String(undefined)`
		// here is the word "undefined", which `Number()` reads back as NaN and `lineAt(NaN)` throws on,
		// from outside the one try there is. That left the panel spinning with no answer and no error.
		pill.dataset.end = String(one.end ?? one.start);
		pill.title = rangeLabel(one.path, one.start, one.end);
		if (one.icon && one.icon.char) {
			pill.dataset.icon = JSON.stringify(one.icon);
		}
		// The mark stays the first child: the `icons` message replaces `firstChild` on every pill
		// carrying a path, and a pill that put its name first would have its name replaced instead.
		pill.append(kindMark(pill.dataset.name, one.icon));
		pill.append(text('mention-name', pill.dataset.name));
		pill.append(text('mention-range', `:${lineRange(one.start, one.end)}`));
		return pill;
	}

	/** A folder, pointed at in the file tree. What is in it is worked out extension-side. */
	function folderElement(one) {
		const pill = document.createElement('span');
		pill.className = 'mention mention-folder';
		pill.contentEditable = 'false';
		pill.dataset.uri = one.uri;
		pill.dataset.folder = one.path;
		pill.title = `${trimSlash(one.path)}/`;
		pill.append(glyph('folder', 'mention-mark'));
		pill.append(text('mention-name', `${fileName(one.path)}/`));
		return pill;
	}

	/**
	 * A function, a class or a method, chosen by its name from the `@` list.
	 *
	 * What is held is the name, what it is declared inside and the file, never its lines: it is
	 * found again by name when the message is sent, so an edit that moves it does not leave the pill
	 * pointing at whatever took its place. Deliberately no `data-path` - the `icons` message replaces
	 * the first child of every pill carrying one with a file icon - and no `data-start`, which every
	 * reader of a pill takes for lines to send.
	 */
	function symbolElement(one) {
		const pill = document.createElement('span');
		pill.className = 'mention mention-symbol';
		pill.contentEditable = 'false';
		pill.dataset.symbol = one.symbol;
		pill.dataset.uri = one.uri;
		pill.dataset.file = one.path;
		pill.dataset.what = one.what || '';
		if (one.container) {
			pill.dataset.container = one.container;
		}
		if (Number.isInteger(one.line)) {
			pill.dataset.line = String(one.line);
		}
		pill.title = symbolLabel(one);
		pill.append(glyph('code', 'mention-mark'));
		pill.append(text('mention-name', one.symbol));
		return pill;
	}

	/** `method Cart.total in src/cart.ts` - what it is, what it is in, and where. */
	function symbolLabel(one) {
		const named = one.container ? `${one.container}.${one.symbol}` : one.symbol;
		return `${one.what ? `${one.what} ` : ''}${named} in ${one.path}`;
	}

	/** `12-48`, or `12` where it is one line - the same shape the extension writes on the trail. */
	function lineRange(start, end) {
		return !end || end === start ? String(start) : `${start}-${end}`;
	}

	function rangeLabel(path, start, end) {
		return `${path}:${lineRange(start, end)}`;
	}

	function trimSlash(path) {
		return String(path || '').replace(/[\\/]+$/, '');
	}

	/** The last segment of a path, whichever separator it was written with. */
	function fileName(path) {
		return trimSlash(path).split(/[\\/]/).pop() || String(path || '');
	}

	/**
	 * The things that stand in a sentence exactly as a file does but are not files.
	 *
	 * None has a path, so nothing on the file-icon path is asked about them and `promptFiles` steps
	 * over them; what each carries is a single flag on the message, named as its key here. `reads` is what the model
	 * sees in place of the pill - a phrase and not a name, because "where is X handled in the
	 * codebase" has to read as a sentence and "codebase" on its own does not. `label` is its row
	 * under the plus.
	 */
	const SCOPES = {
		codebase: {
			icon: 'search',
			label: 'Codebase',
			title: 'Search the whole workspace for passages about this question',
			detail: 'search the whole workspace',
			reads: 'the codebase',
		},
		terminal: {
			icon: 'terminal',
			label: 'Terminal',
			title: 'Read what has run in the terminal, and what it printed',
			detail: 'read what has run in the terminal',
			reads: 'the terminal',
		},
		problems: {
			icon: 'warn',
			label: 'Problems',
			title: 'Read the errors and warnings the editor is showing',
			detail: 'read the errors and warnings the editor is showing',
			reads: 'the problems',
		},
		docs: {
			icon: 'docs',
			label: 'Docs',
			title: 'Search the documentation of the packages this project has installed',
			detail: 'search the installed packages\' documentation',
			reads: 'the docs',
		},
		git: {
			icon: 'git',
			label: 'Git changes',
			title: 'Read what has changed since the last commit: staged, unstaged and new files',
			detail: 'read what has changed since the last commit',
			reads: 'the changes since the last commit',
			// Other words somebody reaches for with the same thing in mind. The pill is still `@git`.
			also: ['diff', 'changes'],
		},
		web: {
			icon: 'web',
			label: 'Web',
			// Said on the row itself, because it is the one pill whose words leave this machine, and
			// the one that does nothing until something is connected for it.
			title: 'Search the web through the search engine connected in the Cloud tab',
			detail: 'search the web, through Cloud',
			reads: 'the web',
			also: ['internet', 'online'],
		},
	};

	function scopeElement(id) {
		// A draft saved by a build that knew a scope this one does not is not a reason to throw an
		// exception into the composer on restore.
		const scope = SCOPES[id] ? id : 'codebase';
		const one = SCOPES[scope];
		const pill = document.createElement('span');
		pill.className = 'mention mention-scope';
		pill.contentEditable = 'false';
		pill.dataset.scope = scope;
		pill.title = one.title;
		pill.append(glyph(one.icon, 'mention-mark'));
		pill.append(text('mention-name', scope));
		return pill;
	}

	/**
	 * One of the project's commands, standing at the start of the message where `/name` was typed.
	 *
	 * What it is runs extension-side: the pill only says which, and `promptText` hands it back as
	 * `/name`, which is also exactly what typing it by hand sends - so there is one way a command
	 * runs, not two. Everything drawn on it travels in its dataset, because a draft is saved as
	 * parts and a pill has to come back from them looking as it did.
	 */
	function commandElement(one) {
		const pill = document.createElement('span');
		pill.className = 'mention mention-command';
		pill.contentEditable = 'false';
		pill.dataset.command = one.name;
		for (const key of ['mode', 'description', 'from', 'label']) {
			if (one[key]) {
				pill.dataset[key] = one[key];
			}
		}
		if (one.held) {
			pill.dataset.held = 'true';
		}
		pill.title = commandLabel(one);
		pill.append(glyph('slash', 'mention-mark'), text('mention-name', one.name));
		const asks = modeNamed(one.mode);
		if (asks) {
			pill.append(glyph(asks.glyph, `mention-mode${one.held ? ' is-held' : ''}`));
		}
		return pill;
	}

	/**
	 * Marks a pill as just placed, so it settles into the sentence rather than blinking into it, and
	 * so it can be found again once it is in: the node in the message is a copy made from its HTML.
	 */
	function arriving(pill) {
		pill.classList.add('is-new');
		pill.dataset.arriving = '';
		return pill;
	}

	/**
	 * The caret at the very end of the composer, wherever it was - or was not - before.
	 *
	 * `caretSomewhere` only answers the empty box; a pill arriving from the editor arrives into a box
	 * that may have a half-written question in it and no selection at all, because the panel was shut
	 * a moment ago. Inserted against no caret, `execCommand` puts the pill nowhere.
	 */
	function caretAtEnd() {
		const selection = window.getSelection();
		if (!selection) {
			return;
		}
		caretSomewhere();
		const range = document.createRange();
		range.selectNodeContents(prompt);
		range.collapse(false);
		selection.removeAllRanges();
		selection.addRange(range);
	}

	function caretAfter(node) {
		const selection = window.getSelection();
		if (!selection) {
			return;
		}
		const range = document.createRange();
		range.setStartAfter(node);
		range.collapse(true);
		selection.removeAllRanges();
		selection.addRange(range);
	}

	function modeNamed(id) {
		return id ? modes.find(one => one.id === id) : undefined;
	}

	/**
	 * What a command will do about its mode, in words. Whether it gets the mode it asks for was
	 * decided extension-side (`held`), by the rule the message is sent under; this only says it.
	 */
	function modeWords(one) {
		const asks = modeNamed(one.mode);
		if (!asks) {
			return '';
		}
		if (!one.held) {
			return `Runs in ${asks.label}`;
		}
		const here = modeNamed(mode);
		return `Asks for ${asks.label}. The panel is in ${here ? here.label : 'another mode'}, so it answers there. Switch the mode (Shift+Tab) to let it`;
	}

	/** The whole row in one sentence, for a screen reader and for the tooltip a cut description needs. */
	function commandLabel(one) {
		if (one.create) {
			return 'New command. Opens a new file in .nexus/commands';
		}
		const where = one.from ? `From ${one.from}` : 'Built into Nexus';
		return [`/${one.name}`, one.hint, one.description, modeWords(one), where].filter(Boolean).join('. ');
	}

	function promptParts() {
		const parts = [];
		const add = (written) => {
			if (!written) {
				return;
			}
			const last = parts[parts.length - 1];
			if (last && last.kind === 'text') {
				last.text += written;
			} else {
				parts.push({ kind: 'text', text: written });
			}
		};
		const walk = (node) => {
			for (const child of node.childNodes) {
				if (child.nodeType === 3) {
					add(child.nodeValue);
				} else if (child instanceof HTMLElement && child.dataset.command) {
					// Before the file branch: a command pill is a `.mention` with no path, and read
					// as a file it would reach the model as the word "undefined".
					const data = child.dataset;
					parts.push({ kind: 'command', name: data.command, mode: data.mode, held: data.held === 'true', description: data.description, from: data.from, label: data.label });
				} else if (child instanceof HTMLElement && SCOPES[child.dataset.scope]) {
					parts.push({ kind: 'scope', scope: child.dataset.scope });
				} else if (child instanceof HTMLElement && child.dataset.start) {
					// Above the file branch for the same reason the command pill is: read as a file
					// this would lose its range, and the model would be handed the whole file while
					// the pill on screen went on claiming it was handed forty lines.
					const data = child.dataset;
					const from = Number(data.start);
					const to = Number(data.end);
					parts.push({ kind: 'lines', uri: data.uri, path: data.path, name: data.name, start: from, end: Number.isInteger(to) ? to : from, icon: data.icon ? JSON.parse(data.icon) : undefined });
				} else if (child instanceof HTMLElement && child.dataset.folder) {
					parts.push({ kind: 'folder', uri: child.dataset.uri, path: child.dataset.folder });
				} else if (child instanceof HTMLElement && child.dataset.symbol) {
					// Above the file branch too: read as a file it has no path, and the sentence would
					// say "undefined" where the reader chose a function.
					const data = child.dataset;
					const line = Number(data.line);
					parts.push({ kind: 'symbol', symbol: data.symbol, uri: data.uri, path: data.file, what: data.what, container: data.container, line: Number.isInteger(line) ? line : undefined });
				} else if (child instanceof HTMLElement && child.classList.contains('mention')) {
					parts.push({ kind: 'file', path: child.dataset.path, name: child.dataset.name, uri: child.dataset.uri, icon: child.dataset.icon ? JSON.parse(child.dataset.icon) : undefined });
				} else if (child instanceof HTMLElement) {
					if (child.tagName === 'BR' || child.tagName === 'DIV' || child.tagName === 'P') {
						add('\n');
					}
					walk(child);
				}
			}
		};
		walk(prompt);
		return parts;
	}

	// A pill stands for its file in the sentence, so what the model reads is the name it was drawn
	// with. Which file that is travels beside the message as an exact path; the name is only what
	// makes the sentence read like one.
	function promptText() {
		const parts = promptParts();
		// A command runs from the front of the message, the only place the extension reads one. A
		// pill with words typed in front of it is still the command those words go with, so it is
		// sent first - left where it is, the message went out as a sentence that merely has a slash
		// in it, while the composer was showing a command.
		const command = parts.find(one => one.kind === 'command');
		const ordered = command && parts.indexOf(command) > 0
			? [command, { kind: 'text', text: ' ' }, ...parts.filter(one => one !== command)]
			: parts;
		return ordered.map(one => {
			// Exactly what typing it by hand sends: the extension reads a leading `/name` either way.
			if (one.kind === 'command') {
				return `/${one.name}`;
			}
			if (one.kind === 'file') {
				return one.name;
			}
			// The bare name and the range, never the path: a pill sits in the middle of a sentence,
			// and which file it is travels beside the message as it always has.
			if (one.kind === 'lines') {
				return `${one.name || fileName(one.path)}:${lineRange(one.start, one.end)}`;
			}
			if (one.kind === 'folder') {
				return `${fileName(one.path)}/`;
			}
			// The name alone: "what does checkout do" reads as a sentence, and which `checkout` it is
			// travels beside the message.
			if (one.kind === 'symbol') {
				return one.symbol;
			}
			if (one.kind === 'scope') {
				return (SCOPES[one.scope] || SCOPES.codebase).reads;
			}
			// A draft written down by a build that knew a kind this one does not. Stepped over rather
			// than read as text, or the sentence says the word "undefined" where the pill used to be.
			return one.kind === 'text' ? one.text : '';
		}).join('');
	}

	/** Whether the reader put a given pill in the message. */
	function promptHasScope(scope) {
		return promptParts().some(one => one.kind === 'scope' && one.scope === scope);
	}

	/**
	 * One flag per scope, each saying whether the reader put its pill in the message - flat on the
	 * message, as `codebase` and `terminal` always were, and built from the table so a scope added
	 * to it is sent without anybody remembering to send it.
	 */
	function scopeFlags() {
		const flags = {};
		for (const scope of Object.keys(SCOPES)) {
			flags[scope] = promptHasScope(scope);
		}
		return flags;
	}

	/** Whether they put any of them in, which is all `refreshEmpty` needs to know. */
	function promptHasAnyScope() {
		return promptParts().some(one => one.kind === 'scope');
	}

	function promptFiles() {
		const paths = [];
		for (const one of promptParts()) {
			// A file pill carrying a resource travels as something pointed at, not as a name to be
			// searched for - the two are resolved differently at the other end, and searching is what
			// fails for a file in `dist` or a namesake in another root of the workspace.
			if (one.kind === 'file' && one.path && !one.uri && !paths.includes(one.path)) {
				paths.push(one.path);
			}
		}
		return paths;
	}

	/** Whether these are the same thing pointed at twice - the resource decides, never the path. */
	function samePointed(a, b) {
		return a.uri === b.uri && a.start === b.start && a.end === b.end && !!a.folder === !!b.folder
			&& a.symbol === b.symbol && a.container === b.container;
	}

	/** What was added, said once, for somebody who cannot see the box fill. */
	function pointedWords(one) {
		if (one.folder) {
			return `the folder ${fileName(one.path)}`;
		}
		if (one.start === undefined) {
			return one.path;
		}
		return one.end && one.end !== one.start
			? `${one.path} lines ${one.start} to ${one.end}`
			: `${one.path} line ${one.start}`;
	}

	/**
	 * Things the editor pointed at, put in the composer and nothing sent.
	 *
	 * Appended at the end rather than at the caret: this arrives from a keystroke in the editor, so
	 * there is no caret here to speak of and the end of the half-written question is where a reader
	 * would have put it. The same thing pointed at twice is one pill - pressing the key again on the
	 * same selection is the commonest second press there is - and what went in is announced, since
	 * the box may be scrolled out of sight or the panel only now opening.
	 */
	function stagePinned(parts) {
		const already = promptPinned();
		const added = [];
		for (const one of parts || []) {
			if (!one || !one.uri) {
				continue;
			}
			if (already.some(have => samePointed(have, one)) || added.some(have => samePointed(have, one))) {
				continue;
			}
			added.push(one);
		}
		if (added.length === 0) {
			announce('Already in the message');
			return;
		}
		// Only where it is not here already: the first press brings the panel forward, and a second
		// one must not take the caret off whatever the reader has started typing.
		if (!prompt.contains(document.activeElement)) {
			prompt.focus();
		}
		caretAtEnd();
		for (const one of added) {
			const written = promptText();
			if (written && !/\s$/.test(written)) {
				insertAtCaret(' ');
			}
			// Drawn through the same route the `@` list uses, which is what makes one Ctrl+Z take the
			// pill back and one Backspace take the whole of it.
			insertDrawnAtCaret(arriving(one.folder
				? folderElement(one)
				: one.start !== undefined
					? linesElement(one)
					: mentionElement({ path: one.path, name: fileName(one.path), uri: one.uri, icon: one.icon })));
			const placed = prompt.querySelector('[data-arriving]');
			if (placed) {
				placed.removeAttribute('data-arriving');
				caretAfter(placed);
			}
			insertAtCaret(' ');
		}
		announce(added.length === 1
			? `Added ${pointedWords(added[0])}`
			: `Added ${added.length} things to the message`);
		// The one input path: the draft is saved, the placeholder redrawn and the `@` list closed off
		// this event, and doing any of them by hand here would be a second answer to each. The icons
		// are not among them - they arrive with the pill, because `refreshIcons` runs when the icon
		// font arrives rather than when a pill does.
		prompt.dispatchEvent(new Event('input', { bubbles: true }));
	}

	/** Everything in the box that was pointed at rather than named, in the order it was put there. */
	function promptPinned() {
		const pinned = [];
		for (const one of promptParts()) {
			if (!one.uri) {
				continue;
			}
			if (one.kind === 'lines') {
				pinned.push({ uri: one.uri, path: one.path, start: one.start, end: one.end });
			} else if (one.kind === 'folder') {
				pinned.push({ uri: one.uri, path: one.path, folder: true });
			} else if (one.kind === 'symbol') {
				pinned.push({ uri: one.uri, path: one.path, symbol: one.symbol, ...(one.container ? { container: one.container } : {}), ...(one.line ? { line: one.line } : {}) });
			} else if (one.kind === 'file') {
				pinned.push({ uri: one.uri, path: one.path });
			}
		}
		return pinned;
	}

	function setPrompt(parts) {
		prompt.replaceChildren();
		for (const one of parts || []) {
			if (one.kind === 'command') {
				prompt.append(commandElement(one));
			} else if (one.kind === 'lines') {
				prompt.append(linesElement(one));
			} else if (one.kind === 'folder') {
				prompt.append(folderElement(one));
			} else if (one.kind === 'symbol') {
				prompt.append(symbolElement(one));
			} else if (one.kind === 'file') {
				prompt.append(mentionElement(one));
			} else if (one.kind === 'scope' && SCOPES[one.scope]) {
				// Only a scope this build knows. `scopeElement` would draw any other as `@codebase`,
				// and a draft saved by a newer build would then search the whole workspace unasked.
				prompt.append(scopeElement(one.scope));
			} else if (one.kind === 'text') {
				prompt.append(document.createTextNode(one.text));
			}
			// Anything else is a part written down by a build that knew a kind this one does not.
			// Dropped rather than drawn, because a draft saved by a newer build is not a reason to
			// put the word "undefined" in somebody's message.
		}
		refreshEmpty();
	}

	function clearPrompt() {
		prompt.replaceChildren();
		refreshEmpty();
	}

	function refreshEmpty() {
		prompt.classList.toggle('is-blank', promptText().trim() === '' && promptFiles().length === 0 && !promptHasAnyScope());
		// The placeholder answers the question the empty box raises, and with a picture attached
		// that question has changed: "Ask about this file" is wrong advice next to a screenshot,
		// and it hides the fact that Enter would send perfectly well with no words at all.
		// A background task's conversation says something else, because Enter there continues a task
		// in a folder that is not this one - which is worth saying before somebody presses it.
		prompt.dataset.placeholder = taskPlaceholder
			? taskPlaceholder
			: blueprintTarget
				? `Say what to change in ${blueprintTarget.name}`
				: draftImages.length
				? 'Ask about the image, or just send it'
				: 'Ask about this file';
	}

	function say(text, isError) {
		statusEl.textContent = text || '';
		statusEl.title = text || '';
		statusEl.classList.toggle('is-error', !!isError);
		if (text) {
			announce(text);
		}
	}

	/** Said once, out loud, to whoever is listening. Everything else on screen stays silent. */
	function announce(text) {
		const region = $('announcer');
		region.textContent = '';
		// A live region that is handed the same string twice says nothing the second time.
		setTimeout(() => { region.textContent = text; }, 50);
	}

	// --- drawing a reply ---------------------------------------------------------------------------

	/** One inline run. Everything is textContent: a reply that contains markup is text about markup. */
	function inline(span) {
		if (span.kind === 'code') {
			const code = document.createElement('code');
			code.textContent = span.text;
			return code;
		}
		if (span.kind === 'strong') {
			const strong = document.createElement('strong');
			strong.textContent = span.text;
			return strong;
		}
		if (span.kind === 'emphasis') {
			const em = document.createElement('em');
			em.textContent = span.text;
			return em;
		}
		if (span.kind === 'link') {
			const link = document.createElement('a');
			link.href = span.href;
			link.textContent = span.text;
			return link;
		}
		return document.createTextNode(span.text);
	}

	function spans(target, list) {
		for (const span of list) {
			target.appendChild(inline(span));
		}
		return target;
	}

	function codeBlock(block) {
		const wrap = document.createElement('div');
		wrap.className = `block-code${block.closed ? '' : ' is-open'}`;

		const head = document.createElement('div');
		head.className = 'code-head';
		const lang = document.createElement('span');
		lang.className = 'code-lang';
		// The one language that is not one: a fence that said it was an edit and did not turn out to
		// be one. Saying so is the difference between "here is some code" and "this did not work".
		lang.textContent = block.language === 'nexus-edit' ? 'unfinished edit' : (block.language || 'code');
		const actions = document.createElement('div');
		actions.className = 'code-actions';
		actions.append(
			action('copy', 'Copy this code', button => copyText(block.text).then(() => confirmCopy(button))),
			action('insert', 'Insert at the cursor', () => vscode.postMessage({ type: 'insert', text: block.text })),
		);
		head.append(lang, actions);

		const pre = document.createElement('pre');
		const code = document.createElement('code');
		// Coloured once the fence has stopped growing; until then it is text, and stays text as it
		// is appended to. Every piece goes in as textContent, so a reply about markup is still text
		// about markup.
		if (block.tokens && block.tokens.length) {
			for (const token of block.tokens) {
				if (token.kind === 'plain') {
					code.appendChild(document.createTextNode(token.text));
					continue;
				}
				const piece = document.createElement('span');
				piece.className = `tok-${token.kind}`;
				piece.textContent = token.text;
				code.appendChild(piece);
			}
		} else {
			code.textContent = block.text;
		}
		pre.appendChild(code);
		wrap.append(head, pre);
		return wrap;
	}

	/**
	 * A change to a file, drawn as something to do rather than something to read. What it will do is
	 * on it - which file, how many lines out and in, and the lines themselves - because the whole
	 * point of the mode that proposes rather than applies is that you can see it before it happens.
	 */
	function editCard(block, at, status) {
		const state = (status && status.state) || 'proposed';
		const card = document.createElement('div');
		card.className = `block-edit is-${state}`;
		card.dataset.block = String(at);

		const head = document.createElement('div');
		head.className = 'edit-head';
		head.append(glyph('edit'), text('edit-path', block.path));
		const removed = block.search ? block.search.split('\n').length : 0;
		const added = block.replace ? block.replace.split('\n').length : 0;
		const counts = document.createElement('span');
		counts.className = 'edit-counts';
		if (removed) {
			counts.append(text('edit-out', `-${removed}`));
		}
		if (added) {
			counts.append(text('edit-in', `+${added}`));
		}
		head.append(counts);
		card.append(head);

		const diff = document.createElement('pre');
		diff.className = 'edit-diff';
		for (const line of block.search ? block.search.split('\n') : []) {
			diff.append(diffLine('out', line));
		}
		for (const line of block.replace ? block.replace.split('\n') : []) {
			diff.append(diffLine('in', line));
		}
		card.append(diff);

		card.append(editFoot(state, status));
		return card;
	}

	/**
	 * One tool call, from the question to the answer.
	 *
	 * The arguments are shown in full and never behind a disclosure while the decision is pending.
	 * That is the whole point of the card: the protocol says a client should show a tool's inputs
	 * before it runs, and a truncated argument is exactly how a path somebody slipped into a
	 * description gets approved. Long ones scroll; they are not shortened.
	 */
	function toolCard(call) {
		const card = document.createElement('div');
		card.className = `block-tool is-${call.state}`;
		card.dataset.call = call.id;

		const head = document.createElement('div');
		head.className = 'tool-head';
		head.append(glyph('tools'), text('tool-name', call.tool || call.name));
		if (call.serverName) {
			head.append(text('tool-server', call.serverName));
		}
		head.append(text('tool-state', toolWord(call.state)));
		card.append(head);

		if (call.state === 'awaiting' || call.state === 'running') {
			const args = document.createElement('pre');
			args.className = 'tool-args';
			args.textContent = call.inputText || '{}';
			card.append(args);
		}

		if (call.rug) {
			const band = document.createElement('div');
			band.className = 'tool-rug';
			band.append(glyph('close'), document.createTextNode(`This tool is not what you allowed: ${call.rug}`));
			card.append(band);
		}

		card.append(toolFoot(call));
		return card;
	}

	function toolWord(state) {
		return {
			awaiting: 'waiting for you',
			running: 'running',
			done: 'answered',
			failed: 'failed',
			denied: 'not allowed',
			cancelled: 'stopped',
			stale: 'out of date',
		}[state] || state;
	}

	/** What is left to decide about this call, or what came of it. */
	function toolFoot(call) {
		const foot = document.createElement('div');
		foot.className = 'tool-foot';

		if (call.state === 'awaiting') {
			const allow = document.createElement('button');
			allow.className = 'filled';
			allow.type = 'button';
			allow.textContent = 'Allow';
			allow.dataset.tool = 'allow';
			const always = document.createElement('button');
			always.className = 'ghost';
			always.type = 'button';
			always.textContent = 'Always allow';
			always.dataset.tool = 'always';
			const deny = document.createElement('button');
			deny.className = 'ghost';
			deny.type = 'button';
			deny.textContent = 'Deny';
			deny.dataset.tool = 'deny';
			foot.append(allow, always, deny);
			if (call.because) {
				foot.append(text('tool-why', call.because));
			}
			return foot;
		}

		if (call.state === 'running') {
			foot.append(text('tool-why', call.because || 'Working...'));
			return foot;
		}

		// The head already carries the state, so the foot carries what came of it: how much there
		// was, and - where they differ - how much of it the model was actually shown.
		foot.append(glyph(call.state === 'done' ? 'check' : 'close', 'tool-mark'));
		foot.append(text('tool-said', call.because || toolWord(call.state)));
		// What the tool said, and - where they differ - what the model was actually given. A reader
		// debugging a wrong answer must not be reading text the model never had.
		if (call.output) {
			const details = document.createElement('details');
			details.className = 'tool-result';
			const summary = document.createElement('summary');
			summary.textContent = 'What it said';
			const body = document.createElement('pre');
			body.className = 'tool-output';
			body.textContent = call.output;
			details.append(summary, body);
			foot.append(details);
		}
		return foot;
	}

	/** The calls an answer made, drawn under it in the order they happened. */
	function toolStrip(calls) {
		const strip = document.createElement('div');
		strip.className = 'tool-strip';
		for (const call of calls) {
			strip.append(toolCard(call));
		}
		return strip;
	}

	/** The sign in a gutter of its own, so the code keeps the indentation it has in the file. */
	function diffLine(kind, line) {
		const row = document.createElement('span');
		row.className = `edit-line is-${kind}`;
		row.append(text('edit-sign', kind === 'out' ? '-' : '+'), document.createTextNode(line));
		return row;
	}

	/** What is left to decide about this edit, or what was decided. */
	function editFoot(state, status) {
		const foot = document.createElement('div');
		foot.className = 'edit-foot';
		const because = (status && status.because) || '';

		if (state === 'proposed' || state === 'held') {
			const apply = document.createElement('button');
			apply.className = 'filled';
			apply.type = 'button';
			apply.textContent = 'Apply';
			apply.dataset.edit = 'apply';
			const discard = document.createElement('button');
			discard.className = 'ghost';
			discard.type = 'button';
			discard.textContent = 'Discard';
			discard.dataset.edit = 'discard';
			foot.append(apply, discard);
			// Only where there could be a graph at all, which is decided on the other side: this is a
			// question about the file and the panel draws rather than decides. It answers the change
			// nowhere - it opens the same change on the Blueprint canvas, and the answer given there
			// comes back through the very buttons beside this one.
			if (status && status.graphable) {
				const graph = document.createElement('button');
				graph.className = 'ghost';
				graph.type = 'button';
				graph.textContent = 'Show as graph';
				graph.title = 'See this as a difference between two drawings of the function';
				graph.dataset.edit = 'graph';
				foot.append(graph);
			}
			if (because) {
				foot.append(text('edit-why', state === 'held' ? `Held: ${because}` : because));
			}
			return foot;
		}

		const said = {
			applied: 'Applied',
			discarded: 'Discarded',
			refused: 'Not applied',
			failed: 'Could not be applied',
		}[state] || 'Applied';
		foot.append(glyph(state === 'applied' ? 'check' : 'close', 'edit-mark'), text('edit-said', said));
		if (because) {
			foot.append(text('edit-why', because));
		}
		if (state === 'applied' && status && status.loose) {
			foot.append(text('edit-why', 'matched apart from whitespace'));
		}
		return foot;
	}

	function blockElement(block, at, status) {
		switch (block.kind) {
			case 'heading': {
				const heading = document.createElement('div');
				heading.className = `block-heading level-${block.level}`;
				heading.setAttribute('role', 'heading');
				heading.setAttribute('aria-level', String(Math.min(6, block.level + 2)));
				return spans(heading, block.spans);
			}
			case 'list': {
				const list = document.createElement(block.ordered ? 'ol' : 'ul');
				list.className = 'block-list';
				for (const item of block.items) {
					list.appendChild(spans(document.createElement('li'), item));
				}
				return list;
			}
			case 'quote':
				return spans(Object.assign(document.createElement('div'), { className: 'block-quote' }), block.spans);
			case 'rule':
				return Object.assign(document.createElement('hr'), { className: 'block-rule' });
			case 'code':
				return codeBlock(block);
			case 'edit':
				return editCard(block, at, status);
			default:
				return spans(Object.assign(document.createElement('div'), { className: 'block-paragraph' }), block.spans);
		}
	}

	/**
	 * Replaces the blocks from `from` onwards and leaves everything before it alone. A reply grows
	 * at its end, so this redraws one paragraph rather than the whole answer several times a second
	 * - which is also what keeps a selection inside an earlier paragraph from being thrown away.
	 */
	function drawBlocks(body, from, blocks, animate, edits) {
		while (body.children.length > from) {
			body.removeChild(body.lastChild);
		}
		blocks.forEach((block, at) => {
			const element = blockElement(block, from + at, edits && edits[from + at]);
			// The last block is the one still being written, and it is redrawn several times a
			// second. Fading it in each time is a strobe, not an arrival, so only the ones behind
			// it - which are finished - animate.
			if (animate && at < blocks.length - 1) {
				element.classList.add('block-new');
				element.addEventListener('animationend', () => element.classList.remove('block-new'), { once: true });
			}
			body.appendChild(element);
		});
	}

	function action(name, title, run) {
		const button = document.createElement('button');
		button.className = 'ghost';
		button.type = 'button';
		button.title = title;
		button.setAttribute('aria-label', title);
		button.append(glyph(name, `glyph-${name}`));
		if (name === 'copy') {
			button.append(glyph('check', 'glyph-check'));
		}
		button.addEventListener('click', () => run(button));
		return button;
	}

	function copyText(text) {
		return navigator.clipboard.writeText(text).catch(() => say('The clipboard would not take it', true));
	}

	/** A tick held for a moment, because a copy with no answer is a copy you do twice. */
	function confirmCopy(button) {
		button.classList.add('is-done');
		setTimeout(() => button.classList.remove('is-done'), 1200);
	}

	// --- how the answer came about -----------------------------------------------------------------

	function trailElement(steps) {
		const trail = document.createElement('div');
		trail.className = 'trail';
		steps.forEach((step, at) => trail.appendChild(stepRow(step, at)));
		return trail;
	}

	function detailOf(step) {
		if (step.detail) {
			return step.detail;
		}
		return step.items && step.items.length ? step.items.join('\n') : '';
	}

	function stepRow(step, at) {
		const row = document.createElement('div');
		row.className = `step step-${step.kind} is-${step.state}`;
		row.dataset.step = String(at);

		const body = detailOf(step);
		const head = document.createElement(body ? 'button' : 'div');
		head.className = 'step-head';
		if (body) {
			/** @type {HTMLButtonElement} */ (head).type = 'button';
			head.setAttribute('aria-expanded', 'false');
		}
		head.append(dot());
		head.append(text('step-label', step.label));
		if (typeof step.ms === 'number') {
			head.append(text('step-time', took(step.ms)));
		}
		if (body) {
			head.append(glyph('chevron', 'step-chevron'));
		}
		row.append(head);

		// What the agent's browser showed after this step, for the reader. Outside the head, which
		// is a button of its own: a picture with its own click inside a button is two controls in
		// one, which is what a screen reader lands on as one. The box has its shape before the
		// bytes arrive, so nothing below it moves when they do.
		if (step.image) {
			row.append(figureOf(step.image));
		}

		if (body) {
			const detail = document.createElement('div');
			detail.hidden = true;
			if (step.rows && step.rows.length) {
				// What the page logged, as rows with a mark each, rather than a block of text in a
				// `pre`. The mark is a shape; only the error mark takes a hue.
				detail.className = 'step-detail is-console';
				for (const one of step.rows) {
					detail.append(consoleRow(one));
				}
			} else {
				detail.className = step.items && !step.detail ? 'step-detail is-list' : 'step-detail';
				detail.textContent = body;
			}
			row.append(detail);
			if (expandThoughts && step.state === 'running' && step.kind === 'thought') {
				openStep(row, true);
			}
		}
		return row;
	}

	/** A picture on a row: a button around the picture, or a word where the copy is gone. */
	function figureOf(image) {
		const figure = document.createElement('div');
		figure.className = 'step-figure';
		if (!image.url) {
			figure.append(text('step-figure-missing', 'picture no longer here'));
			return figure;
		}
		const button = document.createElement('button');
		button.type = 'button';
		button.className = 'step-figure-open';
		button.dataset.figure = image.id;
		button.title = 'Open full size';
		button.setAttribute('aria-label', `${image.alt}. Open full size.`);
		const picture = document.createElement('img');
		picture.src = image.url;
		picture.alt = '';
		picture.decoding = 'async';
		button.append(picture);
		figure.append(button);
		return figure;
	}

	/** One line the page logged: a mark, the text, and where it was said, muted, at the end. */
	function consoleRow(one) {
		const row = document.createElement('div');
		row.className = `console-row is-${one.mark}`;
		const mark = document.createElement('span');
		mark.className = 'console-mark';
		mark.setAttribute('aria-hidden', 'true');
		if (one.mark === 'error') {
			mark.append(glyph('close'));
		} else if (one.mark === 'warning') {
			mark.append(glyph('warn'));
		}
		row.append(mark, text('console-text', one.text));
		if (one.where) {
			row.append(text('console-where', one.where));
		}
		// What a screen reader hears, since the mark is a drawing.
		row.setAttribute('aria-label', `${one.mark}: ${one.text}${one.where ? ` at ${one.where}` : ''}`);
		return row;
	}

	function dot() {
		const mark = document.createElement('span');
		mark.className = 'step-dot';
		mark.setAttribute('aria-hidden', 'true');
		return mark;
	}

	function openStep(row, open) {
		const head = row.querySelector('.step-head');
		const detail = row.querySelector('.step-detail');
		if (!head || !detail) {
			return;
		}
		row.classList.toggle('is-open', open);
		head.setAttribute('aria-expanded', String(open));
		/** @type {HTMLElement} */ (detail).hidden = !open;
	}

	function took(ms) {
		return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
	}

	function drawSteps(host, from, steps) {
		while (host.children.length > from) {
			host.removeChild(host.lastChild);
		}
		steps.forEach((step, at) => host.appendChild(stepRow(step, from + at)));
	}

	function trailOf(index) {
		const host = transcript.querySelector(`.message[data-index="${index}"]`);
		if (!host) {
			return null;
		}
		const existing = host.querySelector('.trail');
		if (existing) {
			return existing;
		}
		const trail = trailElement([]);
		host.insertBefore(trail, host.firstChild);
		return trail;
	}

	transcript.addEventListener('click', event => {
		const target = event.target;
		const head = target instanceof Element ? target.closest('.step-head') : null;
		if (!(head instanceof HTMLElement) || head.tagName !== 'BUTTON') {
			return;
		}
		const row = head.closest('.step');
		if (row instanceof HTMLElement) {
			openStep(row, !row.classList.contains('is-open'));
		}
	});

	// --- messages ------------------------------------------------------------------------------------

	/**
	 * A question as it was typed. One that ran a command shows the command as the pill it was in the
	 * composer - but only where the extension says it ran one, never by spotting a leading slash
	 * here, or `/usr/bin is missing` would be drawn as a command that does not exist.
	 */
	function drawQuestion(body, entry) {
		const typed = String(entry.text || '');
		const name = entry.command && entry.command.name;
		const lead = typed.trimStart();
		if (name && lead.slice(0, name.length + 1).toLowerCase() === `/${name}`) {
			body.replaceChildren(commandElement({ name, from: entry.command.from }), document.createTextNode(lead.slice(name.length + 1)));
			return;
		}
		body.textContent = typed;
	}

	function addMessage(entry, index) {
		const element = document.createElement('article');
		element.className = `message ${entry.role}`;
		element.dataset.index = String(index);

		const body = document.createElement('div');
		body.className = 'body';
		element.appendChild(body);

		if (entry.role === 'user') {
			// Above the words, as they were in the composer. A question about a screenshot reads
			// from the picture down.
			if (entry.images && entry.images.length) {
				element.insertBefore(imageRow(entry.images), body);
			}
			drawQuestion(body, entry);
			// What did not go the way the command asked - a mode the panel was not in, a model that
			// is not here - said under the question, because the trail can be switched off.
			if (entry.command && entry.command.note) {
				element.appendChild(quietLine(entry.command.note));
			}
			if ((entry.attached && entry.attached.length) || (entry.left && entry.left.length) || (entry.unread && entry.unread.length)) {
				element.appendChild(contextNote(entry.attached || [], entry.left, entry.unread));
			}
			element.appendChild(questionFoot(index, entry.checkpoint));
		} else {
			if (entry.steps && entry.steps.length) {
				element.insertBefore(trailElement(entry.steps), body);
			}
			drawBlocks(body, 0, entry.blocks || [], false, entry.edits);
			// Why an answer is short, or absent, is part of the answer. Drawn from what is stored
			// rather than tacked on when it happens, so it is still there after the panel is rebuilt.
			if (entry.error) {
				body.appendChild(errorLine(entry.error));
			} else if (!entry.text && entry.stopped) {
				body.appendChild(quietLine('Stopped before it said anything.'));
			} else if (!entry.text && entry.done) {
				body.appendChild(quietLine('The model returned nothing.'));
			}
			if (entry.tests) {
				body.appendChild(testsLine(entry.tests));
			}
			if (entry.calls && entry.calls.length) {
				element.appendChild(toolStrip(entry.calls));
			}
			// A reply still arriving has nothing worth copying and nothing to say about itself yet.
			if (entry.text || entry.error || entry.done) {
				element.appendChild(foot(entry, index));
			}
		}

		transcript.appendChild(element);
		return { element, body };
	}

	/**
	 * The one control on a question: put the files back to how they were before it was asked.
	 *
	 * On the question rather than on the answer, because that is what it means - the world as it was
	 * before this was asked - and there is one of them rather than one per answer, because undoing
	 * an answer from the middle has to put back everything after it too, which is the same operation
	 * under a different name. Never hidden until hover: the panel's own rule, and a control that
	 * exists only under a pointer cannot be reached from a keyboard.
	 *
	 * Drawn on every question and disabled where there is nothing to put back, rather than appearing
	 * and disappearing as the files move under it: a control that comes and goes is one nobody
	 * learns the position of.
	 */
	function questionFoot(index, state) {
		const row = document.createElement('div');
		row.className = 'question-foot';
		const button = document.createElement('button');
		button.className = 'ghost';
		button.type = 'button';
		button.dataset.undo = String(index);
		const can = !!(state && state.restorable);
		const label = can
			? 'Undo the changes made from this message onwards'
			: 'There is nothing to put back from this message';
		button.title = label;
		button.setAttribute('aria-label', label);
		button.disabled = !can;
		button.append(glyph('undo'));
		row.append(button);
		return row;
	}

	function contextNote(attached, left, unread) {
		const note = document.createElement('div');
		note.className = 'context-note';
		note.append(glyph('insert'), document.createTextNode(attached.length ? `sent with ${attached.join(', ')}` : 'sent with nothing attached'));
		// What did not fit is the difference between an edit that lands and one that quotes lines
		// from nowhere, so it is said rather than left for the reader to work out from the answer.
		if (left && left.length) {
			note.append(text('context-left', `${left.join(', ')} did not fit`));
		}
		// And a separate line, because "did not fit" and "is not there any more" are different things
		// to tell somebody: a pill the reader placed on a file that has since gone, or on lines that
		// no longer exist, would otherwise be the one thing in this box that says nothing at all.
		if (unread && unread.length) {
			// Not "could not be read": that is right for a file that has gone and wrong for a range of
			// blank lines or a folder with nothing worth sending in it, and the wrong one is a sentence
			// somebody would act on. This is true of all three.
			note.append(text('context-unread', `nothing was read from ${unread.join(', ')}`));
		}
		return note;
	}

	function errorLine(text) {
		// Whatever did arrive stays: an answer cut short is still most of an answer, and throwing it
		// away to show a message is the thing every chat panel gets wrong.
		const line = document.createElement('div');
		line.className = 'block-paragraph block-error';
		line.append(glyph('close'), document.createTextNode(text));
		return line;
	}

	/**
	 * What became of the project's tests, under the answer that changed something.
	 *
	 * Under the answer and not only in the trail, because the trail can be switched off and this is
	 * the one line that says whether "fixed it" was ever checked. The words are the extension's: what
	 * "not run after the last change" is called is not the panel's decision, like every other
	 * sentence in here.
	 */
	function testsLine(tests) {
		const box = document.createElement('div');
		box.className = `tests-note is-${tests.tone || 'unproven'}`;
		const said = document.createElement('div');
		said.className = 'tests-said';
		// What the tone means was decided extension-side; this only draws it.
		said.append(glyph(tests.tone === 'good' ? 'check' : tests.tone === 'bad' ? 'close' : 'warn'), text('', tests.text));
		box.appendChild(said);
		// Its own line, in its own colour: not whether the tests pass, but what was done to them on
		// the way - which is the one thing nobody should have to go looking for.
		if (tests.warning) {
			const warned = document.createElement('div');
			warned.className = 'tests-warning';
			warned.append(glyph('warn'), text('', tests.warning));
			box.appendChild(warned);
		}
		return box;
	}

	function quietLine(text) {
		const line = document.createElement('div');
		line.className = 'block-paragraph quiet';
		line.textContent = text;
		return line;
	}

	function foot(entry, index) {
		const row = document.createElement('div');
		row.className = 'message-foot';

		const copy = action('copy', 'Copy this reply', button => {
			copyText(entry.text).then(() => confirmCopy(button));
		});
		row.append(copy);
		row.append(action('retry', 'Ask again', () => retry(index)));

		// What this answer used, and - only where somebody publishes a price for the model that
		// gave it - what that came to. Both the words and the decision to say them at all are made
		// in `pure/usage.ts`; there is nothing to work out here.
		if (entry.usage && entry.usage.text) {
			const stats = document.createElement('span');
			stats.className = `message-stats${entry.usage.over ? ' is-over' : ''}`;
			stats.textContent = entry.usage.text;
			// The line is punctuation to a screen reader - a middle dot, an up arrow, a dollar sign
			// - so what is said is a sentence, on the same rule the changes row already follows.
			stats.setAttribute('aria-label', entry.usage.said);
			stats.title = entry.usage.said;
			row.append(stats);
		}
		return row;
	}

	function render() {
		transcript.querySelectorAll('.message').forEach(element => element.remove());
		messages.forEach((entry, index) => addMessage(entry, index));
		document.body.classList.toggle('is-empty', messages.length === 0);
		stick();
	}

	/**
	 * Ask that question again. The extension owns the conversation, so it does the dropping: doing
	 * it here would leave the drawing shorter than the transcript the model is still being told
	 * about, and the next `restore` would put the rejected answer back.
	 */
	function retry(index) {
		if (working) {
			say('Wait for this answer, or stop it first', true);
			return;
		}
		vscode.postMessage({ type: 'retry', index });
	}

	// --- asking ----------------------------------------------------------------------------------------

	/**
	 * Sends the question. The exchange itself is not drawn here: the extension owns the transcript
	 * and answers with `begin`, so there is only ever one account of what was asked.
	 */
	function ask(text, attachedOverride, filesOverride) {
		const trimmed = text.trim();
		// A screenshot with no words is a real question - "look at this" is the whole of what a
		// reader means by pasting one - so the pictures count as something to send. The model is
		// told in as many words that there is an image and that it is what the question is about;
		// that sentence is built extension-side, in `imageNote`.
		// Aimed at a function on the Blueprint, a message is an instruction, and a picture is not one.
		if (blueprintTarget && !trimmed && !working) {
			say(`Say what to change in ${blueprintTarget.name}`, true);
			return;
		}
		if ((!trimmed && draftImages.length === 0) || working || !current) {
			if (!current) {
				say(models.length ? 'Choose a model first' : 'Install a model first', true);
			}
			return;
		}
		const attached = attachedOverride || attachments.filter(one => !one.off).map(one => one.id);
		const files = filesOverride || promptFiles();
		// Read before `clearPrompt`, like the files beside them, or the box is empty by the time they
		// would have been asked for.
		const pointedAt = promptPinned();
		const scopes = scopeFlags();
		clearPrompt();
		setWorking(true);
		say('', false);
		// Sending is a deliberate act: it means "show me the answer", so the view goes back to where
		// the answer will appear even if the reader had scrolled up to read something else.
		atBottom = true;
		document.body.classList.remove('is-adrift');
		save();
		vscode.postMessage({ type: 'chat', model: current, text: trimmed, attachments: attached, named: files, pinned: pointedAt, ...scopes });
	}

	/**
	 * The extension has taken the question. Only the new exchange is drawn: rebuilding the whole
	 * transcript would throw away the reader's selection and, inside a log, read the entire
	 * conversation out again.
	 */
	function begin(message) {
		messages.push({ role: 'user', text: message.text, attached: [], images: message.images || [], command: message.command });
		messages.push({ role: 'assistant', text: '', blocks: [], model: message.model });
		document.body.classList.remove('is-empty');
		addMessage(messages[messages.length - 2], messages.length - 2);
		addMessage(messages[messages.length - 1], messages.length - 1);

		const element = /** @type {HTMLElement} */ (transcript.querySelector('.message:last-child'));
		live = {
			element,
			body: /** @type {HTMLElement} */ (element.querySelector('.body')),
			question: /** @type {HTMLElement} */ (element.previousElementSibling),
			index: messages.length - 1,
		};
		live.body.replaceChildren(thinking());
		setWorking(true);
		stick();
	}

	function thinking() {
		const dots = document.createElement('span');
		dots.className = 'thinking';
		dots.setAttribute('aria-label', 'Working');
		dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
		return dots;
	}

	/**
	 * Focus is only moved when the reader put it in the panel themselves. Pulling it into the box
	 * every time a reply finishes takes it out of whatever they had moved on to - and the panel is
	 * often not even the window they are looking at.
	 */
	function setWorking(value) {
		working = value;
		document.body.classList.toggle('is-working', value);
		sendButton.hidden = value;
		stopButton.hidden = !value;
		drawSendGroup();
		if (!value && document.activeElement && document.body.contains(document.activeElement)
			&& document.activeElement !== document.body) {
			return;
		}
		if (!value && ours(document.activeElement)) {
			prompt.focus();
		}
	}

	/**
	 * The caret beside Send says what a press does: open the two ways to send, or - while an answer
	 * streams and Send is gone - hand the sentence to a task at once, as the button always did.
	 */
	function drawSendGroup() {
		const alone = sendButton.hidden;
		backgroundButton.title = alone ? `Run in the background (${BACKGROUND_KEY})` : 'More ways to send';
		backgroundButton.setAttribute('aria-label', backgroundButton.title);
		if (alone) {
			closeSendMenu();
			backgroundButton.removeAttribute('aria-haspopup');
			backgroundButton.removeAttribute('aria-controls');
			backgroundButton.removeAttribute('aria-expanded');
		} else {
			backgroundButton.setAttribute('aria-haspopup', 'menu');
			backgroundButton.setAttribute('aria-controls', 'send-menu');
			backgroundButton.setAttribute('aria-expanded', String(!sendMenu.hidden));
		}
	}

	function openSendMenu() {
		closeAddMenu();
		closeModes();
		closePicker();
		sendMenu.hidden = false;
		backgroundButton.setAttribute('aria-expanded', 'true');
		fitMenu(sendMenu);
		menuRows(sendMenu)[0]?.focus();
	}

	function closeSendMenu() {
		sendMenu.hidden = true;
		if (backgroundButton.hasAttribute('aria-haspopup')) {
			backgroundButton.setAttribute('aria-expanded', 'false');
		}
	}

	/** True when the focus is inside this panel, or has been lost to the body by a redraw. */
	function ours(element) {
		return !element || element === document.body;
	}

	// --- staying at the bottom ---------------------------------------------------------------------------

	function stick() {
		if (atBottom) {
			transcript.scrollTop = transcript.scrollHeight;
		}
	}

	transcript.addEventListener('scroll', () => {
		const distance = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
		atBottom = distance < 24;
		document.body.classList.toggle('is-adrift', !atBottom && messages.length > 0);
	});

	toBottom.addEventListener('click', () => {
		atBottom = true;
		document.body.classList.remove('is-adrift');
		// The browser's own smooth scroll hears neither reduce-motion switch, so it is asked for only
		// where things may move.
		transcript.scrollTo({ top: transcript.scrollHeight, behavior: /** @type {any} */ (window).nexusMotion?.enabled() ? 'smooth' : 'auto' });
	});

	// --- attachments -------------------------------------------------------------------------------------

	/**
	 * The icons the editor has named for the files it offers, by path. Kept because the chips are
	 * redrawn every time the cursor moves, and a chip that asked again each time would flick from
	 * the letters of its extension to its icon and back.
	 */
	const offeredIcons = new Map();

	/** What an offered part is, drawn as the one mark that says so at 12px in a monochrome theme. */
	function offeredMark(part) {
		if (part.id === 'file') {
			// Not read out: the icon theme's glyph is a private-use character and the letters say
			// what the name beside them already says.
			const mark = kindMark(fileName(part.label), offeredIcons.get(part.label));
			mark.setAttribute('aria-hidden', 'true');
			return mark;
		}
		return glyph(part.id === 'function' ? 'fn' : part.id === 'workspace' ? 'graph' : part.id === 'selection' ? 'code' : 'file');
	}

	/**
	 * The chip naming the function on the Blueprint the conversation is changing. Not one of the
	 * offered chips that switch on and off: aimed at a function, a message is a request for changes
	 * to it, so the chip says so plainly and its cross is the way back to talking about the code.
	 */
	function drawBlueprintTarget(target) {
		blueprintTarget = target || undefined;
		blueprintTargetEl.replaceChildren();
		blueprintTargetEl.hidden = !blueprintTarget;
		document.body.classList.toggle('is-blueprinting', !!blueprintTarget);
		if (blueprintTarget) {
			const chip = document.createElement('span');
			chip.className = 'chip is-blueprint';
			chip.title = `Every message is a change to ${blueprintTarget.name} in ${blueprintTarget.path}, proposed on the Blueprint for you to review`;
			const drop = document.createElement('button');
			drop.type = 'button';
			drop.className = 'chip-drop';
			drop.title = 'Stop changing this function and talk about the code again';
			drop.setAttribute('aria-label', `Stop changing ${blueprintTarget.name}`);
			drop.append(glyph('close'));
			drop.addEventListener('click', () => {
				vscode.postMessage({ type: 'dropBlueprintTarget' });
				prompt.focus();
			});
			chip.append(glyph('blueprint'), text('chip-label', `Blueprint · ${blueprintTarget.name}`), drop);
			blueprintTargetEl.append(chip);
		}
		refreshEmpty();
	}

	/**
	 * What the editor will hand over, before it is handed over. Each chip is its own switch: one
	 * press leaves it out, one more takes it back. A file is named by its name alone - the path is on
	 * the chip's tooltip - because the row has a picture or two to share with it at 170px.
	 */
	function drawAttachments() {
		// Redrawn whenever the cursor moves, so a chip that had the focus keeps it by what it is.
		const focused = attachmentsEl.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.part : undefined;
		attachmentsEl.replaceChildren();
		attachmentsEl.hidden = attachments.length === 0;
		const unknown = [];
		for (const part of attachments) {
			const chip = document.createElement('button');
			chip.type = 'button';
			chip.className = `chip is-offered${part.off ? ' is-off' : ''}`;
			chip.dataset.part = part.id;
			chip.setAttribute('aria-pressed', String(!part.off));
			const what = part.detail || part.label;
			chip.title = part.off ? `Left out: ${what}. Click to add it back` : `Sent with this message: ${what}. Click to leave it out`;
			chip.append(part.off ? glyph('eyeOff') : offeredMark(part), text('chip-label', part.id === 'file' ? fileName(part.label) : part.label));
			chip.addEventListener('click', () => {
				part.off = !part.off;
				drawAttachments();
			});
			attachmentsEl.append(chip);
			if (part.id === focused) {
				chip.focus();
			}
			if (part.id === 'file' && !offeredIcons.has(part.label)) {
				unknown.push(part.label);
				// Asked once. A file the theme has nothing for comes back with no entry at all, and
				// asking again on every redraw would be a message per keystroke about nothing.
				offeredIcons.set(part.label, null);
			}
		}
		if (unknown.length) {
			vscode.postMessage({ type: 'icons', paths: unknown });
		}
	}

	// --- pictures ----------------------------------------------------------------------------------------

	/**
	 * One picture, drawn as a chip.
	 *
	 * The same element in the composer and in the transcript, because it is the same thing at two
	 * moments: what is about to be asked about, and what was. In the composer it is one more thing
	 * going with the message, so it is drawn the size of the chips beside it - its thumbnail where a
	 * file has its icon, its name, and a way to take it off. On a question already sent it is the
	 * record of what was asked about, the thumbnail alone and large enough to recognise.
	 */
	function imageChip(one, removable) {
		const chip = document.createElement('span');
		chip.className = removable ? 'image-chip is-compact' : 'image-chip';
		if (!removable) {
			chip.setAttribute('role', 'listitem');
		}
		const detail = one.size ? `${one.name} · ${one.size}` : one.name;
		chip.title = detail;

		if (one.url) {
			const shown = document.createElement('img');
			shown.src = one.url;
			// The name rather than a description of the picture: nothing here has looked at it, and
			// an alt text that guessed would be a caption this panel invented. In the composer the
			// name is written beside it, so the picture itself says nothing, or it is heard twice.
			shown.alt = removable ? '' : one.name;
			chip.append(shown);
		} else {
			// The copy is gone - swept, or the storage folder was cleared. Said rather than drawn as
			// a broken image, because a broken image reads as the panel failing rather than as a
			// picture that is genuinely no longer here.
			const missing = text('image-missing', 'no longer here');
			missing.prepend(glyph('image'));
			chip.append(missing);
			chip.classList.add('is-missing');
		}

		if (removable) {
			if (one.url) {
				chip.append(text('chip-label', one.name));
			}
			const drop = document.createElement('button');
			drop.className = 'ghost chip-drop';
			drop.type = 'button';
			drop.title = `Remove ${one.name}`;
			drop.setAttribute('aria-label', drop.title);
			drop.append(glyph('close'));
			drop.addEventListener('click', () => {
				vscode.postMessage({ type: 'dropImage', id: one.id });
				// The chip is about to go, and the focus with it; the box is where it belongs next.
				prompt.focus();
			});
			chip.append(drop);
		}
		return chip;
	}

	/** The pictures on a question that has already been asked. */
	function imageRow(images) {
		const row = document.createElement('div');
		row.className = 'image-row';
		row.setAttribute('role', 'list');
		for (const one of images) {
			row.append(imageChip(one, false));
		}
		return row;
	}

	function drawImages() {
		imagesEl.replaceChildren();
		imagesEl.hidden = draftImages.length === 0;
		for (const one of draftImages) {
			imagesEl.append(imageChip(one, true));
		}
		// Said here, above the composer, and not after the question has gone out: this is the last
		// moment at which picking a different model is still free.
		const blind = !!blindTo && draftImages.length > 0;
		imagesBlind.hidden = !blind;
		imagesBlind.textContent = blind ? blindTo : '';
		refreshEmpty();
	}

	/**
	 * Takes pictures off a paste, a drop or the file dialog.
	 *
	 * Everything is handed to the extension, which decides: this is the drawing layer, and the rules
	 * about what an image may be live in `pure/images.ts` where they can be tested. What is done
	 * here is the one thing that cannot be done there - decoding and scaling a picture, which needs
	 * a decoder, and the page is the only place in this product that has one.
	 */
	async function takeImages(files) {
		// Filtered against the types the extension will accept, not against `image/*`. Those are not
		// the same set: `image/svg+xml`, `image/bmp` and `image/heic` all pass an `image/` test and
		// none of them can be read by any model here. Left wider, a big BMP was silently *accepted*
		// - because anything over the edge limit is re-encoded to PNG on its way out, so the bytes
		// the extension sniffed were a PNG - while a small one was correctly refused.
		//
		// An empty type is let through rather than filtered out: a file dragged from some file
		// managers arrives with none at all, and the bytes on the other side are what decide.
		if (imageLimits.enabled === false) {
			return;
		}
		const types = imageLimits.types || [];
		const wanted = [...files].filter(file => file && (!file.type || types.includes(file.type.toLowerCase())));
		if (wanted.length === 0) {
			// Said, not swallowed. The drop handler has already taken the event away from the
			// editor, so a `.ts` file dropped on the composer would otherwise do nothing at all and
			// give no reason - which reads as the panel being broken.
			say('That is not an image any of these models can read. PNG, JPEG, WebP and GIF are.', true);
			return;
		}
		// The extension decides how many may be attached and says so in its own words; this only
		// stops a stray drop of forty screenshots from posting forty of them to be refused one at a
		// time. One past the limit is deliberately still sent, so the reader is told once, in the
		// sentence that lives in `pure/images.ts` - rather than in a second copy of it written here.
		const room = Math.max(0, imageLimits.most - draftImages.length) + 1;
		for (const file of wanted.slice(0, room)) {
			const url = await readyToSend(file);
			if (!url) {
				say('That image could not be read.', true);
				continue;
			}
			vscode.postMessage({ type: 'attachImage', name: file.name || '', url });
		}
	}

	/**
	 * The picture as it should go out: untouched where it is already small enough, scaled where it
	 * is not.
	 *
	 * Untouched is the important half. A screenshot that already fits is sent byte for byte, which
	 * keeps its real type and its real pixels; re-encoding everything through a canvas would turn
	 * every PNG of text into a slightly softer PNG of text for no reason, and would flatten an
	 * animated GIF that nobody asked us to flatten.
	 */
	async function readyToSend(file) {
		const url = await asDataUrl(file);
		if (!url) {
			return undefined;
		}
		try {
			const bitmap = await createImageBitmap(file);
			const edge = Math.max(bitmap.width, bitmap.height);
			if (edge <= imageLimits.mostEdge && bytesIn(url) <= imageLimits.mostBytes) {
				bitmap.close();
				return url;
			}
			const scaled = scaleDown(bitmap, Math.min(1, imageLimits.mostEdge / edge));
			bitmap.close();
			// Scaling down is not the same as making smaller, and this is not a rare case. Measured:
			// a 3024x1890 screenshot of a terminal is 0.33 MB as PNG and 0.42 MB after resampling to
			// 1568x980; a photograph of the same size went 1.54 MB to 4.16 MB. Resampling turns
			// crisp two-colour text into gradients, and gradients are what PNG cannot compress. So
			// where the original already fits, the bigger re-encoding is thrown away and the
			// original goes as it is - the pixels above the edge cost nothing on the wire, and every
			// backend here resizes to its own input anyway.
			if (!scaled || (bytesIn(scaled) >= bytesIn(url) && bytesIn(url) <= imageLimits.mostBytes)) {
				return url;
			}
			return scaled;
		} catch {
			// Not decodable here. It still goes over: the extension reads the real type off the
			// bytes and refuses it there, in the one place that decides, rather than the page
			// silently dropping something it merely failed to preview.
			return url;
		}
	}

	/**
	 * The picture redrawn smaller, as small a file as it can be made without losing the words in it.
	 *
	 * PNG first, because these are nearly always screenshots and a screenshot is flat colour and
	 * text - the two things PNG is good at and JPEG is worst at. JPEG only where the PNG is still
	 * over the cap, which in practice means a photograph, which is the case JPEG is for.
	 */
	function scaleDown(bitmap, factor) {
		const canvas = document.createElement('canvas');
		canvas.width = Math.max(1, Math.round(bitmap.width * factor));
		canvas.height = Math.max(1, Math.round(bitmap.height * factor));
		const context = canvas.getContext('2d');
		if (!context) {
			return undefined;
		}
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		for (const attempt of [['image/png', undefined], ['image/jpeg', 0.85], ['image/jpeg', 0.6]]) {
			const url = canvas.toDataURL(attempt[0], attempt[1]);
			if (bytesIn(url) <= imageLimits.mostBytes) {
				return url;
			}
		}
		// Still too big at the smallest quality. It goes over anyway and the extension refuses it
		// with the size in the sentence, which is a refusal the reader can act on; inventing one
		// here would be a second answer to the same question.
		return canvas.toDataURL('image/jpeg', 0.6);
	}

	/** How many bytes a base64 data URL stands for. Four characters carry three bytes. */
	function bytesIn(url) {
		const at = url.indexOf(',');
		return at < 0 ? 0 : Math.floor((url.length - at - 1) * 3 / 4);
	}

	function asDataUrl(file) {
		return new Promise(resolve => {
			const reader = new FileReader();
			reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
			reader.onerror = () => resolve(undefined);
			reader.readAsDataURL(file);
		});
	}

	// --- the plus ---------------------------------------------------------------------------------------

	/**
	 * Where the caret was when the plus opened. Pressing it takes the focus out of the composer, and
	 * what it adds belongs where the reader was typing, not wherever the focus lands on the way back.
	 */
	let caretBeforeMenu = null;

	function openAddMenu() {
		closeModes();
		closePicker();
		closeFiles();
		closeSendMenu();
		const range = caretRange();
		caretBeforeMenu = range ? range.cloneRange() : null;
		// After the selection rather than over it: what the plus adds goes beside the words the
		// reader selected, and a selection it replaced would be a sentence they have to retype.
		caretBeforeMenu?.collapse(false);
		addMenu.hidden = false;
		addButton.setAttribute('aria-expanded', 'true');
		fitMenu(addMenu);
		menuRows(addMenu)[0]?.focus();
	}

	function closeAddMenu() {
		addMenu.hidden = true;
		addButton.setAttribute('aria-expanded', 'false');
	}

	/**
	 * Held to the room there is above the composer, and scrolled past that. The page does not
	 * scroll, so a menu taller than the panel above it put its first rows above the top of the
	 * window where nothing could reach them. Set as a property, which the CSP allows.
	 */
	function fitMenu(menu) {
		const room = menu.parentElement ? menu.parentElement.getBoundingClientRect().top - 12 : 0;
		menu.style.maxHeight = `${Math.max(120, Math.floor(room))}px`;
	}

	/** The rows of a menu that can be pressed right now, in the order the arrows walk them. */
	function menuRows(menu) {
		return [...menu.querySelectorAll('.add-row')].filter(row => !row.hidden && !(/** @type {HTMLButtonElement} */ (row).disabled));
	}

	/** Arrows walk the rows, Home and End jump, Escape goes back to what opened it and Tab leaves. */
	function menuKeys(menu, close, opener) {
		menu.addEventListener('keydown', event => {
			const rows = menuRows(menu);
			const at = rows.indexOf(/** @type {HTMLElement} */ (document.activeElement));
			let next = -1;
			if (event.key === 'ArrowDown') {
				next = at < 0 ? 0 : (at + 1) % rows.length;
			} else if (event.key === 'ArrowUp') {
				next = at <= 0 ? rows.length - 1 : at - 1;
			} else if (event.key === 'Home') {
				next = 0;
			} else if (event.key === 'End') {
				next = rows.length - 1;
			} else if (event.key === 'Escape') {
				event.preventDefault();
				close();
				opener.focus();
				return;
			} else if (event.key === 'Tab') {
				// On from the control that opened it, not from a row that is about to disappear:
				// the menu sits after the composer in the markup, so leaving the default alone sent
				// Shift+Tab to the Send caret and Tab out of the panel.
				close();
				opener.focus();
				return;
			}
			if (next >= 0 && rows[next]) {
				event.preventDefault();
				rows[next].focus();
			}
		});
	}

	/** Back into the composer, at the caret the plus was opened from, or at the end of what is there. */
	function resumeCaret() {
		prompt.focus();
		const selection = window.getSelection();
		if (caretBeforeMenu && prompt.contains(caretBeforeMenu.startContainer) && selection) {
			selection.removeAllRanges();
			selection.addRange(caretBeforeMenu);
		} else {
			caretAtEnd();
		}
		caretBeforeMenu = null;
	}

	/**
	 * The file row: types the @ the list opens on, where the reader was typing. What comes next is
	 * the list they would have got by typing it - files, folders, symbols and the scopes - rather
	 * than a second way of choosing a file that would be a second answer to the same question.
	 */
	function startMention() {
		resumeCaret();
		const before = textBeforeCaret();
		insertAtCaret(before && !/\s$/.test(before) ? ' @' : '@');
	}

	/**
	 * A scope's row: the same pill the @ list puts in, drawn through the same route, so one Ctrl+Z
	 * takes it back out and one Backspace takes the whole of it. Twice is once: a scope is a flag on
	 * the message, and a second pill would say something the message cannot mean.
	 */
	function putScope(scope) {
		resumeCaret();
		if (promptHasScope(scope)) {
			// Said out loud, and shown: the pill already there settles in again, where it is.
			prompt.querySelector(`.mention-scope[data-scope="${scope}"]`)?.classList.add('is-new');
			announce(`@${scope} is already in the message`);
			return;
		}
		const before = textBeforeCaret();
		if (before && !/\s$/.test(before)) {
			insertAtCaret(' ');
		}
		const after = textAfterCaret();
		insertDrawnAtCaret(arriving(scopeElement(scope)));
		const placed = prompt.querySelector('[data-arriving]');
		if (placed) {
			placed.removeAttribute('data-arriving');
			caretAfter(placed);
		}
		// A space after it, unless the words after the caret already start with one.
		if (!/^\s/.test(after)) {
			insertAtCaret(' ');
		}
		announce(`Added @${scope}`);
		prompt.dispatchEvent(new Event('input', { bubbles: true }));
	}

	addButton.append(glyph('plus'));
	addButton.addEventListener('click', () => addMenu.hidden ? openAddMenu() : closeAddMenu());
	menuKeys(addMenu, closeAddMenu, addButton);
	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!addMenu.hidden && !addMenu.contains(target) && !addButton.contains(target)) {
			closeAddMenu();
		}
	}, true);

	// Paste and drop both work and neither is discoverable, which is the whole reason this row is here.
	attachButton.append(glyph('image'), text('add-label', 'Image…'), addHint('or paste one'));
	attachButton.title = 'Attach an image. You can also paste or drop one';
	attachButton.addEventListener('click', () => {
		closeAddMenu();
		// Back in the box first, so the focus returns there when the dialog closes rather than to
		// a row of a menu that is no longer shown.
		resumeCaret();
		attachInput.click();
	});
	addMention.append(glyph('file'), text('add-label', 'File, folder or symbol…'), addHint(keyCap('@')));
	addMention.title = 'Mention a file, folder or symbol, the same as typing @';
	addMention.addEventListener('click', () => {
		closeAddMenu();
		startMention();
	});
	for (const [scope, one] of Object.entries(SCOPES)) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'add-row';
		row.setAttribute('role', 'menuitem');
		row.title = one.title;
		row.append(glyph(one.icon), text('add-label', one.label), addHint(`@${scope}`));
		row.addEventListener('click', () => {
			closeAddMenu();
			putScope(scope);
		});
		addScopes.append(row);
	}
	attachInput.addEventListener('change', () => {
		void takeImages(attachInput.files || []);
		// Cleared, or choosing the same file twice in a row fires no change event at all and the
		// button silently stops working the second time.
		attachInput.value = '';
	});

	// A picture dropped anywhere on the composer. `dragover` has to be prevented as well as `drop`,
	// or the browser's own handling wins and the page navigates to the file.
	for (const event of ['dragover', 'dragenter']) {
		composer.addEventListener(event, one => {
			if (one.dataTransfer && [...one.dataTransfer.items].some(item => item.kind === 'file')) {
				one.preventDefault();
				composer.classList.add('is-dropping');
			}
		});
	}
	for (const event of ['dragleave', 'dragend']) {
		composer.addEventListener(event, () => composer.classList.remove('is-dropping'));
	}
	composer.addEventListener('drop', event => {
		const files = event.dataTransfer ? event.dataTransfer.files : undefined;
		composer.classList.remove('is-dropping');
		if (!files || files.length === 0) {
			return;
		}
		event.preventDefault();
		void takeImages(files);
	});

	// --- choosing a model ------------------------------------------------------------------------------------

	function faceOf(name) {
		return models.find(model => model.name === name);
	}

	function drawChooser() {
		const face = faceOf(current);
		modelButton.replaceChildren();
		if (!face) {
			modelButton.append(glyph('general'), text('model-name', models.length ? 'Choose a model' : 'No models'));
		} else {
			// The name is allowed to be cut; what comes after it never is. Between two installed
			// variants of one model that is the only part that tells them apart.
			modelButton.append(familyGlyph(face), text('model-name', face.title));
			const tag = face.tag && face.tag !== 'latest' ? face.tag : (face.parameters ?? face.version);
			if (tag) {
				modelButton.append(text('model-tag', tag));
			}
		}
		modelButton.append(glyph('chevron'));
		// Whether Agent leads out of the panel follows the model, wherever it was picked.
		drawMode();
	}

	function text(className, value) {
		const span = document.createElement('span');
		span.className = className;
		span.textContent = value;
		return span;
	}

	/**
	 * The two tabs. Their labels carry counts, so they are rebuilt rather than written in the
	 * markup: seeing that there are four models on the other side is the whole reason the tab is
	 * worth pressing, and a tab bar that never changes is one nobody presses.
	 */
	const TABS = [
		{ id: 'local', label: 'On this machine', glyph: 'machine' },
		{ id: 'cloud', label: 'Cloud', glyph: 'cloud' },
	];

	function drawPickerTabs() {
		const counts = (pickerViews && pickerViews.local.counts) || { local: 0, cloud: 0 };
		// Built once and then only told which half is chosen and what the counts are: a tab replaced on
		// every draw is born in its new colour, and its label never takes it over the 500ms the tabs
		// do. Every keystroke in the search box draws the picker, which would replace them that often.
		if (pickerTabs.querySelectorAll('.picker-tab').length !== TABS.length) {
			for (const old of pickerTabs.querySelectorAll('.picker-tab')) {
				old.remove();
			}
			for (const one of TABS) {
				const button = document.createElement('button');
				button.className = 'picker-tab';
				button.type = 'button';
				button.setAttribute('role', 'tab');
				button.dataset.tab = one.id;
				button.append(glyph(one.glyph), text('picker-tab-name', one.label), text('picker-tab-count', ''));
				button.addEventListener('click', () => showTab(one.id));
				pickerTabs.append(button);
			}
		}
		for (const button of /** @type {NodeListOf<HTMLElement>} */ (pickerTabs.querySelectorAll('.picker-tab'))) {
			const on = button.dataset.tab === pickerTab;
			button.classList.toggle('is-on', on);
			button.setAttribute('aria-selected', String(on));
			// Only the tab in view is a tab stop; the arrows move between them, which is what a
			// tablist is for and what stops two extra stops appearing in front of the search box.
			button.tabIndex = on ? 0 : -1;
			const count = button.querySelector('.picker-tab-count');
			if (count) {
				count.textContent = String(counts[/** @type {'local' | 'cloud'} */ (button.dataset.tab)]);
			}
		}
		// The mark remembers where it was, which is what lets it slide from the old tab.
		pickerTabIndicator?.moveTo(pickerTabs.querySelector('.picker-tab.is-on'));
	}

	/**
	 * Moves between the halves, and drops whatever was typed on the way.
	 *
	 * The search box is shared and its text is not: a word that narrowed nine local models narrows
	 * three hosted ones to nothing, and the other tab would open already empty for a reason nobody
	 * can see. The library in the workbench drops its query on the same move, for the same reason.
	 */
	function showTab(tab) {
		if (tab === pickerTab) {
			return;
		}
		pickerTab = tab;
		pickerSearch.value = '';
		// The two halves are not the same height, and the picker would jump to the new one: it moves
		// there on the tab-panel spring instead, from wherever it is drawn now - mid-way through the
		// last switch included - as the content of Animate UI's tabs does.
		const from = picker.offsetHeight;
		pickerHeight?.cancel();
		drawPicker();
		const to = picker.offsetHeight;
		pickerHeight = from === to ? undefined : /** @type {any} */ (window).nexusMotion?.animate(picker, [{ height: `${from}px` }, { height: `${to}px` }], 'tabs-panel');
		// The other half comes up out of a blur, as a panel of Animate UI's tabs does.
		// The whole of it - the heads, the list or what stands for an empty one, and the footer.
		const blur = getComputedStyle(document.documentElement).getPropertyValue('--nexus-motion-blur').trim() || '4px';
		for (const part of [pickerColumns, pickerList, pickerEmpty, installPanel, connectPanel]) {
			if (!part.hidden) {
				/** @type {any} */ (window).nexusMotion?.animate(part, [{ filter: `blur(${blur})` }, { filter: 'blur(0px)' }], 'tabs-panel');
			}
		}
		pickerSearch.focus();
	}

	pickerTabs.addEventListener('keydown', event => {
		const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
		if (!step) {
			return;
		}
		event.preventDefault();
		const at = TABS.findIndex(one => one.id === pickerTab);
		showTab(TABS[(at + step + TABS.length) % TABS.length].id);
		/** @type {HTMLElement} */ (pickerTabs.querySelector('.picker-tab.is-on'))?.focus();
	});

	function drawPicker() {
		const view = pickerViews ? pickerViews[pickerTab] : null;
		drawPickerTabs();
		// Installing belongs to the local tab alone; on the other one there is nothing to download.
		// That is also what stops the footer outweighing the list: it is only ever half as tall.
		installPanel.hidden = pickerTab !== 'local';
		connectPanel.hidden = pickerTab !== 'cloud';

		const typed = pickerSearch.value.trim();
		const query = typed.toLowerCase();
		// Narrowing is by the full backend name, which is what somebody typing `7b` or `coder`
		// means. It is the one thing decided here rather than in src/pure: it changes on every
		// keystroke, and a round trip per keystroke is a picker that lags behind the typing.
		const groups = (view ? view.groups : [])
			.map(group => ({
				title: group.title,
				note: group.note,
				rows: query ? group.rows.filter(row => row.face.name.toLowerCase().includes(query)) : group.rows,
			}))
			.filter(group => group.rows.length > 0);
		const shown = groups.reduce((count, group) => count + group.rows.length, 0);

		pickerColumns.replaceChildren();
		pickerColumns.hidden = shown === 0;
		if (shown > 0 && view) {
			pickerColumns.append(text('picker-column-name', 'Model'));
			for (const head of view.columns) {
				pickerColumns.append(text('picker-column', head));
			}
		}

		pickerList.replaceChildren();
		for (const group of groups) {
			// A heading is not an option, so the listbox never sees it; what it says reaches a
			// screen reader through each row's own label instead.
			if (group.title) {
				const head = document.createElement('li');
				head.className = 'model-group';
				head.setAttribute('role', 'presentation');
				head.append(text('model-group-name', group.title));
				if (group.note) {
					head.append(text('model-group-note', group.note));
				}
				pickerList.append(head);
			}
			for (const row of group.rows) {
				pickerList.append(modelRow(row));
			}
		}

		pickerEmpty.hidden = shown > 0;
		pickerEmpty.textContent = shown > 0
			? ''
			: typed ? `Nothing matches "${typed}".` : (view ? view.empty : 'No models are installed on this machine yet. Install one below.');
	}

	function modelRow(row) {
		const face = row.face;
		const item = document.createElement('li');
		item.setAttribute('role', 'presentation');

		const button = document.createElement('button');
		button.className = `model-row${face.name === current ? ' is-current' : ''}${face.chats ? '' : ' is-mute'}`;
		button.type = 'button';
		button.setAttribute('role', 'option');
		button.setAttribute('aria-selected', String(face.name === current));
		// The columns are drawn once and hidden from a screen reader, so the row says in words what
		// its cells mean. Worked out in src/pure/picker.ts, never assembled here. No title: the row
		// already shows all of it, and a tooltip over every row of an open list is in the way.
		button.setAttribute('aria-label', row.spoken);
		button.append(familyGlyph(face));
		button.append(text('model-title', face.title + (face.tag && face.tag !== 'latest' ? `:${face.tag}` : '')));
		// Which release an alias such as `opus` stands for today, right beside it.
		if (face.version) {
			button.append(text('model-version', face.version));
		}
		if (row.chip) {
			button.append(text('model-chip', row.chip));
		}
		for (const cell of row.cells) {
			button.append(text('model-cell', cell));
		}
		button.addEventListener('click', () => {
			if (!face.chats) {
				say(face.purpose === 'embedding'
					? `${face.title} makes embeddings; it cannot answer a question`
					: `${face.title} predicts your next edit for Tab; it cannot answer a question`, true);
				return;
			}
			current = face.name;
			closePicker();
			drawChooser();
			save();
			vscode.postMessage({ type: 'pick', model: current });
			prompt.focus();
		});
		item.append(button);
		return item;
	}

	// --- naming a file with @ ------------------------------------------------------------------------

	// What is typed after the @ the caret is inside, or nothing where the caret is not in one. The
	// run stops at a space because a path has none, and at another @ so two mentions stay separate.
	let fileQuery = null;
	let fileChoice = 0;
	/** @type {{ path: string, name?: string, folder?: boolean, symbol?: string, uri?: string }[]} */
	let fileMatches = [];
	let fileAsk = 0;

	function caretRange() {
		const selection = window.getSelection();
		if (!selection || selection.rangeCount === 0) {
			return null;
		}
		const range = selection.getRangeAt(0);
		return prompt.contains(range.startContainer) ? range : null;
	}

	// Everything written before the caret, pills included, as one string. The `@` run is the tail of
	// it, and it is a run of plain text: a pill can never be inside one, because a pill is what
	// choosing from the list replaces it with.
	function textBeforeCaret() {
		const range = caretRange();
		if (!range) {
			return null;
		}
		const upto = document.createRange();
		upto.setStart(prompt, 0);
		upto.setEnd(range.startContainer, range.startOffset);
		return upto.toString();
	}

	/** Everything after the caret, as one string - the twin of `textBeforeCaret`. */
	function textAfterCaret() {
		const range = caretRange();
		if (!range) {
			return '';
		}
		const rest = document.createRange();
		rest.setStart(range.endContainer, range.endOffset);
		rest.setEnd(prompt, prompt.childNodes.length);
		return rest.toString();
	}

	function mentionUnderCaret() {
		const upto = textBeforeCaret();
		if (upto === null) {
			return null;
		}
		const found = /@([^\s@]*)$/.exec(upto);
		return found ? { query: found[1], length: found[0].length } : null;
	}

	// The project's commands, offered in the same list as the files - a different source for the
	// same list, not a second one. Asked for once each time the list opens, so a command saved a
	// moment ago is there, and filtered here: it is a few rows, not a workspace.
	/** @type {null | { name: string, description: string, hint: string, label: string, from: string, mode?: string, held?: boolean }[]} */
	let commandList = null;
	let commandsBlocked = false;

	// A `/` counts only as the first thing in the message, which is where a command goes: a path
	// typed mid-sentence (`src/a.ts`) or a fraction is not the start of one. Nothing before the
	// caret may be a pill either, and a pill's own words are part of what is read here, so a
	// message that starts with one never matches.
	function commandUnderCaret() {
		const upto = textBeforeCaret();
		if (upto === null) {
			return null;
		}
		const found = /^\s*\/(?<query>[^\s/]*)$/.exec(upto);
		return found ? { query: found.groups.query, length: found.groups.query.length + 1, commands: true } : null;
	}

	function showCommands() {
		const asked = fileQuery.query.toLowerCase();
		const first = commandList.filter(one => one.name.startsWith(asked));
		const then = commandList.filter(one => !one.name.startsWith(asked)
			&& (one.name.includes(asked) || one.description.toLowerCase().includes(asked)));
		const found = [...first, ...then].map(one => ({ ...one, command: one.name }));
		// The way to make one is a row like the others, last, so a keyboard gets to it as a mouse
		// does. Not offered alone: a list whose only row is "new" would take Enter from a message
		// that merely starts with a slash.
		fileMatches = found.length ? [...found, { create: true, name: '' }] : [];
		drawFiles();
	}

	function commandCells(one) {
		if (one.create) {
			return [glyph('plus', 'file-mark command-mark'), text('command-new', 'New command…')];
		}
		const main = document.createElement('span');
		main.className = 'command-main';
		const head = document.createElement('span');
		head.className = 'command-head';
		head.append(text('command-name', `/${one.name}`));
		if (one.hint) {
			head.append(text('command-hint', one.hint));
		}
		main.append(head);
		if (one.description) {
			main.append(text('command-detail', one.description));
		}
		const cells = [glyph('slash', 'file-mark command-mark'), main];
		const asks = modeNamed(one.mode);
		if (asks) {
			cells.push(glyph(asks.glyph, `command-mode${one.held ? ' is-held' : ''}`));
		}
		cells.push(text('command-source', one.label));
		return cells;
	}

	/** What the list says under its rows, or instead of them. */
	function drawEmpty(listing) {
		filesEmpty.replaceChildren();
		if (!listing) {
			filesEmpty.textContent = 'No file here matches that.';
			filesEmpty.hidden = fileMatches.length > 0;
			return;
		}
		filesEmpty.hidden = fileMatches.length > 0 && !commandsBlocked;
		if (!fileMatches.length) {
			const asked = fileQuery ? fileQuery.query : '';
			filesEmpty.append(document.createTextNode(asked ? `No command called /${asked}. ` : 'No commands match. '));
			const make = document.createElement('button');
			make.type = 'button';
			make.className = 'files-make';
			make.textContent = asked && /^[a-z0-9][a-z0-9._:-]*$/i.test(asked) ? `Create /${asked.toLowerCase()}` : 'Create one';
			// Keeps the caret in the message, where the blur would otherwise close the list first.
			make.addEventListener('mousedown', event => event.preventDefault());
			make.addEventListener('click', () => {
				closeFiles();
				vscode.postMessage({ type: 'newCommand', name: asked ? asked.toLowerCase() : undefined });
			});
			filesEmpty.append(make);
		}
		if (commandsBlocked) {
			filesEmpty.append(text('files-note', 'Project commands stay off until you trust this workspace.'));
		}
	}

	// Selection.modify walks characters the way the caret does - across text nodes, past a pill, and
	// through whatever the browser left behind - which hand-counted offsets into one text node do
	// not: an @ typed after an IME candidate, or after a pill, is not in the node the caret is in.
	function eatBeforeCaret(count) {
		const selection = window.getSelection();
		if (!selection || !selection.rangeCount) {
			return;
		}
		for (let step = 0; step < count; step++) {
			selection.modify('extend', 'backward', 'character');
		}
		selection.deleteFromDocument();
	}

	function insertAtCaret(node) {
		const range = caretRange();
		if (!range) {
			prompt.append(node);
			return;
		}
		range.deleteContents();
		range.insertNode(node);
		range.setStartAfter(node);
		range.collapse(true);
		const selection = window.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
	}

	function updateFiles() {
		const asking = commandUnderCaret();
		if (asking) {
			const opening = !fileQuery || !fileQuery.commands;
			fileQuery = asking;
			clearTimeout(fileAsk);
			if (opening || !commandList) {
				// Whatever the list was showing goes with it: file rows left drawn until the commands
				// arrive would take an Enter in that gap and put a file where the `/` was.
				commandList = null;
				fileMatches = [];
				filesPanel.hidden = true;
				vscode.postMessage({ type: 'findCommands' });
			} else {
				showCommands();
			}
			return;
		}
		const here = mentionUnderCaret();
		if (!here) {
			closeFiles();
			return;
		}
		fileQuery = here;
		// A workspace search on every keystroke is a workspace search on every keystroke. The reply
		// carries the query it answered, so a slow one for an older prefix is ignored rather than
		// drawn over a newer one.
		clearTimeout(fileAsk);
		fileAsk = setTimeout(() => vscode.postMessage({ type: 'findFiles', query: here.query }), 90);
	}

	// The ones that are not files, offered in the same list as the files, because that is where
	// somebody typing `@` is already looking. First, since they are a few rows against a hundred and
	// are the only ones that are not in the workspace. Folders arrive ahead of the files in `files`.
	function withScopes(files, query) {
		const asked = (query || '').toLowerCase();
		const rows = Object.keys(SCOPES)
			.filter(scope => !asked || scope.startsWith(asked) || (SCOPES[scope].also || []).some(word => word.startsWith(asked)))
			.map(scope => ({ scope, name: scope, path: SCOPES[scope].detail }));
		return [...rows, ...files];
	}

	function withSymbols(symbols) {
		const chosen = fileMatches[fileChoice];
		const rows = fileMatches.filter(one => !one.symbol);
		// After the scopes and folders, which are few and are not in any file; before the files.
		const at = rows.findIndex(one => !one.scope && !one.folder);
		rows.splice(at < 0 ? rows.length : at, 0, ...symbols);
		fileMatches = rows;
		fileChoice = Math.max(0, chosen ? fileMatches.indexOf(chosen) : 0);
		drawFiles();
	}

	function drawFiles() {
		filesList.replaceChildren();
		fileChoice = Math.max(0, Math.min(fileChoice, fileMatches.length - 1));
		const listing = !!(fileQuery && fileQuery.commands);
		filesPanel.setAttribute('aria-label', listing ? 'Commands' : 'Files');
		filesList.setAttribute('aria-label', listing ? 'Commands you can run' : 'Files in this workspace');
		fileMatches.forEach((one, at) => {
			const item = document.createElement('li');
			item.setAttribute('role', 'presentation');
			const button = document.createElement('button');
			const kind = one.create ? ' command-row command-create' : one.command ? ' command-row' : '';
			button.className = `file-row${kind}${at === fileChoice ? ' is-current' : ''}`;
			button.type = 'button';
			button.setAttribute('role', 'option');
			button.setAttribute('aria-selected', String(at === fileChoice));
			if (one.command || one.create) {
				button.append(...commandCells(one));
				button.setAttribute('aria-label', commandLabel(one));
				button.title = commandLabel(one);
			} else if (one.symbol) {
				// What it is and where, on the quiet side of the row: `Cart.total` is only worth
				// choosing once somebody can see it is the method and not the field.
				const where = `${one.what ? `${one.what} · ` : ''}${one.container ? `${one.container} · ` : ''}${one.path}`;
				button.append(glyph('code', 'file-mark'), text('file-name', one.symbol), text('file-path', where));
				button.title = symbolLabel(one);
			} else if (one.folder) {
				// Named with its slash, as its pill is, so a folder and a file of the same name are
				// two rows somebody can tell apart before choosing. The path cell is laid out right
				// to left so a long path loses its start rather than its end, and a trailing slash is
				// a neutral that would move to the front there: the left-to-right mark keeps it last.
				button.append(glyph('folder', 'file-mark'), text('file-name', `${one.name}/`), text('file-path', `${trimSlash(one.path)}/\u200e`));
			} else {
				button.append(
					one.scope ? glyph((SCOPES[one.scope] || SCOPES.codebase).icon, 'file-mark') : kindMark(one.name, one.icon),
					text('file-name', one.name),
					text('file-path', one.path));
			}
			button.addEventListener('click', () => chooseFile(at));
			item.append(button);
			filesList.append(item);
		});
		drawEmpty(listing);
		filesPanel.hidden = false;
	}

	/** Writes the path where the @ was. The path is what carries it; the @ has done its job. */
	// The file goes where the `@` was typed, in place of it, as a pill rather than as its path: the
	// path is what the panel sends, not what anybody should have to read in their own sentence.
	function chooseFile(at) {
		const one = fileMatches[at];
		if (!one || !fileQuery) {
			return;
		}
		if (one.create) {
			// What was typed after the slash is the name somebody was reaching for; the box opens
			// with it, to keep or change.
			const name = fileQuery.query ? fileQuery.query.toLowerCase() : undefined;
			closeFiles();
			vscode.postMessage({ type: 'newCommand', name });
			return;
		}
		prompt.focus();
		eatBeforeCaret(fileQuery.length);
		// A pill is drawn, not written: `insertAtCaret` puts *text* in, so handing it an element
		// stringifies it and the sentence ends up saying `[object HTMLSpanElement]`.
		// A folder is the pill Add to Chat puts there, resource and all, so it is read by the same code
		// and the only new thing about it is where it was chosen.
		insertDrawnAtCaret(arriving(one.command ? commandElement(one) : one.scope ? scopeElement(one.scope) : one.folder ? folderElement(one) : one.symbol ? symbolElement(one) : mentionElement(one)));
		// Put the caret after the pill by hand. Inserted into an empty message - which is where every
		// command goes - Chromium leaves the caret in front of a node that cannot be edited, so the
		// space and everything typed next landed before the pill: `/test src/cart.js` was sent as
		// `src/cart.js/test`, which is not a command at all. Found by driving the real window.
		const placed = prompt.querySelector('[data-arriving]');
		if (placed) {
			placed.removeAttribute('data-arriving');
			caretAfter(placed);
		}
		insertAtCaret(' ');
		if (one.command) {
			announce(`/${one.name}. ${modeWords(one) || one.description}`);
		}
		closeFiles();
		prompt.dispatchEvent(new Event('input', { bubbles: true }));
	}

	function closeFiles() {
		filesPanel.hidden = true;
		fileQuery = null;
		fileMatches = [];
		fileChoice = 0;
		commandList = null;
		clearTimeout(fileAsk);
	}

	// A pill settles in once and then stays still; the class goes as soon as the motion has run,
	// so a draft saved afterwards does not carry it back in and play it again.
	prompt.addEventListener('animationend', event => {
		if (event.target instanceof HTMLElement) {
			event.target.classList.remove('is-new');
		}
	});

	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!filesPanel.hidden && !filesPanel.contains(target) && !prompt.contains(target)) {
			closeFiles();
		}
	}, true);

	// --- what the panel may do ---------------------------------------------------------------------

	/**
	 * The service whose own agent Agent mode hands the question to in a terminal, where the chosen
	 * model is one of those (Codex, Gemini CLI). Claude Code is answered here, in the panel. Read off
	 * the list the extension sent, which says what each model is.
	 */
	function awayTo() {
		const face = models.find(one => one.name === current);
		return face && face.away ? face.via || face.title : '';
	}

	/**
	 * Whether the chosen model is a CLI no background task can run on (Gemini CLI). Claude Code and
	 * Codex run a task themselves, in the task's worktree, though Codex's Agent mode opens a terminal.
	 */
	function cliChosen() {
		const face = models.find(one => one.name === current);
		return !!face && !!face.noTask;
	}

	function drawMode() {
		const here = modes.find(one => one.id === mode) || modes[0];
		modeButton.replaceChildren();
		if (!here) {
			return;
		}
		const away = here.tools ? awayTo() : '';
		modeButton.append(glyph(here.glyph), text('mode-name', here.label), ...(away ? [glyph('away', 'mode-away')] : []), glyph('chevron', 'chooser-caret'));
		modeButton.setAttribute('aria-label', away ? `Mode: ${here.label}, opens ${away}` : `Mode: ${here.label}`);
		// The one thing the panel says about itself that is not about this message: a mode that can
		// write to your files should be visible without opening anything.
		document.body.classList.toggle('is-writing', !!here.edits);
		document.body.classList.toggle('is-agent', !!here.tools);
		// A background task is the panel's own loop in a worktree, or Claude Code or Codex there; a
		// CLI that can run neither (Gemini CLI) has the offer taken away rather than refused.
		backgroundButton.hidden = !here.tools || cliChosen();
		if (backgroundButton.hidden) {
			closeSendMenu();
		}
	}

	function drawModes() {
		modesList.replaceChildren();
		for (const one of modes) {
			const item = document.createElement('li');
			item.setAttribute('role', 'presentation');
			const button = document.createElement('button');
			button.className = `mode-row${one.id === mode ? ' is-current' : ''}`;
			button.type = 'button';
			button.setAttribute('role', 'option');
			button.setAttribute('aria-selected', String(one.id === mode));
			button.append(glyph(one.glyph));
			const main = document.createElement('div');
			main.className = 'mode-main';
			const title = text('mode-title', one.label);
			const away = one.tools ? awayTo() : '';
			if (away) {
				title.append(glyph('away', 'mode-away'));
				button.setAttribute('aria-label', `${one.label}, opens ${away}. ${one.detail}`);
			}
			main.append(title, text('mode-detail', one.detail));
			button.append(main);
			if (one.id === mode) {
				button.append(glyph('check', 'mode-tick'));
			}
			button.addEventListener('click', () => setMode(one.id));
			item.append(button);
			modesList.append(item);
		}
	}

	function setMode(id) {
		mode = id;
		vscode.postMessage({ type: 'mode', id });
		drawMode();
		drawModes();
		closeModes();
		const here = modes.find(one => one.id === id);
		if (here) {
			announce(`${here.label}. ${here.detail}`);
		}
	}

	/**
	 * A menu grows out of the control that opened it (`primitives-radix-dropdown-menu`), and these
	 * two span the composer while their buttons sit along its bottom row. Measured by offsets, which
	 * the 0.95 the menu arrives from does not change.
	 * @param {HTMLElement} menu @param {HTMLElement} button
	 */
	function growFrom(menu, button) {
		const parent = menu.offsetParent;
		if (!(parent instanceof HTMLElement)) {
			return;
		}
		const left = parent.getBoundingClientRect().left + menu.offsetLeft;
		const at = button.getBoundingClientRect();
		menu.style.transformOrigin = `${Math.round(at.left + at.width / 2 - left)}px 100%`;
	}

	function openModes() {
		closePicker();
		closeAddMenu();
		closeSendMenu();
		modesPanel.hidden = false;
		growFrom(modesPanel, modeButton);
		modeButton.setAttribute('aria-expanded', 'true');
		drawModes();
		const current = modesList.querySelector('.is-current');
		if (current instanceof HTMLElement) {
			current.focus();
		}
	}

	function closeModes() {
		modesPanel.hidden = true;
		modeButton.setAttribute('aria-expanded', 'false');
	}

	modeButton.addEventListener('click', () => modesPanel.hidden ? openModes() : closeModes());
	modesPanel.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			event.preventDefault();
			closeModes();
			modeButton.focus();
		}
	});
	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!modesPanel.hidden && !modesPanel.contains(target) && !modeButton.contains(target)) {
			closeModes();
		}
	}, true);

	/**
	 * What became of the changes an answer proposed. Only the cards named are redrawn: the rest of
	 * the answer, and where the reader is in it, are none of this message's business.
	 */
	function updateEdits(index, edits) {
		const entry = messages[index];
		if (!entry) {
			return;
		}
		entry.edits = edits;
		const host = transcript.querySelector(`.message[data-index="${index}"]`);
		if (!host) {
			return;
		}
		for (const key of Object.keys(edits)) {
			const at = Number(key);
			const card = host.querySelector(`.block-edit[data-block="${at}"]`);
			const block = entry.blocks && entry.blocks[at];
			if (card && block) {
				card.replaceWith(editCard(block, at, edits[key]));
			}
		}
	}

	/** The undo on one question, enabled or disabled as the files under it move. */
	function updateCheckpoint(index, state) {
		const entry = messages[index];
		if (!entry) {
			return;
		}
		entry.checkpoint = state || undefined;
		const host = transcript.querySelector(`.message[data-index="${index}"]`);
		if (!(host instanceof HTMLElement)) {
			return;
		}
		const row = host.querySelector('.question-foot');
		const drawn = questionFoot(index, entry.checkpoint);
		if (row) {
			row.replaceWith(drawn);
		} else {
			host.appendChild(drawn);
		}
	}

	// --- the changes waiting to be answered ----------------------------------------------------------

	/** What the bar is showing, so its own buttons know what they are acting on. */
	let pending;
	/** Whether the file list under the bar is open. Kept across redraws; the bar redraws constantly. */
	let pendingOpen = false;

	/**
	 * The bar above the composer: everything a model has proposed that nobody has answered yet.
	 *
	 * Every word in it was decided extension-side and arrives on `pending`. When there is nothing
	 * waiting there is no bar - not an empty one, and not one saying zero.
	 */
	function drawPending(next) {
		pending = next || undefined;
		const bar = $('pending');
		const list = $('pending-files');
		if (!pending) {
			bar.hidden = true;
			list.hidden = true;
			list.replaceChildren();
			pendingOpen = false;
			$('pending-more').setAttribute('aria-expanded', 'false');
			return;
		}
		bar.hidden = false;
		// Live again. Both buttons are switched off the moment either is pressed, and a bar drawn
		// with them still off is a bar that cannot be used a second time - which is exactly what
		// happens after the first answer is rejected and the next one proposes something.
		for (const one of $('pending-row').querySelectorAll('button')) {
			/** @type {HTMLButtonElement} */ (one).disabled = false;
		}
		$('pending-row').setAttribute('aria-label', pending.spoken);
		$('pending-said').textContent = pending.said;
		$('pending-reject').textContent = pending.reject;
		$('pending-accept').textContent = pending.accept;
		$('pending-mark').replaceChildren(glyph('file'));
		const more = $('pending-more');
		// One chevron that turns, made once: a glyph replaced in the DOM is born where it ends up and
		// never turns.
		if (!more.firstElementChild) {
			more.replaceChildren(glyph('chevron'));
		}
		more.firstElementChild?.classList.toggle('is-up', !pendingOpen);
		more.setAttribute('aria-expanded', String(pendingOpen));
		more.title = pendingOpen ? 'Hide the files' : 'Show the files';
		more.setAttribute('aria-label', more.title);

		list.replaceChildren(...pending.files.map(fileRow));
		list.hidden = !pendingOpen;
	}

	/** One file waiting, as the expanded list draws it. Clicking it opens the file. */
	function fileRow(file) {
		const row = document.createElement('button');
		row.className = 'pending-file';
		row.type = 'button';
		row.setAttribute('role', 'listitem');
		row.dataset.pendingPath = file.path;
		row.setAttribute('aria-label', file.spoken);
		row.title = file.path;

		const mark = document.createElement('span');
		mark.className = `pending-file-mark${file.created ? ' is-new' : ''}`;
		row.append(mark);
		if (file.added) {
			row.append(text('turn-in', file.added));
		}
		if (file.removed) {
			row.append(text('turn-out', file.removed));
		}
		row.append(text('pending-file-name', file.name));
		if (file.where) {
			row.append(text('pending-file-where quiet', file.where));
		}
		return row;
	}

	// --- what this conversation has used -------------------------------------------------------------

	/** The last report, so the strip can be redrawn when it is opened without asking for it again. */
	let usage;
	/** Whether the breakdown is open. Kept across redraws; this strip redraws on every answer. */
	let usageOpen = false;

	/**
	 * The strip above the composer.
	 *
	 * Every word arrives already decided - which models, whether a cost may be said at all, and in
	 * what terms. Nothing is computed here, and that is the point: whether an answer is shown a
	 * price is the single most consequential judgement in this feature, and it is made once, in
	 * `pure/usage.ts`, where it can be read and tested.
	 *
	 * Nothing measured means no strip. Not an empty one, and not one saying zero - a conversation
	 * asked of a tool that reports no tokens has not used zero of them, and the two must not look
	 * the same.
	 */
	function drawUsage(next) {
		usage = next || undefined;
		const strip = $('usage');
		const rows = $('usage-rows');
		const warning = $('usage-warning');
		if (!usage || (!usage.line && !usage.warning)) {
			strip.hidden = true;
			rows.hidden = true;
			rows.replaceChildren();
			warning.hidden = true;
			usageOpen = false;
			$('usage-row').setAttribute('aria-expanded', 'false');
			return;
		}
		strip.hidden = false;
		strip.classList.toggle('is-over', !!usage.warning);
		strip.classList.toggle('is-open', usageOpen);

		if (usage.warning) {
			warning.replaceChildren(glyph('warn'), text('', usage.warning));
			warning.hidden = false;
		} else {
			warning.hidden = true;
			warning.replaceChildren();
		}

		$('usage-mark').replaceChildren(glyph('meter'));
		$('usage-line').textContent = usage.line;
		// The same thing at the 170px floor, where one number fits and it has to be the right one.
		// A second span switched by the container query rather than a CSS truncation of the first:
		// this line is cut from the right, and what an ellipsis would take off it is the money.
		$('usage-short').textContent = usage.short;
		const row = $('usage-row');
		// The line is `24.1k tokens · ~$0.012`, which a screen reader reads as punctuation. The
		// sentence goes on the button, where it is what gets read, and the tilde is said as a word.
		row.setAttribute('aria-label', usage.said ? `${usage.said}. ${usageOpen ? 'Hide' : 'Show'} the breakdown.` : 'Show the breakdown.');
		row.title = usage.said;
		row.setAttribute('aria-expanded', String(usageOpen));
		// One chevron that turns, rather than two that swap. The trail's own steps do it this way and
		// the queue above does not; turning is the better of the two, because a glyph replaced in the
		// DOM cannot animate and this one is the only thing on the row that moves.
		if (!$('usage-more').firstElementChild) {
			$('usage-more').replaceChildren(glyph('chevron'));
		}

		rows.replaceChildren(...(usage.rows || []).map(usageRow));
		rows.hidden = !usageOpen || (usage.rows || []).length === 0;
	}

	/** One model's share, as the opened breakdown draws it. */
	function usageRow(one) {
		const item = document.createElement('div');
		item.className = `usage-item${one.quiet ? ' is-quiet' : ''}`;
		item.setAttribute('role', 'listitem');
		item.append(text('usage-label', one.label));
		item.append(text('usage-value', one.value));
		if (one.note) {
			item.append(text('usage-note', one.note));
		}
		return item;
	}

	$('usage-row').addEventListener('click', () => {
		usageOpen = !usageOpen;
		drawUsage(usage);
	});

	$('pending-reject').addEventListener('click', () => answerAll('rejectAll'));
	$('pending-accept').addEventListener('click', () => answerAll('acceptAll'));
	$('pending-more').addEventListener('click', () => {
		pendingOpen = !pendingOpen;
		drawPending(pending);
	});
	$('pending-files').addEventListener('click', event => {
		const target = event.target;
		const row = target instanceof Element ? target.closest('[data-pending-path]') : null;
		if (row instanceof HTMLElement) {
			vscode.postMessage({ type: 'openPending', path: row.dataset.pendingPath });
		}
	});

	/**
	 * Both of the bar's buttons. Off the moment either is pressed: answering re-reads every file
	 * named, and two clicks in the time one round trip takes would run it twice.
	 */
	function answerAll(type) {
		for (const one of $('pending-row').querySelectorAll('button')) {
			/** @type {HTMLButtonElement} */ (one).disabled = true;
		}
		vscode.postMessage({ type });
	}

	// --- what an undo would do, asked before it happens ------------------------------------------------

	/** Which question the open dialog is about, or nothing while it is closed. */
	let asking;
	/** Where the keyboard was before the dialog took it, so it can be put back. */
	let askedFrom;

	// Element, not HTMLElement. This button is a glyph and nothing else, so a real click reports an
	// SVGElement as its target - which is an Element and is not an HTMLElement, and the guard that
	// shipped threw away every click anybody would actually make. A programmatic click on the button
	// itself reports the button and passes, which is exactly why the end-to-end run did not catch it.
	transcript.addEventListener('click', event => {
		const target = event.target;
		const button = target instanceof Element ? target.closest('[data-undo]') : null;
		if (!(button instanceof HTMLElement) || /** @type {HTMLButtonElement} */ (button).disabled) {
			return;
		}
		askedFrom = button;
		asking = Number(button.dataset.undo);
		// Opened empty and filled when the answer comes back, rather than after: a dialog that
		// appears a beat after the click reads as a click that did nothing.
		showUndo({ title: 'Undo these changes?', said: 'Working out what this would do…', files: [], confirm: 'Undo', cancel: 'Cancel', canConfirm: false });
		vscode.postMessage({ type: 'undoPreview', index: asking });
	});

	function showUndo(preview) {
		const ask = $('undo-ask');
		$('undo-title').textContent = preview.title;
		$('undo-said').textContent = preview.said;
		$('undo-files').replaceChildren(...preview.files.map(undoRow));
		const cancel = /** @type {HTMLButtonElement} */ ($('undo-cancel'));
		const confirm = /** @type {HTMLButtonElement} */ ($('undo-confirm'));
		cancel.textContent = preview.cancel;
		confirm.textContent = preview.confirm;
		confirm.disabled = !preview.canConfirm;
		ask.hidden = false;
		// On Cancel, not on Undo: this is the one control here that cannot be taken back, and the
		// keyboard should not be resting on it when the dialog opens.
		cancel.focus();
	}

	function undoRow(file) {
		const row = document.createElement('div');
		row.className = `undo-file is-${file.action}`;
		row.setAttribute('role', 'listitem');
		row.setAttribute('aria-label', file.spoken);
		row.append(text('undo-file-name', file.name));
		if (file.where) {
			row.append(text('undo-file-where quiet', file.where));
		}
		row.append(text('undo-file-what', file.what));
		if (file.added) {
			row.append(text('turn-in', file.added));
		}
		if (file.removed) {
			row.append(text('turn-out', file.removed));
		}
		if (file.canDiff) {
			const diff = document.createElement('button');
			diff.className = 'ghost undo-file-diff';
			diff.type = 'button';
			diff.textContent = 'View Diff';
			diff.title = `See what changed in ${file.name}`;
			diff.setAttribute('aria-label', diff.title);
			diff.addEventListener('click', () => vscode.postMessage({ type: 'undoDiff', index: asking }));
			row.append(diff);
		}
		return row;
	}

	function closeUndo() {
		$('undo-ask').hidden = true;
		asking = undefined;
		if (askedFrom instanceof HTMLElement && askedFrom.isConnected) {
			askedFrom.focus();
		}
		askedFrom = undefined;
	}

	$('undo-cancel').addEventListener('click', closeUndo);
	$('undo-confirm').addEventListener('click', () => {
		const index = asking;
		closeUndo();
		if (index !== undefined) {
			vscode.postMessage({ type: 'restoreCheckpoint', index });
		}
	});
	// The scrim itself, never a click that started inside the card.
	$('undo-ask').addEventListener('mousedown', event => {
		if (event.target === $('undo-ask')) {
			closeUndo();
		}
	});

	// Escape closes it and Tab stays inside it. Both by hand: this is drawn in a webview, which has
	// no dialog of its own, and a modal you can Tab out of is a modal in name only.
	document.addEventListener('keydown', event => {
		if ($('undo-ask').hidden) {
			return;
		}
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closeUndo();
			return;
		}
		if (event.key !== 'Tab') {
			return;
		}
		const reachable = [...$('undo-card').querySelectorAll('button:not([disabled])')];
		if (reachable.length === 0) {
			return;
		}
		const first = reachable[0];
		const last = reachable[reachable.length - 1];
		const at = document.activeElement;
		if (event.shiftKey && (at === first || !$('undo-card').contains(at))) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && (at === last || !$('undo-card').contains(at))) {
			event.preventDefault();
			first.focus();
		}
	}, true);

	// Apply and Discard, wherever in the transcript they are. Delegated because a card is redrawn
	// every time its state changes, and a listener on each one would be a listener on each one.
	transcript.addEventListener('click', event => {
		const target = event.target;
		const button = target instanceof Element ? target.closest('[data-edit]') : null;
		if (!(button instanceof HTMLElement)) {
			return;
		}
		const card = button.closest('.block-edit');
		const host = button.closest('.message');
		if (!(card instanceof HTMLElement) || !(host instanceof HTMLElement)) {
			return;
		}
		// Off the moment it is clicked. Applying reads the file again, and two clicks in that time
		// would place the same edit twice.
		//
		// Except for the graph, which settles nothing: the card stays exactly as it is, so nothing
		// redraws it, so buttons switched off here would stay off for good. Opening it twice opens
		// the same comparison twice, and the second one simply replaces the first.
		if (button.dataset.edit !== 'graph') {
			for (const one of card.querySelectorAll('button')) {
				/** @type {HTMLButtonElement} */ (one).disabled = true;
			}
			card.classList.add('is-busy');
		}
		vscode.postMessage({
			type: { apply: 'applyEdit', discard: 'discardEdit', graph: 'showEditGraph' }[button.dataset.edit],
			index: Number(host.dataset.index),
			block: Number(card.dataset.block),
		});
	});

	// Allow, Always allow and Deny, delegated for the same reason the edit buttons are: a card is
	// redrawn every time its state changes.
	transcript.addEventListener('click', event => {
		const target = event.target;
		const button = target instanceof Element ? target.closest('[data-tool]') : null;
		if (!(button instanceof HTMLElement)) {
			return;
		}
		const card = button.closest('.block-tool');
		if (!(card instanceof HTMLElement)) {
			return;
		}
		for (const one of card.querySelectorAll('button')) {
			/** @type {HTMLButtonElement} */ (one).disabled = true;
		}
		card.classList.add('is-busy');
		vscode.postMessage({ type: 'toolDecision', call: card.dataset.call, decision: button.dataset.tool });
	});

	/** The quieter half of a row under the plus: what it is about right now, and where it goes. */
	function addRight(...said) {
		const right = document.createElement('span');
		right.className = 'add-right';
		right.append(...said);
		return right;
	}

	/** The right-hand side of a row when it is only a hint - a key, another way to do the same - which is the first thing to go at the narrow widths. */
	function addHint(...said) {
		const hint = addRight(...said);
		hint.classList.add('is-hint');
		return hint;
	}

	/** A key, drawn as one, for the right-hand side of a row whose shortcut is worth knowing. */
	function keyCap(key) {
		const cap = document.createElement('kbd');
		cap.textContent = key;
		return cap;
	}

	/** The line above the tools and the app goes with them: a rule over nothing is a rule too many. */
	function syncAddMenu() {
		addToolsSep.hidden = toolsButton.hidden && browserButton.hidden;
		// A row hidden while it had the focus leaves the focus on nothing, and the menu's keys are
		// heard on the menu - so the reader would be left with an open menu no key can reach.
		const focused = document.activeElement;
		if (!addMenu.hidden && (focused === toolsButton || focused === browserButton) && /** @type {HTMLElement} */ (focused).hidden) {
			menuRows(addMenu)[0]?.focus();
		}
	}

	/**
	 * The tools row under the plus.
	 *
	 * Says the number, and - where the budget bit - says how many were held back and which. That
	 * second half is the whole point of it: every product in this field truncates a long tool list,
	 * and the complaint is never the limit, it is that nothing on screen says what went. It is a
	 * row under the plus and not a chip in the composer, because it is about what the model can
	 * reach and not about this message - and a chip reading "connect a server" beside the model's
	 * name was the one thing in the row nobody else's editor has.
	 */
	function drawTools(state) {
		toolsButton.replaceChildren();
		toolsButton.classList.remove('is-mute');
		const row = (said, title, mute) => {
			toolsButton.append(glyph('tools'), text('add-label', 'MCP servers'), addRight(said, glyph('right')));
			toolsButton.title = title;
			toolsButton.classList.toggle('is-mute', mute);
		};
		if (!state.available) {
			toolsButton.hidden = !state.because;
			if (state.because) {
				row('no tools', state.because, true);
			}
			syncAddMenu();
			return;
		}
		toolsButton.hidden = false;
		syncAddMenu();
		const count = state.count || 0;
		if (count === 0) {
			// A mode that does not call tools is not a machine with no servers on it. Said the same
			// way round, somebody watching a server they started is told to connect one. Why this
			// mode calls none of them is written extension-side, because Plan and Agent are given
			// none for opposite reasons.
			if (state.withheld && (state.connected || 0) > 0) {
				row('not used here', (state.connected === 1 ? '1 tool is connected' : state.connected + ' tools are connected')
					+ '. ' + state.withheld + '\nClick to manage your servers.', true);
				return;
			}
			row('connect one', 'No MCP server is connected. Click to add one.', false);
			return;
		}
		const deferred = (state.deferred || []).length;
		const said = [
			`${count} tools from ${state.servers} ${state.servers === 1 ? 'server' : 'servers'}`,
			`about ${Math.round((state.tokens || 0) / 100) / 10}k of ${Math.round((state.budget || 0) / 100) / 10}k tokens`,
		];
		if (deferred) {
			said.push('', 'Held back until asked for:', ...(state.deferred || []).slice(0, 12));
			if (deferred > 12) {
				said.push(`and ${deferred - 12} more`);
			}
		}
		if ((state.revoked || []).length) {
			said.push('', 'No longer allowed without asking, because they changed:', ...state.revoked);
		}
		if (!state.native) {
			said.push('', 'This model has no tool API, so calls are read out of what it writes.');
		}
		row(deferred ? `${count} tools, ${deferred} held` : `${count} tools`, said.join('\n'), false);
	}

	toolsButton.addEventListener('click', () => {
		closeAddMenu();
		vscode.postMessage({ type: 'mcp' });
	});

	/**
	 * The app's row under the plus. Everything on it - the port, the sentence, whether it is dimmed -
	 * arrives composed from `pure/browserChip.ts`; this draws it and nothing else. The dot is by
	 * shape alone: hollow while a server is known, filled while the agent holds a page on it. It
	 * does not move, because the trail's running row already does.
	 */
	function drawBrowser(chip) {
		browserButton.replaceChildren();
		browserButton.hidden = !chip || chip.hidden;
		syncAddMenu();
		if (browserButton.hidden) {
			return;
		}
		browserButton.classList.toggle('is-mute', !!chip.mute);
		const dot = document.createElement('span');
		dot.className = `browser-dot is-${chip.dot}`;
		dot.setAttribute('aria-hidden', 'true');
		browserButton.append(glyph('window'), text('add-label', 'Your app'), addRight(dot, chip.text, glyph('right')));
		browserButton.title = chip.title;
		browserButton.setAttribute('aria-label', `The app: ${chip.text}. ${chip.title}`);
	}

	browserButton.addEventListener('click', () => {
		closeAddMenu();
		vscode.postMessage({ type: 'openApp' });
	});

	// The pictures on the trail, opened full size. Delegated because a row is redrawn whenever its
	// step changes.
	transcript.addEventListener('click', event => {
		const target = event.target;
		const button = target instanceof Element ? target.closest('[data-figure]') : null;
		if (!(button instanceof HTMLElement)) {
			return;
		}
		vscode.postMessage({ type: 'openImage', id: button.dataset.figure });
	});

	function openPicker() {
		closeAddMenu();
		closeSendMenu();
		picker.hidden = false;
		growFrom(picker, modelButton);
		modelButton.setAttribute('aria-expanded', 'true');
		pickerSearch.value = '';
		// On the half that holds the model about to answer, so opening the picker always shows the
		// current choice instead of hiding it behind a tab nobody pressed. With nothing chosen this
		// is the local one: nothing here connects a service for you, and a picker that opens on
		// Cloud for somebody who has connected none is a picker advertising an upsell.
		pickerTab = (pickerViews && pickerViews.opening) || 'local';
		drawPicker();
		// Ask again on the way in. A model pulled in a terminal, or Ollama started after the panel
		// opened, is otherwise invisible until the view is reloaded - which is what a Refresh button
		// in the title bar was for, and nobody should have to know that.
		vscode.postMessage({ type: 'refresh' });
		pickerSearch.focus();
	}

	function closePicker() {
		picker.hidden = true;
		modelButton.setAttribute('aria-expanded', 'false');
		// Put away, not handed on: the picker may open on the other half next time, and the line
		// should be under it from the start rather than slide across as the picker arrives.
		pickerTabIndicator?.leave();
	}

	modelButton.addEventListener('click', () => picker.hidden ? openPicker() : closePicker());
	pickerSearch.addEventListener('input', drawPicker);
	document.addEventListener('pointerdown', event => {
		if (!picker.hidden && !picker.contains(/** @type {Node} */(event.target)) && event.target !== modelButton && !modelButton.contains(/** @type {Node} */(event.target))) {
			closePicker();
		}
	}, true);

	/** Down from the field walks into the list, so the whole picker is reachable without a pointer. */
	pickerSearch.addEventListener('keydown', event => {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			/** @type {HTMLElement} */ (pickerList.querySelector('.model-row'))?.focus();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			closePicker();
			modelButton.focus();
		}
	});

	pickerList.addEventListener('keydown', event => {
		const rows = [...pickerList.querySelectorAll('.model-row')];
		const at = rows.indexOf(/** @type {Element} */(document.activeElement));
		if (event.key === 'ArrowDown' && at < rows.length - 1) {
			event.preventDefault();
			/** @type {HTMLElement} */ (rows[at + 1]).focus();
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			if (at <= 0) { pickerSearch.focus(); } else { /** @type {HTMLElement} */ (rows[at - 1]).focus(); }
		} else if (event.key === 'Escape') {
			event.preventDefault();
			closePicker();
			modelButton.focus();
		}
	});

	// --- what was said before -------------------------------------------------------------------------------

	const historyPanel = $('history-panel');
	const historyList = $('history-list');

	// Animate UI's highlight under the rows of every list a menu here holds: one background that
	// slides to the row the pointer or the keys are on (`nexusMotion.js`). The @ list's current row
	// is chosen by the keys without taking the focus, so it is named as well.
	if (motion) {
		motion.highlight(filesList, { item: '.file-row', current: '.file-row.is-current', className: 'row-highlight is-selection' });
		motion.highlight(modesList, { item: '.mode-row', className: 'row-highlight' });
		motion.highlight(pickerList, { item: '.model-row', className: 'row-highlight' });
		pickerTabIndicator = new motion.SlidingIndicator(pickerTabs, 'picker-tab-indicator', 'tabs');
		motion.highlight(addMenu, { item: '.add-row', className: 'row-highlight' });
		motion.highlight(sendMenu, { item: '.add-row', className: 'row-highlight' });
		motion.highlight(historyList, { item: '.history-row', className: 'row-highlight' });
		motion.highlight($('pending-files'), { item: '.pending-file', className: 'row-highlight' });
	}

	/** How long ago, in the terms a person would use rather than a date nobody reads. */
	function when(at) {
		const seconds = Math.max(0, (Date.now() - at) / 1000);
		if (seconds < 90) { return 'just now'; }
		const minutes = seconds / 60;
		if (minutes < 60) { return `${Math.round(minutes)} min ago`; }
		const hours = minutes / 60;
		if (hours < 24) { return `${Math.round(hours)} h ago`; }
		const days = Math.round(hours / 24);
		return days === 1 ? 'yesterday' : `${days} days ago`;
	}

	/**
	 * Hands the sentence in the composer to a task in a copy of the folder.
	 *
	 * Deliberately not `ask`: it does not clear the prompt, it does not set the panel working, and
	 * it leaves this conversation exactly where it was - the whole point is that the reader carries
	 * on here. The prompt is cleared only once the extension says a task was really started, since
	 * a refusal with the text already gone is a sentence somebody has to write twice.
	 */
	function runInBackground() {
		const trimmed = promptText().trim();
		const here = modes.find(one => one.id === mode);
		if (!here || !here.tools) {
			say('Background tasks run in Agent mode. Switch with Shift+Tab.', true);
			return;
		}
		if (!current) {
			say(models.length ? 'Choose a model first' : 'Install a model first', true);
			return;
		}
		// The shortcut still reaches here with the caret hidden: it goes where Send goes.
		if (cliChosen()) {
			ask(promptText());
			return;
		}
		if (!trimmed) {
			say('Say what the task should do first', true);
			return;
		}
		backgroundButton.disabled = true;
		sendBackground.disabled = true;
		vscode.postMessage({ type: 'background', text: trimmed, named: promptFiles(), pinned: promptPinned() });
	}

	/**
	 * What the strip above the composer says, or nothing where this conversation is not a task.
	 *
	 * Every word arrives composed; a button whose label is empty is one this state does not offer.
	 * The choosers are dimmed rather than hidden: a task runs on the model it was started with and
	 * always in Agent mode, and a chooser that silently did nothing would be worse than one that
	 * says why it cannot.
	 */
	function drawTaskStrip(strip) {
		taskStrip.hidden = !strip;
		document.body.classList.toggle('is-task', !!strip);
		if (!strip) {
			taskPlaceholder = '';
			refreshEmpty();
			modelButton.disabled = false;
			modeButton.disabled = false;
			// The choosers carry a title only while a task dims them, to say why. The lifted copy goes
			// too, or the tooltip hands it back to a chooser hovered as the task ends.
			for (const chooser of [modelButton, modeButton]) {
				chooser.removeAttribute('title');
				chooser.removeAttribute('data-nexus-title');
			}
			sendButton.title = 'Send (Enter)';
			stopButton.title = 'Stop generating (Escape)';
			return;
		}
		taskStrip.className = `is-${strip.state}`;
		taskStrip.setAttribute('aria-label', strip.spoken);
		$('task-strip-said').textContent = strip.said;
		for (const [id, label] of [['allow', strip.allow], ['always', strip.always], ['deny', strip.deny], ['review', strip.review], ['apply', strip.apply]]) {
			const button = $(`task-strip-${id}`);
			button.hidden = !label;
			button.textContent = label || '';
		}
		modelButton.disabled = true;
		modelButton.title = strip.modelTitle;
		modeButton.disabled = true;
		modeButton.title = 'A background task is always in Agent mode';
		taskPlaceholder = strip.placeholder;
		refreshEmpty();
		sendButton.title = 'Send to the task (Enter)';
		stopButton.title = 'Stop the task (Escape)';
	}

	for (const id of ['allow', 'always', 'deny', 'review', 'apply']) {
		$(`task-strip-${id}`).addEventListener('click', () => vscode.postMessage({ type: 'taskAction', action: id }));
	}
	$('task-strip-more').addEventListener('click', () => vscode.postMessage({ type: 'openTasks' }));

	function drawHistory(items, currentId) {
		historyList.replaceChildren();
		$('history-empty').hidden = items.length > 0;
		for (const item of items) {
			const row = document.createElement('li');
			row.className = `history-row${item.id === currentId ? ' is-current' : ''}`;

			const open = document.createElement('button');
			open.className = 'history-open';
			open.type = 'button';
			open.title = item.title;
			if (item.task) {
				const mark = document.createElement('span');
				mark.className = `history-mark is-${item.task}`;
				mark.setAttribute('aria-hidden', 'true');
				open.append(mark);
			}
			open.append(text('history-title', item.title));
			open.append(text('history-when', `${item.task ? 'background task · ' : ''}${when(item.updatedAt)} · ${item.exchanges} question${item.exchanges === 1 ? '' : 's'}`));
			if (item.taskWord) {
				open.setAttribute('aria-label', `${item.taskWord}: ${item.title}`);
			}
			open.addEventListener('click', () => {
				closeHistory();
				vscode.postMessage({ type: 'open', id: item.id });
			});

			const forget = document.createElement('button');
			forget.className = 'ghost history-forget';
			forget.type = 'button';
			forget.title = 'Forget this conversation';
			forget.setAttribute('aria-label', `Forget ${item.title}`);
			forget.append(glyph('close'));
			forget.addEventListener('click', event => {
				event.stopPropagation();
				vscode.postMessage({ type: 'forget', id: item.id });
			});

			row.append(open, forget);
			historyList.append(row);
		}
	}

	function openHistory() {
		historyPanel.hidden = false;
		vscode.postMessage({ type: 'history' });
		/** @type {HTMLElement} */ (historyList.querySelector('.history-open'))?.focus();
	}

	function closeHistory() {
		historyPanel.hidden = true;
	}

	historyPanel.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			event.preventDefault();
			closeHistory();
			prompt.focus();
		}
	});
	// The button that opens this lives in the view's title bar, outside the webview, so a click on
	// it is never seen here: closing on the way out is only about clicks inside the panel.
	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!historyPanel.hidden && !historyPanel.contains(target)) {
			closeHistory();
		}
	}, true);

	// --- installing ---------------------------------------------------------------------------------------

	// Worked out where the catalog is, and sent over: which models are worth offering is a decision,
	// and a second copy of it here is a second answer to it.
	let popular = [];

	function drawSuggestions() {
		const host = installSuggestions;
		host.replaceChildren();
		// Only while there is nothing to choose from. With a list above them they are a second,
		// worse copy of it - four models under a hundred - and they are most of the reason the
		// footer used to be taller than the list it sat under.
		host.hidden = models.some(model => !model.remote);
		if (host.hidden) {
			return;
		}
		for (const one of popular) {
			const held = models.some(model => model.name === one.model);
			const button = document.createElement('button');
			button.className = `suggestion${held ? ' is-held' : ''}`;
			button.type = 'button';
			button.title = held ? `${one.model} is installed - use it` : `Install ${one.model}`;
			button.append(familyGlyph(one.family), text('suggestion-name', one.model));
			if (one.size) {
				button.append(text('size', one.size));
			}
			button.append(glyph(held ? 'check' : 'down', 'suggestion-mark'));
			button.addEventListener('click', () => {
				if (held) {
					current = one.model;
					closePicker();
					drawChooser();
					save();
					vscode.postMessage({ type: 'pick', model: current });
					prompt.focus();
					return;
				}
				install(one.model);
			});
			host.append(button);
		}
	}

	function install(model) {
		// Cancel is shown exactly while a download is running, wherever it was started (pullProgress
		// shows it for one the library began). Starting a second one would replace the first without
		// saying so, and the first one's completion would then take the Cancel button away from the
		// one still going.
		if (!installCancel.hidden) {
			return;
		}
		installProgress.hidden = false;
		installCancel.hidden = false;
		installBar.classList.add('is-indeterminate');
		installBarFill.style.width = '';
		installStatus.textContent = `${model} starting`;
		vscode.postMessage({ type: 'pull', model });
	}

	installCancel.addEventListener('click', () => vscode.postMessage({ type: 'cancelPull' }));
	$('browse-models').addEventListener('click', () => {
		closePicker();
		vscode.postMessage({ type: 'browse' });
	});
	// The one thing worth doing on the cloud tab. It opens the library on its own Cloud half, where
	// the card offering a service is how that service is connected.
	$('connect-service').addEventListener('click', () => {
		closePicker();
		vscode.postMessage({ type: 'browse', tab: 'cloud' });
	});

	// --- the chrome ---------------------------------------------------------------------------------------

	sendButton.append(glyph('send'));
	stopButton.append(glyph('stop'), document.createTextNode('Stop'));
	backgroundButton.append(glyph('chevron', 'when-split'), glyph('background', 'when-alone'));
	const BACKGROUND_KEY = /Mac|iP(hone|ad)/.test(navigator.platform) ? '\u2318\u21e7Enter' : 'Ctrl+Shift+Enter';
	drawSendGroup();
	backgroundButton.addEventListener('click', () => {
		// While an answer streams Send is gone, and this is the task button itself.
		if (sendButton.hidden) {
			runInBackground();
			return;
		}
		if (sendMenu.hidden) {
			openSendMenu();
		} else {
			closeSendMenu();
		}
	});
	sendNow.append(glyph('send'), text('add-label', 'Send'), addHint(keyCap('Enter')));
	sendNow.addEventListener('click', () => {
		closeSendMenu();
		ask(promptText());
	});
	sendBackground.append(glyph('background'), text('add-label', 'Run in the background'), addHint(keyCap(BACKGROUND_KEY)));
	sendBackground.title = 'Start a task in a copy of the folder. This conversation stays as it is';
	sendBackground.addEventListener('click', () => {
		closeSendMenu();
		runInBackground();
	});
	menuKeys(sendMenu, closeSendMenu, backgroundButton);
	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!sendMenu.hidden && !sendMenu.contains(target) && !backgroundButton.contains(target)) {
			closeSendMenu();
		}
	}, true);
	$('task-strip-more').append(glyph('tasks'));
	toBottom.append(glyph('down'));

	$('retry').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	sendButton.addEventListener('click', () => ask(promptText()));
	stopButton.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

	/**
	 * The icon's colour, put back on every pill that lost it on the way in.
	 *
	 * A pill goes in through `insertHTML`, the one route that puts it on the browser's undo stack,
	 * and that route re-parses it from markup - where a style attribute is exactly what this panel's
	 * CSP refuses (`style-src-attr`, seen as a violation in the running window). So the colour, set as
	 * a property when the pill was drawn, never arrived, and every file named with @ wore its icon in
	 * the text colour beside a chip wearing the same icon in the theme's. The colour travels on the
	 * pill in `data-icon`, and is set again from there as a property, which the CSP does not govern.
	 */
	function paintPills() {
		for (const pill of prompt.querySelectorAll('.mention[data-icon]')) {
			const mark = pill.firstElementChild;
			const icon = JSON.parse(pill.dataset.icon);
			if (mark && mark.classList.contains('file-icon') && icon.color && !mark.style.color) {
				mark.style.color = icon.color;
			}
		}
	}

	prompt.addEventListener('input', () => {
		paintPills();
		refreshEmpty();
		save();
		updateFiles();
	});

	/**
	 * Gives the caret somewhere to be.
	 *
	 * A contenteditable that has never been typed into has no child nodes at all, and clicking it
	 * anchors the selection on the `<div>` itself. `insertText` does nothing in that state - not an
	 * error, nothing - while `insertLineBreak` and ordinary typing both work, which is why it looks
	 * like only pasting is broken. Measured: click the empty composer, press Ctrl+V, and the text
	 * on the clipboard goes nowhere; do it again after typing one character and it pastes.
	 *
	 * An empty text node counts as somewhere. It reads as no text, so `is-blank` still holds and the
	 * placeholder stays up.
	 */
	function caretSomewhere() {
		if (prompt.firstChild) {
			return;
		}
		prompt.appendChild(document.createTextNode(''));
		const range = document.createRange();
		range.setStart(prompt.firstChild, 0);
		range.collapse(true);
		const selection = document.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
	}

	/**
	 * Puts text where the caret is, whatever the browser thinks of the field.
	 *
	 * `insertText` is tried first and is what normally runs, because it is the only route that puts
	 * the change on the browser's own undo stack - one Ctrl+Z takes a paste back out, which is the
	 * whole reason paste is intercepted rather than left alone. But it **returns false and does
	 * nothing** on a field that has never held anything, and a paste that silently vanishes is worse
	 * than a paste that cannot be undone in one press. So the range is written to by hand when that
	 * happens, and the field is told it changed either way - `input` does not fire for a change the
	 * page made itself, and without it the placeholder stays up over the text that was just pasted.
	 */
	function insertAtCaret(text) {
		caretSomewhere();
		if (document.execCommand('insertText', false, text)) {
			return;
		}
		const selection = document.getSelection();
		if (!selection.rangeCount) {
			return;
		}
		const range = selection.getRangeAt(0);
		range.deleteContents();
		const written = document.createTextNode(text);
		range.insertNode(written);
		range.setStartAfter(written);
		range.collapse(true);
		selection.removeAllRanges();
		selection.addRange(range);
	}

	/**
	 * Puts something drawn - a pill - where the caret is.
	 *
	 * The twin of `insertAtCaret`, and it has to be a twin rather than an argument: that one takes
	 * a string and a pill is an element, so passing one to the other writes the words
	 * `[object HTMLSpanElement]` into the sentence. It happened, and it is the kind of mistake the
	 * type system in a plain script cannot make for us, so the two are named for what they carry.
	 *
	 * `insertHTML` for the same reason the other one uses `insertText`: it is the only route that
	 * puts the change on the browser's own undo stack, so one Ctrl+Z takes the pill back out again.
	 * It fails on a field that has never held anything, exactly as `insertText` does, so the range
	 * is written to by hand when that happens.
	 */
	function insertDrawnAtCaret(node) {
		caretSomewhere();
		// Its style attributes come off first. The CSP refuses them in markup, so they would never
		// arrive anyway - `paintPills` puts the colour back as a property - and each one refused is
		// a console error per pill.
		const markup = /** @type {HTMLElement} */ (node.cloneNode(true));
		for (const one of [markup, ...markup.querySelectorAll('[style]')]) {
			one.removeAttribute('style');
		}
		if (document.execCommand('insertHTML', false, markup.outerHTML)) {
			return;
		}
		const selection = document.getSelection();
		if (!selection.rangeCount) {
			return;
		}
		const range = selection.getRangeAt(0);
		range.deleteContents();
		range.insertNode(node);
		range.setStartAfter(node);
		range.collapse(true);
		selection.removeAllRanges();
		selection.addRange(range);
	}

	// A rich field takes whatever is dropped on it, styles and all. Only the words are wanted, and
	// insertText rather than a node so that one Ctrl+Z takes it back out.
	//
	// A picture on the clipboard is taken as well, and both halves are handled rather than one: a
	// copy out of a browser regularly carries an image file *and* the HTML around it, and a
	// screenshot tool carries an image and nothing else. Only `text/plain` and real files are read -
	// `text/html` is markup about the picture, not the picture.
	prompt.addEventListener('paste', event => {
		event.preventDefault();
		const clipboard = event.clipboardData;
		const written = clipboard ? clipboard.getData('text/plain') : '';
		if (clipboard && clipboard.files && clipboard.files.length) {
			void takeImages(clipboard.files);
		}
		if (written) {
			insertAtCaret(written);
			prompt.dispatchEvent(new Event('input', { bubbles: true }));
		}
	});
	prompt.addEventListener('blur', () => setTimeout(closeFiles, 120));

	prompt.addEventListener('keydown', event => {
		// The file list owns these keys while it is open: Enter there is choosing a file, not
		// sending a half-typed message, which is the one thing that would make it worse than useless.
		if (!filesPanel.hidden && fileMatches.length) {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				fileChoice = (fileChoice + (event.key === 'ArrowDown' ? 1 : -1) + fileMatches.length) % fileMatches.length;
				drawFiles();
				return;
			}
			// Enter or Tab, and Ctrl/Cmd+Enter as before, choose the row. Shift or Alt with it means
			// what it means elsewhere in the composer - Ctrl+Shift+Enter is a background task, Shift+Tab
			// the next mode - and while an input method is composing, Enter is choosing its candidate.
			// Ctrl/Cmd stay in: let through, Ctrl+Enter reached the send below and posted a half-typed
			// `@src/ca` as the question.
			const plain = !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229;
			if ((event.key === 'Enter' || event.key === 'Tab') && plain) {
				event.preventDefault();
				chooseFile(fileChoice);
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				closeFiles();
				return;
			}
		}
		// Handled here rather than contributed as a keybinding: Ctrl/Cmd+Shift+Enter is bound three
		// times over in the workbench, and a composer that stops the event is the only place it can
		// mean this without taking the key from anybody.
		if (event.key === 'Enter' && event.shiftKey && (event.ctrlKey || event.metaKey) && !event.isComposing) {
			event.preventDefault();
			runInBackground();
			return;
		}
		// While an input method is composing, Enter is choosing a candidate, not sending. Sending
		// there would post half a word in every language that needs one.
		if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			ask(promptText());
		} else if (event.key === 'Enter' && event.shiftKey) {
			// The browser would give a div here, and a div is a paragraph nobody asked for.
			event.preventDefault();
			document.execCommand('insertLineBreak');
			refreshEmpty();
			save();
		} else if (event.key === 'Tab' && event.shiftKey && modes.length) {
			// The next mode round the ring. Taken from the composer only, so Shift+Tab
			// still walks backwards out of every other control in the panel.
			event.preventDefault();
			const at = modes.findIndex(one => one.id === mode);
			setMode(modes[(at + 1 + modes.length) % modes.length].id);
		} else if (event.key === 'Escape' && working) {
			event.preventDefault();
			vscode.postMessage({ type: 'stop' });
		}
	});

	const STARTERS = [
		{ glyph: 'blueprint', label: 'Explain the function I am in', prompt: 'Explain what this function does, step by step.' },
		{ glyph: 'bug', label: 'Find what is wrong here', prompt: 'Review this code and point out bugs or risky patterns. Be specific about lines.' },
		{ glyph: 'graph', label: 'How does this file fit in?', prompt: 'Using the workspace context, explain how this file relates to the ones around it.' },
	];

	/**
	 * The first thing anyone sees. With models installed it offers the three things this panel can
	 * do that a chat box cannot; with none it says so and points at the one thing that would help,
	 * because three starter prompts nobody can run is a worse first impression than no panel.
	 */
	function drawStarters() {
		const host = $('starters');
		host.replaceChildren();

		// Before the first list arrives nothing is known, and "no models" would be a lie told to
		// everyone who opens the panel for a moment.
		if (!listed) {
			return;
		}
		if (models.length === 0) {
			$('empty-title').textContent = 'No models on this machine yet';
			$('empty-body').textContent = 'Nexus AI answers with a model you have downloaded. One of about a gigabyte is enough to start.';
			const install = document.createElement('button');
			install.className = 'starter';
			install.type = 'button';
			install.append(glyph('down'), document.createTextNode('Install a model'));
			install.addEventListener('click', () => openPicker());
			host.append(install);
			return;
		}

		$('empty-title').textContent = 'Ask about the code in front of you';
		$('empty-body').textContent = 'The editor hands over the function you are in, where the file sits in the workspace, and the code itself. It is named on every message.';
		for (const starter of STARTERS) {
			const button = document.createElement('button');
			button.className = 'starter';
			button.type = 'button';
			button.append(glyph(starter.glyph), document.createTextNode(starter.label));
			button.addEventListener('click', () => ask(starter.prompt));
			host.append(button);
		}
		// A fourth, only while the app is running: the one question this panel can now answer by
		// looking rather than by reading. It puts the panel in Agent mode, which is the mode that
		// looks - asked in any other, the page is not among the tools - and the button says so,
		// in its label and on hover, because a mode switch is a decision the reader has to see:
		// Agent is the one mode that writes to the workspace, and it stays chosen afterwards.
		if (appChip && appChip.suggest) {
			const button = document.createElement('button');
			button.className = 'starter';
			button.type = 'button';
			button.title = 'Switches the panel to Agent mode, which opens the page in a browser of its own and reads what it logs.';
			button.append(glyph('window'), document.createTextNode(appChip.suggest));
			button.addEventListener('click', () => {
				if (mode !== 'agent') {
					setMode('agent');
				}
				ask('The page is not showing what it should. Open it, read what it logs and shows, and find the cause in the code.');
			});
			host.append(button);
		}
	}

	/** What the extension last said about the app, for the starter that only makes sense while it runs. */
	let appChip = null;

	// --- what the extension says ------------------------------------------------------------------------------

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'iconFont':
				loadIconFont(message.uri);
				refreshIcons();
				// The theme changed, so the offered file's icon is asked for again with the pills'.
				offeredIcons.clear();
				drawAttachments();
				break;

			// The theme changed under a draft, or a pill was restored with an icon from a theme that
			// is no longer the theme. Only the pills on screen are redrawn; the sentence around them
			// is the reader's and is not touched.
			case 'icons': {
				for (const pill of prompt.querySelectorAll('.mention')) {
					const icon = message.icons && message.icons[pill.dataset.path];
					if (icon && icon.char) {
						pill.dataset.icon = JSON.stringify(icon);
						pill.replaceChild(kindMark(pill.dataset.name, icon), pill.firstChild);
					}
				}
				// The file the editor offers wears the same icon as a file named with @. Every one that
				// was asked for is kept, offered now or not: the reader may have moved on to another
				// file before the answer came, and will be back.
				let offeredNow = false;
				for (const [path, icon] of Object.entries(message.icons || {})) {
					if (offeredIcons.has(path) && icon) {
						offeredIcons.set(path, icon);
						offeredNow = offeredNow || attachments.some(one => one.id === 'file' && one.label === path);
					}
				}
				if (offeredNow) {
					drawAttachments();
				}
				break;
			}

			case 'stage':
				stagePinned(message.parts);
				break;

			case 'blueprintTarget':
				drawBlueprintTarget(message.target);
				if (message.focus) {
					prompt.focus();
					caretAtEnd();
					announce(`Changing ${message.target.name} on the Blueprint. Say what to change.`);
				}
				break;

			case 'commands':
				// Only while the list is still asking for commands: a reply that lands after the `/`
				// was deleted is dropped rather than drawn over whatever the reader is doing now.
				if (fileQuery && fileQuery.commands) {
					commandList = message.commands || [];
					commandsBlocked = message.blocked === true;
					showCommands();
				}
				break;

			case 'files':
				// The query is carried back so a slow answer for an older prefix cannot draw itself
				// over a newer one, and so a list that arrived after the @ was deleted is dropped.
				if (fileQuery && !fileQuery.commands && message.query === fileQuery.query) {
					fileMatches = withScopes(message.files || [], message.query);
					drawFiles();
				}
				break;

			case 'symbols':
				// The language servers' answer, after the files: merged in if it is still an answer to
				// what is typed, ahead of the files, and without moving the row somebody has already
				// arrowed down to.
				if (fileQuery && !fileQuery.commands && message.query === fileQuery.query && Array.isArray(message.symbols)) {
					withSymbols(message.symbols);
				}
				break;

			case 'edits':
				updateEdits(message.index, message.edits || {});
				break;

			case 'checkpoint':
				updateCheckpoint(message.index, message.checkpoint);
				break;

			case 'pending':
				drawPending(message.pending);
				break;

			case 'undoPreview':
				// Only where the dialog is still open on the question it was asked about: the
				// answer takes a moment, and by then the reader may have closed it or opened
				// another.
				if (asking === message.index) {
					showUndo(message.preview);
				}
				break;

			case 'restored':
				// Said once, here, rather than left to the transcript: the transcript is not a live
				// region, so a redraw says nothing at all.
				announce([message.said, ...(message.held || [])].filter(Boolean).join(' '));
				break;

			case 'steps': {
				const entry = messages[message.index];
				const host = trailOf(message.index);
				if (!entry || !host) {
					break;
				}
				entry.steps = entry.steps || [];
				if (message.kind === 'grow') {
					const step = entry.steps[message.at];
					if (step) {
						step.detail = (step.detail || '') + message.text;
						const detail = host.children[message.at] && host.children[message.at].querySelector('.step-detail');
						if (detail) {
							detail.appendChild(document.createTextNode(message.text));
						}
					}
				} else {
					entry.steps = entry.steps.slice(0, message.from).concat(message.steps);
					drawSteps(host, message.from, message.steps);
				}
				stick();
				break;
			}

			// What the tools row under the plus says. Sent rather than worked out here: the budget and the deferral
			// are one answer, in pure/toolBudget.ts, and a second copy in the panel is a second answer.
			case 'tools': {
				drawTools(message);
				break;
			}

			// The host did not draw the tip: for good in a build without the workbench side, or this once
			// where there was no room beside the panel. Either way the menu places it beside or over itself.
			case 'sideTipLocal': {
				if (motion && message.always) {
					motion.outsideTip = undefined;
				}
				motion?.tipHere();
				break;
			}
			case 'browser': {
				const before = appChip && appChip.suggest;
				appChip = message.chip || null;
				drawBrowser(message.chip);
				// The starter about the page comes and goes with the server, and only the empty
				// screen shows starters at all.
				if ((appChip && appChip.suggest) !== before) {
					drawStarters();
				}
				break;
			}

			case 'tool': {
				const entry = messages[message.index];
				if (!entry) {
					break;
				}
				const calls = (entry.calls || []).filter(one => one.id !== message.call.id);
				entry.calls = [...calls, message.call];
				const host = transcript.querySelector(`.message[data-index="${message.index}"]`);
				if (host instanceof HTMLElement) {
					const strip = host.querySelector('.tool-strip');
					const drawn = toolStrip(entry.calls);
					if (strip) {
						strip.replaceWith(drawn);
					} else {
						const before = host.querySelector('.message-foot');
						host.insertBefore(drawn, before);
					}
				}
				if (message.call.state === 'awaiting') {
					// Said once, when it happens. The transcript itself is not a live region: a
					// streaming reply is redrawn many times a second and would be read out each time.
					announce(`${message.call.tool || message.call.name} is waiting for you to allow it`);
				}
				save();
				break;
			}

			case 'backgroundStarted': {
				backgroundButton.disabled = false;
				sendBackground.disabled = false;
				if (message.ok) {
					clearPrompt();
					save();
				}
				say(message.said || '', !message.ok);
				return;
			}
			case 'task': {
				drawTaskStrip(message.strip || null);
				return;
			}
			case 'taskDone': {
				// The composer comes back: what was running was the task, and a follow-up typed here
				// starts it again in the same folder.
				live = null;
				setWorking(false);
				save();
				announce(`Task ${(message.word || 'finished').toLowerCase()}`);
				return;
			}
			case 'restore': {
				// This view was just built - which happens every time the sidebar shows it again -
				// and the extension is telling it what the conversation actually is. That is the
				// only copy that survived, so it wins over anything left in getState.
				messages = (message.turns || []).map(turn => ({
					role: turn.role,
					text: turn.text,
					blocks: turn.blocks,
					attached: turn.attached,
					left: turn.left,
					unread: turn.unread,
					model: turn.model,
					usage: turn.usage,
					error: turn.error,
					edits: turn.edits,
					steps: turn.steps,
					// Named, not spread: everything here is copied field by field, and a field left
					// out of this list is one that vanishes every time the sidebar is hidden - with
					// nothing on screen to say it ever existed.
					calls: turn.calls,
					tests: turn.tests,
					checkpoint: turn.checkpoint,
					images: turn.images,
					command: turn.command,
				}));
				modes = message.modes || modes;
				if (typeof message.expandThoughts === 'boolean') {
					expandThoughts = message.expandThoughts;
				}
				imageLimits = message.imageLimits || imageLimits;
				// The file dialog offers exactly the types the extension will accept. Set from the
				// wire so this list lives in one place; a paste and a drop are still checked by the
				// bytes on the other side, which is the only check that decides anything.
				attachInput.accept = (imageLimits.types || []).join(',');
				// Not drawn at all where attaching is switched off, rather than drawn and refusing:
				// a button that exists and does nothing is worse than one that is not there.
				attachButton.hidden = imageLimits.enabled === false;
				mode = message.mode || mode;
				drawMode();
				render();
				drawPending(message.pending);
				// After `drawMode`, which puts the choosers back: a task's conversation dims them
				// again, and the order decides which of the two wins on a rebuilt view.
				drawTaskStrip(message.task || null);
				if (message.working && messages.length) {
					const element = /** @type {HTMLElement} */ (transcript.querySelector('.message:last-child'));
					live = {
						element,
						body: /** @type {HTMLElement} */ (element.querySelector('.body')),
						question: /** @type {HTMLElement} */ (element.previousElementSibling),
						index: messages.length - 1,
					};
					if (!messages[live.index].text) {
						live.body.replaceChildren(thinking());
					}
				}
				setWorking(!!message.working);
				// A download does not stop because the panel was put away.
				if (message.pulling) {
					installCancel.hidden = false;
					installProgress.hidden = false;
					installStatus.textContent = `${message.pulling} downloading`;
					say(`Downloading ${message.pulling}`, false);
				}
				save();
				break;
			}

			case 'status':
				document.body.classList.toggle('is-offline', !message.available);
				if (!message.available) {
					$('offline-detail').textContent = [message.baseUrl, message.error].filter(Boolean).join(' - ');
				}
				break;

			case 'models':
				models = message.models || [];
				// Kept only where one arrived. A list that failed to build would otherwise take the
				// tabs down to two zeroes while the models themselves are still on screen.
				pickerViews = message.picker || pickerViews;
				current = message.current || '';
				popular = message.popular || popular;
				listed = true;
				document.body.classList.toggle('has-no-models', models.length === 0);
				drawChooser();
				drawStarters();
				drawSuggestions();
				if (!picker.hidden) {
					drawPicker();
				}
				say('', false);
				break;

			// The chosen model has changed, so which half the picker opens on has too. Nothing else
			// about the list moves, so the list itself is not re-drawn unless it is on screen.
			case 'picker':
				pickerViews = message.picker || pickerViews;
				if (!picker.hidden) {
					drawPicker();
				}
				break;
			case 'picked':
				current = message.model || '';
				save();
				drawChooser();
				if (!picker.hidden) {
					drawPicker();
				}
				break;

			// One failed call is not news that every model has been uninstalled, so the list stands.
			case 'modelsFailed':
				say(message.error, true);
				break;

			case 'attached':
				if (live && live.question && ((message.included || []).length || (message.dropped || []).length || (message.unread || []).length)) {
					messages[live.index - 1].attached = message.included || [];
					messages[live.index - 1].left = message.dropped || [];
					messages[live.index - 1].unread = message.unread || [];
					live.question.appendChild(contextNote(message.included || [], message.dropped, message.unread));
					stick();
				}
				break;

			case 'attachments':
				attachments = (message.parts || []).map(part => ({ ...part, off: attachments.find(one => one.id === part.id)?.off }));
				drawAttachments();
				break;

			case 'draftImages':
				draftImages = message.images || [];
				blindTo = message.blind || '';
				drawImages();
				break;

			case 'imageRefused':
				say(message.because, true);
				break;

			case 'begin':
				begin(message);
				break;

			case 'delta':
				if (live) {
					if (live.body.querySelector('.thinking')) {
						live.body.replaceChildren();
					}
					const entry = messages[live.index];
					entry.blocks = entry.blocks || [];
					if (message.kind === 'append') {
						// A fence that is only growing. Appending to the text node it is already in
						// keeps the reader's selection and the code block's own scroll position,
						// which redrawing the block would throw away several times a second.
						const block = entry.blocks[message.index];
						if (block && block.kind === 'code') {
							block.text += message.text;
							const code = live.body.children[message.index]?.querySelector('pre code');
							if (code) {
								code.appendChild(document.createTextNode(message.text));
							}
						}
					} else {
						entry.blocks = entry.blocks.slice(0, message.from).concat(message.blocks);
						drawBlocks(live.body, message.from, message.blocks, true, messages[live.index] && messages[live.index].edits);
					}
					stick();
				}
				break;

			case 'done': {
				if (live) {
					const entry = messages[live.index];
					entry.text = message.text || '';
					entry.usage = message.usage;
					entry.error = message.error;
					entry.stopped = message.cancelled;
					entry.tests = message.tests;
					entry.done = true;
					live.body.querySelector('.thinking')?.remove();
					if (message.error) {
						live.body.appendChild(errorLine(message.error));
					} else if (!entry.text) {
						live.body.appendChild(quietLine(message.cancelled ? 'Stopped before it said anything.' : 'The model returned nothing.'));
					}
					if (message.tests) {
						live.body.appendChild(testsLine(message.tests));
					}
					live.element.appendChild(foot(entry, live.index));
					// Said out loud too: an answer whose tests are red is the case a screen reader
					// would otherwise be told is simply ready.
					announce(message.error
						? `Failed: ${message.error}`
						: message.cancelled ? 'Stopped' : message.tests ? `Answer ready. ${message.tests.text}` : 'Answer ready');
				}
				live = null;
				setWorking(false);
				say(message.cancelled ? 'Stopped' : '', false);
				save();
				stick();
				break;
			}

			case 'usage': {
				drawUsage(message.report);
				break;
			}

			case 'pullProgress': {
				// The library installs through the same installer, so a download can be under way that
				// this panel did not start. It is shown here all the same, which is also what keeps
				// a suggestion from starting a second one over it.
				installProgress.hidden = false;
				installCancel.hidden = false;
				const known = message.total > 0;
				installBar.classList.toggle('is-indeterminate', !known);
				if (known) {
					const percent = Math.round((message.completed || 0) / message.total * 100);
					installBarFill.style.width = `${percent}%`;
					installStatus.textContent = `${message.model} ${message.status} ${percent}%`;
					// The picker can be closed while this runs, so the one line that is always
					// visible carries it too.
					say(`${message.model} ${percent}%`, false);
				} else {
					installStatus.textContent = `${message.model} ${message.status}`;
					say(`${message.model} ${message.status}`, false);
				}
				installStatus.title = installStatus.textContent;
				break;
			}

			case 'pullDone':
				installCancel.hidden = true;
				installBar.classList.remove('is-indeterminate');
				installBarFill.style.width = message.error || message.cancelled ? '0' : '100%';
				installStatus.textContent = message.error ? message.error : message.cancelled ? `${message.model} cancelled` : `${message.model} installed`;
				installStatus.title = installStatus.textContent;
				// The picker is where a download lives, and a download is worth hearing about even
				// if you have looked away from it.
				announce(message.error ? `Install failed: ${message.error}` : message.cancelled ? 'Install cancelled' : `${message.model} installed`);
				if (message.error) {
					say(`Install failed: ${message.error}`, true);
				}
				break;

			case 'history':
				drawHistory(message.items || [], message.current);
				break;

			case 'toggleHistory':
				if (historyPanel.hidden) {
					openHistory();
				} else {
					closeHistory();
				}
				break;

			case 'cleared':
				messages = [];
				live = null;
				setWorking(false);
				closeHistory();
				drawPending(undefined);
				closeUndo();
				render();
				save();
				say('', false);
				break;
		}
	});

	// --- start ----------------------------------------------------------------------------------------------

	drawStarters();
	drawSuggestions();
	drawChooser();
	drawAttachments();
	drawImages();
	setPrompt(Array.isArray(saved.draft) ? saved.draft : (saved.draft ? [{ kind: 'text', text: saved.draft }] : []));
	render();
	vscode.postMessage({ type: 'ready' });
}());
