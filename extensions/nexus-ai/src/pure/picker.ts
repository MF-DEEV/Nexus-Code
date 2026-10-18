/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// What the model chooser draws, worked out here rather than in the webview.
//
// The picker used to be one flat list in which every model carried its whole specification as a
// sentence of five facts joined by dots - purpose, parameters, quantisation, size, context - and
// the sentence was then cut off by the panel's width. Five facts of equal weight, ellipsised, is
// not a specification anybody reads; it is a wall the eye slides off.
//
// The fix is the split the model library in the workbench already draws as two tabs: what answers
// on this machine, and what answers somewhere else. That split is the single most important thing
// about a model - it decides whether the question leaves the building - and as a tab it is said
// once, at the top, instead of being buried mid-sentence in every row. It also makes each half
// homogeneous, and a homogeneous list can have real columns: the same facts land in the same place
// down the list and can be compared by eye, which a sentence never allows.
//
// The columns differ per tab, because the facts do. A local model is chosen by what it costs on
// disk; a hosted one costs nothing here and is chosen by how much it can hold. Nothing is invented
// to fill a cell: where a fact is missing the cell is empty rather than guessed at.

import { ModelFace, ModelPurpose } from './models';

/** The two halves. `local` is what the window opens on unless the current model is elsewhere. */
export type PickerTab = 'local' | 'cloud';

export interface PickerRow {
	readonly face: ModelFace;
	/**
	 * What the model is for, short enough to sit beside its name. Empty for a general-purpose one,
	 * because `general` on two rows in three is a column of noise: the chip is there to mark the
	 * ones that are not what you would assume.
	 */
	readonly chip: string;
	/**
	 * The spec cells, in the order of `columns`, one string per column. Empty where the backend
	 * never said - a cell that reads `—` is a fact, and "unknown" is not one.
	 */
	readonly cells: readonly string[];
	/**
	 * The whole of what this row says, in words, for a reader who cannot see the columns. The
	 * column heads are drawn once and are `aria-hidden`, so without this a screen reader would
	 * hear `qwen2.5-coder:7b 4.7 GB 32k` and have to guess which number was which.
	 */
	readonly spoken: string;
}

export interface PickerGroup {
	/**
	 * What the rows under it have in common. Empty on the local tab, where they have only one
	 * thing in common and the tab already said it.
	 */
	readonly title: string;
	/** `subscription` or `API key`: whether answering here costs a second invoice. */
	readonly note: string;
	readonly rows: readonly PickerRow[];
}

export interface PickerView {
	readonly tab: PickerTab;
	/** On the tab labels, so the reader can see there is something on the other side. */
	readonly counts: { readonly local: number; readonly cloud: number };
	/** The column heads, right-aligned in the order given. Two on local, one on cloud. */
	readonly columns: readonly string[];
	readonly groups: readonly PickerGroup[];
	/** What to say instead of a list, where this tab has nothing to show. Empty where it has. */
	readonly empty: string;
}

/** Which half a model belongs to. The one question this whole split is about. */
export function tabOf(face: ModelFace): PickerTab {
	return face.remote ? 'cloud' : 'local';
}

/**
 * Which tab to open on.
 *
 * The tab holding the model that is about to answer, so that opening the picker always shows the
 * current choice rather than hiding it behind a tab nobody pressed - which was the whole of the
 * old picker's fifth problem. With nothing chosen, or nothing matching, it is `local`: this
 * product answers on this machine unless somebody has connected a service by hand, and a picker
 * that opens on Cloud for a reader who has connected nothing is a picker advertising an upsell.
 */
export function openingTab(faces: readonly ModelFace[], current: string | undefined): PickerTab {
	const face = faces.find(one => one.name === current);
	return face ? tabOf(face) : 'local';
}

const COLUMNS: Readonly<Record<PickerTab, readonly string[]>> = {
	local: ['Size', 'Context'],
	cloud: ['Context'],
};

/**
 * The rows of one tab, narrowed by what was typed.
 *
 * Matching is on the full backend name, which is what the old picker matched on and what somebody
 * typing `7b` or `coder` means. The query is not carried across a tab change by the caller for the
 * same reason the library does not carry it across its own two tabs: a word that narrowed nine
 * local models to one narrows three hosted ones to nothing, and the reader sees an empty tab with
 * no visible cause.
 */
export function pickerView(faces: readonly ModelFace[], tab: PickerTab, query: string): PickerView {
	const counts = {
		local: faces.filter(one => tabOf(one) === 'local').length,
		cloud: faces.filter(one => tabOf(one) === 'cloud').length,
	};
	const narrowed = query.trim().toLowerCase();
	const mine = faces.filter(one => tabOf(one) === tab);
	const shown = narrowed ? mine.filter(one => one.name.toLowerCase().includes(narrowed)) : mine;

	return {
		tab,
		counts,
		columns: COLUMNS[tab],
		groups: tab === 'cloud' ? cloudGroups(shown) : localGroup(shown),
		empty: emptyNote(tab, mine.length, shown.length, query.trim()),
	};
}

/**
 * One group, unheaded. Everything on this tab is reached the same way, and a heading saying so
 * over the whole list is the tab label written twice.
 */
function localGroup(shown: readonly ModelFace[]): readonly PickerGroup[] {
	return shown.length ? [{ title: '', note: '', rows: shown.map(face => rowOf(face, 'local')) }] : [];
}

/**
 * One group per service, each first appearing where its first model does - and the models arrive
 * already sorted by name, so the headings are stable rather than in whatever order a Map happened
 * to be filled.
 *
 * The service is a heading rather than a column because `Claude Code` does not fit in a column at
 * this width, and abbreviating it to `CLI` answers a question nobody asked: two connected services
 * can both be CLIs. What the abbreviation was carrying - whether this costs a separate invoice -
 * is on the heading too, where there is room for the word.
 */
function cloudGroups(shown: readonly ModelFace[]): readonly PickerGroup[] {
	const byService = new Map<string, ModelFace[]>();
	for (const face of shown) {
		const service = face.via ?? '';
		const held = byService.get(service);
		if (held) {
			held.push(face);
		} else {
			byService.set(service, [face]);
		}
	}
	return [...byService].map(([title, group]) => ({
		title,
		note: noteOf(group[0]),
		rows: group.map(face => rowOf(face, 'cloud')),
	}));
}

function noteOf(face: ModelFace): string {
	if (face.kind === 'cli') {
		return 'subscription';
	}
	return face.kind === 'key' ? 'API key' : '';
}

const CHIPS: Readonly<Record<ModelPurpose, string>> = {
	code: 'code',
	reasoning: 'reason',
	vision: 'vision',
	embedding: 'embed',
	general: '',
};

/**
 * What the model is for, where the name has not already said it.
 *
 * A row reading `qwen2.5-coder:7b  CODE` is the name written twice, and at 320px the name is the
 * scarce thing on the row - every character the chip takes is one the name loses to an ellipsis.
 * So the chip is for the models whose purpose their own name gives no hint of: `deepseek-r1` is a
 * reasoning model and says so nowhere, `llava` is a vision one.
 *
 * The exception is a model that cannot answer at all. Its row is dimmed, and the chip is the only
 * thing on screen saying why - so it shows even where the name repeats it.
 */
function chipOf(face: ModelFace): string {
	const word = CHIPS[face.purpose];
	if (!word || face.purpose === 'embedding') {
		return word;
	}
	return face.title.toLowerCase().includes(word) ? '' : word;
}

function rowOf(face: ModelFace, tab: PickerTab): PickerRow {
	const cells = tab === 'local'
		? [face.size ?? '', face.context ?? '']
		: [face.context ?? ''];
	const said = tab === 'local'
		? [face.purpose, face.parameters, face.quantisation, face.size && `${face.size} on disk`, face.context && `${face.context} context`]
		: [face.via, noteOf(face), face.context && `${face.context} context`];
	return {
		face,
		chip: chipOf(face),
		cells,
		// A model that cannot answer says so in words. It stays in the list because knowing it is
		// installed is worth something, but a row that is only dimmed tells a screen reader nothing.
		spoken: [face.name, face.version && `version ${face.version}`, ...said.filter(Boolean), face.chats ? '' : 'cannot answer questions'].filter(Boolean).join(', '),
	};
}

/**
 * Why this tab is empty, which is never the same sentence twice: nothing installed, nothing
 * connected, or a word that matches nothing. A picker that says "no models" while the reader is
 * looking at a search box they typed into is a picker blaming them for its own filter.
 */
function emptyNote(tab: PickerTab, held: number, shown: number, query: string): string {
	if (shown > 0) {
		return '';
	}
	if (held > 0) {
		return `Nothing matches "${query}".`;
	}
	return tab === 'cloud'
		? 'No service is connected. A question is answered on this machine until you connect one.'
		: 'No models are installed on this machine yet. Install one below.';
}

export interface PickerViews {
	readonly local: PickerView;
	readonly cloud: PickerView;
	/**
	 * Which of the two to open on. Sent with the views rather than worked out where they are drawn,
	 * so the panel never has to decide anything about a model on its own.
	 */
	readonly opening: PickerTab;
}

/**
 * Both halves at once, unnarrowed, as the panel is given them.
 *
 * The query is not applied here: it changes on every keystroke and a round trip per keystroke is a
 * picker that lags behind the person typing into it. What is narrowed is rows by name, which is the
 * one thing the drawing side has always done for itself; everything that is a decision - which tab,
 * which group, which cells, what an empty tab should say - is settled here.
 */
export function pickerViews(faces: readonly ModelFace[], current: string | undefined): PickerViews {
	return {
		local: pickerView(faces, 'local', ''),
		cloud: pickerView(faces, 'cloud', ''),
		opening: openingTab(faces, current),
	};
}
