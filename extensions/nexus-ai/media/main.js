/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus AI chat webview script.
// @ts-check
(function () {
	const vscode = acquireVsCodeApi();

	const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
	const offlineEl = $('offline');
	const onlineEl = $('online');
	const offlineDetail = $('offline-detail');
	const modelSelect = /** @type {HTMLSelectElement} */ ($('model-select'));
	const messagesEl = $('messages');
	const heroEl = $('hero');
	const promptEl = /** @type {HTMLTextAreaElement} */ ($('prompt'));
	const sendBtn = $('send');
	const stopBtn = $('stop');
	const installSection = $('install');
	const installName = /** @type {HTMLInputElement} */ ($('install-name'));
	const installStart = $('install-start');
	const installCancel = $('install-cancel');
	const installProgress = $('install-progress');
	const installBarFill = $('install-bar-fill');
	const installStatus = $('install-status');
	const includeContext = /** @type {HTMLInputElement} */ ($('include-context'));

	let generating = false;
	/** The message the editor's context was attached to, so it can be said on that message. */
	let lastUserBubble = null;
	/** @type {{ body: HTMLElement; raw: string } | null} */
	let currentAssistant = null;
	/** @type {{ role: string; text: string }[]} */
	let transcript = (vscode.getState() && vscode.getState().transcript) || [];

	function show(el) { el.classList.remove('hidden'); }
	function hide(el) { el.classList.add('hidden'); }

	function saveState() {
		vscode.setState({ transcript });
	}

	function scrollToBottom() {
		messagesEl.scrollTop = messagesEl.scrollHeight;
	}

	function appendInline(target, text) {
		const parts = text.split('`');
		for (let i = 0; i < parts.length; i++) {
			if (i % 2 === 1 && i < parts.length - 1) {
				const code = document.createElement('code');
				code.textContent = parts[i];
				target.appendChild(code);
			} else {
				target.appendChild(document.createTextNode(parts[i]));
			}
		}
	}

	function buildCodeBlock(lang, code) {
		const wrap = document.createElement('div');
		wrap.className = 'code-block';
		const head = document.createElement('div');
		head.className = 'code-head';
		const langEl = document.createElement('span');
		langEl.className = 'code-lang';
		langEl.textContent = lang || 'code';
		const copy = document.createElement('button');
		copy.className = 'code-copy';
		copy.type = 'button';
		copy.textContent = 'Copy';
		copy.addEventListener('click', () => {
			navigator.clipboard.writeText(code).then(() => {
				copy.textContent = 'Copied';
				setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
			}).catch(() => {});
		});
		head.append(langEl, copy);
		const pre = document.createElement('pre');
		const codeEl = document.createElement('code');
		codeEl.textContent = code;
		pre.appendChild(codeEl);
		wrap.append(head, pre);
		return wrap;
	}

	function renderBody(body, raw, streaming) {
		body.textContent = '';
		const segments = raw.split('```');
		for (let i = 0; i < segments.length; i++) {
			if (i % 2 === 1) {
				let segment = segments[i];
				let lang = '';
				const newline = segment.indexOf('\n');
				if (newline !== -1 && /^[\w.+-]*$/.test(segment.slice(0, newline).trim())) {
					lang = segment.slice(0, newline).trim();
					segment = segment.slice(newline + 1);
				}
				body.appendChild(buildCodeBlock(lang, segment.replace(/\n$/, '')));
			} else if (segments[i].length > 0) {
				const prose = document.createElement('div');
				prose.className = 'prose';
				appendInline(prose, segments[i]);
				body.appendChild(prose);
			}
		}
		if (streaming) {
			const caret = document.createElement('span');
			caret.className = 'caret';
			body.appendChild(caret);
		}
	}

	function addMessage(role, text, streaming) {
		hide(heroEl);
		const el = document.createElement('div');
		el.className = 'message ' + role;
		const label = document.createElement('div');
		label.className = 'message-role';
		label.textContent = role === 'user' ? 'You' : 'Nexus AI';
		const body = document.createElement('div');
		body.className = 'message-body';
		el.append(label, body);
		messagesEl.appendChild(el);
		if (role === 'user') {
			lastUserBubble = el;
		}
		renderBody(body, text, !!streaming);
		scrollToBottom();
		return body;
	}

	function setGenerating(value) {
		generating = value;
		sendBtn.classList.toggle('hidden', value);
		stopBtn.classList.toggle('hidden', !value);
		promptEl.disabled = value;
		if (!value) {
			promptEl.focus();
		}
	}

	function autosize() {
		promptEl.style.height = 'auto';
		promptEl.style.height = Math.min(promptEl.scrollHeight, 120) + 'px';
	}

	function send(textOverride) {
		const text = (textOverride ?? promptEl.value).trim();
		const model = modelSelect.value;
		if (!text || !model || generating) {
			return;
		}
		addMessage('user', text);
		transcript.push({ role: 'user', text });
		const body = addMessage('assistant', '', true);
		currentAssistant = { body, raw: '' };
		promptEl.value = '';
		autosize();
		setGenerating(true);
		saveState();
		vscode.postMessage({ type: 'chat', model, text, includeContext: includeContext.checked });
	}

	sendBtn.addEventListener('click', () => send());
	promptEl.addEventListener('input', autosize);
	promptEl.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			send();
		}
	});
	stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stopGeneration' }));
	$('retry').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	$('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
	$('toggle-install').addEventListener('click', () => installSection.classList.toggle('hidden'));
	$('new-chat').addEventListener('click', () => {
		vscode.postMessage({ type: 'clearHistory' });
		transcript = [];
		saveState();
		messagesEl.querySelectorAll('.message').forEach(el => el.remove());
		show(heroEl);
		setGenerating(false);
		currentAssistant = null;
	});

	for (const chip of document.querySelectorAll('.chip')) {
		chip.addEventListener('click', () => send(chip.getAttribute('data-prompt') || undefined));
	}
	for (const suggestion of document.querySelectorAll('.suggestion')) {
		suggestion.addEventListener('click', () => {
			installName.value = suggestion.getAttribute('data-model') || '';
			installName.focus();
		});
	}

	installStart.addEventListener('click', () => {
		const model = installName.value.trim();
		if (!model) {
			return;
		}
		show(installProgress);
		show(installCancel);
		hide(installStart);
		installStatus.textContent = 'starting…';
		installBarFill.style.width = '0%';
		vscode.postMessage({ type: 'pull', model });
	});
	installCancel.addEventListener('click', () => vscode.postMessage({ type: 'cancelPull' }));

	window.addEventListener('message', (event) => {
		const msg = event.data;
		switch (msg.type) {
			case 'status': {
				if (msg.available) {
					hide(offlineEl);
					show(onlineEl);
					autosize();
				} else {
					show(offlineEl);
					hide(onlineEl);
					offlineDetail.textContent = (msg.baseUrl || '') + (msg.error ? ' — ' + msg.error : '');
				}
				break;
			}
			case 'models': {
				const previous = modelSelect.value;
				modelSelect.innerHTML = '';
				for (const model of msg.models || []) {
					const option = document.createElement('option');
					option.value = model.name;
					const size = model.sizeBytes ? ' · ' + (model.sizeBytes / 1e9).toFixed(1) + ' GB' : '';
					option.textContent = model.name + size;
					modelSelect.appendChild(option);
				}
				if (previous && [...modelSelect.options].some(o => o.value === previous)) {
					modelSelect.value = previous;
				}
				if (!modelSelect.options.length) {
					const option = document.createElement('option');
					option.value = '';
					option.textContent = 'No local models — install one (+)';
					modelSelect.appendChild(option);
				}
				break;
			}
			case 'pullProgress': {
				const percent = msg.total ? Math.round((msg.completed || 0) / msg.total * 100) : undefined;
				installBarFill.style.width = (percent ?? 0) + '%';
				installStatus.textContent = msg.status + (percent !== undefined ? ' ' + percent + '%' : '');
				break;
			}
			case 'pullDone': {
				hide(installCancel);
				show(installStart);
				if (msg.error) {
					installStatus.textContent = 'Error: ' + msg.error;
				} else if (msg.cancelled) {
					installStatus.textContent = 'Cancelled';
				} else {
					installStatus.textContent = 'Installed ✓';
					installBarFill.style.width = '100%';
				}
				break;
			}
			case 'context': {
				// What the editor handed over, named on the message it went with, so nobody has to
				// wonder how much of their code was read.
				if (lastUserBubble) {
					const note = document.createElement('div');
					note.className = 'context-note';
					note.textContent = msg.included.length
						? 'sent with ' + msg.included.join(', ')
						: 'sent on its own';
					lastUserBubble.appendChild(note);
					scrollToBottom();
				}
				break;
			}
			case 'chatToken': {
				if (currentAssistant) {
					currentAssistant.raw += msg.token;
					renderBody(currentAssistant.body, currentAssistant.raw, true);
					scrollToBottom();
				}
				break;
			}
			case 'chatDone': {
				if (currentAssistant) {
					if (msg.error) {
						currentAssistant.raw += '\n[error: ' + msg.error + ']';
					}
					renderBody(currentAssistant.body, currentAssistant.raw, false);
					transcript.push({ role: 'assistant', text: currentAssistant.raw });
					saveState();
				}
				setGenerating(false);
				currentAssistant = null;
				scrollToBottom();
				break;
			}
		}
	});

	for (const entry of transcript) {
		addMessage(entry.role, entry.text);
	}

	autosize();
	vscode.postMessage({ type: 'ready' });
})();
