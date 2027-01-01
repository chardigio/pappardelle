import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {testSocketPath} from '../test/helpers/status-daemon.ts';
import {until} from '../test/helpers/wait.ts';
import type {StoredClaudeStatus} from './claude-status.ts';
import {isPidAlive} from './file-lock.ts';
import {statusSocketPath} from './state-db.ts';
import {spawnStatusDaemon} from './status-client.ts';

const execute = promisify(execFile);
const daosModule = path.join(import.meta.dir, 'state-daos.ts');
const hooks = path.join(import.meta.dir, '../plugins/pappardelle/hooks');

// The whole path of a status change, each part in its own process as in
// production: the Python hook under its launcher, the daemon, and a reader.
test('a hook event sent to a running daemon reaches a watch in another process', async () => {
	const stateDir = path.dirname(testSocketPath());
	const socketPath = statusSocketPath(stateDir);
	// Nothing of the session these tests run in: its variables name the
	// developer's own space.
	const env = {
		PATH: process.env['PATH'],
		// tmux falls back to the live tmux directory without it.
		TMUX_TMPDIR: process.env['TMUX_TMPDIR'],
		HOME: stateDir,
		PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
	};
	const daemon = spawnStatusDaemon(socketPath, env)!;
	teardown(() => {
		if (isPidAlive(daemon)) process.kill(daemon, 'SIGKILL');
	});
	await until(() => fs.existsSync(socketPath), {
		what: 'the daemon to listen',
		timeoutMs: 30_000,
	});

	const watcher = spawn(
		process.execPath,
		[
			'-e',
			`
			import {createStateDaos} from ${JSON.stringify(daosModule)};
import {prepareStateDb} from ${JSON.stringify(new URL('state-prepare.ts', import.meta.url).href)};
			await prepareStateDb({stateDir: process.argv[1]});
			const {claudeStatus} = createStateDaos({
				repo: 'repo',
				stateDir: process.argv[1],
			});
			claudeStatus.watch(async statusKey => {
				const stored = await claudeStatus.readState(statusKey);
				console.log(JSON.stringify({statusKey, stored}));
				process.exit(0);
			});
			await claudeStatus.readState('repo-STA-1');
			console.log('watching');
			setTimeout(() => process.exit(1), 30_000);
			`,
			stateDir,
		],
		{env, stdio: ['ignore', 'pipe', 'inherit']},
	);
	teardown(() => watcher.kill('SIGKILL'));
	let printed = '';
	watcher.stdout.setEncoding('utf8').on('data', (text: string) => {
		printed += text;
	});
	const watcherClosed = once(watcher, 'close');
	await until(() => printed.includes('watching\n'), {
		what: 'the watcher to hold the daemon state',
		timeoutMs: 30_000,
	});

	const reporting = execute(
		path.join(hooks, 'run-python.sh'),
		[path.join(hooks, 'update-status.py')],
		{
			env: {...env, PAPPARDELLE_REPO: 'repo', PAPPARDELLE_SPACE: 'STA-1'},
		},
	);
	reporting.child.stdin!.end(
		JSON.stringify({
			hook_event_name: 'PreToolUse',
			tool_name: 'Bash',
			session_id: 'session-1',
			cwd: '/work/STA-1',
		}),
	);
	await reporting;

	await watcherClosed;
	const seen = JSON.parse(printed.split('\n')[1]!) as {
		statusKey: string;
		stored: StoredClaudeStatus;
	};
	expect(seen.statusKey).toBe('repo-STA-1');
	expect(seen.stored).toMatchObject({
		kind: 'state',
		state: {
			sessionId: 'session-1',
			workspaceName: 'repo-STA-1',
			status: 'running_tool',
			currentTool: 'Bash',
			event: 'PreToolUse',
			cwd: '/work/STA-1',
		},
	});
});
