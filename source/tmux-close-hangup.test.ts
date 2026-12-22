// Closing a space on tmux, and ending the server under it, against a real tmux
// server on its own socket, never the user's servers.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {expect} from 'bun:test';
import {testTmuxState} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {buildAgentResumeCommand, buildShellLaunchArgs} from './agent-launch.ts';
import {DEFAULT_RESOLVED_AGENT_PROFILE} from './config.ts';
import {hangUpSession} from './process-tree.ts';
import {runProcess, stdoutOf} from './subprocess.ts';
import {tmuxResult} from './tmux-result.ts';
import {killSpaceSessions} from './tmux.ts';

/**
 * A space's agent session on a tmux server of its own, its agent started by
 * the launch shell as a space's is: `agent --continue || agent`.
 */
async function startAgentSession() {
	const dir = tempDir('pappardelle-close-hangup-');
	const socket = path.join(dir, 'socket');
	const log = path.join(dir, 'launches');
	const agent = path.join(dir, 'agent');
	// Ends on the hangup by signal, as an agent does.
	fs.writeFileSync(agent, `#!/bin/sh\necho "$*" >> '${log}'\nexec sleep 60\n`, {
		mode: 0o755,
	});
	const tmuxOnSocket = async (args: readonly string[]) =>
		runProcess('tmux', ['-S', socket, ...args], {
			env: {...process.env, TMUX: ''},
			timeoutMs: 5000,
		});
	const tmux = async (...args: string[]) =>
		stdoutOf('tmux', args, await tmuxOnSocket(args));
	teardown(async () => {
		try {
			await tmux('kill-server');
		} catch {}
		spawnSync('pkill', ['-f', agent]);
	});

	const state = await testTmuxState();
	await state.daos.spaceIdentities.record({
		repo: state.repo,
		key: 'STA-1',
		worktreePath: dir,
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: 'agent-STA-1',
			companionSession: 'companion-STA-1',
		},
	});
	// The fallback is bash's: zsh hangs up the whole chain.
	const shell = process.env['SHELL'];
	process.env['SHELL'] = '/bin/bash';
	teardown(() => {
		process.env['SHELL'] = shell;
	});
	const launch = buildShellLaunchArgs(
		buildAgentResumeCommand('STA-1', false, {
			...DEFAULT_RESOLVED_AGENT_PROFILE,
			command: agent,
		}),
	);
	await tmux(
		'-f',
		'/dev/null',
		'new-session',
		'-d',
		'-s',
		'agent-STA-1',
		...launch,
	);
	const launches = () =>
		fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
	for (let attempt = 0; attempt < 200 && launches().length === 0; attempt++)
		await delay(50);
	expect(launches()).toEqual(['--name STA-1 --continue']);
	return {tmux, tmuxOnSocket, launches, spaces: state.spaces};
}

tmuxTest(
	'closing a space ends the agent without starting it again fresh',
	async () => {
		const {tmuxOnSocket, launches, spaces} = await startAgentSession();
		expect(
			await killSpaceSessions(spaces, 'STA-1', {
				run: async args => tmuxResult(await tmuxOnSocket(args.slice(2))),
			}),
		).toEqual({kind: 'killed'});
		await delay(1000);
		expect(launches()).toEqual(['--name STA-1 --continue']);
	},
);

// `restart --hard`, or a kill-server by hand.
tmuxTest(
	'ending the server ends the agent without starting it again fresh',
	async () => {
		const {tmux, launches} = await startAgentSession();
		await tmux('kill-server');
		await delay(1000);
		expect(launches()).toEqual(['--name STA-1 --continue']);
	},
);

// A loaded machine can stop the TUI between any two of the signals.
tmuxTest(
	'a session hung up one process at a time does not start the agent again fresh',
	async () => {
		const {tmux, launches} = await startAgentSession();
		const panePid = await tmux(
			'display-message',
			'-p',
			'-t',
			'=agent-STA-1:',
			'#{pane_pid}',
		);
		await hangUpSession(Number(panePid), (pid, signal) => {
			process.kill(pid, signal);
			Bun.sleepSync(300);
		});
		await delay(1000);
		expect(launches()).toEqual(['--name STA-1 --continue']);
	},
);
