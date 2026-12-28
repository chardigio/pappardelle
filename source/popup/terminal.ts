import {close, open, watch} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import tty from 'node:tty';
import {promisify} from 'node:util';
import {createLogger} from '../logger.ts';
import {shellQuote} from '../shell-quote.ts';
import {raceTimeout, TIMED_OUT} from '../sleep.ts';
import {
	neverStarted,
	ProcessError,
	processFailure,
	runProcess,
	succeeded,
} from '../subprocess.ts';
import type {ClientSize, PopupSize} from './size.ts';
import {tmuxArgv} from '../tmux-argv.ts';

const log = createLogger('popup');

/** A tmux popup's terminal, drawn into by the TUI process itself. */
export type PopupTerminal = {
	input: tty.ReadStream;
	output: tty.WriteStream;
	/** Resolves once the popup has closed, whoever closed it. */
	closed: Promise<void>;
	/**
	 * Take the popup off the client now. The renderer drawing into it needs
	 * about 20 ms to shut down, and `close` has to wait for that.
	 */
	dismiss(): void;
	close(): void;
};

export type PopupLaunch = {
	readyPath: string;
	size: PopupSize;
	ownerPid: number;
	/** `-c` and the client to show the popup on, or nothing for tmux's choice. */
	client?: string[];
};

/** Where a popup goes: `-c` and a client, or nothing for tmux's own choice. */
export type PopupClient = {args: string[]; size: ClientSize};

/**
 * The client a popup is shown on and that client's size.
 *
 * tmux shows a popup on the session's most recently active client. That is
 * the terminal that just typed, except that the TUI's control-mode client,
 * which cannot show a popup and has no size, is the most recent one until a
 * key is pressed after it attaches. `report` is the control-mode flag, width
 * and height of tmux's choice, then one line per client: control mode,
 * activity time, tty, width and height.
 */
export function popupClient(report: string, fallback: ClientSize): PopupClient {
	const [chosen = '', ...clients] = report.split('\n');
	const sized = (cols?: string, rows?: string): ClientSize =>
		Number(cols) > 0 && Number(rows) > 0
			? {cols: Number(cols), rows: Number(rows)}
			: fallback;
	const [chosenIsControl, chosenCols, chosenRows] = chosen.split('\t');
	if (chosenIsControl !== '1')
		return {args: [], size: sized(chosenCols, chosenRows)};
	let newest: {activity: number; tty: string; size: ClientSize} | undefined;
	for (const line of clients) {
		const [control, activity, tty, cols, rows] = line.split('\t');
		if (control !== '0' || !tty) continue;
		if (!newest || Number(activity) >= newest.activity)
			newest = {activity: Number(activity), tty, size: sized(cols, rows)};
	}

	return newest
		? {args: ['-c', newest.tty], size: newest.size}
		: {args: [], size: fallback};
}

/** See popupClient. */
export async function findPopupClient(): Promise<PopupClient> {
	const fallback = {
		cols: process.stdout.columns ?? 80,
		rows: process.stdout.rows ?? 24,
	};
	const pane = process.env['TMUX_PANE'];
	if (!pane) return {args: [], size: fallback};
	const listed = await runProcess(
		'tmux',
		tmuxArgv([
			'display-message',
			'-p',
			'#{client_control_mode}\t#{client_width}\t#{client_height}',
			';',
			'list-clients',
			'-t',
			pane,
			'-F',
			'#{client_control_mode}\t#{client_activity}\t#{client_tty}\t#{client_width}\t#{client_height}',
		]),
		{timeoutMs: 2000},
	);
	return succeeded(listed)
		? popupClient(listed.stdout, fallback)
		: {args: [], size: fallback};
}

/**
 * The part of a popup's script that tells the TUI its shell's pid and tty.
 * Written whole and then renamed, so the TUI never reads half a line.
 */
export function reportPopupShell(readyPath: string): string {
	const pending = shellQuote(`${readyPath}.tmp`);
	return `echo "$$ $(tty)" > ${pending} && mv ${pending} ${shellQuote(readyPath)}`;
}

export function buildPopupReadyScript(
	readyPath: string,
	ownerPid: number,
): string {
	return [
		// The popup's tty starts cooked, so a key typed right behind the one that
		// opened the popup would be echoed over the first frame and Enter would
		// arrive as a line feed, which OpenTUI reports as `linefeed`, not Return.
		// Raw from the start, the keys wait unchanged for the renderer.
		'stty -icanon -echo -icrnl min 1 time 0 2>/dev/null',
		reportPopupShell(readyPath),
		// The TUI kills this shell to close the popup. If the TUI dies first,
		// nothing would, and the popup would hold the client's keys forever.
		`while kill -0 ${ownerPid} 2>/dev/null; do sleep 1; done`,
	].join('; ');
}

export function buildDisplayPopupArgs({
	readyPath,
	size,
	ownerPid,
	client = [],
}: PopupLaunch): string[] {
	const script = buildPopupReadyScript(readyPath, ownerPid);
	// tmux runs the command with the user's default-shell, which may be fish or
	// csh. exec keeps the popup's process group led by the shell the TUI kills.
	const command = `exec /bin/sh -c ${shellQuote(script)}`;
	return [
		'display-popup',
		...client,
		'-B',
		'-E',
		'-w',
		String(size.width),
		'-h',
		String(size.height),
		command,
	];
}

// A popup that shows up but whose shell never reports in would otherwise
// hold the client's keys with nothing drawn in it.
const READY_TIMEOUT_MS = 5000;

export async function waitForPopupReady(
	dir: string,
	readyPath: string,
	popupExited: Promise<void>,
	onTimeout: () => void,
): Promise<string | undefined> {
	const watcher = watch(dir);
	try {
		const reported = new Promise<string>(resolve => {
			// The shell renames the file into place, so it is absent or whole.
			const check = async () => {
				try {
					const ready = await Bun.file(readyPath).text();
					resolve(ready.trim());
				} catch {
					// Not reported yet.
				}
			};

			watcher.on('change', () => {
				void check();
			});
			void check();
		});
		const outcome = await raceTimeout(
			Promise.race([reported, popupExited.then(() => undefined)]),
			READY_TIMEOUT_MS,
		);
		if (outcome !== TIMED_OUT) return outcome;
		onTimeout();
		return undefined;
	} finally {
		watcher.close();
	}
}

const openFd = promisify(open);

// Plain descriptors, not FileHandles: Bun raises an uncaught error when it
// collects a FileHandle that was never closed, and the input one never is.
export async function openPopupTtyStreams(ttyPath: string): Promise<{
	input: tty.ReadStream;
	output: tty.WriteStream;
	outputFd: number;
}> {
	const inputFd = await openFd(ttyPath, 'r+');
	let outputFd: number;
	try {
		outputFd = await openFd(ttyPath, 'r+');
	} catch (error) {
		closePopupFd(inputFd);
		throw error;
	}

	const input = new tty.ReadStream(inputFd);
	const output = new tty.WriteStream(outputFd);
	// Writes can still be in flight when the popup closes under them.
	input.on('error', () => {});
	output.on('error', () => {});
	return {input, output, outputFd};
}

export function closePopupFd(fd: number): void {
	close(fd, () => {
		// Nothing more to do with a terminal that is going away.
	});
}

// tmux takes whichever popup is on the client off it when a -C arrives, so
// one that arrives after the next popup opened would close that one instead.
let closesOnClient = Promise.resolve();

/**
 * Asks tmux to take the popup off the client, without waiting for it: the
 * TUI quits right after, and `PopupTerminal.closed` says when it is gone.
 */
export function closePopupOnClient(client: string[]): void {
	const closing = runProcess(
		'tmux',
		tmuxArgv(['display-popup', ...client, '-C']),
		{timeoutMs: 2000},
	).then(result => {
		if (!succeeded(result))
			log.warn(`display-popup -C failed: ${processFailure(result)}`);
	});
	closesOnClient = closesOnClient.then(async () => closing);
}

/** Resolves once every popup close sent so far has reached tmux. */
export async function popupClosesLanded(): Promise<void> {
	await closesOnClient;
}

export function killPopupShell(shellPid: number) {
	try {
		// The popup shell leads its own process group, which takes a pending
		// `sleep` down with it.
		process.kill(-shellPid, 'SIGTERM');
	} catch {}
}

/**
 * Open a tmux popup over the current client and hand back its terminal, or
 * undefined when the popup could not be shown. The popup only runs a shell
 * that reports its tty and waits, so nothing has to start up before the TUI
 * can draw into it.
 */
export async function openPopupTerminal(
	size: PopupSize,
	client: string[] = [],
): Promise<PopupTerminal | undefined> {
	await popupClosesLanded();
	const dir = await mkdtemp(path.join(tmpdir(), 'pappardelle-popup-'));
	const readyPath = path.join(dir, 'ready');
	let isPopupOpen = true;
	const args = buildDisplayPopupArgs({
		readyPath,
		size,
		ownerPid: process.pid,
		client,
	});
	const closed = runProcess('tmux', tmuxArgv(args), {output: 'ignore'}).then(
		popup => {
			if (neverStarted(popup))
				log.warn('display-popup failed', new ProcessError('tmux', args, popup));
			isPopupOpen = false;
		},
	);

	try {
		const ready = await waitForPopupReady(dir, readyPath, closed, () => {
			closePopupOnClient(client);
		});
		if (!ready) return undefined;
		const [pid, ttyPath = ''] = ready.split(' ');
		const shellPid = Number(pid);
		let input: tty.ReadStream;
		let output: tty.WriteStream;
		let outputFd: number;
		try {
			({input, output, outputFd} = await openPopupTtyStreams(ttyPath));
		} catch (error) {
			log.warn(
				'Could not open the popup terminal',
				error instanceof Error ? error : undefined,
			);
			killPopupShell(shellPid);
			return undefined;
		}

		let isClosing = false;
		return {
			input,
			output,
			closed,
			dismiss() {
				if (isPopupOpen) closePopupOnClient(client);
			},
			close() {
				if (isClosing) return;
				isClosing = true;
				input.destroy();
				output.destroy();
				// Bun's tty.WriteStream writes through a dup of the fd and destroy()
				// closes only the dup. Left open, the popup's pty never sees EOF,
				// so tmux keeps the blank popup up and it swallows the client's keys.
				closePopupFd(outputFd);
				killPopupShell(shellPid);
				// The input fd stays open too while Bun has a read pending on it,
				// and only a hangup ends that read, so tmux has to close the popup.
				if (isPopupOpen) closePopupOnClient(client);
			},
		};
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}
