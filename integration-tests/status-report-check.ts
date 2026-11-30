import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import {closeSync, mkdtempSync, openSync, rmSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
	TerminalStatusParser,
	type ProgramReport,
} from '../source/program-status.ts';
import type {RendererOutput} from '../source/renderer-output.ts';
import {
	StatusReporter,
	statusReportWriter,
	TUI_TMUX_DEPTH,
} from '../source/status-report.ts';
import {railPassthroughArgs} from '../source/tmux.ts';

// The rail's status reports cross tmux in its passthrough. Real clients attach
// in ptys to a throwaway server, and each reads its output back the way a
// terminal would: a report has to arrive while the client shows the rail and
// while another window hides it, and a client that showed another session or
// attached later gets every record at the next resync.
const root = mkdtempSync(path.join(tmpdir(), 'pappa-status-report-'));
const socket = path.join(root, 'tmux.sock');
const {TMUX: _tmux, TMUX_PANE: _pane, ...cleanEnv} = process.env;
const tmux = (args: string[]) =>
	execFileSync('tmux', ['-S', socket, ...args], {
		encoding: 'utf8',
		env: cleanEnv,
	}).trim();

type Client = {
	process: ReturnType<typeof Bun.spawn>;
	reports: ProgramReport[];
};

function attach(session: string): Client {
	const reports: ProgramReport[] = [];
	const parser = new TerminalStatusParser(event => {
		if (event.type === 'report') reports.push(event.report);
	});
	const process = Bun.spawn(['tmux', '-S', socket, 'attach', '-t', session], {
		// CI runners have no TERM, and tmux refuses to attach without one.
		env: {...cleanEnv, TERM: 'xterm-256color'},
		terminal: {
			cols: 100,
			rows: 30,
			data(_terminal, chunk) {
				parser.feed(Buffer.from(chunk));
			},
		},
	});
	return {process, reports};
}

async function until(check: () => boolean, label: string, ms = 5000) {
	const end = Date.now() + ms;
	while (!check()) {
		assert.ok(Date.now() < end, label);
		await delay(50);
	}
}

const clients: Client[] = [];
let paneTty: number | undefined;
try {
	tmux([
		'-f',
		'/dev/null',
		'new-session',
		'-d',
		'-s',
		'rail',
		'-x',
		'100',
		'-y',
		'30',
		'sleep 600',
	]);
	tmux(['new-session', '-d', '-s', 'other', 'sleep 600']);
	const railPane = tmux(['display-message', '-p', '-t', 'rail', '#{pane_id}']);
	tmux(railPassthroughArgs(railPane));

	// Bytes written to the pane's tty reach tmux as the rail's own output.
	paneTty = openSync(
		tmux(['display-message', '-p', '-t', railPane, '#{pane_tty}']),
		'w',
	);
	const output: RendererOutput = {
		open: true,
		write(bytes) {
			writeSync(paneTty!, bytes);
			return true;
		},
		idle: async () => undefined,
		maxAtomicWriteBytes: 1_048_576n,
	};
	const reporter = new StatusReporter(
		statusReportWriter(() => output, TUI_TMUX_DEPTH),
	);

	const first = attach('rail');
	clients.push(first);
	await until(
		() => tmux(['list-clients', '-F', '#{client_name}']) !== '',
		'the first client never attached',
	);
	const blocked: ProgramReport[] = [
		{state: 'blocked', id: 'STA-1', kind: 'permission', title: 'STA-1 Ship it'},
		{
			state: 'blocked',
			id: '',
			app: 'pappardelle',
			kind: 'permission',
			message: 'STA-1: blocked',
		},
	];
	// The first redraw after an attach can drop a passthrough write, so the
	// report is sent again until it arrives, as the resync tick would.
	await until(() => {
		reporter.resync(blocked);
		return first.reports.some(
			report => report.id === '' && report.state === 'blocked',
		);
	}, 'a report never reached the client showing the rail');
	assert.deepEqual(
		first.reports.filter(report => report.state !== 'clear').slice(-2),
		blocked,
	);
	console.log('PASS a report reaches the client showing the rail, unwrapped');

	const firstClient = tmux(['list-clients', '-F', '#{client_name}']);
	tmux(['new-window', '-t', 'rail', 'sleep 600']);
	await until(
		() => tmux(['list-clients', '-F', '#{window_index}']) === '1',
		'the client never moved to the second window',
	);
	const working: ProgramReport[] = [
		{state: 'working', id: 'STA-1', title: 'STA-1 Ship it'},
		{state: 'working', id: '', app: 'pappardelle', message: 'STA-1: working'},
	];
	reporter.update(working);
	await until(
		() => first.reports.at(-1)?.state === 'working',
		'a report was dropped while another window hid the rail',
	);
	console.log(
		'PASS a report still arrives while another window hides the rail',
	);

	tmux(['switch-client', '-c', firstClient, '-t', 'other']);
	await until(
		() => tmux(['list-clients', '-F', '#{session_name}']) === 'other',
		'the client never switched sessions',
	);
	const done: ProgramReport[] = [
		{state: 'done', id: 'STA-1', title: 'STA-1 Ship it'},
		{state: 'done', id: '', app: 'pappardelle', message: 'STA-1: done'},
	];
	reporter.update(done);
	tmux(['switch-client', '-c', firstClient, '-t', 'rail']);
	await until(() => {
		reporter.resync(done);
		return first.reports.at(-1)?.state === 'done';
	}, 'a client back from another session never got the records');
	console.log(
		'PASS a client back from another session gets every record at the next resync',
	);

	const second = attach('rail');
	clients.push(second);
	await until(
		() =>
			tmux(['list-clients', '-F', '#{client_name}']).split('\n').length === 2,
		'the second client never attached',
	);
	await until(() => {
		reporter.resync(done);
		return second.reports.some(report => report.id === 'STA-1');
	}, 'a client that attached later never got the records');
	assert.deepEqual(second.reports.at(-3), {state: 'clear', id: ''});
	assert.deepEqual(second.reports.slice(-2), done);
	console.log(
		'PASS a client that attaches later gets every record at the next resync',
	);
} finally {
	if (paneTty !== undefined) closeSync(paneTty);
	try {
		tmux(['kill-server']);
	} catch {}

	for (const client of clients) client.process.kill();
	rmSync(root, {recursive: true, force: true});
}
