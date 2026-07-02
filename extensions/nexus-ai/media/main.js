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
	let currentAssistantEl = null;

	function show(el) { el.classList.remove('hidden'); }
	function hide(el) { el.classList.add('hidden'); }

	function addMessage(role, text) {
		const el = document.createElement('div');
		el.className = 'message ' + role;
		const label = document.createElement('div');
		label.className = 'message-role';
		label.textContent = role === 'user' ? 'You' : 'Nexus AI';
		const body = document.createElement('div');
		body.className = 'message-body';
		body.textContent = text;
		el.append(label, body);
		messagesEl.appendChild(el);
		messagesEl.scrollTop = messagesEl.scrollHeight;
		return body;
	}

	function setGenerating(value) {
		generating = value;
		sendBtn.classList.toggle('hidden', value);
		stopBtn.classList.toggle('hidden', !value);
		promptEl.disabled = value;
	}

	function send() {
		const text = promptEl.value.trim();
		const model = modelSelect.value;
		if (!text || !model || generating) {
			return;
		}
		addMessage('user', text);
		currentAssistantEl = addMessage('assistant', '');
		promptEl.value = '';
		setGenerating(true);
		vscode.postMessage({ type: 'chat', model, text, includeContext: includeContext.checked });
	}

	sendBtn.addEventListener('click', send);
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

	installStart.addEventListener('click', () => {
		const model = installName.value.trim();
		if (!model) {
			return;
		}
		show(installProgress);
		show(installCancel);
		hide(installStart);
		installStatus.textContent = 'starting...';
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
					const size = model.sizeBytes ? ' (' + (model.sizeBytes / 1e9).toFixed(1) + ' GB)' : '';
					option.textContent = model.name + size;
					modelSelect.appendChild(option);
				}
				if (previous && [...modelSelect.options].some(o => o.value === previous)) {
					modelSelect.value = previous;
				}
				if (!modelSelect.options.length) {
					const option = document.createElement('option');
					option.value = '';
					option.textContent = 'no local models — install one (+)';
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
					installStatus.textContent = 'error: ' + msg.error;
				} else if (msg.cancelled) {
					installStatus.textContent = 'cancelled';
				} else {
					installStatus.textContent = 'installed ✓';
					installBarFill.style.width = '100%';
				}
				break;
			}
			case 'chatToken': {
				if (currentAssistantEl) {
					currentAssistantEl.textContent += msg.token;
					messagesEl.scrollTop = messagesEl.scrollHeight;
				}
				break;
			}
			case 'chatDone': {
				if (msg.error && currentAssistantEl) {
					currentAssistantEl.textContent += '\n[error: ' + msg.error + ']';
				}
				setGenerating(false);
				currentAssistantEl = null;
				break;
			}
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
