// Runs a Rex agent block's command on a PTY of its own, stripping OSC 7501
// status reports from stdout before Rex sees them (so non-main agent blocks
// don't fire native Rex notifications and bypass `status_notifications`) while
// forwarding the parsed status snapshots to Pappardelle's status daemon.

import {constants} from 'node:os';
import process from 'node:process';
import {ExitWatch} from '../exit-watch.ts';
import {
	ProgramStatusStore,
	TerminalStatusParser,
	type TerminalStatusEvent,
} from '../program-status.ts';
import {
	realTimers,
	type ProgramStatusSnapshot,
} from '../program-status-monitor.ts';
import {systemProcesses} from '../process-tree.ts';
import {
	loadPty,
	PtyProcess,
	setTerminalModes,
	windowSize,
	writeTerminal,
} from '../pty.ts';
import {inheritedResumeToken} from '../resume-token/register.ts';
import {readStateSettings} from '../state-env.ts';
import {StatusClient} from '../status-client.ts';
import {raceTimeout} from '../sleep.ts';
import {resumeRelay, type ResumeRelay} from './resume-relay.ts';
import {Osc7501Filter, rexStatusPane} from './status-filter-stream.ts';

const STDIN = 0;
const OWNER_CHECK_MS = 1000;
const LAST_SEND_WAIT_MS = 500;

const argv = process.argv.slice(2);
const repo = argv[0] ?? '';
const key = argv[1] ?? '';
const sep = argv.indexOf('--');
const command = sep === -1 ? argv.slice(2) : argv.slice(sep + 1);

async function filterStatus(): Promise<void> {
	const blockId = process.env['REX_BLOCK'] ?? `rex-pid-${process.pid}`;
	const pane = rexStatusPane(blockId, String(process.pid));
	const store = new ProgramStatusStore();
	const client = new StatusClient(readStateSettings(process.env).statusSocket, {
		start: true,
	});
	let latestSnapshot: ProgramStatusSnapshot | undefined;
	let lastSend: Promise<void> = Promise.resolve();

	function buildSnapshot(exited: boolean): ProgramStatusSnapshot {
		return {
			version: 1,
			repo,
			key,
			pane,
			authoritative: store.authoritative,
			exited,
			atShell: exits.atShell,
			updatedAt: Date.now(),
			records: store.records(),
			info: store.status(),
		};
	}

	function publish(exited = false): void {
		latestSnapshot = buildSnapshot(exited);
		lastSend = client
			.send({type: 'snapshot', snapshot: latestSnapshot})
			.then(() => {});
	}

	client.onConnect(() => {
		if (latestSnapshot) {
			lastSend = client
				.send({type: 'snapshot', snapshot: latestSnapshot})
				.then(() => {});
		}
	});

	const handle = (event: TerminalStatusEvent) => {
		exits.event(event.type);
		switch (event.type) {
			case 'report': {
				store.apply(event.report);
				publish(false);
				break;
			}

			case 'prompt': {
				store.processExit();
				publish(false);
				break;
			}

			case 'reset': {
				store.reset();
				publish(false);
				break;
			}

			case 'query':
			case 'resume': {
				break;
			}
		}
	};

	const parser = new TerminalStatusParser(handle);
	const exits = new ExitWatch({
		pid: () => program.pid,
		onExit() {
			handle({type: 'prompt'});
		},
		timers: realTimers,
	});

	let relay: ResumeRelay | undefined;
	const filter = new Osc7501Filter(
		undefined,
		body => relay?.report(body) ?? '',
	);

	await loadPty();
	setTerminalModes('raw', '-echo');

	const rexToken = inheritedResumeToken();
	const agentToken =
		rexToken &&
		crypto
			.getRandomValues(new Uint8Array(24))
			.toBase64({alphabet: 'base64url', omitPadding: true});
	const program = new PtyProcess(
		command,
		windowSize(STDIN) ?? {rows: 24, cols: 80, xPixels: 0, yPixels: 0},
		async bytes => {
			try {
				parser.feed(bytes);
				exits.output();
			} catch {
				// Status parsing never blocks terminal output.
			}

			const filtered = filter.transform(bytes);
			if (filtered.length > 0) await writeTerminal(filtered);
		},
		{...process.env, OSC7577_TOKEN: agentToken},
	);

	const relayTimer = setInterval(() => relay?.checkOwners(), OWNER_CHECK_MS);
	if (rexToken && agentToken)
		relay = resumeRelay({
			rexToken,
			token: agentToken,
			pid: process.pid,
			childPid: program.pid,
			uid: process.getuid!(),
			inspector: systemProcesses,
			timers: realTimers,
			now: () => Date.now(),
			write(sequence) {
				process.stdout.write(sequence);
			},
		});

	program.pipeFrom(process.stdin);

	process.on('SIGWINCH', () => {
		const size = windowSize(STDIN);
		if (size) program.resize(size);
	});

	let finishing = false;
	async function finish(status: number): Promise<void> {
		if (finishing) return;
		finishing = true;
		clearInterval(relayTimer);
		exits.stop();
		relay?.stop();
		const trailing = filter.flush();
		if (trailing.length > 0) process.stdout.write(trailing);
		const drop = client
			.send({type: 'drop', repo, key, generation: pane.generation})
			.then(() => {});
		await raceTimeout(Promise.all([lastSend, drop]), LAST_SEND_WAIT_MS);
		client.close();
		await program.close();
		setTerminalModes('sane');
		process.exitCode = status;
	}

	for (const signal of ['SIGHUP', 'SIGTERM'] as const) {
		process.on(signal, () => {
			void program.kill(signal);
			void finish(128 + constants.signals[signal]);
		});
	}

	// Bun runs on while a top-level await is pending, and a program that
	// outlives its hangup never exits for this process to see.
	void program.exited.then(finish);
}

if (!repo || !key || command.length === 0) {
	console.error(
		'Usage: pappardelle --internal-status-filter <repo> <key> -- <command...>',
	);
	process.exitCode = 2;
} else {
	await filterStatus();
}
