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
	const prompt = /** @type {HTMLTextAreaElement} */ ($('prompt'));
	const composer = $('composer');
	const attachmentsEl = $('attachments');
	const statusEl = $('status');
	const sendButton = $('send');
	const stopButton = $('stop');
	const modelButton = $('model');
	const picker = $('picker');
	const pickerSearch = /** @type {HTMLInputElement} */ ($('picker-search'));
	const pickerList = $('picker-list');
	const pickerEmpty = $('picker-empty');
	const installName = /** @type {HTMLInputElement} */ ($('install-name'));
	const installStart = $('install-start');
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
		stop: 'M4 4h6v6H4z',
		copy: 'M5 5h6.5v6.5H5zM2.5 9V2.5H9',
		check: 'M2.5 7.5L5.5 10.5L11.5 3.5',
		retry: 'M11.6 4.6A5 5 0 1 0 12 8M11.6 1.6v3.2H8.4',
		insert: 'M7 2v7M4.4 6.4L7 9l2.6-2.6M2.5 12h9',
		close: 'M3.5 3.5l7 7M10.5 3.5l-7 7',
		clock: 'M7 2.2a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6zM7 4.4V7l1.9 1.4',
		plus: 'M7 3v8M3 7h8',
		chevron: 'M3.5 5.5L7 9l3.5-3.5',
		down: 'M7 3v8M3.6 7.6L7 11l3.4-3.4',
		// One per purpose, because a monochrome theme cannot tell them apart by colour.
		code: 'M5 3.5L2 7l3 3.5M9 3.5L12 7l-3 3.5',
		reasoning: 'M7 1.8a3.4 3.4 0 0 0-3 5v1.6h6V6.8a3.4 3.4 0 0 0-3-5zM5.4 10.6h3.2M6 12.2h2',
		vision: 'M1.6 7S3.6 3.4 7 3.4 12.4 7 12.4 7 10.4 10.6 7 10.6 1.6 7 1.6 7z M7 5.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8z',
		embedding: 'M7 2.2v9.6M2.6 4.6l8.8 4.8M11.4 4.6l-8.8 4.8',
		general: 'M7 1.9l4.4 2.55v5.1L7 12.1 2.6 9.55v-5.1L7 1.9z',
		// The three things this panel can do that a chat box cannot.
		blueprint: 'M2.2 3.4h4.2v3H2.2zM7.6 7.6h4.2v3H7.6zM4.3 6.4v2.7h3.3',
		graph: 'M3.4 3.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM10.6 7.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM4.7 5.6l4.8 2.6',
		bug: 'M4.6 5.4a2.4 2.4 0 0 1 4.8 0v2.8a2.4 2.4 0 0 1-4.8 0zM4.6 6.6H2.4M9.4 6.6h2.2M4.6 8.8H2.6M9.4 8.8h2M5.4 4.4L4.4 3.2M8.6 4.4l1-1.2',
	};

	/**
	 * A mark per family of model, so the list can be read down the left edge without reading a
	 * word of it. Drawn in the same hand as everything else rather than borrowed: these stand for
	 * the makers, they are not their logos.
	 */
	const FAMILIES = {
		llama: 'M4.6 12.4l.5-4.9c0-2 1.5-3 3-3h2.5l1 1.5-1 1.5H8.6M6.5 4.6L6.1 2.6M8.5 4.5l.4-1.9',
		deepseek: 'M2 8.4c1.6 2.5 6 3 8.5 1l1.6.3-1-1.8c.5-2.5-3-4-5.5-2.5M9.6 4.4c0-1.3 1-1.5 1.3-2.3',
		qwen: 'M7 2.2l4.4 2.4v4.8L7 11.8 2.6 9.4V4.6zM8.6 9.2l2.9 2.7',
		gemma: 'M3 5.5L5 3h4l2 2.5-4 6zM3 5.5h8M5 3l2 2.5L9 3',
		mistral: 'M2 4.9h6.5a1.4 1.4 0 1 0-1.1-1.7M2 8h8.5a1.4 1.4 0 1 1-1.1 2.2M2 11h4',
		phi: 'M7 2.5v9M7 4.2C4.5 4.2 3.2 5.6 3.2 7.2S4.5 10 7 10s3.8-1.2 3.8-2.8S9.5 4.2 7 4.2z',
		granite: 'M7 2.2l4.6 2.8v4.4L7 12 2.4 9.4V5zM2.4 5L7 7.6 11.6 5M7 7.6V12',
		starcoder: 'M7 2.2l1.5 3.6 3.8.3-2.9 2.5.9 3.7L7 10.3l-3.3 2 .9-3.7-2.9-2.5 3.8-.3z',
		nomic: 'M7 1.9l4.4 10.2L7 9.4l-4.4 2.7z',
		smollm: 'M7 2.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4zM7 5.9a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2z',
	};

	/** Shapes that mean the thing itself are filled, as in the Blueprint's entry and throw glyphs. */
	const FILLED = new Set(['stop', 'send']);

	/**
	 * The product's own mark, the same goose as the view icon: line art with a filled eye, drawn on
	 * the 24 grid it was designed on rather than squeezed onto the 14 the other glyphs use.
	 */
	function nexusMark() {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', 'glyph');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		for (const d of [
			'M13.6 5.2C9.8 3.2 4.9 5 4 9c-.7 3.2 1.3 6.1 4.3 6.8l.9 5.4',
			'M14 7.2l8.2 3-6.8 2.4c-1 1.8-3.4 3-6 2.8',
		]) {
			const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			path.setAttribute('d', d);
			path.setAttribute('fill', 'none');
			path.setAttribute('stroke', 'currentColor');
			path.setAttribute('stroke-width', '1.6');
			path.setAttribute('stroke-linecap', 'round');
			path.setAttribute('stroke-linejoin', 'round');
			svg.appendChild(path);
		}
		const eye = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
		eye.setAttribute('cx', '10.9');
		eye.setAttribute('cy', '8.3');
		eye.setAttribute('r', '1.35');
		eye.setAttribute('fill', 'currentColor');
		svg.appendChild(eye);
		return svg;
	}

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

	/** The mark of whoever made a model, falling back to the shape that means "a model". */
	function familyGlyph(face, extraClass) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('class', `glyph${extraClass ? ` ${extraClass}` : ''}`);
		svg.setAttribute('viewBox', '0 0 14 14');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', FAMILIES[face && face.family] || GLYPHS.general);
		path.setAttribute('fill', 'none');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', '1.5');
		path.setAttribute('stroke-linecap', 'round');
		path.setAttribute('stroke-linejoin', 'round');
		svg.appendChild(path);
		return svg;
	}

	// --- state -----------------------------------------------------------------------------------

	// The draft is the one thing the extension does not know about, so it is the one thing kept
	// here. The conversation itself arrives in a `restore` message: a view is destroyed whenever
	// the sidebar hides it, and the extension is the only side that saw what happened meanwhile.
	const saved = vscode.getState() || {};
	/** @type {{ role: string, text: string, blocks?: any[], model?: string, stats?: any, error?: string }[]} */
	let messages = [];
	/** @type {any[]} */
	let models = [];
	let current = saved.current || '';
	/** @type {{ id: string, label: string, detail?: string, off?: boolean }[]} */
	let attachments = [];
	let working = false;
	/** The element being streamed into, and the blocks already drawn in it. */
	let live = null;
	/** True while the reader is at the bottom, which is the only time the view follows the text. */
	let atBottom = true;
	/** False until the first list of models has arrived, so the panel does not say there are none. */
	let listed = false;

	function save() {
		vscode.setState({ current, draft: prompt.value });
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
		lang.textContent = block.language || 'code';
		const actions = document.createElement('div');
		actions.className = 'code-actions';
		actions.append(
			action('copy', 'Copy this code', button => copyText(block.text).then(() => confirmCopy(button))),
			action('insert', 'Insert at the cursor', () => vscode.postMessage({ type: 'insert', text: block.text })),
		);
		head.append(lang, actions);

		const pre = document.createElement('pre');
		const code = document.createElement('code');
		code.textContent = block.text;
		pre.appendChild(code);
		wrap.append(head, pre);
		return wrap;
	}

	function blockElement(block) {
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
			default:
				return spans(Object.assign(document.createElement('div'), { className: 'block-paragraph' }), block.spans);
		}
	}

	/**
	 * Replaces the blocks from `from` onwards and leaves everything before it alone. A reply grows
	 * at its end, so this redraws one paragraph rather than the whole answer several times a second
	 * - which is also what keeps a selection inside an earlier paragraph from being thrown away.
	 */
	function drawBlocks(body, from, blocks, animate) {
		while (body.children.length > from) {
			body.removeChild(body.lastChild);
		}
		blocks.forEach((block, at) => {
			const element = blockElement(block);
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

	// --- messages ------------------------------------------------------------------------------------

	function addMessage(entry, index) {
		const element = document.createElement('article');
		element.className = `message ${entry.role}`;
		element.dataset.index = String(index);

		const body = document.createElement('div');
		body.className = 'body';
		element.appendChild(body);

		if (entry.role === 'user') {
			body.textContent = entry.text;
			if (entry.attached && entry.attached.length) {
				element.appendChild(contextNote(entry.attached));
			}
		} else {
			drawBlocks(body, 0, entry.blocks || [], false);
			// Why an answer is short, or absent, is part of the answer. Drawn from what is stored
			// rather than tacked on when it happens, so it is still there after the panel is rebuilt.
			if (entry.error) {
				body.appendChild(errorLine(entry.error));
			} else if (!entry.text && entry.stopped) {
				body.appendChild(quietLine('Stopped before it said anything.'));
			} else if (!entry.text && entry.done) {
				body.appendChild(quietLine('The model returned nothing.'));
			}
			// A reply still arriving has nothing worth copying and nothing to say about itself yet.
			if (entry.text || entry.error || entry.done) {
				element.appendChild(foot(entry, index));
			}
		}

		transcript.appendChild(element);
		return { element, body };
	}

	function contextNote(attached) {
		const note = document.createElement('div');
		note.className = 'context-note';
		note.append(glyph('insert'), document.createTextNode(`sent with ${attached.join(', ')}`));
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

		if (entry.stats || entry.model) {
			const stats = document.createElement('span');
			stats.className = 'message-stats';
			stats.textContent = describeStats(entry.model, entry.stats);
			stats.title = stats.textContent;
			row.append(stats);
		}
		return row;
	}

	/**
	 * What the answer cost, in the terms that matter when the machine doing the work is yours. Only
	 * what the server measured is shown; nothing here is estimated.
	 */
	function describeStats(model, stats) {
		const parts = [];
		// Speed first, because this line is cut from the right on a narrow panel and the model's
		// name is already on the chooser two lines below.
		if (stats && stats.replyTokens && stats.replyMs) {
			parts.push(`${Math.round(stats.replyTokens / (stats.replyMs / 1000))} tok/s`);
		}
		if (stats && stats.totalMs) {
			parts.push(stats.totalMs >= 1000 ? `${(stats.totalMs / 1000).toFixed(1)}s` : `${stats.totalMs}ms`);
		}
		if (model) {
			parts.push(model);
		}
		return parts.join(' · ');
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
	function ask(text, attachedOverride) {
		const trimmed = text.trim();
		if (!trimmed || working || !current) {
			if (!current) {
				say(models.length ? 'Choose a model first' : 'Install a model first', true);
			}
			return;
		}
		const attached = attachedOverride || attachments.filter(one => !one.off).map(one => one.id);
		prompt.value = '';
		sizePrompt();
		setWorking(true);
		say('', false);
		// Sending is a deliberate act: it means "show me the answer", so the view goes back to where
		// the answer will appear even if the reader had scrolled up to read something else.
		atBottom = true;
		document.body.classList.remove('is-adrift');
		save();
		vscode.postMessage({ type: 'chat', model: current, text: trimmed, attachments: attached });
	}

	/**
	 * The extension has taken the question. Only the new exchange is drawn: rebuilding the whole
	 * transcript would throw away the reader's selection and, inside a log, read the entire
	 * conversation out again.
	 */
	function begin(message) {
		if (messages.length === 0) {
			setTitle(message.text);
		}
		messages.push({ role: 'user', text: message.text, attached: [] });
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
		if (!value && document.activeElement && document.body.contains(document.activeElement)
			&& document.activeElement !== document.body) {
			return;
		}
		if (!value && ours(document.activeElement)) {
			prompt.focus();
		}
	}

	/** True when the focus is inside this panel, or has been lost to the body by a redraw. */
	function ours(element) {
		return !element || element === document.body;
	}

	function sizePrompt() {
		// field-sizing does the work where it is supported; this is the floor for where it is not.
		prompt.style.height = 'auto';
		prompt.style.height = `${Math.min(prompt.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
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
		transcript.scrollTo({ top: transcript.scrollHeight, behavior: 'smooth' });
	});

	// --- attachments -------------------------------------------------------------------------------------

	function drawAttachments() {
		attachmentsEl.replaceChildren();
		attachmentsEl.hidden = attachments.length === 0;
		for (const part of attachments) {
			const chip = document.createElement('span');
			chip.className = `chip${part.off ? ' is-off' : ''}`;
			chip.title = part.detail || part.label;

			const label = document.createElement('span');
			label.className = 'chip-label';
			label.textContent = part.label;
			chip.append(label);

			const drop = document.createElement('button');
			drop.className = 'ghost';
			drop.type = 'button';
			drop.title = part.off ? `Attach ${part.label} again` : `Do not attach ${part.label}`;
			drop.setAttribute('aria-label', drop.title);
			drop.append(glyph(part.off ? 'retry' : 'close'));
			drop.addEventListener('click', () => {
				part.off = !part.off;
				drawAttachments();
			});
			chip.append(drop);
			attachmentsEl.append(chip);
		}
	}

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
			const tag = face.tag && face.tag !== 'latest' ? face.tag : face.parameters;
			if (tag) {
				modelButton.append(text('model-tag', tag));
			}
			modelButton.title = [face.name, face.purpose, face.parameters, face.quantisation, face.size, face.context && `${face.context} context`]
				.filter(Boolean).join(' · ');
		}
		modelButton.append(glyph('chevron'));
	}

	function text(className, value) {
		const span = document.createElement('span');
		span.className = className;
		span.textContent = value;
		return span;
	}

	function drawPicker() {
		const query = pickerSearch.value.trim().toLowerCase();
		const shown = models.filter(model => !query || model.name.toLowerCase().includes(query));
		pickerList.replaceChildren();

		for (const model of shown) {
			// The list carries the roles; the item is only where the button sits, so it says so.
			const row = document.createElement('li');
			row.setAttribute('role', 'presentation');
			const button = document.createElement('button');
			button.className = `model-row${model.name === current ? ' is-current' : ''}${model.chats ? '' : ' is-mute'}`;
			button.type = 'button';
			button.setAttribute('role', 'option');
			button.setAttribute('aria-selected', String(model.name === current));
			button.append(familyGlyph(model));

			const main = document.createElement('div');
			main.className = 'model-main';
			main.append(text('model-title', model.title + (model.tag && model.tag !== 'latest' ? `:${model.tag}` : '')));
			const meta = [model.chats ? model.purpose : 'embeddings only', model.parameters, model.quantisation, model.size, model.context && `${model.context} context`].filter(Boolean);
			main.append(text('model-meta', meta.join(' · ')));
			button.append(main);

			button.addEventListener('click', () => {
				if (!model.chats) {
					say(`${model.title} makes embeddings; it cannot answer a question`, true);
					return;
				}
				current = model.name;
				closePicker();
				drawChooser();
				save();
				vscode.postMessage({ type: 'pick', model: current });
				prompt.focus();
			});
			row.append(button);
			pickerList.append(row);
		}

		pickerEmpty.hidden = shown.length > 0;
		pickerEmpty.textContent = models.length === 0
			? 'No models are installed on this machine yet. Install one below.'
			: `Nothing matches "${pickerSearch.value.trim()}".`;
	}

	function openPicker() {
		picker.hidden = false;
		modelButton.setAttribute('aria-expanded', 'true');
		pickerSearch.value = '';
		drawPicker();
		// With nothing installed there is nothing to filter; the field that matters is the one that
		// installs something.
		(models.length === 0 ? installName : pickerSearch).focus();
	}

	function closePicker() {
		picker.hidden = true;
		modelButton.setAttribute('aria-expanded', 'false');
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
	const historyButton = $('history');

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
			open.append(text('history-title', item.title));
			open.append(text('history-when', `${when(item.updatedAt)} · ${item.exchanges} question${item.exchanges === 1 ? '' : 's'}`));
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
		historyButton.setAttribute('aria-expanded', 'true');
		vscode.postMessage({ type: 'history' });
		/** @type {HTMLElement} */ (historyList.querySelector('.history-open'))?.focus();
	}

	function closeHistory() {
		historyPanel.hidden = true;
		historyButton.setAttribute('aria-expanded', 'false');
	}

	historyButton.addEventListener('click', () => historyPanel.hidden ? openHistory() : closeHistory());
	$('new-chat').addEventListener('click', () => {
		closeHistory();
		vscode.postMessage({ type: 'clear' });
	});
	historyPanel.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			event.preventDefault();
			closeHistory();
			historyButton.focus();
		}
	});
	document.addEventListener('pointerdown', event => {
		const target = /** @type {Node} */ (event.target);
		if (!historyPanel.hidden && !historyPanel.contains(target) && !historyButton.contains(target)) {
			closeHistory();
		}
	}, true);

	/** What this conversation is called: its first question, or nothing yet. */
	function setTitle(text) {
		const title = (text || '').replace(/\s+/g, ' ').trim();
		$('chat-title').textContent = title || 'New chat';
		$('chat-title').title = title || 'New chat';
	}

	// --- installing ---------------------------------------------------------------------------------------

	const SUGGESTIONS = [
		{ model: 'qwen2.5-coder:1.5b', size: '1 GB' },
		{ model: 'qwen2.5-coder:7b', size: '4.7 GB' },
		{ model: 'llama3.2:3b', size: '2 GB' },
		{ model: 'deepseek-r1:8b', size: '5 GB' },
	];

	function drawSuggestions() {
		const host = $('install-suggestions');
		host.replaceChildren();
		for (const one of SUGGESTIONS) {
			const button = document.createElement('button');
			button.className = 'suggestion';
			button.type = 'button';
			button.append(document.createTextNode(one.model), text('size', one.size));
			button.addEventListener('click', () => {
				installName.value = one.model;
				installName.focus();
			});
			host.append(button);
		}
	}

	installStart.addEventListener('click', () => {
		const model = installName.value.trim();
		// installStart is hidden exactly while a download is running. Starting a second one would
		// replace the first without saying so, and the first one's completion would then take the
		// Cancel button away from the one still going.
		if (!model || installStart.hidden) {
			installName.focus();
			return;
		}
		installProgress.hidden = false;
		installCancel.hidden = false;
		installStart.hidden = true;
		installBar.classList.add('is-indeterminate');
		installBarFill.style.width = '';
		installStatus.textContent = 'starting';
		vscode.postMessage({ type: 'pull', model });
	});

	installCancel.addEventListener('click', () => vscode.postMessage({ type: 'cancelPull' }));
	installName.addEventListener('keydown', event => {
		if (event.key === 'Enter') {
			event.preventDefault();
			installStart.click();
		}
	});

	// --- the chrome ---------------------------------------------------------------------------------------

	sendButton.append(glyph('send'));
	stopButton.append(glyph('stop'), document.createTextNode('Stop'));
	toBottom.append(glyph('down'));
	$('history').append(glyph('clock'));
	$('new-chat').append(glyph('plus'));

	$('retry').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	sendButton.addEventListener('click', () => ask(prompt.value));
	stopButton.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

	prompt.addEventListener('input', () => {
		sizePrompt();
		save();
	});

	prompt.addEventListener('keydown', event => {
		// While an input method is composing, Enter is choosing a candidate, not sending. Sending
		// there would post half a word in every language that needs one.
		if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			ask(prompt.value);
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
		const mark = $('empty-mark');
		if (!mark.firstChild) {
			mark.append(nexusMark());
		}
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
	}

	// --- what the extension says ------------------------------------------------------------------------------

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'restore': {
				// This view was just built - which happens every time the sidebar shows it again -
				// and the extension is telling it what the conversation actually is. That is the
				// only copy that survived, so it wins over anything left in getState.
				messages = (message.turns || []).map(turn => ({
					role: turn.role,
					text: turn.text,
					blocks: turn.blocks,
					attached: turn.attached,
					model: turn.model,
					stats: turn.stats,
					error: turn.error,
				}));
				setTitle(message.title);
				render();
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
					installStart.hidden = true;
					installCancel.hidden = false;
					installProgress.hidden = false;
					installName.value = message.pulling;
					installStatus.textContent = 'downloading';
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
				current = message.current || '';
				listed = true;
				document.body.classList.toggle('has-no-models', models.length === 0);
				drawChooser();
				drawStarters();
				if (!picker.hidden) {
					drawPicker();
				}
				say('', false);
				break;

			// One failed call is not news that every model has been uninstalled, so the list stands.
			case 'modelsFailed':
				say(message.error, true);
				break;

			case 'attached':
				if (live && live.question && (message.included || []).length) {
					messages[live.index - 1].attached = message.included;
					live.question.appendChild(contextNote(message.included));
					stick();
				}
				break;

			case 'attachments':
				attachments = (message.parts || []).map(part => ({ ...part, off: attachments.find(one => one.id === part.id)?.off }));
				drawAttachments();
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
						drawBlocks(live.body, message.from, message.blocks, true);
					}
					stick();
				}
				break;

			case 'done': {
				if (live) {
					const entry = messages[live.index];
					entry.text = message.text || '';
					entry.stats = message.stats;
					entry.error = message.error;
					entry.stopped = message.cancelled;
					entry.done = true;
					live.body.querySelector('.thinking')?.remove();
					if (message.error) {
						live.body.appendChild(errorLine(message.error));
					} else if (!entry.text) {
						live.body.appendChild(quietLine(message.cancelled ? 'Stopped before it said anything.' : 'The model returned nothing.'));
					}
					live.element.appendChild(foot(entry, live.index));
					announce(message.error ? `Failed: ${message.error}` : message.cancelled ? 'Stopped' : 'Answer ready');
				}
				live = null;
				setWorking(false);
				say(message.cancelled ? 'Stopped' : '', false);
				save();
				stick();
				break;
			}

			case 'pullProgress': {
				const known = message.total > 0;
				installBar.classList.toggle('is-indeterminate', !known);
				if (known) {
					const percent = Math.round((message.completed || 0) / message.total * 100);
					installBarFill.style.width = `${percent}%`;
					installStatus.textContent = `${message.status} ${percent}%`;
					// The picker can be closed while this runs, so the one line that is always
					// visible carries it too.
					say(`${message.model} ${percent}%`, false);
				} else {
					installStatus.textContent = message.status;
					say(`${message.model} ${message.status}`, false);
				}
				installStatus.title = installStatus.textContent;
				break;
			}

			case 'pullDone':
				installCancel.hidden = true;
				installStart.hidden = false;
				installBar.classList.remove('is-indeterminate');
				installBarFill.style.width = message.error || message.cancelled ? '0' : '100%';
				installStatus.textContent = message.error ? message.error : message.cancelled ? 'Cancelled' : 'Installed';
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

			case 'cleared':
				messages = [];
				live = null;
				setWorking(false);
				setTitle('');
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
	prompt.value = saved.draft || '';
	render();
	sizePrompt();
	vscode.postMessage({ type: 'ready' });
}());
