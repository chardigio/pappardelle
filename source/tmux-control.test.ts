import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {tmuxOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {runProcess} from './subprocess.ts';
import {tmuxStdout} from './tmux-result.ts';
import {until} from '../test/helpers/wait.ts';
import {
	ControlClientNeverStarted,
	TmuxControlClient,
	controlCommandLine,
} from './tmux-control.ts';

const exec = promisify(execFile);

test('a command that would hold the queue, or span lines, is left to a process', () => {
	expect(controlCommandLine(['wait-for', 'channel'])).toBe(undefined);
	expect(
		controlCommandLine(['set-option', '-g', '@a', 'b', ';', 'wait-for', 'c']),
	).toBe(undefined);
	expect(controlCommandLine(['kill-server'])).toBe(undefined);
	expect(controlCommandLine(['set-option', '-g', '@a', 'two\nlines'])).toBe(
		undefined,
	);
	expect(controlCommandLine(['wait-for', '-S', 'channel'])).toBe(
		"'wait-for' '-S' 'channel'",
	);
});

test('separators stay separators and every other argument is quoted whole', () => {
	expect(
		controlCommandLine([
			'set-option',
			'-g',
			'@a',
			"it's; here",
			';',
			'kill-pane',
		]),
	).toBe(String.raw`'set-option' '-g' '@a' 'it'\''s; here' ; 'kill-pane'`);
});

tmuxTest(
	'real tmux answers quoted commands, command lists and failures like a process would',
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-control-'));
		const socket = path.join(dir, 'server');
		const env = {...process.env, TMUX: ''};
		await exec(
			'tmux',
			['-S', socket, '-f', '/dev/null', 'new-session', '-d', '-s', 'fixture'],
			{env},
		);
		const client = new TmuxControlClient(
			[
				'-S',
				socket,
				'-C',
				'attach-session',
				'-f',
				'ignore-size,no-output',
				'-t',
				'fixture',
			],
			{cwd: dir},
		);
		teardown(async () => {
			client.stop();
			try {
				await exec('tmux', ['-S', socket, 'kill-server'], {env});
			} catch {}

			fs.rmSync(dir, {recursive: true, force: true});
		});
		const answer = async (args: string[]) =>
			client.run(controlCommandLine(args)!);
		const run = async (args: string[]) => tmuxStdout(args, await answer(args));

		const awkward = String.raw`it's "quoted" $HOME #{pane_id} ; 'x' \ end`;
		expect(await run(['set-option', '-g', '@probe', awkward])).toBe('');
		expect(await run(['show-option', '-gqv', '@probe'])).toBe(`${awkward}\n`);

		// A pane id starts with the same character as a reply's guard lines.
		const paneId = await run([
			'display-message',
			'-p',
			'-t',
			'fixture',
			'#{pane_id}',
		]);
		expect(paneId).toMatch(/^%\d+\n$/);
		expect(
			await run([
				'display-message',
				'-p',
				'-t',
				'fixture',
				'#{pane_id}',
				';',
				'show-option',
				'-gqv',
				'@probe',
			]),
		).toBe(`${paneId}${awkward}\n`);

		// A failed command answers with the status a `tmux` process exits with.
		const failure = await answer(['has-session', '-t', '=no-such-session:']);
		expect(failure).toMatchObject({
			status: 1,
			stderr: expect.stringMatching(/^can't find session:/m),
		});
		// A conditional's own commands answer as part of the list that ran it.
		expect(
			await run([
				'if-shell',
				'-F',
				'0',
				'',
				"set-option -g @branch taken ; display-message -p 'from the branch'",
				';',
				'show-option',
				'-gqv',
				'@branch',
			]),
		).toBe('from the branch\ntaken\n');
		// A list that stops part-way has still printed what came before.
		const partial = await answer([
			'display-message',
			'-p',
			'before',
			';',
			'has-session',
			'-t',
			'=no-such-session:',
		]);
		expect(partial).toMatchObject({status: 1, stdout: 'before\n'});
		// The queue keeps answering after a failure.
		expect(await run(['show-option', '-gqv', '@probe'])).toBe(`${awkward}\n`);
	},
);

tmuxTest(
	'a client that starts a session with two commands answers the first command sent',
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-control-'));
		const socket = path.join(dir, 'server');
		const client = new TmuxControlClient(
			[
				'-S',
				socket,
				'-f',
				'/dev/null',
				'-C',
				'new-session',
				'-s',
				'control',
				'tail -f /dev/null',
				';',
				'set-option',
				'-t',
				'=control:',
				'destroy-unattached',
				'on',
			],
			{cwd: dir},
		);
		teardown(async () => {
			client.stop();
			try {
				await exec('tmux', ['-S', socket, 'kill-server'], {
					env: {...process.env, TMUX: ''},
				});
			} catch {}

			fs.rmSync(dir, {recursive: true, force: true});
		});
		expect(
			await client.run(controlCommandLine(['display-message', '-p', 'first'])!),
		).toStrictEqual({status: 0, stdout: 'first\n'});
		expect(
			await client.run(
				controlCommandLine(['display-message', '-p', 'second'])!,
			),
		).toStrictEqual({status: 0, stdout: 'second\n'});
	},
);

/** A server of its own with one session, and a control client on it. */
function controlledServer() {
	const dir = tempDir('papp-control-');
	const socket = path.join(dir, 'server');
	const tmux = tmuxOn(socket);
	tmux('new-session', '-d', '-s', 'fixture', '-x', '100', '-y', '20');
	const client = new TmuxControlClient(
		[
			'-S',
			socket,
			'-C',
			'attach-session',
			'-f',
			'ignore-size,no-output',
			'-t',
			'fixture',
		],
		{cwd: dir},
	);
	teardown(() => {
		client.stop();
		tmux('kill-server');
	});
	const answer = async (...args: string[]) =>
		client.run(controlCommandLine(args)!);
	return {tmux, client, answer};
}

// Such a failure doesn't stop the list, so its other answers still come.
tmuxTest(
	"a failure in a conditional's branch fails its own list and leaves the commands queued behind it their answers",
	async () => {
		const {answer} = controlledServer();
		const [failed, behind, last] = await Promise.all([
			answer(
				'if-shell',
				'-F',
				'1',
				'has-session -t =no-such-session:',
				';',
				'display-message',
				'-p',
				'rest of the failed list',
			),
			answer('display-message', '-p', 'behind it'),
			answer('display-message', '-p', 'last'),
		]);
		expect(failed.status).toBe(1);
		expect(behind).toStrictEqual({status: 0, stdout: 'behind it\n'});
		expect(last).toStrictEqual({status: 0, stdout: 'last\n'});
	},
);

tmuxTest(
	"a subscription reports a pane's size and its changes, follows the pane it is moved to, and stops",
	async () => {
		const {tmux, client, answer} = controlledServer();
		const split = (flag: string) =>
			tmux(
				'split-window',
				flag,
				'-t',
				'fixture',
				'-l',
				'10',
				'-P',
				'-F',
				'#{pane_id}',
			).stdout.trim();
		const right = split('-h');
		const below = split('-v');

		const seen: string[] = [];
		const last = async (value: string) =>
			until(() => seen.at(-1) === value, {
				what: value,
				frame: () => seen.join('\n'),
			});
		client.onSubscription('size', value => seen.push(value));
		const subscribe = async (pane: string) =>
			answer('refresh-client', '-B', `size:${pane}:w : #{pane_width}`);
		await subscribe(right);
		await last('w : 10');
		tmux('resize-pane', '-t', right, '-x', '30');
		await last('w : 30');

		tmux('resize-pane', '-t', right, '-x', '40');
		await subscribe(below);
		await last('w : 40');

		client.onSubscription('size', null);
		const reported = seen.length;
		tmux('resize-pane', '-t', right, '-x', '50');
		await Bun.sleep(1500);
		expect(seen.length).toBe(reported);
	},
	15_000,
);

test('an idle client does not keep its process alive', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-control-'));
	teardown(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});
	// Stands in for a control client that connected and has nothing to say.
	fs.writeFileSync(path.join(dir, 'tmux'), '#!/bin/sh\nexec cat\n', {
		mode: 0o755,
	});
	const script = path.join(dir, 'idle.ts');
	fs.writeFileSync(
		script,
		[
			`import {TmuxControlClient} from ${JSON.stringify(path.join(import.meta.dir, 'tmux-control.ts'))};`,
			`new TmuxControlClient(['-C'], {cwd: ${JSON.stringify(dir)}});`,
		].join('\n'),
	);

	expect(
		await runProcess(process.execPath, [script], {
			env: {...process.env, PATH: `${dir}:${process.env['PATH']}`},
			timeoutMs: 4000,
		}),
	).toMatchObject({kind: 'exited', code: 0});
});

test('a command waiting on a client that another command timed out answers timed-out too, since tmux may have run it', async () => {
	const dir = tempDir('papp-control-');
	// Stands in for a server whose control client came up and then stopped
	// answering.
	fs.writeFileSync(
		path.join(dir, 'tmux'),
		[
			'#!/bin/sh',
			'for arg do [ "$arg" = "#{version}" ] && echo 3.8 && exit; done',
			'for arg do [ "$arg" = -C ] && break; done',
			'[ "$arg" = -C ] || exit 1',
			String.raw`printf '%%begin 1 1 0\n%%end 1 1 0\n%%begin 1 2 0\n%%end 1 2 0\n'`,
			'exec cat >/dev/null',
		].join('\n'),
		{mode: 0o755},
	);
	const script = path.join(dir, 'kill.ts');
	fs.writeFileSync(
		script,
		[
			`import {enableTmuxControlClients, innerKillSession} from ${JSON.stringify(path.join(import.meta.dir, 'tmux.ts'))};`,
			'enableTmuxControlClients();',
			"const first = innerKillSession('first', 'pappardelle_inner');",
			'await Bun.sleep(500);',
			"const second = innerKillSession('second', 'pappardelle_inner');",
			'console.log(JSON.stringify(await Promise.all([first, second])));',
			'process.exit(0);',
		].join('\n'),
	);

	const ran = await runProcess(process.execPath, [script], {
		env: {...process.env, PATH: `${dir}:${process.env['PATH']}`},
		timeoutMs: 15_000,
	});

	expect(ran).toMatchObject({kind: 'exited', code: 0});
	expect(ran.kind === 'exited' && JSON.parse(ran.stdout)).toStrictEqual([
		{
			kind: 'unavailable',
			reason: 'tmux kill-session first: tmux timed out after 5 s',
		},
		{
			kind: 'unavailable',
			reason: 'tmux kill-session second: tmux timed out after 5 s',
		},
	]);
}, 20_000);

tmuxTest(
	'commands queued on a client that never starts say tmux has not run them',
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-control-'));
		teardown(() => {
			fs.rmSync(dir, {recursive: true, force: true});
		});
		const client = new TmuxControlClient(
			[
				'-S',
				path.join(dir, 'no-server'),
				'-C',
				'attach-session',
				'-t',
				'missing',
			],
			{cwd: dir},
		);
		await rejectionOf(
			client.run(controlCommandLine(['display-message', '-p', 'x'])!),
			ControlClientNeverStarted,
		);
		expect(client.usable).toBe(false);
	},
);

test('commands sent to a client that closed its stdin fail at once', async () => {
	const dir = tempDir('papp-control-');
	const marker = path.join(dir, 'closed');
	fs.writeFileSync(
		path.join(dir, 'tmux'),
		`#!/bin/sh\nexec 0<&-\n: > '${marker}'\nexec sleep 30\n`,
		{mode: 0o755},
	);
	const {PATH} = process.env;
	process.env['PATH'] = `${dir}:${PATH}`;
	let client: TmuxControlClient;
	try {
		client = new TmuxControlClient(['-C'], {cwd: dir});
	} finally {
		process.env['PATH'] = PATH;
	}

	teardown(() => {
		client.stop();
	});
	await until(() => fs.existsSync(marker), {what: 'the client to close stdin'});
	// The fake exits only when its sleep ends, which would also fail the
	// command, so a failure has to come well before that.
	const failure = await Promise.race([
		client
			.run(controlCommandLine(['display-message', '-p', 'x'])!)
			.then(() => 'answered')
			.catch((error: unknown) => error),
		Bun.sleep(5000).then(() => 'still waiting'),
	]);
	expect(failure).toBeInstanceOf(ControlClientNeverStarted);
	expect(client.usable).toBe(false);
});
