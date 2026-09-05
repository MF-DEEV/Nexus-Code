/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Which commands the agent may run on its own, and which it has to be let through.
//
// The shape of this is `safety.ts` again, because it is the same question asked about a different
// thing, and it gets the same answer: three verdicts, decided in one readable file, tested a case
// at a time. What is different is where the weight sits. An edit is undoable - it lands in the
// editor and one Ctrl+Z takes it back - so an edit that is merely unusual may be applied. A command
// is not undoable by anybody, so the default here is the other way round: **anything not
// recognised is held for a person to look at**, and only a short, named list runs by itself.
//
// That is the whole security argument, and it is worth being plain about what it is not. This is
// not a sandbox and it cannot be one: a shell is a programming language, and any list of forbidden
// strings can be written around by someone trying to. What it is is the guarantee that the only
// commands that ever run without a human reading them first are ones on a list the human wrote -
// and that the genuinely irreversible ones do not run even then, because a modal at two in the
// morning is a button people press.
//
// So: `refuse` is for what cannot be taken back and is never part of the work - wiping a disk,
// powering the machine off, piping a download into a shell, pushing over someone else's branch.
// `ask` is everything unrecognised, which is most things. `run` is the list.

export type CommandVerdict = 'run' | 'ask' | 'refuse';

export interface CommandJudged {
	readonly verdict: CommandVerdict;
	/** Why, in the words the modal will use. Empty where there is nothing to say. */
	readonly because: string;
}

/**
 * What runs without anybody being asked, unless the reader changes it. Every one of these reads,
 * builds or tests: nothing here writes outside the build output and nothing here reaches the
 * network to do anything but fetch what the project already declares.
 */
export const DEFAULT_ALLOWED: readonly string[] = [
	'npm test', 'npm run', 'npm ls', 'npm why', 'npx tsc', 'npx eslint', 'npx mocha', 'npx vitest', 'npx jest',
	'yarn test', 'yarn build', 'yarn lint', 'pnpm test', 'pnpm build', 'pnpm lint', 'bun test',
	// `node -e` is deliberately absent, and so is `find`. Both are on every developer's fingers and
	// both are a shell in disguise - `node -e` runs whatever JavaScript follows it, `find` takes
	// `-delete` and `-exec`. Something that can do anything cannot be on a list of things that are
	// safe to do without being read.
	'tsc', 'eslint', 'prettier --check', 'mocha', 'jest', 'vitest', 'node --version',
	'python -m pytest', 'pytest', 'python -m unittest', 'ruff check', 'mypy',
	'cargo test', 'cargo check', 'cargo build', 'cargo clippy',
	'go test', 'go build', 'go vet',
	'dotnet test', 'dotnet build', 'mvn test', 'gradle test', 'make test', 'make build',
	'git status', 'git diff', 'git log', 'git show', 'git branch', 'git blame', 'git ls-files', 'git rev-parse',
	'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'where', 'which', 'grep', 'rg',
];

/**
 * Never, whatever anybody has put on the allow list. Each one is either irreversible outside this
 * workspace or hands the machine to whatever is at the other end of a URL.
 */
const FORBIDDEN: readonly { readonly test: RegExp; readonly because: string }[] = [
	{ test: /(^|[\s;&|])sudo\s|(^|[\s;&|])runas\s|(^|[\s;&|])doas\s/i, because: 'it asks for administrator rights' },
	{ test: /(^|[\s;&|])(shutdown|reboot|halt|poweroff|logoff)(\s|$)/i, because: 'it would shut the machine down' },
	// `mkfs.ext4`, not just `mkfs`: the filesystem is part of the program's name.
	{ test: /(^|[\s;&|])(mkfs[.\w]*|fdisk|diskpart|format)(\s|$)/i, because: 'it would format a disk' },
	{ test: /\bdd\s+[^|;&]*\bof=\/dev\//i, because: 'it would write straight to a device' },
	{ test: /:\s*\(\s*\)\s*\{.*\}\s*;?\s*:/, because: 'that is a fork bomb' },
	// A download piped into an interpreter. The command that is read is not the command that runs.
	{ test: /\b(curl|wget|iwr|invoke-webrequest)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|k|fi|)sh\b/i, because: 'it would run whatever that address returns' },
	{ test: /\|\s*(iex|invoke-expression)\b/i, because: 'it would run whatever that address returns' },
	{ test: /(^|[\s;&|])(iex|invoke-expression)\s/i, because: 'it runs text as a script' },
	{ test: /\bgit\s+push\b[^;&|]*(--force(?!-with-lease)|(^|\s)-f(\s|$))/i, because: 'a forced push overwrites what is on the remote' },
	{ test: /\bnpm\s+(publish|unpublish)\b|\byarn\s+publish\b|\bpnpm\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/i, because: 'it would publish a package' },
	{ test: /\bgit\s+push\b[^;&|]*\s(--delete|:\s*\S)/i, because: 'it would delete a remote branch' },
];

/** The programs whose whole job is to delete things. */
const DELETERS = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri', 'unlink', 'shred']);

/**
 * Whether a segment deletes something that is not part of this project.
 *
 * Read as words rather than matched as a pattern, because the thing that decides this is the
 * *target*, and a regular expression over a whole line cannot tell `rm -rf node_modules` (fine,
 * and asked about anyway) from `rm -rf /` (never). The rule is about where the target is, not how
 * many flags came before it: anything absolute, anything at a home directory, anything climbing
 * out of the folder, and the bare wildcard.
 */
function wipesOutside(segment: string): boolean {
	const words = segment.trim().split(/\s+/).filter(one => one.length > 0);
	if (!DELETERS.has((words[0] ?? '').toLowerCase())) {
		return false;
	}
	// `-rf` is a flag everywhere; `/s` and `/q` are flags on Windows and `/srv` is a path on Linux,
	// so only a switch-shaped one or two letters after the slash counts as a flag.
	return words.slice(1)
		.filter(one => !one.startsWith('-') && !/^\/[a-z]{1,2}$/i.test(one))
		.some(isOutside);
}

function isOutside(argument: string): boolean {
	const target = argument.replace(/^["']|["']$/g, '').replace(/\\/g, '/').trim();
	if (target.length === 0) {
		return false;
	}
	if (['/', '~', '*', '.', './', '..', '../'].includes(target)) {
		return true;
	}
	return /^~\//.test(target)
		|| /^\$(HOME|USERPROFILE)|^\$env:/i.test(target)
		|| /^%(USERPROFILE|HOMEPATH|APPDATA)%/i.test(target)
		|| /^[a-z]:(\/|$)/i.test(target)
		|| target.startsWith('/')
		|| target.startsWith('../');
}

/** Splits a command line on the operators that make it several commands. */
export function segmentsOf(command: string): string[] {
	return command
		.split(/&&|\|\||[;\n|]/)
		.map(one => one.trim())
		.filter(one => one.length > 0);
}

/**
 * What may be done with this command.
 *
 * `allowed` is the reader's list of prefixes, matched against each segment on a word boundary so
 * `npm test` allows `npm test -- --grep x` and does not allow `npm testify`.
 */
export function judgeCommand(command: string, allowed: readonly string[] = DEFAULT_ALLOWED): CommandJudged {
	const written = command.trim();
	if (written.length === 0) {
		return { verdict: 'refuse', because: 'there is no command here' };
	}

	// A line that is nothing but operators - `&&`, `|`, `;;;` - splits into no segments at all, and
	// a `find` over an empty list is `undefined`, so every check below it passed and the verdict
	// fell through to `run`. Nothing here would be *harmed* by a shell syntax error, but this is
	// the list the agent runs against unattended, and "nothing to check" must never read as "safe".
	if (segmentsOf(written).length === 0) {
		return { verdict: 'ask', because: 'it is not a command Nexus can read' };
	}

	const forbidden = FORBIDDEN.find(one => one.test.test(written));
	if (forbidden) {
		return { verdict: 'refuse', because: forbidden.because };
	}
	if (segmentsOf(written).some(wipesOutside)) {
		return { verdict: 'refuse', because: 'it would delete files outside this project' };
	}

	// What a command substitution runs cannot be read off the line, so the line cannot be vetted.
	// Held rather than refused: `node -e "console.log($(cat x))"` is somebody's ordinary Tuesday.
	if (/\$\(|`|\$\{/.test(written)) {
		return { verdict: 'ask', because: 'it builds part of itself from another command' };
	}
	// A redirection writes a file, and a file written by a shell has been round none of the checks
	// that every edit here goes through.
	if (redirects(written)) {
		return { verdict: 'ask', because: 'it writes its output into a file' };
	}

	const segments = segmentsOf(written);
	const unknown = segments.find(one => !isAllowed(one, allowed));
	if (unknown) {
		return {
			verdict: 'ask',
			because: segments.length > 1 ? `${quoted(unknown)} is not on the list of commands that run by themselves` : 'it is not on the list of commands that run by themselves',
		};
	}
	return { verdict: 'run', because: '' };
}

function quoted(text: string): string {
	return `\`${text.length > 60 ? `${text.slice(0, 59)}…` : text}\``;
}

/**
 * Whether the line sends its output into a file. Quoted text is blanked first, so an arrow inside
 * `node -e "xs.map(x => x + 1)"` is what it is rather than a redirection, and `2>&1` is let past
 * because joining two streams writes nothing anywhere.
 */
function redirects(command: string): boolean {
	const bare = command
		.replace(/'[^']*'/g, '\'\'')
		.replace(/"[^"]*"/g, '""')
		.replace(/\d?>&\d?/g, '');
	return /(?<![=\->])>{1,2}(?!=)/.test(bare);
}

/**
 * Whether one segment starts with an allowed prefix. Compared word by word so a prefix can only
 * match whole words: the day `rm` matches `rmdir` this file has stopped meaning anything.
 */
export function isAllowed(segment: string, allowed: readonly string[]): boolean {
	const words = wordsOf(segment);
	if (words.length === 0) {
		return false;
	}
	return allowed.some(prefix => {
		const wanted = wordsOf(prefix);
		return wanted.length > 0
			&& wanted.length <= words.length
			&& wanted.every((word, at) => word === words[at]);
	});
}

function wordsOf(text: string): string[] {
	return text.trim().toLowerCase().split(/\s+/).filter(one => one.length > 0);
}

/**
 * The prefix to offer to remember when somebody lets a command through. The first two words where
 * the second is not a flag (`npm test`), otherwise the first (`tsc`) - which is the granularity a
 * person can actually judge, unlike the whole line with its arguments.
 */
export function prefixOf(command: string): string {
	const words = segmentsOf(command)[0]?.split(/\s+/).filter(one => one.length > 0) ?? [];
	if (words.length === 0) {
		return '';
	}
	if (words.length > 1 && !words[1].startsWith('-')) {
		return `${words[0]} ${words[1]}`;
	}
	return words[0];
}
