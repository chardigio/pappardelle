import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {until} from '../test/helpers/wait.ts';
import {restartRepo, type RestartCommandDeps} from './restart-command.ts';
import {stateDaosByRepo} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {closeStateDb, stateDbPath} from './state-db.ts';
import {defaultServerTmuxEnv, defaultServerTmuxRunner} from './tmux.ts';
import {shellQuote} from './shell-quote.ts';

const SESSION = 'pappardelle-itest';

// The test's own view of the default server, whatever TMUX says.
function tmux(...args: string[]): string {
	return execFileSync('tmux', args, {
		encoding: 'utf8',
		env: defaultServerTmuxEnv(process.env),
	}).trim();
}

const panes = () =>
	tmux('list-panes', '-t', `=${SESSION}:^`, '-F', '#{pane_id}');

function addViewers(): void {
	tmux('split-window', '-h', '-t', `=${SESSION}:^`, 'sleep 600');
	tmux('split-window', '-h', '-t', `=${SESSION}:^`, 'sleep 600');
}

async function waitForAttachedClient(): Promise<void> {
	await until(
		() =>
			tmux(
				'display-message',
				'-p',
				'-t',
				`=${SESSION}:`,
				'#{session_attached}',
			) === '1',
		{what: 'a client to attach to the test session', intervalMs: 50},
	);
}

// A TUI window as the user has it: three panes on the default server with a
// terminal attached, restarted from a process whose TMUX names the inner
// server. On tmux next-3.9, `respawn-window -k` on such a window kills the
// server, which detaches the terminal.
tmuxTest(
	'restart from a claude pane keeps the server up and the terminal attached',
	async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pappardelle-restart-'));
		const savedTmpdir = process.env['TMUX_TMPDIR'];
		process.env['TMUX_TMPDIR'] = dir;
		teardown(async () => {
			delete process.env['TMUX'];
			spawnSync('tmux', ['-L', 'host', 'kill-server'], {stdio: 'ignore'});
			spawnSync('tmux', ['kill-server'], {stdio: 'ignore'});
			if (savedTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
			else process.env['TMUX_TMPDIR'] = savedTmpdir;
			await closeStateDb(stateDbPath(dir));
			rmSync(dir, {recursive: true, force: true});
		});

		const repoStateRoot = join(dir, 'repos');
		await prepareStateDb({stateDir: dir});
		const daosFor = stateDaosByRepo({stateDir: dir});
		const stub = join(dir, 'stub-tui.mjs');
		writeFileSync(
			stub,
			`import {createStateDaos} from ${JSON.stringify(
				new URL('state-daos.ts', import.meta.url).href,
			)};
import {prepareStateDb} from ${JSON.stringify(new URL('state-prepare.ts', import.meta.url).href)};
await prepareStateDb({stateDir: ${JSON.stringify(dir)}});
await createStateDaos({repo: 'itest', stateDir: ${JSON.stringify(dir)}}).tuiMarker.write({pid: process.pid, cliPath: process.argv[1], sha: 'stub', paneId: process.env.TMUX_PANE, startedAt: Date.now()});
setInterval(() => {}, 1000);`,
		);
		const launchCommand = `${shellQuote(process.execPath)} ${shellQuote(stub)}`;

		tmux(
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-s',
			SESSION,
			'-x',
			'200',
			'-y',
			'50',
			'sleep 600',
		);
		addViewers();
		tmux(
			'-L',
			'host',
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-x',
			'200',
			'-y',
			'50',
			`env -u TMUX tmux attach-session -t ${shellQuote(`=${SESSION}`)}`,
		);
		await waitForAttachedClient();
		const listPane = panes().split('\n')[0]!;

		// The claude pane's server. Nothing listens there, so any call that
		// followed TMUX instead of going to the default server would fail.
		process.env['TMUX'] = `${join(dir, 'pappardelle_inner')},1,0`;

		const innerCalls: string[][] = [];
		const printed: string[] = [];
		const deps: RestartCommandDeps = {
			tmux: defaultServerTmuxRunner,
			innerTmux(args) {
				innerCalls.push([...args]);
				return {status: 0, stdout: ''};
			},
			innerSocket: 'pappardelle_inner',
			repoStateRoot,
			knownRepos: async () => ['itest'],
			tuiMarker: repo => daosFor(repo).tuiMarker,
			identities: repo => daosFor(repo).spaceIdentities,
			restoredSpaces: repo => daosFor(repo).restoredSpaces,
			agents: async () => ({kind: 'agents', facts: new Map()}),
			launchCommand,
			cliPath: stub,
			currentSession: async () => null,
			onInnerServer: true,
			inTmux: true,
			attach: () => 0,
			runDetached() {},
			isTTY: false,
			confirm: async () => false,
			print(line) {
				printed.push(line);
			},
		};

		const assertRestarted = async () => {
			expect(
				panes(),
				'only the TUI pane is left, and it is the same pane',
			).toBe(listPane);
			expect(
				tmux(
					'display-message',
					'-p',
					'-t',
					listPane,
					'#{pane_start_command}',
				).includes(stub),
			).toBe(true);
			await waitForAttachedClient();
		};

		expect(await restartRepo('itest', deps), printed.join('\n')).toStrictEqual({
			kind: 'restarted',
		});
		await assertRestarted();

		addViewers();
		expect(
			await Promise.all([
				restartRepo('itest', deps),
				restartRepo('itest', deps),
			]),
			printed.join('\n'),
		).toStrictEqual([{kind: 'restarted'}, {kind: 'restarted'}]);
		await assertRestarted();

		expect(
			printed.filter(line =>
				/^pappardelle-itest is running .*stub-tui\.mjs \(stub\)$/.test(line),
			).length,
		).toBe(3);
		expect(innerCalls).toStrictEqual([]);
	},
);
