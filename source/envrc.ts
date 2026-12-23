import path from 'node:path';
import {createLogger} from './logger.ts';
import type {CheckoutLookup} from './space-target.ts';

const log = createLogger('envrc');

/**
 * What the `export NAME=value` lines of an `.envrc` set, each value as bash
 * reads it, or null for a value that takes a shell to read. Other lines, such
 * as direnv's `dotenv` or `use node`, are skipped. A value may use what `env` or
 * a line above it sets; as when it is loaded, `env` wins.
 */
export function parseEnvrc(
	content: string,
	env: NodeJS.ProcessEnv = {},
): Map<string, string | null> {
	const exported = new Map<string, string | null>();
	const lookup = (name: string) => env[name] ?? exported.get(name) ?? undefined;
	for (const line of content.split('\n')) {
		let rest = /^\s*export(\s.*)$/.exec(line.trimEnd())?.[1] ?? '';
		for (;;) {
			const assignment = /^\s+([A-Za-z_]\w*)=(.*)$/.exec(rest);
			if (!assignment) break;
			const word = readWord(assignment[2]!, lookup);
			exported.set(assignment[1]!, word?.value ?? null);
			if (!word) break;
			({rest} = word);
		}

		if (/^\s*#/.test(line)) continue;
		// One set in any other way, such as after `&&`, isn't skipped unsaid.
		for (const [, name] of line.matchAll(/\b(PAPPARDELLE_\w+)=/g))
			if (!exported.has(name!)) exported.set(name!, null);
	}

	return exported;
}

/**
 * The word `text` starts with, as bash reads the value of an assignment, and
 * the text after it. Null when reading it would run a command, or needs more
 * of the shell than quotes, backslashes, `~` and variables that are set.
 */
function readWord(
	text: string,
	lookup: (name: string) => string | undefined,
): {value: string; rest: string} | null {
	let value = '';
	let quoted = false;
	let rest = text;
	const take = (pattern: RegExp) => {
		const match = pattern.exec(rest);
		if (match) rest = rest.slice(match[0].length);
		return match;
	};

	while (rest !== '' && (quoted || !/^\s/.test(rest))) {
		if (take(/^"/)) {
			quoted = !quoted;
			continue;
		}

		const variable = take(/^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/);
		const home =
			!quoted && /(?:^|:)$/.test(text.slice(0, text.length - rest.length))
				? take(/^~(?=[/:\s]|$)/)
				: null;
		if (variable ?? home) {
			const found = lookup(variable?.[1] ?? variable?.[2] ?? 'HOME');
			// An unset name may be one the .envrc sets without exporting it.
			if (found === undefined) return null;
			value += found;
			continue;
		}

		const literal = quoted
			? (take(/^\\([$`"\\])/) ?? take(/^([^$`"]|\$(?![\w{([?!#@*$-]))/))
			: (take(/^'([^']*)'/) ??
				take(/^\\(.)/) ??
				take(/^([^$`'\\;&|<>()~]|\$(?![\w{([?!#@*$'"-]))/) ??
				(value === '' ? null : take(/^(~)/)));
		if (!literal) return null;
		value += literal[1]!;
	}

	return quoted ? null : {value, rest};
}

/** Whether the variable is a setting of Pappardelle's, which idow leaves to this reader. */
export function isOwnSetting(name: string): boolean {
	return name.startsWith('PAPPARDELLE_');
}

export type RepoEnvrc = {
	/** What the files add to the environment. What it already sets stays. */
	added: Record<string, string>;
	/** The variables left unset because their value takes a shell to read. */
	unread: Array<{name: string; file: string}>;
};

/**
 * Reads the `.envrc` of each root, an earlier one winning over a later one.
 * `$PWD` in a file is the directory it is in, as under direnv.
 */
export async function readRepoEnvrc(
	roots: string[],
	env: NodeJS.ProcessEnv,
): Promise<RepoEnvrc> {
	const files = await Promise.all(
		[...new Set(roots)].map(async root => ({
			root,
			file: path.join(root, '.envrc'),
			content: await readEnvrc(path.join(root, '.envrc')),
		})),
	);
	const added: Record<string, string> = {};
	const unread: RepoEnvrc['unread'] = [];
	for (const {root, file, content} of files) {
		const before: NodeJS.ProcessEnv = {...env, ...added, PWD: root};
		for (const [name, value] of parseEnvrc(content, before)) {
			if (before[name] !== undefined) continue;
			if (value === null) unread.push({name, file});
			else added[name] = value;
		}
	}

	return {added, unread};
}

async function readEnvrc(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (e: unknown) {
		// ENOENT is the expected no-.envrc case — silent. Anything else (EACCES
		// after a chmod, EISDIR, EMFILE, etc.) gets logged so a stuck-Loading
		// regression is traceable instead of silently falling back to disk creds.
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
			log.debug(`Failed to read ${file}: ${String(e)}`);
		}

		return '';
	}
}

/**
 * Loads the `.envrc` of the checkout the process runs in, then the main
 * checkout's for what is still unset: an untracked `.envrc` isn't in a space's
 * worktree. `mainRoot` can be the one this space's environment names, so it
 * counts only for a command run in that same repo. Called before anything reads
 * the environment, so credentials, the backend and the state settings are the
 * same for every command, even when Pappardelle was started from a shell or
 * tmux server without direnv.
 */
export async function loadRepoEnvrc(
	lookup: CheckoutLookup,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (lookup.kind !== 'checkout') return;
	const {repoName, repoRoot, mainRoot} = lookup.checkout;
	const {added, unread} = await readRepoEnvrc(
		path.basename(mainRoot) === repoName ? [repoRoot, mainRoot] : [repoRoot],
		env,
	);
	Object.assign(env, added);
	for (const {name, file} of unread) {
		const message = `${file}: ignored ${name}, whose value takes a shell to read. Write the value out, or use only $NAME and ~ in it`;
		// Without one of its own, Pappardelle may be on another database or
		// backend than the file asks for.
		if (isOwnSetting(name)) {
			log.warn(message);
			console.error(message);
		} else {
			log.notice(message);
		}
	}
}
