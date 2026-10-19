/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type StepState = 'running' | 'done' | 'failed';

export type StepKind = 'context' | 'thought' | 'answer' | 'edit' | 'retry' | 'tool';

/** One line the page logged, as a row the panel draws with a mark rather than as text in a `pre`. */
export interface StepRow {
	readonly mark: 'error' | 'warning' | 'log';
	readonly text: string;
	/** Where it was said - a file and line, or a URL - muted at the end of the row. */
	readonly where?: string;
}

/** A picture behind a row: what the agent's browser showed. A reference; the bytes live under their hash. */
export interface StepImage {
	readonly id: string;
	readonly mediaType: string;
	/** What the picture is, for a screen reader: a fact about it, never the row's label again. */
	readonly alt: string;
	/** The data URL, added when the row is drawn. Absent where the copy is gone. */
	readonly url?: string;
}

export interface Step {
	readonly kind: StepKind;
	readonly label: string;
	readonly detail?: string;
	readonly items?: readonly string[];
	readonly ms?: number;
	readonly state: StepState;
	/** What the page logged, drawn as rows. Where set, `detail` is what a screen reader gets instead. */
	readonly rows?: readonly StepRow[];
	/** What the agent's browser showed after this step. */
	readonly image?: StepImage;
}

export interface Reasoning {
	readonly thinking: string;
	readonly answer: string;
	readonly open: boolean;
}

export interface Gathered {
	readonly included: readonly string[];
	readonly dropped: readonly string[];
	readonly searched: number;
	/** Where a whole-workspace search landed, as `path:line`. Absent where none was asked for. */
	readonly hits?: readonly string[];
	/** Which search answered, in the words the reader is shown. */
	readonly rung?: string;
	/** Where the documentation search landed, as `package/path:line`. Absent where none was asked for. */
	readonly docHits?: readonly string[];
	/** The addresses a web search handed over. */
	readonly webSources?: readonly string[];
}

export interface EditOutcome {
	readonly path: string;
	readonly state: string;
	readonly because?: string;
}

export type StepsDelta =
	| { readonly kind: 'replace'; readonly from: number; readonly steps: readonly Step[] }
	| { readonly kind: 'grow'; readonly at: number; readonly text: string };

const THINKING_TAGS = ['think', 'thinking', 'reason', 'reasoning'];
const OPEN_TAG = new RegExp(`<(${THINKING_TAGS.join('|')})\\s*>`, 'i');
const MOST_STEPS = 60;
const LABEL_LIMIT = 72;
const LONG_PARAGRAPH = 600;
const MARKDOWN_LEAD = /^(?:#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+|>\s?)+/;

export function splitReasoning(raw: string, final = false): Reasoning {
	const thoughts: string[] = [];
	let answer = '';
	let open = false;
	let at = 0;

	while (at < raw.length) {
		const rest = raw.slice(at);
		const opened = OPEN_TAG.exec(rest);
		if (!opened) {
			answer += rest;
			break;
		}
		answer += rest.slice(0, opened.index);
		const body = at + opened.index + opened[0].length;
		const closed = new RegExp(`</${opened[1]}\\s*>`, 'i').exec(raw.slice(body));
		if (!closed) {
			thoughts.push(raw.slice(body));
			open = true;
			break;
		}
		thoughts.push(raw.slice(body, body + closed.index));
		at = body + closed.index + closed[0].length;
	}

	if (!final && !open) {
		answer = withoutPartialTag(answer);
	}
	const thinking = thoughts.map(one => one.trim()).filter(Boolean).join('\n\n');
	return { thinking, answer: thoughts.length ? answer.replace(/^\s+/, '') : answer, open };
}

function withoutPartialTag(text: string): string {
	const cut = text.lastIndexOf('<');
	if (cut < 0) {
		return text;
	}
	const tail = text.slice(cut + 1).toLowerCase();
	if (tail.includes('>') || tail.includes('\n')) {
		return text;
	}
	const whole = THINKING_TAGS.flatMap(name => [`${name}>`, `/${name}>`]);
	return whole.some(one => one.startsWith(tail)) ? text.slice(0, cut) : text;
}

export function thoughtSteps(thinking: string, running = false): Step[] {
	const chunks = chunksOf(thinking);
	if (chunks.length === 0) {
		return [];
	}
	const kept = chunks.length > MOST_STEPS
		? [...chunks.slice(0, MOST_STEPS - 1), chunks.slice(MOST_STEPS - 1).join('\n\n')]
		: chunks;
	return kept.map((chunk, at) => ({
		kind: 'thought' as const,
		label: labelOf(chunk),
		detail: chunk,
		state: (running && at === kept.length - 1 ? 'running' : 'done') as StepState,
	}));
}

function chunksOf(thinking: string): string[] {
	const paragraphs = thinking.split(/\n[ \t]*\n+/).map(one => one.trim()).filter(Boolean);
	const chunks: string[] = [];
	for (const paragraph of paragraphs) {
		if (paragraph.length <= LONG_PARAGRAPH || !paragraph.includes('\n')) {
			chunks.push(paragraph);
			continue;
		}
		chunks.push(...paragraph.split('\n').map(one => one.trim()).filter(Boolean));
	}
	return chunks;
}

function labelOf(chunk: string): string {
	const sentence = chunk.split(/(?<=[.!?:])\s+/)[0] ?? chunk;
	const cleaned = sentence
		.replace(MARKDOWN_LEAD, '')
		.replace(/[*_`]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return shorten(cleaned || chunk.replace(/\s+/g, ' ').trim(), LABEL_LIMIT);
}

function shorten(text: string, limit: number): string {
	if (text.length <= limit) {
		return text;
	}
	const slice = text.slice(0, limit - 1);
	const space = slice.lastIndexOf(' ');
	return `${(space > limit * 0.6 ? slice.slice(0, space) : slice).trimEnd()}…`;
}

export function readingStep(): Step {
	return { kind: 'context', label: 'Reading the editor', state: 'running' };
}

export function gatherStep(gathered: Gathered, ms: number): Step | undefined {
	const counted = countParts(gathered.included);
	const said: string[] = [];
	if (counted.files) {
		said.push(plural(counted.files, 'file'));
	}
	if (counted.outlines) {
		said.push(plural(counted.outlines, 'outline'));
	}
	if (counted.selections) {
		said.push(plural(counted.selections, 'selection'));
	}
	if (counted.maps) {
		said.push('the workspace map');
	}
	if (counted.terminals) {
		// Named rather than counted, and singular whatever was read: what went over is a transcript
		// of one terminal, and "2 terminals" would be describing commands, not panes.
		said.push('the terminal');
	}
	if (counted.problems) {
		// Named for the terminal's reason: what went over is one report, not a number of files.
		said.push('the problems');
	}
	if (counted.changes) {
		// Named too: a diff of twelve files is one thing the reader asked for, and "12 files" would
		// say the files were read, when what was read is what happened to them.
		said.push('the changes');
	}
	if (gathered.hits?.length) {
		// Counted apart from the files: eight passages out of two files is a different thing from
		// eight files, and a row that said "8 files" would be describing something that did not
		// happen.
		said.push(plural(gathered.hits.length, 'passage'));
	}
	if (gathered.docHits?.length) {
		// Apart from the workspace's passages: a library's README is not the project's code, and a
		// row that counted the two together would say the reader's code was searched for both.
		said.push(`${plural(gathered.docHits.length, 'passage')} from the docs`);
	}
	if (gathered.webSources?.length) {
		// Apart from everything else, and by where it came from: these are somebody else's pages.
		said.push(`${plural(gathered.webSources.length, 'result')} from the web`);
	}
	if (gathered.searched) {
		said.push(plural(gathered.searched, 'search', 'searches'));
	}
	if (said.length === 0) {
		return undefined;
	}
	const items = [
		// The passages first and by name, because `src/x.ts:118-166` is the row somebody clicks
		// through in their head; the word "codebase" on its own says nothing about what was read.
		...(gathered.hits ?? []),
		...(gathered.docHits ?? []),
		...(gathered.webSources ?? []),
		...gathered.included.filter(one => one !== 'codebase' && one !== 'docs' && one !== 'terminal' && one !== 'problems' && one !== 'git' && one !== 'web'),
		...gathered.dropped.map(one => `${one} did not fit`),
	];
	// The rung goes in the label rather than in a detail, because a step with a detail shows the
	// detail *instead of* its items - and the items are the passages, which are the useful part.
	const rung = gathered.hits?.length && gathered.rung ? ` (${gathered.rung})` : '';
	return { kind: 'context', label: `Read ${said.join(', ')}${rung}`, items, ms, state: 'done' };
}

function countParts(included: readonly string[]): { files: number; outlines: number; selections: number; maps: number; terminals: number; problems: number; changes: number } {
	const counted = { files: 0, outlines: 0, selections: 0, maps: 0, terminals: 0, problems: 0, changes: 0 };
	for (const title of included) {
		if (title === 'selection') {
			counted.selections++;
		} else if (title === 'workspace') {
			counted.maps++;
		} else if (title === 'terminal') {
			counted.terminals++;
		} else if (title === 'problems') {
			counted.problems++;
		} else if (title === 'git') {
			counted.changes++;
		} else if (title === 'codebase' || title === 'docs' || title === 'web') {
			// Counted as passages instead, from the hits themselves.
			continue;
		} else if (/\(\)$/.test(title)) {
			counted.outlines++;
		} else {
			counted.files++;
		}
	}
	return counted;
}

export function answerStep(state: StepState, ms?: number, error?: string): Step {
	if (state === 'failed') {
		return { kind: 'answer', label: 'The answer stopped short', detail: error, ms, state };
	}
	return { kind: 'answer', label: state === 'running' ? 'Writing the answer' : 'Answered', ms, state };
}

export function stoppedStep(ms: number): Step {
	return { kind: 'answer', label: 'Stopped', ms, state: 'done' };
}

/**
 * The project's own instructions, named on the answer that was written under them.
 *
 * Same rule as the context note: an assistant that quietly reads more than you offered it is one
 * you stop trusting, and standing instructions are the part of a prompt a reader is least likely to
 * remember is there. Naming the file is also the only way a rule that is being followed and a rule
 * that was cut off can be told apart from an answer that looks slightly wrong.
 */
export function rulesStep(files: readonly { path: string; cut?: boolean }[], dropped: readonly string[] = []): Step | undefined {
	if (files.length === 0 && dropped.length === 0) {
		return undefined;
	}
	// Found and sent nowhere. It has one cause - a budget too small to be worth spending - and
	// without this row it reads from the answer exactly like a project whose rules are ignored.
	if (files.length === 0) {
		const what = dropped.length === 1 ? dropped[0] : plural(dropped.length, 'instruction file');
		return { kind: 'context', label: `No room for ${what}`, items: dropped, state: 'done' };
	}
	const label = files.length === 1 ? `Following ${files[0].path}` : `Following ${plural(files.length, 'instruction file')}`;
	return {
		kind: 'context',
		label,
		items: [
			...files.map(one => (one.cut ? `${one.path} — too long to read all of it` : one.path)),
			// A file found and then not sent is the one thing here that could go wrong in silence.
			...dropped.map(one => `${one} — no room left for it`),
		],
		state: 'done',
	};
}

/**
 * The same files, found and deliberately not read. A workspace nobody has trusted is one whose code
 * is not run and whose instructions are not followed, and saying which file that was is the whole
 * difference between a rule that is being ignored and a rule that is waiting on a decision.
 */
export function untrustedStep(paths: readonly string[]): Step | undefined {
	if (paths.length === 0) {
		return undefined;
	}
	return {
		kind: 'context',
		label: `Not following ${paths.length === 1 ? paths[0] : plural(paths.length, 'instruction file')}: this workspace is not trusted`,
		items: paths,
		state: 'done',
	};
}

/**
 * A command the reader ran, named on the answer it produced, with where the prompt came from and
 * what did not go the way the file asked. A command is a prompt somebody else wrote, and the reader
 * is owed the name of the file whose words the model was actually given.
 */
export function commandStep(ran: { readonly name: string; readonly from: string; readonly mode: string; readonly notes?: readonly string[] }): Step {
	return {
		kind: 'context',
		label: `Ran /${ran.name}${ran.from ? ` from ${ran.from}` : ''} in ${ran.mode}`,
		...(ran.notes?.length ? { items: ran.notes } : {}),
		state: 'done',
	};
}

export function retryStep(paths: readonly string[]): Step | undefined {
	if (paths.length === 0) {
		return undefined;
	}
	return {
		kind: 'retry',
		label: `Asked again for ${plural(paths.length, 'block')} that missed`,
		items: paths.map(one => `${one} — the lines it quoted are not in the file`),
		state: 'done',
	};
}

/** One call the answer made, as the trail names it. */
export interface ToolOutcome {
	readonly name: string;
	readonly state: string;
	readonly ms?: number;
	readonly because?: string;
}

/**
 * What the answer reached for.
 *
 * Rebuilt on every change rather than appended to, for the reason the edit step already gives: a
 * trail still saying "ran read_file" would be describing a decision the reader has since reversed
 * from the card. Every row is something that happened and was measured - a call that is still
 * waiting on the reader says so, rather than being left out until it resolves.
 */
export function toolStep(outcomes: readonly ToolOutcome[]): Step | undefined {
	if (outcomes.length === 0) {
		return undefined;
	}
	const waiting = outcomes.filter(one => one.state === 'awaiting' || one.state === 'running').length;
	const failed = outcomes.some(one => one.state === 'failed');
	const label = waiting > 0
		? `Waiting on you for ${plural(waiting, 'tool call')}`
		: `Used ${plural(outcomes.length, 'tool')}`;
	const items = outcomes.map(one => {
		const timing = one.ms !== undefined && one.state !== 'awaiting' ? ` in ${Math.round(one.ms)}ms` : '';
		const why = one.because ? `: ${one.because}` : '';
		return `${one.name} — ${toolWordFor(one.state)}${timing}${why}`;
	});
	return {
		kind: 'tool',
		label,
		items,
		state: waiting > 0 ? 'running' : failed ? 'failed' : 'done',
	};
}

function toolWordFor(state: string): string {
	switch (state) {
		case 'awaiting': return 'waiting for you';
		case 'running': return 'running';
		case 'done': return 'answered';
		case 'failed': return 'failed';
		case 'denied': return 'not allowed';
		case 'cancelled': return 'stopped';
		default: return state;
	}
}

export function editStep(outcomes: readonly EditOutcome[]): Step | undefined {
	if (outcomes.length === 0) {
		return undefined;
	}
	const counted = new Map<string, number>();
	for (const one of outcomes) {
		counted.set(one.state, (counted.get(one.state) ?? 0) + 1);
	}
	const said = [...counted.entries()].map(([state, count]) => `${wordFor(state)} ${plural(count, 'change')}`);
	const label = said.join(', ').replace(/^./, first => first.toUpperCase());
	const items = outcomes.map(one => `${one.path} — ${one.state}${one.because ? `: ${one.because}` : ''}`);
	return { kind: 'edit', label, items, state: outcomes.some(one => one.state === 'failed') ? 'failed' : 'done' };
}

function wordFor(state: string): string {
	switch (state) {
		case 'applied': return 'applied';
		case 'held': return 'held back';
		case 'refused': return 'refused';
		case 'failed': return 'could not place';
		case 'discarded': return 'discarded';
		default: return 'proposed';
	}
}

function plural(count: number, word: string, many = `${word}s`): string {
	return `${count} ${count === 1 ? word : many}`;
}

export function stepsDelta(previous: readonly Step[], next: readonly Step[]): StepsDelta | undefined {
	let same = 0;
	while (same < previous.length && same < next.length && sameStep(previous[same], next[same])) {
		same++;
	}
	if (same === previous.length && same === next.length) {
		return undefined;
	}
	const last = next.length - 1;
	if (same === last && previous.length === next.length) {
		const before = previous[last];
		const after = next[last];
		if (before.kind === after.kind && before.label === after.label && before.state === after.state
			&& before.ms === after.ms && !before.items && !after.items
			&& before.detail !== undefined && after.detail !== undefined
			&& after.detail.length > before.detail.length && after.detail.startsWith(before.detail)) {
			return { kind: 'grow', at: last, text: after.detail.slice(before.detail.length) };
		}
	}
	return { kind: 'replace', from: same, steps: next.slice(same) };
}

function sameStep(left: Step, right: Step): boolean {
	return left.kind === right.kind
		&& left.label === right.label
		&& left.state === right.state
		&& left.ms === right.ms
		&& left.detail === right.detail
		&& sameList(left.items, right.items)
		// A row that gains a picture or rows after the fact has to be drawn again; compared by
		// identity rather than by bytes, because the bytes are not on the step.
		&& left.image?.id === right.image?.id
		&& (left.rows?.length ?? 0) === (right.rows?.length ?? 0);
}

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
	if (!left || !right) {
		return left === right || (!left?.length && !right?.length);
	}
	return left.length === right.length && left.every((one, at) => one === right[at]);
}
