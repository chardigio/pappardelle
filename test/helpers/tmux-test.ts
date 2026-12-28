import {spawnSync} from 'node:child_process';
import {test} from 'bun:test';
import {runProcess, runProcessSync} from '../../source/subprocess.ts';
import {tmuxResult, tmuxStdout} from '../../source/tmux-result.ts';
import type {AsyncTmuxRunner, OuterTmuxRunner} from '../../source/tmux.ts';

export const hasTmux = spawnSync('tmux', ['-V']).status === 0;

/** A test that needs a tmux binary, skipped on a machine without one. */
export const tmuxTest = hasTmux ? test : test.skip;

/** Runs tmux on a private server at `socket`, with `conf` as its config. */
export function tmuxOn(socket: string, conf = '/dev/null') {
	return (...args: string[]) =>
		spawnSync('tmux', ['-S', socket, '-f', conf, ...args], {encoding: 'utf8'});
}

// Read at each call: a test may set the environment after making its runner.
const outsideTmux = () => ({...process.env, TMUX: ''});

/** The runner source/tmux.ts takes, on a private server at `socket`. */
export function tmuxRunnerOn(
	socket: string,
	options: {env?: NodeJS.ProcessEnv; timeoutMs?: number} = {},
): AsyncTmuxRunner {
	return async args =>
		tmuxResult(
			await runProcess('tmux', ['-S', socket, ...args], {
				env: options.env ?? outsideTmux(),
				timeoutMs: options.timeoutMs ?? 5000,
			}),
		);
}

/** The blocking `tmuxRunnerOn`. */
export function syncTmuxRunnerOn(socket: string): OuterTmuxRunner {
	return args =>
		tmuxResult(
			runProcessSync('tmux', ['-S', socket, ...args], {
				env: outsideTmux(),
				timeoutMs: 5000,
			}),
		);
}

/** What tmux prints on a private server at `socket`. Throws when it fails. */
export function tmuxStdoutOn(socket: string) {
	const run = syncTmuxRunnerOn(socket);
	return (...args: string[]) => tmuxStdout(args, run(args)).trim();
}
