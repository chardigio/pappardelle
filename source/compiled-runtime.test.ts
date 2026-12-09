import {Buffer} from 'node:buffer';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {PTY_SHIM_LIBRARY} from './pty-shim.ts';
import {stripHostPappardelleEnv} from '../test/helpers/env.ts';
import {killProcessesNaming} from '../test/helpers/processes.ts';
import {until} from '../test/helpers/wait.ts';

const project = path.resolve(import.meta.dirname, '..');

test('relocated executable renders and exits without Bun, Node, or node_modules', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pappa-exe-'));
	const install = path.join(root, 'install with spaces');
	const home = path.join(root, 'home');
	const repo = path.join(home, 'repo');
	const bin = path.join(root, 'tools');
	for (const dir of [path.join(install, 'dist'), repo, bin])
		fs.mkdirSync(dir, {recursive: true});
	const executable = path.join(install, 'dist/pappardelle');
	fs.copyFileSync(
		path.join(project, 'dist/pappardelle'),
		executable,
		fs.constants.COPYFILE_FICLONE,
	);
	fs.copyFileSync(
		path.join(project, 'dist', PTY_SHIM_LIBRARY),
		path.join(install, 'dist', PTY_SHIM_LIBRARY),
	);
	fs.copyFileSync(
		path.join(project, 'package.json'),
		path.join(install, 'package.json'),
	);
	const git = execFileSync('which', ['git'], {encoding: 'utf8'}).trim();
	const tmux = execFileSync('which', ['tmux'], {encoding: 'utf8'}).trim();
	fs.symlinkSync(git, path.join(bin, 'git'));
	fs.symlinkSync(tmux, path.join(bin, 'tmux'));
	// The graphics proxy sets its terminal's modes with stty.
	fs.symlinkSync(
		execFileSync('which', ['stty'], {encoding: 'utf8'}).trim(),
		path.join(bin, 'stty'),
	);
	execFileSync(git, ['init', '-q', '-b', 'main', repo]);
	fs.writeFileSync(
		path.join(repo, '.pappardelle.yml'),
		'version: 1\nissue_tracker:\n  provider: beads\nprofiles: {}\n',
	);
	const env = {
		...stripHostPappardelleEnv(),
		HOME: home,
		PATH: bin,
		SHELL: '/bin/sh',
		// The executable unpacks its native libraries here and never removes
		// them.
		TMPDIR: root,
		TERM: 'xterm-256color',
	};
	const socket = path.join(root, 'socket');
	const runTmux = (...args: string[]) =>
		execFileSync(tmux, ['-S', socket, ...args], {
			env,
			encoding: 'utf8',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	teardown(() => {
		spawnSync(tmux, ['-S', socket, 'kill-server'], {env, stdio: 'ignore'});
		// The TUI started a status daemon that outlives it.
		killProcessesNaming(path.join(home, '.pappardelle', 'status-1.sock'));
		fs.rmSync(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 50,
		});
	});
	const version = execFileSync(executable, ['--version'], {
		env,
		cwd: repo,
		encoding: 'utf8',
	}).trim();
	expect(version).toBe(
		JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'))
			.version,
	);
	expect(
		spawnSync(executable, ['--internal-status-monitor'], {env, cwd: repo})
			.status,
	).toBe(1);
	const malformedPane = Buffer.from('notjson').toString('base64');
	const crash = spawnSync(
		executable,
		[
			'--internal-status-monitor',
			'watch',
			'r',
			'k',
			malformedPane,
			root,
			'',
			path.join(root, 'status-1.sock'),
		],
		{env, cwd: repo, encoding: 'utf8'},
	);
	expect(crash.status).toBe(1);
	expect(crash.stderr).toMatch(
		/at .*source\/program-status-monitor-cli\.ts:\d+:\d+/,
	);
	runTmux(
		'new-session',
		'-d',
		'-s',
		'pty',
		'-x',
		'80',
		'-y',
		'24',
		'-c',
		repo,
		executable,
		'--internal-graphics-proxy',
		'--',
		'/bin/sh',
		'-c',
		'stty size; read line; echo "got $line"; read line',
	);
	const ptyFrame = () => runTmux('capture-pane', '-p', '-t', '=pty:');
	await until(() => ptyFrame().includes('24 80'), {frame: ptyFrame});
	runTmux('send-keys', '-t', '=pty:', 'typed', 'Enter');
	await until(() => ptyFrame().includes('got typed'), {frame: ptyFrame});
	runTmux('send-keys', '-t', '=pty:', 'Enter');
	await until(
		() =>
			spawnSync(tmux, ['-S', socket, 'has-session', '-t', '=pty'], {env})
				.status !== 0,
		{frame: ptyFrame},
	);
	runTmux(
		'new-session',
		'-d',
		'-s',
		'test',
		'-x',
		'80',
		'-y',
		'24',
		'-c',
		repo,
		executable,
		'--no-layout',
	);
	const frame = () => runTmux('capture-pane', '-p', '-t', '=test:');
	await until(() => frame().includes('main'), {frame});
	expect(frame().includes('repo')).toBe(true);
	runTmux('send-keys', '-t', '=test:', '?');
	await until(() => frame().includes('Keyboard Shortcuts'), {frame});
	runTmux('send-keys', '-t', '=test:', 'Escape');
	await until(() => !frame().includes('Keyboard Shortcuts'), {frame});
	runTmux('send-keys', '-t', '=test:', 'q');
	await until(
		() =>
			spawnSync(tmux, ['-S', socket, 'has-session', '-t', '=test'], {env})
				.status !== 0,
		{frame},
	);
	fs.rmSync(path.join(install, 'dist', PTY_SHIM_LIBRARY));
	runTmux(
		'new-session',
		'-d',
		'-s',
		'noshim',
		'-x',
		'80',
		'-y',
		'24',
		executable,
		'--internal-graphics-proxy',
		'--',
		'/bin/sh',
		'-c',
		'echo started',
	);
	const failure = () => runTmux('capture-pane', '-p', '-J', '-t', '=noshim:');
	await until(() => failure().includes('Press a key to close it.'), {
		frame: failure,
	});
	expect(failure()).toContain(
		'Pappardelle could not start this pane: Failed to open library',
	);
	expect(failure()).not.toContain('started');
	runTmux('send-keys', '-t', '=noshim:', 'x');
	await until(
		() =>
			spawnSync(tmux, ['-S', socket, 'has-session', '-t', '=noshim'], {env})
				.status !== 0,
		{frame: failure},
	);
});
