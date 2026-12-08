// Runs a Rex agent block's command on a PTY of its own, stripping OSC 7501
// status reports from stdout before Rex sees them (so non-main agent blocks
// don't fire native Rex notifications and bypass `status_notifications`) while
// forwarding the parsed status snapshots to Pappardelle's status daemon.

import type {Buffer} from 'node:buffer';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {constants} from 'node:os';
import process from 'node:process';
import {ProgramStatusStore, TerminalStatusParser} from '../program-status.ts';
import {
	realTimers,
	type ProgramStatusSnapshot,
} from '../program-status-monitor.ts';
import {systemProcesses} from '../process-tree.ts';
import {PtyProcess, windowSize} from '../pty.ts';
import {inheritedResumeToken} from '../resume-token.ts';
import {statusSocketPath} from '../state-db.ts';
import {StatusClient} from '../status-client.ts';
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

if (!repo || !key || command.length === 0) {
	console.error(
		'Usage: pappardelle --internal-status-filter <repo> <key> -- <command...>',
	);
	// eslint-disable-next-line unicorn/no-process-exit
	process.exit(2);
}

const blockId = process.env['REX_BLOCK'] ?? `rex-pid-${process.pid}`;
const pane = rexStatusPane(blockId, String(process.pid));
const store = new ProgramStatusStore();
const client = new StatusClient(statusSocketPath(), {start: true});
let latestSnapshot: ProgramStatusSnapshot | undefined;
let atShell = false;
let lastSend: Promise<void> = Promise.resolve();

function buildSnapshot(exited: boolean): ProgramStatusSnapshot {
	return {
		version: 1,
		repo,
		key,
		pane,
		authoritative: store.authoritative,
		exited,
		atShell,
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

const parser = new TerminalStatusParser(event => {
	switch (event.type) {
		case 'report': {
			atShell = false;
			store.apply(event.report);
			publish(false);
			break;
		}

		case 'prompt': {
			atShell = true;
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
});

let relay: ResumeRelay | undefined;
const filter = new Osc7501Filter(undefined, body => relay?.report(body) ?? '');

// The agent's own PTY handles echo and line editing.
const stty = (...modes: string[]) =>
	spawnSync('stty', modes, {stdio: ['inherit', 'ignore', 'ignore']});
stty('raw', '-echo');

const rexToken = inheritedResumeToken();
const agentToken = rexToken && randomBytes(24).toString('base64url');
const program = new PtyProcess(
	command,
	windowSize(STDIN) ?? {rows: 24, cols: 80, xPixels: 0, yPixels: 0},
	bytes => {
		try {
			parser.feed(bytes);
		} catch {
			// Status parsing never blocks terminal output.
		}

		const filtered = filter.transform(bytes);
		if (filtered.length > 0) {
			process.stdout.write(filtered);
		}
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

process.stdin.on('data', (chunk: Buffer) => {
	program.write(chunk);
});

process.on('SIGWINCH', () => {
	const size = windowSize(STDIN);
	if (size) program.resize(size);
});

let finishing = false;
async function finish(status: number): Promise<never> {
	if (finishing) return new Promise(() => {});
	finishing = true;
	clearInterval(relayTimer);
	relay?.stop();
	const trailing = filter.flush();
	if (trailing.length > 0) process.stdout.write(trailing);
	const drop = client
		.send({type: 'drop', repo, key, generation: pane.generation})
		.then(() => {});
	await Promise.race([
		Promise.all([lastSend, drop]),
		new Promise<void>(resolve => {
			setTimeout(resolve, LAST_SEND_WAIT_MS);
		}),
	]);
	client.close();
	stty('sane');
	// eslint-disable-next-line unicorn/no-process-exit
	process.exit(status);
}

for (const signal of ['SIGHUP', 'SIGTERM'] as const) {
	process.on(signal, () => {
		void program.kill(signal);
		void finish(128 + constants.signals[signal]);
	});
}

await finish(await program.exited);
