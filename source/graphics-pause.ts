// Every space's panes share the inner server, and tmux parses and redraws
// whatever a pane writes whether or not any client shows it. A pane streaming
// Kitty graphics (a looping GIF, a terminal browser) costs the server a core
// on its own, which delays every other pane's input by seconds. So a
// companion pane that sends graphics while its space is not shown is paused,
// and resumed when a client shows its session again.

import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {quoteTmuxArgument} from './tmux-control.ts';
import {tmuxFormatLiteral} from './tmux-format.ts';
import {internalEntryCommand} from './runtime.ts';
import {shellQuoteStatus, statusTmuxArgs} from './program-status-monitor.ts';

const execute = promisify(execFile);

export const PAUSED_OPTION = '@pappardelle_paused';
export const GRAPHICS_WATCH_FLAG = '--internal-graphics-watch';
const GRAPHICS_WATCH_ENTRY = 'graphics-watch-cli';
const HOOK_INDEX = 7501;

const ESC = 0x1b;
const APC = 0x5f; // `_`
const GRAPHICS = 0x47; // `G`

/** Finds the start of a Kitty graphics command, `ESC _ G`, across reads. */
export class GraphicsSpotter {
	private matched = 0;

	feed(bytes: Uint8Array): boolean {
		for (const byte of bytes) {
			if (byte === ESC) this.matched = 1;
			else if (this.matched === 1 && byte === APC) this.matched = 2;
			else if (this.matched === 2 && byte === GRAPHICS) {
				this.matched = 0;
				return true;
			} else this.matched = 0;
		}

		return false;
	}
}

export type PaneProcesses = {
	/** The pids on a tty, the pane's shell among them. */
	onTty(tty: string): Promise<number[]>;
	signal(pid: number, signal: 'SIGSTOP' | 'SIGCONT'): void;
};

export type GraphicsPauseTmux = (args: string[]) => Promise<string>;

export const paneProcesses: PaneProcesses = {
	async onTty(tty) {
		try {
			const {stdout} = await execute('ps', [
				'-t',
				tty.replace(/^\/dev\//, ''),
				'-o',
				'pid=',
			]);
			return stdout
				.split('\n')
				.map(line => Number(line.trim()))
				.filter(pid => Number.isInteger(pid) && pid > 0);
		} catch {
			// ps exits non-zero when nothing runs on the tty.
			return [];
		}
	},
	signal(pid, signal) {
		try {
			process.kill(pid, signal);
		} catch {
			// The process ended since it was listed.
		}
	},
};

export function graphicsPauseTmux(socket: string): GraphicsPauseTmux {
	return async args => {
		const {stdout} = await execute('tmux', statusTmuxArgs(args, socket), {
			timeout: 5000,
		});
		return stdout;
	};
}

const PANE_FORMAT = `#{pane_id}\t#{pane_pid}\t#{pane_tty}\t#{session_attached}\t#{${PAUSED_OPTION}}`;

type PaneState = {
	id: string;
	shell: number;
	tty: string;
	isShown: boolean;
	isPaused: boolean;
};

function parsePanes(output: string): PaneState[] {
	return output
		.split('\n')
		.filter(Boolean)
		.map(line => {
			const [id = '', pid = '', tty = '', attached = '', paused = ''] =
				line.split('\t');
			return {
				id,
				shell: Number(pid),
				tty,
				isShown: Number(attached) > 0,
				isPaused: paused === '1',
			};
		});
}

/**
 * Stops a pane's processes unless a client shows its session. The shell
 * stops first, so it never sees its job stop and give up on a loop.
 */
export async function pauseHiddenPane(
	paneId: string,
	tmux: GraphicsPauseTmux,
	processes: PaneProcesses = paneProcesses,
): Promise<boolean> {
	const [pane] = parsePanes(
		await tmux(['display-message', '-p', '-t', paneId, PANE_FORMAT]),
	);
	if (!pane || pane.isShown || pane.isPaused) return false;
	processes.signal(pane.shell, 'SIGSTOP');
	for (const pid of await processes.onTty(pane.tty))
		if (pid !== pane.shell) processes.signal(pid, 'SIGSTOP');
	// Marked only once every process has stopped, so a resume never runs
	// between the stops. A client that came while they were being stopped
	// found no mark to resume, so the pane is looked at once more.
	await tmux(['set-option', '-p', '-t', paneId, PAUSED_OPTION, '1']);
	const [after] = parsePanes(
		await tmux(['display-message', '-p', '-t', paneId, PANE_FORMAT]),
	);
	if (after?.isShown) {
		await resume([after], tmux, processes);
		return false;
	}

	return true;
}

async function resume(
	panes: PaneState[],
	tmux: GraphicsPauseTmux,
	processes: PaneProcesses,
): Promise<string[]> {
	const resumed: string[] = [];
	for (const pane of panes) {
		if (!pane.isPaused) continue;
		// The shell continues last, once its job is running again.
		for (const pid of await processes.onTty(pane.tty))
			if (pid !== pane.shell) processes.signal(pid, 'SIGCONT');
		processes.signal(pane.shell, 'SIGCONT');
		await tmux(['set-option', '-p', '-u', '-t', pane.id, PAUSED_OPTION]);
		resumed.push(pane.id);
	}

	return resumed;
}

/** Resumes the paused panes of a session a client now shows. */
export async function resumeSessionPanes(
	session: string,
	tmux: GraphicsPauseTmux,
	processes: PaneProcesses = paneProcesses,
): Promise<string[]> {
	return resume(
		parsePanes(
			await tmux(['list-panes', '-s', '-t', `=${session}:`, '-F', PANE_FORMAT]),
		),
		tmux,
		processes,
	);
}

/**
 * Resumes every paused pane on the server. Run when the TUI starts, so a pane
 * paused before a crash does not stay paused: its watcher pauses it again if
 * it is still hidden and still drawing.
 */
export async function resumeAllPanes(
	tmux: GraphicsPauseTmux,
	processes: PaneProcesses = paneProcesses,
): Promise<string[]> {
	return resume(
		parsePanes(await tmux(['list-panes', '-a', '-F', PANE_FORMAT])),
		tmux,
		processes,
	);
}

function watchEntry(args: string[]): string {
	return [
		...internalEntryCommand(GRAPHICS_WATCH_FLAG, GRAPHICS_WATCH_ENTRY),
		...args,
	]
		.map(value => shellQuoteStatus(value))
		.join(' ');
}

function watchCommand(socket: string): string {
	// tmux expands formats in the command, and strftime's `%` with them.
	return `${tmuxFormatLiteral(watchEntry(['watch', socket])).replaceAll('%', '%%')} #{pane_id}`;
}

/**
 * Starts a companion pane's graphics watcher unless the pane already has a
 * pipe. The pipe outlives `respawn-pane`, so one watcher serves every command
 * the pane runs. pipe-pane's own `-o` toggles: it closes a pipe that is there.
 */
export function graphicsWatchArgs(target: string, socket: string): string[] {
	return [
		'if-shell',
		'-F',
		'-t',
		target,
		'#{==:#{pane_pipe},0}',
		`pipe-pane -O -t ${quoteTmuxArgument(target)} ${quoteTmuxArgument(watchCommand(socket))}`,
	];
}

/** Starts the watchers of a new session's panes, when it is a companion's. */
export async function watchSession(
	session: string,
	socket: string,
	tmux: GraphicsPauseTmux,
): Promise<void> {
	if (!session.startsWith('companion-')) return;
	await tmux(graphicsWatchArgs(`=${session}:`, socket));
}

/**
 * Hooks that give every companion session a graphics watcher however it was
 * created (the terminal launchers create their own), and that resume a
 * session's paused panes when a client switches or attaches to it. The resume
 * hooks start a process only for a session with a paused pane.
 */
export function graphicsHookArgs(socket: string): string[][] {
	const resumeCommand = `${tmuxFormatLiteral(watchEntry(['resume', socket]))} #{q:session_name}`;
	const resume = `if-shell -F ${quoteTmuxArgument(`#{P:#{${PAUSED_OPTION}}}`)} ${quoteTmuxArgument(`run-shell -b ${quoteTmuxArgument(resumeCommand)}`)}`;
	// A hook's own commands target the client that ran the command, not the
	// session it created, so the session is passed by name.
	const sessionCommand = `${tmuxFormatLiteral(watchEntry(['session', socket]))} #{q:hook_session_name}`;
	const watch = `if-shell -F ${quoteTmuxArgument('#{m:companion-*,#{hook_session_name}}')} ${quoteTmuxArgument(`run-shell -b ${quoteTmuxArgument(sessionCommand)}`)}`;
	// An index of their own, so hooks from the user's tmux.conf stay.
	return [
		['client-session-changed', resume],
		['client-attached', resume],
		['session-created', watch],
	].map(([name, hook]) => ['set-hook', '-g', `${name!}[${HOOK_INDEX}]`, hook!]);
}
