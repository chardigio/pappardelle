// The graphics proxy against a real tmux server on its own socket in a temp
// directory, never the user's servers.
import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from 'bun:test';
import {fileTeardown, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxStdoutOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {unreadOutput} from '../test/helpers/unread-output.ts';
import {until, untilValue} from '../test/helpers/wait.ts';
import {isPidAlive} from './file-lock.ts';
import {internalEntryCommand} from './runtime.ts';

const cleanup = fileTeardown();
const dir = tempDir('gx-', cleanup);
const socket = path.join(dir, 's');
const tmux = tmuxStdoutOn(socket);
cleanup(() => spawnSync('tmux', ['-S', socket, 'kill-server']));

const ESC = '\u001B';
// Each proxy compiles its pty shim as it starts, which takes seconds on a
// slow CI runner.
const PROXY_TEST_TIMEOUT_MS = 30_000;
const PROXY_WAIT = {timeoutMs: 20_000, intervalMs: 50};
const pixels = Buffer.from('abcd').toString('base64');
// An upload in two chunks, wrapped for tmux the way timg wraps it.
const upload = String.raw`printf '\033Ptmux;\033\033_Ga=T,i=9,f=100,m=1;${pixels.slice(0, 4)}\033\033\\\033\\'
printf '\033Ptmux;\033\033_Gm=0;${pixels.slice(4)}\033\033\\\033\\'`;

async function runProxied(
	session: string,
	filesFlag: boolean,
	ending = 'sleep 2; exit 7',
) {
	const script = path.join(dir, `${session}.sh`);
	writeFileSync(script, `${upload}\n${ending}`);
	const output = path.join(dir, `${session}.out`);
	const done = path.join(dir, `${session}.status`);
	const proxy = internalEntryCommand(
		'--internal-graphics-proxy',
		'graphics-proxy-cli',
	)
		.map(part => `'${part}'`)
		.join(' ');
	tmux(
		'new-session',
		'-d',
		'-s',
		session,
		...(filesFlag ? ['-e', 'PAPPARDELLE_GRAPHICS_FILES=1'] : []),
		`sleep 0.5; ${proxy} -- /bin/sh ${script}; echo $? > ${done}; sleep 30`,
	);
	tmux('pipe-pane', '-O', '-t', `=${session}:`, `cat > ${output}`);
	const text = await untilValue(
		() => (existsSync(output) ? readFileSync(output, 'latin1') : ''),
		shown => shown.includes(`${ESC}\\`),
		{what: 'the upload to reach tmux', ...PROXY_WAIT},
	);

	return {
		text: text.replaceAll(`${ESC}${ESC}`, ESC),
		async status() {
			return untilValue(
				() => (existsSync(done) ? readFileSync(done, 'utf8').trim() : ''),
				status => status !== '',
				{what: "the program's exit status", ...PROXY_WAIT},
			);
		},
	};
}

tmuxTest(
	'an inline upload reaches tmux as one upload of a file holding its pixels',
	async () => {
		const {text, status} = await runProxied('files', true);
		const command = /\u001B_G([^;\u001B]*);([^\u001B]*)\u001B\\/.exec(text);
		expect(command?.[1]).toBe('a=T,i=9,f=100,t=f,S=4');
		const file = Buffer.from(command![2]!, 'base64').toString();
		expect(readFileSync(file, 'utf8')).toBe('abcd');
		expect(await status()).toBe('7');
	},
	PROXY_TEST_TIMEOUT_MS,
);

tmuxTest(
	'without a terminal that reads files, the upload goes through as it came',
	async () => {
		const {text} = await runProxied('inline', false);
		expect(text).toContain(`${ESC}_Ga=T,i=9,f=100,m=1;${pixels.slice(0, 4)}`);
		expect(text).not.toContain('t=f');
	},
	PROXY_TEST_TIMEOUT_MS,
);

tmuxTest(
	'respawning the pane ends the program and removes the frame files',
	async () => {
		// Outlasts the wait below, so only the hangup can end it in time.
		const {text} = await runProxied('respawned', true, 'sleep 60');
		const command = /\u001B_G[^;\u001B]*;([^\u001B]*)\u001B\\/.exec(text);
		const frames = path.dirname(Buffer.from(command![1]!, 'base64').toString());
		const proxyPid = Number(/-(\d+)-/.exec(path.basename(frames))![1]);
		const pane = tmux(
			'display-message',
			'-p',
			'-t',
			'=respawned:',
			'#{pane_id}',
		);
		// Anchored, since the command lines of the proxy, its shell and the tmux
		// server this test may have started hold the program's too.
		const isRunning = () =>
			spawnSync('pgrep', ['-f', `^/bin/sh ${dir}/respawned.sh`]).status === 0;
		expect(isRunning()).toBe(true);
		expect(existsSync(frames)).toBe(true);
		tmux('respawn-pane', '-k', '-t', pane, 'sleep 30');
		await until(() => !isRunning(), {
			what: 'the program to be hung up',
			...PROXY_WAIT,
		});
		// The proxy's last act is to remove them. Any later, another process's
		// sweep of dead proxies' files could have.
		await until(() => !isPidAlive(proxyPid), {
			what: 'the proxy to exit',
			...PROXY_WAIT,
		});
		expect(existsSync(frames)).toBe(false);
	},
	PROXY_TEST_TIMEOUT_MS,
);

test(
	'a terminal that closes without a hangup still hangs up the program',
	async () => {
		const marker = `proxy-loop-${process.pid}`;
		const loops = () =>
			spawnSync('pgrep', ['-f', marker], {encoding: 'utf8'}).stdout.trim();
		const proxy = Bun.spawn(
			[
				...internalEntryCommand(
					'--internal-graphics-proxy',
					'graphics-proxy-cli',
				),
				'--',
				'/bin/bash',
				'-ic',
				`while true; do sleep 1; done # ${marker}`,
			],
			{stdin: 'pipe', stdout: 'ignore', stderr: 'ignore'},
		);
		await until(() => loops() !== '', {
			what: 'the program to start',
			...PROXY_WAIT,
		});
		await proxy.stdin.end();
		await proxy.exited;
		const left = await untilValue(loops, pids => pids === '', {
			what: 'the program to be hung up',
			intervalMs: 50,
		});
		expect(left).toBe('');
	},
	PROXY_TEST_TIMEOUT_MS,
);

test(
	'input waits for a program that is not reading, instead of piling up in the proxy',
	async () => {
		const marker = `proxy-unread-${process.pid}`;
		const env = {...process.env};
		delete env['TMUX_PANE'];
		// The program puts its pty in raw mode without echo, so it neither
		// reads nor answers what it is sent.
		const feeder = Bun.spawn(
			[
				'/bin/sh',
				'-c',
				'cat /dev/zero | "$@"',
				'sh',
				...internalEntryCommand(
					'--internal-graphics-proxy',
					'graphics-proxy-cli',
				),
				'--',
				'/bin/sh',
				'-c',
				`stty raw -echo; sleep 30 # ${marker}`,
			],
			{env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore'},
		);
		// The proxy is the wrapper shell's child that names the marker; cat is the other.
		const proxyPid = () =>
			spawnSync('pgrep', ['-P', String(feeder.pid), '-f', marker], {
				encoding: 'utf8',
			})
				.stdout.trim()
				.split('\n')[0]!;
		const rssKib = (pid: string) =>
			Number(
				spawnSync('ps', ['-o', 'rss=', '-p', pid], {
					encoding: 'utf8',
				}).stdout.trim(),
			);
		try {
			const pid = await untilValue(proxyPid, Boolean, {
				what: 'the proxy to start',
				...PROXY_WAIT,
			});
			await until(
				() => spawnSync('pgrep', ['-f', `sleep 30 # ${marker}`]).status === 0,
				{what: 'the program to start', ...PROXY_WAIT},
			);
			await delay(500);
			const before = rssKib(pid);
			expect(before).toBeGreaterThan(0);
			const maxGrowthKib = 64 * 1024;
			let grown = 0;
			// Unbounded, the proxy grows by gigabytes a second: stop at the first
			// sample past the bound.
			for (let sample = 0; sample < 15 && grown < maxGrowthKib; sample++) {
				await delay(100);
				grown = rssKib(pid) - before;
			}

			expect(grown).toBeLessThan(maxGrowthKib);
		} finally {
			spawnSync('pkill', ['-KILL', '-f', marker]);
			feeder.kill('SIGKILL');
		}
	},
	PROXY_TEST_TIMEOUT_MS,
);

test(
	'a program waits for a terminal that is not reading, instead of its output piling up in the proxy',
	async () => {
		const proxied = unreadOutput(
			internalEntryCommand('--internal-graphics-proxy', 'graphics-proxy-cli'),
		);
		await proxied.started();
		await delay(1500);
		expect(proxied.isAllWritten()).toBe(false);
		await proxied.read();
	},
	PROXY_TEST_TIMEOUT_MS,
);

test(
	'a child the program starts as it hangs up is hung up too',
	async () => {
		const marker = `proxy-late-${process.pid}`;
		const running = (text: string) =>
			spawnSync('pgrep', ['-f', text], {encoding: 'utf8'}).stdout.trim();
		// Like an interactive shell that forks its loop's next job, in a group
		// of its own, as the hangup ends it: the job starts after the hangup
		// went out, and the terminal closing doesn't reach it.
		const proxy = Bun.spawn(
			[
				...internalEntryCommand(
					'--internal-graphics-proxy',
					'graphics-proxy-cli',
				),
				'--',
				'/bin/bash',
				'-c',
				`trap '(trap "" HUP; sleep 0.3; exec perl -e "\\$SIG{HUP} = q(DEFAULT); setpgrp; sleep 30" ${marker}-late) & exit' HUP; while :; do sleep 0.2; done # ${marker}`,
			],
			{stdin: 'pipe', stdout: 'ignore', stderr: 'ignore'},
		);
		teardown(() => {
			spawnSync('pkill', ['-f', `${marker}-late`]);
		});
		await until(() => running(marker) !== '', {
			what: 'the program to start',
			...PROXY_WAIT,
		});
		// Past the trap, into the loop.
		await delay(500);
		proxy.kill('SIGHUP');
		await proxy.exited;
		const left = await untilValue(
			() => running(`${marker}-late`),
			pids => pids === '',
			{what: 'the late child to be hung up', intervalMs: 50},
		);
		expect(left).toBe('');
	},
	PROXY_TEST_TIMEOUT_MS,
);
