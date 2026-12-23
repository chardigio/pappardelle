// The graphics proxy against a real tmux server on its own socket in a temp
// directory, never the user's servers.
import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {afterAll, expect, test} from 'bun:test';
import {unreadOutput} from '../test/helpers/unread-output.ts';
import {internalEntryCommand} from './runtime.ts';

const tmuxTest = spawnSync('tmux', ['-V']).status === 0 ? test : test.skip;
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'gx-')));
const socket = path.join(dir, 's');

function tmux(...args: string[]): string {
	const r = spawnSync('tmux', ['-S', socket, ...args], {
		encoding: 'utf8',
		timeout: 5000,
	});
	if (r.status !== 0) throw new Error(`tmux ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

afterAll(() => {
	spawnSync('tmux', ['-S', socket, 'kill-server']);
	rmSync(dir, {recursive: true, force: true});
});

const ESC = '\u001B';
// Each proxy compiles its pty shim as it starts, which takes seconds on a
// slow CI runner.
const PROXY_TEST_TIMEOUT_MS = 30_000;
const pixels = Buffer.from('abcd').toString('base64');
// An upload in two chunks, wrapped for tmux the way timg wraps it.
const program = String.raw`printf '\033Ptmux;\033\033_Ga=T,i=9,f=100,m=1;${pixels.slice(0, 4)}\033\033\\\033\\'
printf '\033Ptmux;\033\033_Gm=0;${pixels.slice(4)}\033\033\\\033\\'
sleep 2; exit 7`;

async function runProxied(session: string, filesFlag: boolean) {
	const script = path.join(dir, `${session}.sh`);
	writeFileSync(script, program);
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
	let text = '';
	for (let attempt = 0; attempt < 400; attempt++) {
		await delay(50);
		text = existsSync(output) ? readFileSync(output, 'latin1') : '';
		if (text.includes(`${ESC}\\`)) break;
	}

	return {
		text: text.replaceAll(`${ESC}${ESC}`, ESC),
		async status() {
			for (let attempt = 0; attempt < 400 && !existsSync(done); attempt++)
				await delay(50);
			return readFileSync(done, 'utf8').trim();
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
		const {text} = await runProxied('respawned', true);
		const command = /\u001B_G[^;\u001B]*;([^\u001B]*)\u001B\\/.exec(text);
		const frames = path.dirname(Buffer.from(command![1]!, 'base64').toString());
		const pane = tmux(
			'display-message',
			'-p',
			'-t',
			'=respawned:',
			'#{pane_id}',
		);
		const sleeper = spawnSync('pgrep', ['-f', `/bin/sh ${dir}/respawned.sh`], {
			encoding: 'utf8',
		}).stdout.trim();
		expect(sleeper).not.toBe('');
		tmux('respawn-pane', '-k', '-t', pane, 'sleep 30');
		await delay(500);
		expect(existsSync(frames)).toBe(false);
		expect(
			spawnSync('pgrep', ['-f', `/bin/sh ${dir}/respawned.sh`]).status,
		).not.toBe(0);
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
		for (let attempt = 0; attempt < 400 && loops() === ''; attempt++)
			await delay(50);
		expect(loops()).not.toBe('');
		await proxy.stdin.end();
		await proxy.exited;
		for (let attempt = 0; attempt < 40 && loops() !== ''; attempt++)
			await delay(50);
		expect(loops()).toBe('');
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
				.split('\n')[0];
		const rssKib = (pid: string) =>
			Number(
				spawnSync('ps', ['-o', 'rss=', '-p', pid], {
					encoding: 'utf8',
				}).stdout.trim(),
			);
		try {
			let pid = '';
			for (let attempt = 0; attempt < 400 && !pid; attempt++) {
				await delay(50);
				pid = proxyPid() ?? '';
			}

			for (
				let attempt = 0;
				attempt < 400 &&
				spawnSync('pgrep', ['-f', `sleep 30 # ${marker}`]).status !== 0;
				attempt++
			)
				await delay(50);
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
		for (let attempt = 0; attempt < 400 && running(marker) === ''; attempt++)
			await delay(50);
		expect(running(marker)).not.toBe('');
		// Past the trap, into the loop.
		await delay(500);
		proxy.kill('SIGHUP');
		await proxy.exited;
		for (
			let attempt = 0;
			attempt < 40 && running(`${marker}-late`) !== '';
			attempt++
		)
			await delay(50);
		const left = running(`${marker}-late`);
		if (left) spawnSync('pkill', ['-f', `${marker}-late`]);
		expect(left).toBe('');
	},
	PROXY_TEST_TIMEOUT_MS,
);
