/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// @ts-check
(function () {
	const vscode = acquireVsCodeApi();

	const SLOT_TOKENS = [
		['--vscode-charts-blue', '#59a4f9'],
		['--vscode-symbolIcon-classForeground', '#ee9d28'],
		['--vscode-charts-green', '#89d185'],
		['--vscode-charts-purple', '#b180d7'],
	];
	const NEUTRAL_TOKEN = ['--vscode-descriptionForeground', '#9d9d9d'];
	const NARROW_WIDTH = 230;
	const MAX_LIST_ROWS = 12;
	const FIT_PADDING = 24;
	const READABLE_ZOOM = 0.85;
	const MAX_FIT_ZOOM = 1.4;
	const ZOOM_STEP = 1.4;
	const MAX_FOCUS_DEPTH = 4;
	const MAX_GROUP_DEPTH = 3;

	const element = id => /** @type {HTMLElement} */ (document.getElementById(id));
	const stage = element('stage');
	const graphEl = element('graph');
	const overlayEl = element('overlay');
	const bannerEl = element('banner');
	const bannerTextEl = element('bannerText');
	const bannerDismissEl = element('bannerDismiss');
	const searchEl = /** @type {HTMLInputElement} */ (document.getElementById('search'));
	const searchCountEl = element('searchCount');
	const controlsEl = element('controls');
	const scopeChipEl = element('scopeChip');
	const scopeNameEl = element('scopeName');
	const focusChipEl = element('focusChip');
	const depthStepperEl = element('depthStepper');
	const depthValueEl = element('depthValue');
	const groupStepperEl = element('groupStepper');
	const groupValueEl = element('groupValue');
	const cycleChipEl = element('cycleChip');
	const cycleCountEl = element('cycleCount');
	const detachedChipEl = element('detachedChip');
	const detachedCountEl = element('detachedCount');
	const legendPanelEl = element('legendPanel');
	const sheetEl = element('sheet');
	const sheetNameEl = element('sheetName');
	const sheetPathEl = element('sheetPath');
	const sheetMeasuresEl = element('sheetMeasures');
	const sheetBodyEl = element('sheetBody');
	const sheetOpenEl = element('sheetOpen');
	const sheetCloseEl = element('sheetClose');
	const statusTextEl = element('statusText');
	const rearrangeEl = element('statusRearrange');
	const announcerEl = element('announcer');

	// Animate UI's helpers (nexusMotion.js): the pill under the chosen level of detail slides between
	// the two, as `primitives-animate-tabs` does, and the graph's own camera moves are held to nothing
	// where the reader asked for less motion - Cytoscape's animations see neither switch otherwise.
	const motion = /** @type {any} */ (window).nexusMotion;
	const segmentedEl = /** @type {HTMLElement | null} */ (controlsEl.querySelector('.segmented'));
	const modeIndicator = motion && segmentedEl ? new motion.SlidingIndicator(segmentedEl, 'segmented-indicator', 'tabs') : undefined;
	// One highlight under the hovered row of the legend and of the sheet's file list, as under the
	// rows of every list a menu holds (`primitives-effects-highlight`).
	if (motion) {
		motion.highlight(legendPanelEl, { item: '.row', className: 'row-highlight' });
		motion.highlight(sheetBodyEl, { item: '.file-list button', className: 'row-highlight' });
	}
	/** @param {number} ms */
	const moving = ms => (motion && !motion.enabled() ? 0 : ms);

	/** @type {any} */
	let cy;
	/** @type {any} */
	let model;
	let request = { mode: 'files', groupDepth: 1, focusDepth: 2, showDetached: false, follow: false, scope: undefined };
	let selectedId;
	let hoveredId;
	let searchText = '';
	let legendFolder;
	let legendExpanded = false;
	let cycleIndex = -1;
	/** @type {Set<string> | undefined} */
	let externalFilter;
	let externalFilterLabel = '';
	/** @type {{ message: string, frames: { id: string, line: number }[] } | undefined} */
	let errorPath;
	let preserveViewport = false;
	let places = {};

	function themeColor(token, fallback) {
		const value = getComputedStyle(document.body).getPropertyValue(token).trim();
		return value || fallback;
	}

	function slotColor(slot) {
		const token = slot >= 0 && slot < SLOT_TOKENS.length ? SLOT_TOKENS[slot] : NEUTRAL_TOKEN;
		return themeColor(token[0], token[1]);
	}

	function announce(text) {
		announcerEl.textContent = text;
	}

	function post(message) {
		vscode.postMessage(message);
	}

	function requestView(changes) {
		request = Object.assign({}, request, changes);
		preserveViewport = false;
		post({
			type: 'view',
			mode: request.mode,
			groupDepth: request.groupDepth,
			focusDepth: request.focusDepth,
			showDetached: request.showDetached,
			follow: request.follow,
			scope: request.scope,
			surfaceWidth: stage.clientWidth,
		});
	}

	function showOverlay(title, body, spinner) {
		overlayEl.innerHTML = '';
		if (spinner) {
			const dot = document.createElement('div');
			dot.className = 'spinner';
			overlayEl.appendChild(dot);
		}
		const heading = document.createElement('div');
		heading.className = 'title';
		heading.textContent = title;
		overlayEl.appendChild(heading);
		if (body) {
			const detail = document.createElement('div');
			detail.className = 'body';
			detail.textContent = body;
			overlayEl.appendChild(detail);
		}
		overlayEl.classList.remove('hidden');
	}

	function hideOverlay() {
		overlayEl.classList.add('hidden');
	}

	function showBanner(kind, text, dismissable) {
		bannerEl.className = kind;
		bannerTextEl.textContent = text;
		bannerDismissEl.classList.toggle('hidden', !dismissable);
		bannerEl.classList.remove('hidden');
	}

	function hideBanner() {
		bannerEl.classList.add('hidden');
	}

	function graphStyle() {
		const foreground = themeColor('--vscode-foreground', '#cccccc');
		const surface = themeColor('--vscode-editorWidget-background', '#252526');
		const line = themeColor('--vscode-editorIndentGuide-background', '#484848');
		const accent = themeColor('--vscode-focusBorder', '#007fd4');
		const warn = themeColor('--vscode-editorWarning-foreground', '#cca700');
		const danger = themeColor('--vscode-editorError-foreground', '#f14c4c');
		const highlight = themeColor('--vscode-list-highlightForeground', accent);
		const fontFamily = themeColor('--vscode-font-family', 'sans-serif');

		return [
			{
				selector: 'node',
				style: {
					'shape': 'round-rectangle',
					'corner-radius': 5,
					'width': 'data(width)',
					'height': 'data(height)',
					'background-color': surface,
					'background-opacity': 1,
					'border-width': 1,
					'border-color': 'data(accent)',
					'border-opacity': 0.85,
					'label': 'data(label)',
					'color': foreground,
					'font-size': 'data(fontSize)',
					'font-family': fontFamily,
					'text-valign': 'center',
					'text-halign': 'center',
					'text-wrap': 'none',
					'min-zoomed-font-size': 6,
				},
			},
			{
				selector: 'node[?important]',
				style: { 'font-weight': 'bold', 'border-width': 2 },
			},
			{
				selector: 'node[?external]',
				style: { 'border-style': 'dashed', 'background-opacity': 0.35 },
			},
			{
				selector: 'node[?inCycle]',
				style: { 'border-color': warn, 'border-width': 2 },
			},
			{
				selector: 'node[?isFocus]',
				style: { 'border-color': accent, 'border-width': 2 },
			},
			{
				selector: 'edge',
				style: {
					'width': 'data(width)',
					'line-color': line,
					'target-arrow-color': line,
					'target-arrow-shape': 'triangle',
					'arrow-scale': 0.6,
					'curve-style': 'bezier',
					'control-point-step-size': 26,
					'source-endpoint': '0% 50%',
					'target-endpoint': '0% -50%',
					'opacity': 0.5,
				},
			},
			{
				selector: 'edge[?backward]',
				style: {
					'source-endpoint': '0% -50%',
					'target-endpoint': '0% 50%',
					'line-style': 'dashed',
					'line-color': warn,
					'target-arrow-color': warn,
					'opacity': 0.75,
				},
			},
			{
				selector: 'node.dim',
				style: { 'opacity': 0.18 },
			},
			{
				selector: 'edge.dim',
				style: { 'opacity': 0.06 },
			},
			{
				selector: 'node.match',
				style: { 'border-color': highlight, 'border-width': 2, 'color': highlight, 'font-weight': 'bold' },
			},
			{
				selector: 'node.selected',
				style: { 'border-color': accent, 'border-width': 3, 'z-index': 40 },
			},
			{
				selector: 'node.upstream',
				style: { 'border-color': accent, 'border-width': 2, 'z-index': 30 },
			},
			{
				selector: 'node.downstream',
				style: { 'border-color': highlight, 'border-width': 2, 'z-index': 30 },
			},
			{
				selector: 'edge.upstream',
				style: { 'line-color': accent, 'target-arrow-color': accent, 'opacity': 0.95, 'width': 2, 'z-index': 30 },
			},
			{
				selector: 'edge.downstream',
				style: { 'line-color': highlight, 'target-arrow-color': highlight, 'opacity': 0.95, 'width': 2, 'z-index': 30 },
			},
			{
				selector: 'node.crash',
				style: { 'border-color': danger, 'border-width': 3, 'color': danger, 'z-index': 60 },
			},
			{
				selector: 'edge.crash',
				style: { 'line-color': danger, 'target-arrow-color': danger, 'line-style': 'dashed', 'width': 2, 'opacity': 1, 'z-index': 60 },
			},
			{
				selector: 'node:grabbed',
				style: { 'border-width': 3, 'border-color': accent, 'z-index': 70 },
			},
			{
				selector: 'node.cycle-active',
				style: { 'border-color': warn, 'border-width': 3, 'z-index': 50 },
			},
		];
	}

	// --- what a dragged node pulls with it -------------------------------------------------------
	//
	// The neighbours are not welded to the pointer, they are sprung to where the drag has taken
	// them: each one is pulled towards its own place plus the drag, and arrives a moment late.
	// Which nodes follow and by how much is decided in src/pure/physics.ts and asked for when the
	// drag starts - only the integration is here, because a spring is stepped every frame and no
	// round trip survives that.

	/** Fraction of the remaining distance turned into speed each frame, and how much speed is kept. */
	const PULL_STIFFNESS = 0.16;
	const PULL_DAMPING = 0.75;
	/** Below this, in graph units, a node has arrived and the loop can stop. */
	const PULL_REST = 0.06;

	/** @type {{ id: string, origin: {x:number,y:number}, origins: Record<string,{x:number,y:number}>, weights: Record<string,number> | undefined, motion: Record<string,{vx:number,vy:number}>, delta: {x:number,y:number}, dragging: boolean } | undefined} */
	let pull;
	let pullFrame;

	function beginPull(node) {
		// A grab while the last drag is still settling: that one is finished where it stands rather
		// than abandoned, or its nodes would keep the positions and lose the record of them.
		settlePull();
		const origins = {};
		for (const one of cy.nodes()) {
			const at = one.position();
			origins[one.id()] = { x: at.x, y: at.y };
		}
		pull = { id: node.id(), origin: origins[node.id()], origins, weights: undefined, motion: {}, delta: { x: 0, y: 0 }, dragging: true };
		post({ type: 'pull', id: node.id() });
	}

	function receivePull(id, weights) {
		if (pull && pull.id === id) {
			pull.weights = weights;
			aimPull(cy.getElementById(id));
		}
	}

	function aimPull(node) {
		if (!pull || !pull.weights || node.id() !== pull.id) {
			return;
		}
		const at = node.position();
		pull.delta = { x: at.x - pull.origin.x, y: at.y - pull.origin.y };
		if (pullFrame === undefined) {
			pullFrame = requestAnimationFrame(stepPull);
		}
	}

	function stepPull() {
		pullFrame = undefined;
		if (!pull || !pull.weights) {
			return;
		}
		let moving = false;
		// The neighbours trail the dragged node on a spring of their own; where the reader asked for
		// less motion they are simply where the spring would have taken them.
		const still = !!motion && !motion.enabled();
		cy.batch(() => {
			for (const id of Object.keys(pull.weights)) {
				const node = cy.getElementById(id);
				const origin = pull.origins[id];
				if (!node || node.length === 0 || !origin) {
					continue;
				}
				const weight = pull.weights[id];
				const targetX = origin.x + pull.delta.x * weight;
				const targetY = origin.y + pull.delta.y * weight;
				if (still) {
					node.position({ x: targetX, y: targetY });
					continue;
				}
				const at = node.position();
				const motion = pull.motion[id] || (pull.motion[id] = { vx: 0, vy: 0 });
				motion.vx = (motion.vx + (targetX - at.x) * PULL_STIFFNESS) * PULL_DAMPING;
				motion.vy = (motion.vy + (targetY - at.y) * PULL_STIFFNESS) * PULL_DAMPING;
				node.position({ x: at.x + motion.vx, y: at.y + motion.vy });
				if (Math.abs(motion.vx) > PULL_REST || Math.abs(motion.vy) > PULL_REST
					|| Math.abs(targetX - at.x) > PULL_REST || Math.abs(targetY - at.y) > PULL_REST) {
					moving = true;
				}
			}
		});
		if (moving || pull.dragging) {
			pullFrame = requestAnimationFrame(stepPull);
		} else {
			settlePull();
		}
	}

	function releasePull() {
		if (!pull) {
			return;
		}
		pull.dragging = false;
		const node = cy.getElementById(pull.id);
		if (node && node.length > 0) {
			const at = node.position();
			pull.delta = { x: at.x - pull.origin.x, y: at.y - pull.origin.y };
		}
		if (pull.weights && pullFrame === undefined) {
			pullFrame = requestAnimationFrame(stepPull);
		} else if (!pull.weights) {
			settlePull();
		}
	}

	/** Writes down where everything this drag touched ended up, and only what actually moved. */
	function settlePull() {
		if (!pull) {
			return;
		}
		const settling = pull;
		pull = undefined;
		const moved = [];
		for (const id of [settling.id, ...Object.keys(settling.weights || {})]) {
			const node = cy.getElementById(id);
			const origin = settling.origins[id];
			if (!node || node.length === 0 || !origin) {
				continue;
			}
			const at = node.position();
			if (Math.abs(at.x - origin.x) < 0.5 && Math.abs(at.y - origin.y) < 0.5) {
				continue;
			}
			const point = { x: Math.round(at.x), y: Math.round(at.y) };
			places[id] = point;
			moved.push({ id, x: point.x, y: point.y });
		}
		if (moved.length > 0) {
			renderStatus();
			post({ type: 'moveNodes', moved });
		}
	}

	function buildElements(next) {
		const nodes = next.nodes.map(node => ({
			data: {
				id: node.id,
				label: node.label,
				title: node.title,
				width: node.width,
				height: node.height,
				fontSize: node.fontSize,
				accent: slotColor(node.slot),
				slot: node.slot,
				folder: node.folder,
				fanIn: node.fanIn,
				fanOut: node.fanOut,
				fileCount: node.fileCount,
				important: node.tier >= 2,
				inCycle: node.inCycle,
				isFocus: node.isFocus,
				kind: node.kind,
				external: node.external,
			},
			position: { x: node.x, y: node.y },
		}));
		const edges = next.edges.map(edge => ({
			data: {
				id: edge.id,
				source: edge.source,
				target: edge.target,
				width: Math.min(3.5, 0.9 + Math.log2(Math.max(1, edge.weight)) * 0.7),
				backward: edge.backward,
				inCycle: edge.inCycle,
			},
		}));
		return nodes.concat(edges);
	}

	function applyModel(next) {
		model = next;
		request = Object.assign({}, request, {
			mode: next.mode,
			groupDepth: next.groupDepth,
			focusDepth: next.focusDepth,
			scope: next.scope,
		});

		const viewport = cy && preserveViewport ? { pan: cy.pan(), zoom: cy.zoom() } : undefined;
		if (cy) {
			// Whatever was still springing belongs to a drawing that is about to stop existing.
			settlePull();
			if (pullFrame !== undefined) {
				cancelAnimationFrame(pullFrame);
				pullFrame = undefined;
			}
			cy.destroy();
			cy = undefined;
		}

		renderChrome();
		renderLegend();
		renderStatus();

		if (next.nodes.length === 0 && next.detached.length === 0) {
			showOverlay(
				next.stats.totalFiles === 0 ? 'Nothing to map yet' : 'Nothing matches this view',
				next.stats.totalFiles === 0
					? 'No JavaScript or TypeScript files were found in this workspace.'
					: 'Widen the depth, clear the scope, or switch to Modules.',
				false,
			);
			closeSheet();
			return;
		}
		hideOverlay();

		cy = cytoscape({
			container: graphEl,
			elements: buildElements(next),
			style: graphStyle(),
			layout: { name: 'preset' },
			minZoom: 0.08,
			maxZoom: 3,
			boxSelectionEnabled: false,
			selectionType: 'single',
		});

		cy.batch(() => {
			for (const node of cy.nodes()) {
				const place = places[node.id()];
				if (place) {
					node.position({ x: place.x, y: place.y });
				}
			}
		});

		cy.on('grab', 'node', event => {
			graphEl.style.cursor = 'grabbing';
			beginPull(event.target);
		});
		cy.on('drag', 'node', event => aimPull(event.target));
		cy.on('free', 'node', () => {
			graphEl.style.cursor = '';
			releasePull();
		});
		cy.on('tap', 'node', event => selectNode(event.target.id(), { reveal: false }));
		cy.on('dbltap', 'node', event => activateNode(event.target.id()));
		cy.on('tap', event => {
			if (event.target === cy) {
				selectNode(undefined, { reveal: false });
			}
		});
		cy.on('mouseover', 'node', event => {
			hoveredId = event.target.id();
			graphEl.style.cursor = 'grab';
			updateHighlight();
		});
		cy.on('mouseout', 'node', () => {
			hoveredId = undefined;
			graphEl.style.cursor = '';
			updateHighlight();
		});

		if (viewport) {
			cy.zoom(viewport.zoom);
			cy.pan(viewport.pan);
		} else {
			openAtReadableZoom();
		}

		if (selectedId && cy.getElementById(selectedId).empty()) {
			selectedId = undefined;
			closeSheet();
		}
		if (errorPath) {
			paintErrorPath();
		}
		updateHighlight();
		announce(`${next.stats.shownNodes} nodes, ${next.stats.shownEdges} dependencies shown.`);
	}

	function fit() {
		if (!cy || cy.nodes().length === 0) {
			return;
		}
		cy.fit(undefined, FIT_PADDING);
		if (cy.zoom() > MAX_FIT_ZOOM) {
			cy.zoom(MAX_FIT_ZOOM);
			cy.center();
		}
	}

	function openAtReadableZoom() {
		if (!cy || cy.nodes().length === 0) {
			return;
		}
		cy.fit(undefined, FIT_PADDING);
		const fitted = cy.zoom();
		if (fitted >= READABLE_ZOOM) {
			if (fitted > MAX_FIT_ZOOM) {
				cy.zoom(MAX_FIT_ZOOM);
				cy.center();
			}
			return;
		}
		cy.zoom(READABLE_ZOOM);
		const box = cy.elements().boundingBox();
		const focus = model && model.nodes.find(node => node.isFocus);
		const centreX = focus ? focus.x : box.x1 + box.w / 2;
		cy.pan({
			x: stage.clientWidth / 2 - centreX * READABLE_ZOOM,
			y: FIT_PADDING - box.y1 * READABLE_ZOOM,
		});
	}

	function neighbourSets(id) {
		const upstream = new Set();
		const downstream = new Set();
		if (!model) {
			return { upstream, downstream };
		}
		let frontier = [id];
		while (frontier.length > 0) {
			const next = [];
			for (const current of frontier) {
				for (const edge of model.edges) {
					if (edge.target === current && !upstream.has(edge.source) && edge.source !== id) {
						upstream.add(edge.source);
						next.push(edge.source);
					}
				}
			}
			frontier = next;
		}
		frontier = [id];
		while (frontier.length > 0) {
			const next = [];
			for (const current of frontier) {
				for (const edge of model.edges) {
					if (edge.source === current && !downstream.has(edge.target) && edge.target !== id) {
						downstream.add(edge.target);
						next.push(edge.target);
					}
				}
			}
			frontier = next;
		}
		return { upstream, downstream };
	}

	function updateHighlight() {
		if (!cy) {
			return;
		}
		const active = selectedId || hoveredId;
		const needle = searchText.trim().toLowerCase();

		cy.batch(() => {
			cy.elements().removeClass('dim match selected upstream downstream');

			if (needle) {
				let matched = 0;
				cy.nodes().forEach(node => {
					if (node.id().toLowerCase().includes(needle)) {
						node.addClass('match');
						matched++;
					} else {
						node.addClass('dim');
					}
				});
				cy.edges().addClass('dim');
				searchCountEl.textContent = `${matched}`;
			} else {
				searchCountEl.textContent = '';
			}

			if (legendFolder !== undefined) {
				cy.nodes().forEach(node => {
					if (node.data('folder') !== legendFolder) {
						node.addClass('dim');
					}
				});
			}

			if (externalFilter) {
				cy.nodes().forEach(node => {
					if (!externalFilter.has(node.id())) {
						node.addClass('dim');
					}
				});
			}

			if (active) {
				const node = cy.getElementById(active);
				if (!node.empty()) {
					const { upstream, downstream } = neighbourSets(active);
					cy.elements().addClass('dim');
					node.removeClass('dim').addClass('selected');
					cy.nodes().forEach(other => {
						if (upstream.has(other.id())) {
							other.removeClass('dim').addClass('upstream');
						} else if (downstream.has(other.id())) {
							other.removeClass('dim').addClass('downstream');
						}
					});
					cy.edges().forEach(edge => {
						const source = edge.data('source');
						const target = edge.data('target');
						const isUp = (upstream.has(source) || source === active) && (upstream.has(target) || target === active);
						const isDown = (downstream.has(source) || source === active) && (downstream.has(target) || target === active);
						if (isUp) {
							edge.removeClass('dim').addClass('upstream');
						} else if (isDown) {
							edge.removeClass('dim').addClass('downstream');
						}
					});
				}
			}

			if (errorPath) {
				cy.elements('.crash').removeClass('dim');
			}
		});
	}

	function selectNode(id, options) {
		selectedId = id;
		cycleIndex = -1;
		updateHighlight();
		if (!id) {
			closeSheet();
			return;
		}
		if (options && options.reveal && cy) {
			const node = cy.getElementById(id);
			if (!node.empty()) {
				cy.animate({ center: { eles: node }, duration: moving(180) });
			}
		}
		const node = model && model.nodes.find(candidate => candidate.id === id);
		if (node && node.kind === 'module') {
			renderModuleDetails(node);
			return;
		}
		post({ type: 'describe', id });
	}

	function activateNode(id) {
		const node = model && model.nodes.find(candidate => candidate.id === id);
		if (node && node.kind === 'module') {
			requestView({ mode: 'files', scope: id });
			return;
		}
		post({ type: 'open', id });
	}

	function renderChrome() {
		if (!model) {
			return;
		}
		for (const button of controlsEl.querySelectorAll('[data-mode]')) {
			button.setAttribute('aria-selected', String(button.getAttribute('data-mode') === model.mode));
		}
		modeIndicator?.moveTo(controlsEl.querySelector('[data-mode][aria-selected="true"]'));

		scopeChipEl.classList.toggle('hidden', !model.scope);
		if (model.scope) {
			scopeNameEl.textContent = model.scope === '.' ? 'root' : model.scope;
		}

		focusChipEl.setAttribute('aria-pressed', String(Boolean(request.follow)));
		depthStepperEl.classList.toggle('hidden', !request.follow);
		depthValueEl.textContent = `${model.focusDepth} hop${model.focusDepth === 1 ? '' : 's'}`;
		depthStepperEl.querySelector('[data-step="-1"]').toggleAttribute('disabled', model.focusDepth <= 1);
		depthStepperEl.querySelector('[data-step="1"]').toggleAttribute('disabled', model.focusDepth >= MAX_FOCUS_DEPTH);

		groupStepperEl.classList.toggle('hidden', model.mode !== 'modules');
		groupValueEl.textContent = `depth ${model.groupDepth}`;
		groupStepperEl.querySelector('[data-group="-1"]').toggleAttribute('disabled', model.groupDepth <= 1);
		groupStepperEl.querySelector('[data-group="1"]').toggleAttribute('disabled', model.groupDepth >= MAX_GROUP_DEPTH || !model.canGroupDeeper);

		cycleChipEl.classList.toggle('hidden', model.stats.cycleCount === 0);
		cycleCountEl.textContent = `${model.stats.cycleCount}`;

		detachedChipEl.classList.toggle('hidden', model.stats.detachedCount === 0);
		detachedChipEl.setAttribute('aria-pressed', String(Boolean(request.showDetached)));
		detachedCountEl.textContent = `${model.stats.detachedCount}`;

		if (model.truncated) {
			showBanner('warning', 'Workspace is larger than nexusGraph.maxFiles — the graph is truncated.', false);
		} else if (!errorPath && !externalFilter) {
			hideBanner();
		}
	}

	function renderLegend() {
		legendPanelEl.innerHTML = '';
		if (!model || model.legend.length <= 1) {
			legendPanelEl.classList.add('hidden');
			return;
		}
		legendPanelEl.classList.remove('hidden');
		legendPanelEl.classList.toggle('collapsed', !legendExpanded);

		const summary = document.createElement('button');
		summary.type = 'button';
		summary.className = 'legend-summary';
		summary.title = legendExpanded ? 'Hide the folder legend' : 'Show the folder legend';
		summary.setAttribute('aria-expanded', String(legendExpanded));
		for (const entry of model.legend.slice(0, 5)) {
			const dot = document.createElement('span');
			dot.className = 'swatch';
			if (entry.slot >= 0) {
				dot.setAttribute('data-slot', String(entry.slot));
			}
			summary.appendChild(dot);
		}
		summary.addEventListener('click', () => {
			legendExpanded = !legendExpanded;
			renderLegend();
		});
		legendPanelEl.appendChild(summary);

		if (!legendExpanded) {
			return;
		}

		for (const entry of model.legend.slice(0, 8)) {
			const row = document.createElement('button');
			row.className = 'row';
			row.type = 'button';
			row.setAttribute('aria-pressed', String(legendFolder === entry.folder));
			row.title = `${entry.folder} — ${entry.count} file${entry.count === 1 ? '' : 's'}`;

			const swatch = document.createElement('span');
			swatch.className = 'swatch';
			if (entry.slot >= 0) {
				swatch.setAttribute('data-slot', String(entry.slot));
			}
			const name = document.createElement('span');
			name.className = 'name';
			name.textContent = entry.folder === '.' ? 'root' : entry.folder;
			const count = document.createElement('span');
			count.className = 'count';
			count.textContent = `${entry.count}`;

			row.append(swatch, name, count);
			row.addEventListener('click', () => {
				legendFolder = legendFolder === entry.folder ? undefined : entry.folder;
				renderLegend();
				updateHighlight();
			});
			legendPanelEl.appendChild(row);
		}
	}

	function renderStatus() {
		if (!model) {
			return;
		}
		const moduleCount = model.nodes.filter(node => node.kind === 'module').length;
		const fileCount = model.nodes.length - moduleCount;
		const parts = [];
		if (model.mode === 'modules') {
			parts.push(`${moduleCount} module${moduleCount === 1 ? '' : 's'}`, `${model.stats.totalFiles} files`);
		} else if (model.scope) {
			parts.push(`${fileCount} file${fileCount === 1 ? '' : 's'}`);
			if (moduleCount > 0) {
				parts.push(`${moduleCount} linked module${moduleCount === 1 ? '' : 's'}`);
			}
		} else {
			parts.push(`${fileCount} of ${model.stats.totalFiles} files`);
		}
		parts.push(`${model.stats.shownEdges} dep${model.stats.shownEdges === 1 ? '' : 's'}`);
		statusTextEl.textContent = parts.join(' · ');
		rearrangeEl.classList.toggle('hidden', Object.keys(places).length === 0);
	}

	function measure(label, value, alert) {
		const box = document.createElement('span');
		box.className = alert ? 'measure alert' : 'measure';
		const number = document.createElement('span');
		number.className = 'value';
		number.textContent = `${value}`;
		const caption = document.createElement('span');
		caption.textContent = label;
		box.append(number, caption);
		return box;
	}

	function fileList(ids, emptyText) {
		const wrapper = document.createElement('div');
		wrapper.className = 'file-list';
		if (ids.length === 0) {
			const none = document.createElement('div');
			none.className = 'more';
			none.textContent = emptyText;
			wrapper.appendChild(none);
			return wrapper;
		}
		for (const id of ids.slice(0, MAX_LIST_ROWS)) {
			const row = document.createElement('button');
			row.type = 'button';
			row.title = id;
			const swatch = document.createElement('span');
			swatch.className = 'swatch';
			const node = model && model.nodes.find(candidate => candidate.id === id);
			if (node && node.slot >= 0) {
				swatch.setAttribute('data-slot', String(node.slot));
			}
			const label = document.createElement('span');
			label.className = 'label';
			label.textContent = id;
			row.append(swatch, label);
			row.addEventListener('click', () => {
				if (cy && !cy.getElementById(id).empty()) {
					selectNode(id, { reveal: true });
				} else {
					post({ type: 'open', id });
				}
			});
			wrapper.appendChild(row);
		}
		if (ids.length > MAX_LIST_ROWS) {
			const more = document.createElement('div');
			more.className = 'more';
			more.textContent = `+ ${ids.length - MAX_LIST_ROWS} more`;
			wrapper.appendChild(more);
		}
		return wrapper;
	}

	function renderDetails(description) {
		if (!description) {
			closeSheet();
			return;
		}
		sheetNameEl.textContent = description.label;
		sheetPathEl.textContent = description.id;
		sheetPathEl.title = description.id;

		sheetMeasuresEl.innerHTML = '';
		sheetMeasuresEl.append(
			measure('imported by', description.fanIn, false),
			measure('imports', description.fanOut, false),
		);
		if (description.cycleWith.length > 0) {
			sheetMeasuresEl.appendChild(measure('in a cycle', description.cycleWith.length + 1, true));
		}

		sheetBodyEl.innerHTML = '';
		const importedByTitle = document.createElement('div');
		importedByTitle.className = 'group-title';
		importedByTitle.textContent = 'Imported by';
		const importsTitle = document.createElement('div');
		importsTitle.className = 'group-title';
		importsTitle.textContent = 'Imports';
		sheetBodyEl.append(
			importedByTitle,
			fileList(description.importedBy, 'Nothing imports this file.'),
			importsTitle,
			fileList(description.imports, 'This file imports nothing.'),
		);

		sheetOpenEl.classList.remove('hidden');
		sheetEl.classList.remove('hidden');
		announce(`${description.label}: imported by ${description.fanIn}, imports ${description.fanOut}.`);
	}

	function renderModuleDetails(node) {
		sheetNameEl.textContent = node.id === '.' ? 'root' : node.id.split('/').pop();
		sheetPathEl.textContent = node.title;
		sheetPathEl.title = node.title;
		sheetMeasuresEl.innerHTML = '';
		sheetMeasuresEl.append(
			measure('files', node.fileCount, false),
			measure('imported by', node.fanIn, false),
			measure('imports', node.fanOut, false),
		);
		sheetBodyEl.innerHTML = '';
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'sheet-action';
		open.textContent = `Open ${node.fileCount} file${node.fileCount === 1 ? '' : 's'} in this folder`;
		open.addEventListener('click', () => requestView({ mode: 'files', scope: node.id }));
		sheetBodyEl.appendChild(open);
		sheetOpenEl.classList.add('hidden');
		sheetEl.classList.remove('hidden');
		announce(`${node.id}: ${node.fileCount} files, imported by ${node.fanIn} modules.`);
	}

	function closeSheet() {
		sheetEl.classList.add('hidden');
	}

	function paintErrorPath() {
		if (!cy || !errorPath) {
			return;
		}
		cy.remove('.trace');
		cy.elements().removeClass('crash');
		const frames = errorPath.frames.filter(frame => !cy.getElementById(frame.id).empty());
		if (frames.length === 0) {
			return;
		}
		frames.forEach((frame, index) => {
			cy.getElementById(frame.id).addClass('crash');
			const caller = frames[index + 1];
			if (caller && caller.id !== frame.id) {
				const traceId = `trace:${caller.id}->${frame.id}`;
				if (cy.getElementById(traceId).empty()) {
					cy.add({ group: 'edges', data: { id: traceId, source: caller.id, target: frame.id, width: 2 }, classes: 'crash trace' });
				}
			}
		});
		showBanner('error', `${errorPath.message} — ${frames[0].id}:${frames[0].line}`, true);
		let path = cy.collection();
		frames.forEach(frame => { path = path.union(cy.getElementById(frame.id)); });
		cy.animate({ fit: { eles: path, padding: 40 }, duration: moving(260) });
	}

	function clearErrorPath() {
		errorPath = undefined;
		if (cy) {
			cy.remove('.trace');
			cy.elements().removeClass('crash');
		}
		hideBanner();
		renderChrome();
	}

	function stepCycle() {
		if (!model || model.cycles.length === 0 || !cy) {
			return;
		}
		cycleIndex = (cycleIndex + 1) % model.cycles.length;
		const members = model.cycles[cycleIndex];
		cy.elements().removeClass('cycle-active');
		let group = cy.collection();
		for (const id of members) {
			const node = cy.getElementById(id);
			if (!node.empty()) {
				node.addClass('cycle-active');
				group = group.union(node);
			}
		}
		if (group.length > 0) {
			cy.animate({ fit: { eles: group, padding: 60 }, duration: moving(220) });
		}
		announce(`Cycle ${cycleIndex + 1} of ${model.cycles.length}: ${members.join(', ')}.`);
	}

	function moveSelection(direction) {
		if (!model || !selectedId) {
			return;
		}
		const current = model.nodes.find(node => node.id === selectedId);
		if (!current) {
			return;
		}
		let candidates;
		if (direction === 'up') {
			candidates = model.edges.filter(edge => edge.target === selectedId).map(edge => edge.source);
		} else if (direction === 'down') {
			candidates = model.edges.filter(edge => edge.source === selectedId).map(edge => edge.target);
		} else {
			const sameRank = model.nodes.filter(node => Math.abs(node.y - current.y) < 4 && node.id !== current.id);
			const side = sameRank.filter(node => direction === 'left' ? node.x < current.x : node.x > current.x);
			side.sort((a, b) => Math.abs(a.x - current.x) - Math.abs(b.x - current.x));
			candidates = side.map(node => node.id);
		}
		const byId = new Map(model.nodes.map(node => [node.id, node]));
		const reachable = candidates.filter(id => byId.has(id));
		if (reachable.length === 0) {
			return;
		}
		reachable.sort((a, b) => Math.abs(byId.get(a).x - current.x) - Math.abs(byId.get(b).x - current.x));
		selectNode(reachable[0], { reveal: true });
	}

	function updateDensity() {
		document.body.classList.toggle('narrow', document.body.clientWidth < NARROW_WIDTH);
	}

	controlsEl.addEventListener('click', event => {
		const target = /** @type {HTMLElement} */ (event.target);
		const modeButton = target.closest('[data-mode]');
		if (modeButton) {
			const mode = modeButton.getAttribute('data-mode');
			if (mode !== request.mode) {
				requestView({ mode, scope: mode === 'modules' ? undefined : request.scope });
			}
			return;
		}
		const step = target.closest('[data-step]');
		if (step) {
			requestView({ focusDepth: Math.min(MAX_FOCUS_DEPTH, Math.max(1, request.focusDepth + Number(step.getAttribute('data-step')))) });
			return;
		}
		const group = target.closest('[data-group]');
		if (group) {
			requestView({ groupDepth: Math.min(MAX_GROUP_DEPTH, Math.max(1, request.groupDepth + Number(group.getAttribute('data-group')))) });
		}
	});

	focusChipEl.addEventListener('click', () => {
		requestView({ follow: !request.follow });
	});

	detachedChipEl.addEventListener('click', () => {
		requestView({ showDetached: !request.showDetached });
	});

	cycleChipEl.addEventListener('click', stepCycle);

	scopeChipEl.addEventListener('click', () => {
		requestView({ scope: undefined });
	});

	searchEl.addEventListener('input', () => {
		searchText = searchEl.value;
		updateHighlight();
	});

	searchEl.addEventListener('keydown', event => {
		if (event.key === 'Escape') {
			searchEl.value = '';
			searchText = '';
			updateHighlight();
			event.stopPropagation();
		}
	});

	element('zoomIn').addEventListener('click', () => cy && cy.zoom({ level: cy.zoom() * ZOOM_STEP, renderedPosition: { x: stage.clientWidth / 2, y: stage.clientHeight / 2 } }));
	element('zoomOut').addEventListener('click', () => cy && cy.zoom({ level: cy.zoom() / ZOOM_STEP, renderedPosition: { x: stage.clientWidth / 2, y: stage.clientHeight / 2 } }));
	element('zoomFit').addEventListener('click', fit);
	element('statusFit').addEventListener('click', fit);
	rearrangeEl.addEventListener('click', () => {
		places = {};
		preserveViewport = false;
		post({ type: 'rearrange' });
	});

	sheetCloseEl.addEventListener('click', () => selectNode(undefined, { reveal: false }));
	sheetOpenEl.addEventListener('click', () => {
		if (selectedId) {
			post({ type: 'open', id: selectedId });
		}
	});

	bannerDismissEl.addEventListener('click', () => {
		if (errorPath) {
			clearErrorPath();
			post({ type: 'clearErrors' });
		} else if (externalFilter) {
			externalFilter = undefined;
			externalFilterLabel = '';
			hideBanner();
			updateHighlight();
			post({ type: 'clearFilter' });
		}
	});

	document.addEventListener('keydown', event => {
		if (event.target === searchEl) {
			return;
		}
		if ((event.ctrlKey || event.metaKey) && event.key === 'f') {
			searchEl.focus();
			searchEl.select();
			event.preventDefault();
			return;
		}
		if (!selectedId) {
			return;
		}
		const moves = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
		if (moves[event.key]) {
			moveSelection(moves[event.key]);
			event.preventDefault();
		} else if (event.key === 'Enter') {
			activateNode(selectedId);
			event.preventDefault();
		} else if (event.key === 'Escape') {
			selectNode(undefined, { reveal: false });
		}
	});

	window.addEventListener('resize', () => {
		updateDensity();
		if (cy) {
			cy.resize();
		}
	});

	new MutationObserver(() => {
		if (cy) {
			cy.style(graphStyle());
			cy.nodes().forEach(node => node.data('accent', slotColor(node.data('slot'))));
		}
	}).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'busy':
				preserveViewport = Boolean(cy);
				showOverlay('Reading the workspace…', 'Scanning imports to build the dependency graph.', true);
				break;
			case 'model':
				if (message.state) {
					request = Object.assign({}, request, message.state);
				}
				places = message.places || {};
				applyModel(message.model);
				break;
			case 'pull':
				receivePull(message.id, message.weights || {});
				break;
			case 'details':
				if (message.description) {
					renderDetails(message.description);
				}
				break;
			case 'focus':
				preserveViewport = true;
				selectNode(message.id, { reveal: true });
				break;
			case 'errorPath':
				errorPath = { message: message.message, frames: message.frames };
				paintErrorPath();
				break;
			case 'clearErrors':
				clearErrorPath();
				break;
			case 'filter':
				externalFilter = new Set(message.ids);
				externalFilterLabel = message.label;
				showBanner('warning', `Filter: ${externalFilterLabel} (${externalFilter.size})`, true);
				updateHighlight();
				break;
			case 'clearFilter':
				externalFilter = undefined;
				externalFilterLabel = '';
				hideBanner();
				updateHighlight();
				break;
			case 'error':
				showOverlay('Analysis failed', message.message, false);
				break;
		}
	});

	updateDensity();
	showOverlay('Reading the workspace…', 'Scanning imports to build the dependency graph.', true);
	post({ type: 'ready' });
})();
