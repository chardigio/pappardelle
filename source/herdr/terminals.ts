// Terminals in herdr-core, addressed the way Pappardelle addresses sessions.
//
// A tmux session and an hc terminal are the same idea: a program that keeps
// running with nobody watching. The differences that matter here:
//
//   - hc names are 1-32 of [a-z0-9-_.], so `agent-pappa-chex-STA-313` cannot be
//     a name. It is folded into a legal name (`terminalName`), and the full
//     session name rides on a label so listings can match it.
//   - A finished terminal keeps its record, but not its name: the name
//     resolves to the newest terminal, and a new run may take it. The record
//     stays until `terminal.rm`.
//   - hc does not inherit the caller's environment, so a terminal's env is
//     passed explicitly (tmux's `-e K=V` becomes the run call's `env` map).
//   - A terminal has one program, not a shell with panes. The companion's
//     splits are separate terminals, the same as they are separate tmux
//     sessions today.

import type {CoreConnection} from './client.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import type {KillOutcome, Unavailable} from '../backend-port.ts';

/** What the terminal calls need of a core connection. */
export type Core = Pick<CoreConnection, 'call'>;

/** The space a terminal belongs to, by its key; the sweep matches it exactly. */
export const SPACE_LABEL = 'pappardelle.space';
/** The label carrying a space's full session name, e.g. `agent-pappa-STA-1`. */
export const SESSION_LABEL = 'pappardelle.session';
/** Which half of a space a terminal is: `agent`, `companion` or `split`. */
export const KIND_LABEL = 'pappardelle.kind';
/** The repo, so one core shared by several repos can be swept per repo. */
export const REPO_LABEL = 'pappardelle.repo';
/**
 * The rail whose viewer panes these terminals sit in, as its terminal address.
 *
 * The desktop window gives every pane a terminal of its own, and nothing on the
 * pane says who made it. This label does: it names the rail that split it, so a
 * relaunch finds its own two viewers and leaves the person's own panes alone.
 */
export const VIEWER_LABEL = 'pappardelle.viewer';
/** Which of that rail's viewers a terminal is: `agent`, `companion` or `split`. */
export const VIEWER_ROLE_LABEL = 'pappardelle.viewer-role';
/** On a `split` viewer: the name of the companion split it shows. */
export const VIEWER_SPLIT_LABEL = 'pappardelle.viewer-split';
/** A split's arrangement, as `companion run` asked for it: which way it comes off main. */
export const SPLIT_DIRECTION_LABEL = 'pappardelle.split-direction';
/** Its size along that way, in cells or a percentage of the companion column. */
export const SPLIT_SIZE_LABEL = 'pappardelle.split-size';
/** When it was made, so the splits are shown in that order. */
export const SPLIT_ORDER_LABEL = 'pappardelle.split-order';
/** On the companion: its configured splits were started once. */
export const SEEDED_LABEL = 'pappardelle.seeded';

/** The program's own OSC 7501 word, as hc keeps it: untranslated. */
export type TerminalStatus = {
	state: string;
	app?: string;
	kind?: string | null;
	msg?: string;
	progress?: number | null;
	title?: string;
};

export type TerminalFacts = {
	address: string;
	name: string | null;
	/** The folder it was started in. */
	cwd: string;
	state: 'live' | 'finished' | string;
	labels: Record<string, string>;
	pid: number | null;
	args: string[];
	/** Its size now: a viewer's while one shows it. */
	cols: number | null;
	rows: number | null;
	exitCode: number | null;
	reason: string | null;
	createdMs: number | null;
	/** The program has sent at least one OSC 7501 report. */
	reported: boolean;
	/** Null if it never reported, and once it has finished. */
	status: TerminalStatus | null;
	/** When `status` last changed. */
	statusMs: number | null;
	/** What runs in it now and where; null once it has finished. */
	foreground: {name: string; cwd: string} | null;
};

type RawTerminal = {
	address: string;
	name?: string | null;
	cwd: string;
	state: string;
	labels?: Record<string, string>;
	pid?: number | null;
	argv?: string[];
	cols?: number | null;
	rows?: number | null;
	exit_code?: number | null;
	reason?: string | null;
	created_ms?: number;
	reported?: boolean;
	status?: TerminalStatus | null;
	status_ms?: number | null;
	foreground?: {name: string; cwd: string} | null;
};

function toFacts(raw: RawTerminal): TerminalFacts {
	return {
		address: raw.address,
		name: raw.name ?? null,
		cwd: raw.cwd,
		state: raw.state,
		labels: raw.labels ?? {},
		pid: raw.pid ?? null,
		args: raw.argv ?? [],
		cols: raw.cols ?? null,
		rows: raw.rows ?? null,
		exitCode: raw.exit_code ?? null,
		reason: raw.reason ?? null,
		createdMs: raw.created_ms ?? null,
		reported: raw.reported ?? false,
		status: raw.status ?? null,
		statusMs: raw.status_ms ?? null,
		foreground: raw.foreground
			? {name: raw.foreground.name, cwd: raw.foreground.cwd}
			: null,
	};
}

/** A 32-bit hash in base 36, whole: dropping a digit folds `STE-91` into `STE-92`. */
const HASH_DIGITS = 7;

/**
 * hc rejects a name that is not 1-32 of [a-z0-9-_.], and refuses one shaped
 * like a terminal address (`t7`). Session names are neither, so they are
 * folded into something legal and kept distinguishable by a short hash.
 */
export function terminalName(sessionName: string): string {
	const slug = sessionName
		.toLowerCase()
		.replaceAll(/[^a-z0-9-_.]/g, '-')
		.replaceAll(/-+/g, '-')
		.replaceAll(/^[-_.]+|[-_.]+$/g, '');

	// A stable, cheap discriminator: two session names can share a slug
	// (`a.b` and `a-b`), and a name that folds to nothing still needs one.
	let hash = 0;
	for (const character of sessionName) {
		// Kept in the unsigned 32-bit range without a bitwise shift, which the
		// lint rules disallow for readability.
		hash = (hash * 31 + character.codePointAt(0)!) % 2 ** 32;
	}

	const suffix = hash.toString(36).padStart(HASH_DIGITS, '0');
	const room = 32 - suffix.length - 1;
	const head = slug.slice(0, room).replaceAll(/[-_.]+$/g, '') || 'pappardelle';
	// A bare `t<digits>` looks like an address and is refused.
	const safeHead = /^t\d+$/.test(head) ? `${head}-s` : head;
	return `${safeHead}-${suffix}`;
}

/** The labels every Pappardelle terminal carries. */
export function terminalLabels(
	sessionName: string,
	kind: 'agent' | 'companion' | 'split',
	repoName: string,
	spaceKey: string,
): Record<string, string> {
	return {
		[SPACE_LABEL]: spaceKey,
		[SESSION_LABEL]: sessionName,
		[KIND_LABEL]: kind,
		[REPO_LABEL]: repoName,
	};
}

export type RunTerminalOptions = {
	sessionName: string;
	spaceKey: string;
	kind: 'agent' | 'companion' | 'split';
	repoName: string;
	/** Program and arguments, or `line` for a shell command. */
	argv?: readonly string[];
	line?: string;
	cwd: string;
	env?: Readonly<Record<string, string>>;
	/** Initial size, so a program that queries it at start gets a sane answer. */
	size?: {cols: number; rows: number};
	/**
	 * Extra labels. The Herdr desktop app shows a terminal as a pane when it
	 * carries `herdr.space` and `herdr.tab`, so the desktop backend passes them
	 * here.
	 */
	extraLabels?: Record<string, string>;
};

/** Start a terminal. hc refuses the name while a live terminal holds it. */
export async function runTerminal(
	options: RunTerminalOptions,
	core: Core,
): Promise<HerdrResult<TerminalFacts>> {
	const params: Record<string, unknown> = {
		name: terminalName(options.sessionName),
		cwd: options.cwd,
		labels: {
			...terminalLabels(
				options.sessionName,
				options.kind,
				options.repoName,
				options.spaceKey,
			),
			...options.extraLabels,
		},
		env: options.env ?? {},
		// A child of the rail would end with it; a space's program must not.
		no_parent: true,
		// Nothing types notes about these into the user's own terminal.
		no_notify: true,
		outlive_parent: true,
	};

	if (options.argv) params['argv'] = options.argv;
	if (options.line) params['line'] = options.line;
	if (options.size) params['size'] = options.size;

	const ran = await core.call<RawTerminal>('terminal.run', params);
	return ran.ok ? succeeded(toFacts(ran.value)) : ran;
}

/** Every terminal carrying all of these labels; finished ones too with `all`. */
export async function findTerminalsByLabels(
	labels: Record<string, string>,
	options: {all?: boolean},
	core: Core,
): Promise<HerdrResult<TerminalFacts[]>> {
	const listed = await core.call<{terminals?: RawTerminal[]}>('terminal.list', {
		labels,
		all: options.all ?? false,
	});
	if (!listed.ok) return listed;
	return succeeded(
		(listed.value.terminals ?? []).map(terminal => toFacts(terminal)),
	);
}

/** Put a label on a terminal, so a later run can find it again. */
export async function labelTerminal(
	address: string,
	labels: Record<string, string>,
	core: Core,
): Promise<HerdrResult<void>> {
	const labelled = await core.call('terminal.label', {
		terminal: address,
		labels,
	});
	return labelled.ok ? succeeded(undefined) : labelled;
}

export type TerminalLookup =
	| {kind: 'found'; terminal: TerminalFacts}
	| {kind: 'finished'; terminal: TerminalFacts}
	| {kind: 'absent'}
	| Unavailable;

/**
 * The newest terminal a session name names, live or finished, or null. hc
 * resolves a name to its newest terminal, and a finished one no longer holds
 * the name. Two session names can still fold to one terminal name, so a
 * terminal labelled with another session is none of this one's.
 */
export async function sessionTerminal(
	sessionName: string,
	core: Core,
): Promise<HerdrResult<TerminalFacts | null>> {
	const got = await core.call<RawTerminal>('terminal.get', {
		terminal: terminalName(sessionName),
	});
	if (!got.ok) return isAbsent(got.failure) ? succeeded(null) : got;
	const terminal = toFacts(got.value);
	return succeeded(
		terminal.labels[SESSION_LABEL] === sessionName ? terminal : null,
	);
}

/** The terminal a session name names. */
export async function lookupTerminal(
	sessionName: string,
	core: Core,
): Promise<TerminalLookup> {
	const got = await sessionTerminal(sessionName, core);
	if (!got.ok) {
		return {kind: 'unavailable', reason: describeFailure(got.failure)};
	}

	const terminal = got.value;
	if (!terminal) return {kind: 'absent'};
	return terminal.state === 'live'
		? {kind: 'found', terminal}
		: {kind: 'finished', terminal};
}

/** The terminal at `address` (`t9`), which names no session. */
export async function terminalAt(
	address: string,
	core: Core,
): Promise<HerdrResult<TerminalFacts>> {
	const got = await core.call<RawTerminal>('terminal.get', {terminal: address});
	return got.ok ? succeeded(toFacts(got.value)) : got;
}

/**
 * End a terminal and delete its record. hc keeps a finished terminal's record
 * until it is removed, and refuses to remove a live one.
 */
export async function removeTerminal(
	terminal: TerminalFacts,
	core: Core,
): Promise<KillOutcome> {
	if (terminal.state === 'live') {
		const killed = await core.call('terminal.kill', {
			terminal: terminal.address,
		});
		if (!killed.ok && !isAbsent(killed.failure)) {
			return outcomeOf(killed.failure);
		}
	}

	const removed = await core.call('terminal.rm', {terminal: terminal.address});
	if (!removed.ok && !isAbsent(removed.failure)) {
		return outcomeOf(removed.failure);
	}

	return {kind: 'killed'};
}

/** `kill-session`, addressed by session name. None left is a success. */
export async function killTerminal(
	sessionName: string,
	core: Core,
): Promise<KillOutcome> {
	const terminals = await findTerminalsByLabels(
		{[SESSION_LABEL]: sessionName},
		{all: true},
		core,
	);
	if (!terminals.ok) return outcomeOf(terminals.failure);

	for (const terminal of terminals.value) {
		const removed = await removeTerminal(terminal, core);
		if (removed.kind !== 'killed') return removed;
	}

	return {kind: 'killed'};
}

/**
 * Paste text and submit it, waiting out a typing person. Never forced: hc
 * refuses (`blocked`) while the program reports a dialog the text would answer.
 */
export async function sendText(
	address: string,
	text: string,
	core: Core,
): Promise<HerdrResult<void>> {
	const sent = await core.call('terminal.send', {terminal: address, text});
	return sent.ok ? succeeded(undefined) : sent;
}

/** Press hc key names (`enter`, `esc`, `ctrl+c`) in order. hc never refuses them for `blocked`. */
export async function pressKeys(
	address: string,
	keys: readonly string[],
	core: Core,
): Promise<HerdrResult<void>> {
	const pressed = await core.call('terminal.keys', {terminal: address, keys});
	return pressed.ok ? succeeded(undefined) : pressed;
}

/** The screen plus `lines` of history, as plain text. */
export async function readScreen(
	address: string,
	lines: number,
	core: Core,
): Promise<HerdrResult<string>> {
	const read = await core.call<{text?: string}>('terminal.read', {
		terminal: address,
		lines,
	});
	return read.ok ? succeeded(read.value.text ?? '') : read;
}
