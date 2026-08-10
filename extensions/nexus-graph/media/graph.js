/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Nexus Graph webview script: renders the dependency graph with Cytoscape,
// themed from VS Code CSS variables, and syncs selection with the editor.
// @ts-check
(function () {
	const vscode = acquireVsCodeApi();

	const statusEl = document.getElementById('status');
	const warningEl = document.getElementById('warning');
	const toolbarEl = document.getElementById('toolbar');
	const countsEl = document.getElementById('counts');
	const graphEl = document.getElementById('graph');
	const errorBannerEl = document.getElementById('errorBanner');
	const errorTextEl = document.getElementById('errorText');
	const errorDismissEl = document.getElementById('errorDismiss');
	const filterBannerEl = document.getElementById('filterBanner');
	const filterTextEl = document.getElementById('filterText');
	const filterCountEl = document.getElementById('filterCount');
	const filterDismissEl = document.getElementById('filterDismiss');

	/** Upper bound on the zoom used when framing a crash path, so a short path is not blown up. */
	const MAX_ERROR_PATH_ZOOM = 1.5;

	/** @type {any} */
	let cy;
	/** Crash path to re-apply after a graph re-render (survives refresh while an error is shown). */
	let pendingErrorPath = null;
	/** Active filter to re-apply after a graph re-render. */
	let pendingFilter = null;

	function themeColor(name, fallback) {
		const value = getComputedStyle(document.body).getPropertyValue(name).trim();
		return value || fallback;
	}

	/** Deterministic pastel-ish color per top-level folder. */
	function folderColor(folder) {
		let hash = 0;
		for (let i = 0; i < folder.length; i++) {
			hash = (hash * 31 + folder.charCodeAt(i)) | 0;
		}
		const hue = ((hash % 360) + 360) % 360;
		return 'hsl(' + hue + ', 55%, 55%)';
	}

	function render(graph) {
		statusEl.classList.add('hidden');
		toolbarEl.classList.remove('hidden');
		countsEl.textContent = graph.nodes.length + ' files, ' + graph.edges.length + ' deps';

		if (graph.truncated) {
			warningEl.textContent = 'Workspace exceeds nexusGraph.maxFiles — graph is truncated.';
			warningEl.classList.remove('hidden');
		} else if (graph.nodes.length > 1200) {
			warningEl.textContent = 'Large graph (' + graph.nodes.length + ' nodes) — layout may be slow.';
			warningEl.classList.remove('hidden');
		} else {
			warningEl.classList.add('hidden');
		}

		const foreground = themeColor('--vscode-editor-foreground', '#ccc');
		const accent = themeColor('--vscode-focusBorder', '#007fd4');
		const edgeColor = themeColor('--vscode-editorIndentGuide-background', '#444');

		const elements = []
			.concat(graph.nodes.map(node => ({
				data: { id: node.id, label: node.label, color: folderColor(node.folder) },
			})))
			.concat(graph.edges.map(edge => ({
				data: { id: edge.source + '|' + edge.target, source: edge.source, target: edge.target },
			})));

		if (cy) {
			cy.destroy();
		}
		cy = cytoscape({
			container: graphEl,
			elements: elements,
			minZoom: 0.05,
			maxZoom: 4,
			wheelSensitivity: 0.2,
			style: [
				{
					selector: 'node',
					style: {
						'background-color': 'data(color)',
						'label': 'data(label)',
						'color': foreground,
						'font-size': '9px',
						'width': 14,
						'height': 14,
						'text-valign': 'bottom',
						'text-margin-y': 3,
					},
				},
				{
					selector: 'edge',
					style: {
						'width': 1,
						'line-color': edgeColor,
						'target-arrow-color': edgeColor,
						'target-arrow-shape': 'triangle',
						'arrow-scale': 0.7,
						'curve-style': 'straight',
					},
				},
				{
					selector: 'node:selected',
					style: {
						'border-width': 3,
						'border-color': accent,
					},
				},
				{
					selector: '.focused',
					style: {
						'border-width': 3,
						'border-color': accent,
						'width': 20,
						'height': 20,
					},
				},
				{
					selector: 'node.error-node',
					style: {
						'background-color': '#f14c4c',
						'border-width': 3,
						'border-color': '#f14c4c',
						'color': '#f14c4c',
						'font-weight': 'bold',
						'z-index': 100,
					},
				},
				{
					selector: 'node.error-top',
					style: {
						'background-color': '#f14c4c',
						'border-width': 4,
						'border-color': '#ffcf3f',
						'width': 24,
						'height': 24,
						'z-index': 101,
					},
				},
				{
					selector: 'edge.error-edge',
					style: {
						'width': 3,
						'line-color': '#f14c4c',
						'target-arrow-color': '#f14c4c',
						'line-style': 'dashed',
						'z-index': 100,
					},
				},
			],
			layout: {
				name: 'cose',
				animate: false,
				nodeOverlap: 8,
				idealEdgeLength: 60,
				numIter: graph.nodes.length > 600 ? 400 : 1000,
			},
		});

		cy.on('tap', 'node', event => {
			vscode.postMessage({ type: 'open', id: event.target.id() });
		});

		cy.fit(undefined, 30);
		if (graph.activeId) {
			focusNode(graph.activeId, false);
		}
		// A crash or a filter may have been active before this (re-)render — re-apply to the fresh graph.
		if (pendingErrorPath) {
			applyErrorPath(pendingErrorPath);
		}
		if (pendingFilter) {
			applyFilter(pendingFilter);
		}
	}

	/** Highlights the crash stack path in red: nodes for each frame + dashed edges linking them. */
	function applyErrorPath(errorPath) {
		if (!cy) {
			return;
		}
		clearErrorHighlight();
		const frames = (errorPath.frames || []).filter(frame => {
			const node = cy.getElementById(frame.id);
			return node && !node.empty();
		});
		if (frames.length === 0) {
			return;
		}
		frames.forEach((frame, index) => {
			const node = cy.getElementById(frame.id);
			node.addClass(index === 0 ? 'error-top error-node' : 'error-node');
			// Draw a dashed trace edge from this frame to its caller (the next frame) so the
			// broken data-flow path reads as one connected red line, even without an import edge.
			const caller = frames[index + 1];
			if (caller && caller.id !== frame.id) {
				const traceId = 'trace:' + caller.id + '->' + frame.id;
				if (cy.getElementById(traceId).empty()) { // recursion can repeat a caller->callee pair
					cy.add({
						group: 'edges',
						data: { id: traceId, source: caller.id, target: frame.id },
						classes: 'error-edge trace-edge',
					});
				}
			}
		});

		const message = errorPath.message || 'Unhandled exception';
		const top = frames[0];
		errorTextEl.textContent = message + '  —  ' + top.id + ':' + top.line;
		errorBannerEl.classList.remove('hidden');

		// Frame the whole crash path, not just its top, so the broken flow is readable at a glance.
		let pathNodes = cy.collection();
		frames.forEach(frame => {
			pathNodes = pathNodes.union(cy.getElementById(frame.id));
		});
		cy.animate({
			fit: { eles: pathNodes, padding: 40 },
			duration: 300,
			complete: () => {
				if (cy.zoom() > MAX_ERROR_PATH_ZOOM) {
					cy.zoom(MAX_ERROR_PATH_ZOOM);
					cy.center(pathNodes);
				}
			},
		});
	}

	/**
	 * Dims everything outside the filter. Deliberately a class toggle on the live graph rather
	 * than a re-render: render() destroys the instance and re-runs the layout, which would
	 * reshuffle every node position under the user for what is only a change of emphasis.
	 */
	function applyFilter(filter) {
		if (!cy) {
			return;
		}
		const kept = cy.collection();
		filter.ids.forEach(id => {
			const node = cy.getElementById(id);
			if (node && !node.empty()) {
				kept.merge(node);
			}
		});

		cy.batch(() => {
			cy.elements().removeClass('dimmed in-filter');
			// A crash path stays legible: the whole point of the red path is that it is visible.
			const exempt = cy.elements('.error-node, .error-top, .error-edge');
			const outside = cy.elements().difference(kept.union(kept.connectedEdges())).difference(exempt);
			outside.addClass('dimmed');
			kept.addClass('in-filter');
		});

		filterTextEl.textContent = filter.label;
		filterCountEl.textContent = `${kept.length}/${cy.nodes().length}`;
		filterBannerEl.classList.remove('hidden');
	}

	function clearFilter() {
		pendingFilter = null;
		if (cy) {
			cy.batch(() => cy.elements().removeClass('dimmed in-filter'));
		}
		filterBannerEl.classList.add('hidden');
	}

	function clearErrorHighlight() {
		if (!cy) {
			return;
		}
		cy.remove('.trace-edge');
		cy.elements().removeClass('error-node error-top error-edge');
	}

	function clearErrorPath() {
		pendingErrorPath = null;
		clearErrorHighlight();
		errorBannerEl.classList.add('hidden');
	}

	function focusNode(id, animate) {
		if (!cy) {
			return;
		}
		const node = cy.getElementById(id);
		if (!node || node.empty()) {
			return;
		}
		cy.nodes().removeClass('focused');
		node.addClass('focused');
		if (animate) {
			cy.animate({ center: { eles: node }, duration: 250 });
		} else {
			cy.center(node);
		}
	}

	document.getElementById('refresh').addEventListener('click', () => {
		vscode.postMessage({ type: 'refresh' });
	});
	document.getElementById('fit').addEventListener('click', () => {
		if (cy) {
			cy.fit(undefined, 20);
		}
	});
	errorDismissEl.addEventListener('click', () => {
		clearErrorPath();
		vscode.postMessage({ type: 'clearErrors' });
	});
	filterDismissEl.addEventListener('click', () => {
		clearFilter();
		vscode.postMessage({ type: 'clearFilter' });
	});

	window.addEventListener('resize', () => {
		if (cy) {
			cy.resize();
		}
	});

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'busy':
				statusEl.textContent = 'Analyzing workspace…';
				statusEl.classList.remove('hidden');
				break;
			case 'graph':
				render(message);
				break;
			case 'focus':
				focusNode(message.id, true);
				break;
			case 'errorPath':
				pendingErrorPath = { message: message.message, frames: message.frames };
				applyErrorPath(pendingErrorPath);
				break;
			case 'filter':
				pendingFilter = { ids: message.ids, label: message.label };
				applyFilter(pendingFilter);
				break;
			case 'clearFilter':
				clearFilter();
				break;
			case 'clearErrors':
				clearErrorPath();
				break;
			case 'error':
				statusEl.textContent = 'Analysis failed: ' + message.message;
				statusEl.classList.remove('hidden');
				break;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
