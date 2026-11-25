// Pausing and resuming companion panes against a real tmux server on its own
// socket in a short temp directory, never the user's servers.
import {Buffer} from 'node:buffer';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect, afterAll} from 'bun:test';
import {
	GraphicsSpotter,
	PAUSED_OPTION,
	graphicsPauseTmux,
	graphicsWatchArgs,
	parentsFirst,
	pauseHiddenPane,
	graphicsHookArgs,
	resumeSessionPanes,
	type PaneProcesses,
} from './graphics-pause.ts';

const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const tmuxTest = hasTmux ? test : test.skip;

const dir = realpathSync(mkdtempSync('/tmp/gp-'));
const socket = `${dir}/s`;
const env = {...process.env, SHELL: '/bin/sh'};
const run = graphicsPauseTmux(socket);

function tmux(...args: string[]): string {
	const r = spawnSync('tmux', ['-S', socket, ...args], {
		encoding: 'utf8',
		env,
		timeout: 5000,
	});
	if (r.status !== 0) throw new Error(`tmux ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

async function waitFor(check: () => boolean): Promise<boolean> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (check()) return true;
		await delay(50);
	}

	return false;
}

const ticks = (session: string) =>
	tmux('capture-pane', '-p', '-t', `=${session}:`)
		.split('\n')
		.filter(line => line.startsWith('tick')).length;

const isPaused = (session: string) =>
	tmux('display-message', '-p', '-t', `=${session}:`, `#{${PAUSED_OPTION}}`) !==
	'';

/** Starts a session whose pane prints a line every 50 ms from a shell loop. */
function startTicking(session: string): string {
	tmux(
		'new-session',
		'-d',
		'-s',
		session,
		'-x',
		'80',
		'-y',
		'200',
		"sh -c 'while :; do echo tick; sleep 0.05; done'",
	);
	return tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_id}');
}

afterAll(() => {
	spawnSync('tmux', ['-S', socket, 'kill-server'], {env});
	rmSync(dir, {recursive: true, force: true});
});

test('spots a graphics command split across reads', () => {
	const spotter = new GraphicsSpotter();
	expect(spotter.feed(Buffer.from('text\u001B'))).toBe(false);
	expect(spotter.feed(Buffer.from('_'))).toBe(false);
	expect(spotter.feed(Buffer.from('Ga=T,f=100;AAAA\u001B\\'))).toBe(true);
});

test('ignores escape sequences that are not graphics', () => {
	const spotter = new GraphicsSpotter();
	expect(
		spotter.feed(Buffer.from('\u001B[G\u001B_X\u001B]0;title\u0007G_G')),
	).toBe(false);
});

test('leaves a pane in a shown session running', async () => {
	const signals: number[] = [];
	const processes: PaneProcesses = {
		onTty: async () => [
			{pid: 11, parent: 1},
			{pid: 12, parent: 11},
		],
		signal(pid) {
			signals.push(pid);
		},
	};
	const calls: string[][] = [];
	const paused = await pauseHiddenPane(
		'%1',
		async args => {
			calls.push(args);
			return '%1\t11\t/dev/ttys001\t1\t\n';
		},
		processes,
	);
	expect(paused).toBe(false);
	expect(signals).toStrictEqual([]);
	expect(calls.some(args => args[0] === 'set-option')).toBe(false);
});

tmuxTest('pauses a hidden pane and resumes it with its loop', async () => {
	const pane = startTicking('companion-gp-A');
	expect(await waitFor(() => ticks('companion-gp-A') > 3)).toBe(true);

	expect(await pauseHiddenPane(pane, run)).toBe(true);
	expect(isPaused('companion-gp-A')).toBe(true);
	await delay(150);
	const frozen = ticks('companion-gp-A');
	await delay(400);
	expect(ticks('companion-gp-A')).toBe(frozen);

	expect(await resumeSessionPanes('companion-gp-A', run)).toStrictEqual([pane]);
	expect(isPaused('companion-gp-A')).toBe(false);
	expect(await waitFor(() => ticks('companion-gp-A') > frozen + 3)).toBe(true);
});

tmuxTest('pauses a hidden pane once its program draws graphics', async () => {
	tmux(
		'new-session',
		'-d',
		'-s',
		'companion-gp-B',
		'sh -c \'read go; printf "\\033_Ga=q,i=1;AAAA\\033\\\\\\\\"; while :; do echo tick; sleep 0.05; done\'',
	);
	const pane = tmux(
		'display-message',
		'-p',
		'-t',
		'=companion-gp-B:',
		'#{pane_id}',
	);
	tmux(...graphicsWatchArgs(pane, socket));
	expect(
		await waitFor(
			() => tmux('display-message', '-p', '-t', pane, '#{pane_pipe}') === '1',
		),
	).toBe(true);
	tmux('send-keys', '-t', pane, 'Enter');

	expect(await waitFor(() => isPaused('companion-gp-B'))).toBe(true);
	await delay(150);
	const frozen = ticks('companion-gp-B');
	await delay(400);
	expect(ticks('companion-gp-B')).toBe(frozen);
	await resumeSessionPanes('companion-gp-B', run);
});

// A client needs a terminal; script(1) gives the attach one.
function attachClient(session: string) {
	const attach = ['tmux', '-S', socket, 'attach', '-t', `=${session}:`];
	return process.platform === 'darwin'
		? spawn('script', ['-q', '/dev/null', ...attach], {env, stdio: 'ignore'})
		: spawn('script', ['-qc', attach.join(' '), '/dev/null'], {
				env,
				stdio: 'ignore',
			});
}

tmuxTest(
	'resumes a paused pane when a client switches to its session',
	async () => {
		const pane = startTicking('companion-gp-C');
		startTicking('companion-gp-D');
		for (const args of graphicsHookArgs(socket)) tmux(...args);
		expect(await pauseHiddenPane(pane, run)).toBe(true);

		const client = attachClient('companion-gp-D');
		try {
			expect(
				await waitFor(() => tmux('list-clients', '-F', '#{client_tty}') !== ''),
			).toBe(true);
			const tty = tmux('list-clients', '-F', '#{client_tty}');
			tmux('switch-client', '-c', tty, '-t', '=companion-gp-C:');

			expect(await waitFor(() => !isPaused('companion-gp-C'))).toBe(true);
			const resumed = ticks('companion-gp-C');
			expect(await waitFor(() => ticks('companion-gp-C') > resumed + 3)).toBe(
				true,
			);
		} finally {
			client.kill();
		}
	},
);

tmuxTest(
	'watches a companion session however it was created, and no other',
	async () => {
		for (const args of graphicsHookArgs(socket)) tmux(...args);
		tmux('new-session', '-d', '-s', 'companion-gp-E', 'sleep 600');
		tmux('new-session', '-d', '-s', 'agent-gp-E', 'sleep 600');

		const piped = (session: string) =>
			tmux('display-message', '-p', '-t', `=${session}:`, '#{pane_pipe}');
		expect(await waitFor(() => piped('companion-gp-E') === '1')).toBe(true);
		expect(piped('agent-gp-E')).toBe('0');
	},
);

test('resumes a pane whose space is shown while it is being paused', async () => {
	const signals: string[] = [];
	const processes: PaneProcesses = {
		onTty: async () => [
			{pid: 11, parent: 1},
			{pid: 12, parent: 11},
		],
		signal(pid, signal) {
			signals.push(`${signal} ${pid}`);
		},
	};
	let isMarked = false;
	let looks = 0;
	await pauseHiddenPane(
		'%1',
		async args => {
			if (args[0] === 'set-option') isMarked = !args.includes('-u');
			if (args[0] !== 'display-message') return '';
			looks++;
			// A client attaches between the first look and the second.
			return `%1\t11\t/dev/ttys001\t${looks > 1 ? 1 : 0}\t${isMarked ? 11 : ''}\n`;
		},
		processes,
	);
	expect(signals).toStrictEqual([
		'SIGSTOP 11',
		'SIGSTOP 12',
		'SIGCONT 12',
		'SIGCONT 11',
	]);
	expect(isMarked).toBe(false);
});

tmuxTest('starting a watcher twice leaves the pane piped', async () => {
	const pane = startTicking('companion-gp-F');
	tmux(...graphicsWatchArgs(pane, socket));
	tmux(...graphicsWatchArgs(pane, socket));
	await delay(300);
	expect(tmux('display-message', '-p', '-t', pane, '#{pane_pipe}')).toBe('1');
});

tmuxTest(
	'a new companion session leaves the pipe of the one a client shows',
	async () => {
		for (const args of graphicsHookArgs(socket)) tmux(...args);
		const shown = startTicking('companion-gp-G');
		tmux(...graphicsWatchArgs(shown, socket));
		const client = attachClient('companion-gp-G');
		try {
			expect(
				await waitFor(() => tmux('list-clients', '-F', '#{client_tty}') !== ''),
			).toBe(true);
			tmux('new-session', '-d', '-s', 'companion-gp-H', 'sleep 600');
			const piped = (target: string) =>
				tmux('display-message', '-p', '-t', target, '#{pane_pipe}');
			expect(await waitFor(() => piped('=companion-gp-H:') === '1')).toBe(true);
			await delay(300);
			expect(piped(shown)).toBe('1');
		} finally {
			client.kill();
		}
	},
);

test('a pane is stopped from its shell down and continued from the bottom up', () => {
	// A job-control shell started after the job it runs, as a loop does.
	const processes = [
		{pid: 30, parent: 10},
		{pid: 10, parent: 1},
		{pid: 20, parent: 30},
		{pid: 25, parent: 20},
	];
	expect(parentsFirst(processes, 10)).toStrictEqual([30, 20, 25]);
});

test('a mark left by a pause before respawn-pane does not stop the new shell being paused', async () => {
	const signals: number[] = [];
	await pauseHiddenPane(
		'%1',
		async args =>
			args[0] === 'display-message' ? '%1\t11\t/dev/ttys001\t0\t99\n' : '',
		{
			onTty: async () => [{pid: 11, parent: 1}],
			signal(pid) {
				signals.push(pid);
			},
		},
	);
	expect(signals).toStrictEqual([11]);
});
