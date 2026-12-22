// Tests for the tmux synchronized-output (DEC 2026) opt-in that stops the TUI
// flickering while you type.
//
// Root cause, established by measurement against a real captured tmux client
// (`script -q ... tmux attach`): tmux only wraps a redraw in `ESC [ ? 2026 h/l`
// when it believes the client's terminal supports Sync, and it infers that from
// the client's TERM. Pappardelle's clients routinely report `tmux-256color`
// (nested tmux is this app's normal shape; the claude and companion panes each
// host a `tmux -L pappardelle_inner attach`), which advertises no Sync. With
// `terminal-features` left at tmux's defaults a typing burst produced 0
// synchronized updates downstream; with `*:Sync` appended the same burst
// produced 11. Unbatched repaints let the outer terminal present a half-drawn
// frame, which is the flicker.
//
// The whole fix is one option, and getting `-ga` wrong silently reintroduces
// the bug or destroys the user's config.
import {execFile} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {
	SYNC_TERMINAL_FEATURE,
	enableInnerSynchronizedOutput,
	synchronizedOutputArgs,
} from './tmux.ts';
import {answering} from '../test/helpers/process-outcome.ts';

const exec = promisify(execFile);
const __dirname = import.meta.dir;
const TMUX_SOURCE = readFileSync(join(__dirname, 'tmux.ts'), 'utf-8');

test('appends rather than assigns, so user-configured features survive', () => {
	// `set -g` would replace the whole option and silently drop whatever the
	// user configured in ~/.tmux.conf. `-a` with a leading comma is tmux's
	// documented way to add an array entry instead of concatenating onto the
	// last one.
	const [command, flag, , whenPresent, whenAbsent] = synchronizedOutputArgs();
	expect([command, flag]).toStrictEqual(['if-shell', '-F']);
	expect(whenPresent).toBe('');
	expect(whenAbsent).toBe(
		`set-option -ga terminal-features ',${SYNC_TERMINAL_FEATURE}'`,
	);
});

test('the inner-socket call keeps the -L flag', async () => {
	const calls: string[][] = [];
	await enableInnerSynchronizedOutput(
		'pappardelle_inner',
		answering(async args => {
			calls.push(args);
			return '';
		}),
	);

	expect(calls).toStrictEqual([
		['-L', 'pappardelle_inner', ...synchronizedOutputArgs()],
	]);
});

test('a failing tmux never breaks layout setup', async () => {
	// This runs inside setupPappardellLayout. Synchronized output is a rendering
	// nicety; an old tmux that rejects the option must not cost the user their
	// panes.
	expect(
		await enableInnerSynchronizedOutput('pappardelle_inner', async () => {
			throw new Error('tmux not found');
		}),
	).toBeUndefined();
});

tmuxTest(
	'real tmux adds the feature once, and only a whole entry counts as present',
	async () => {
		// `terminal-features` is server-scope, so an unguarded append piles on
		// another copy with every launch against a long-lived server: 19 `*:Sync`
		// entries were observed on a live pappardelle_inner socket. `*:Sync` must
		// match a whole array entry, because `foo*:Sync` is the same feature on a
		// different terminal pattern.
		const dir = mkdtempSync(join(tmpdir(), 'papp-sync-'));
		const socket = join(dir, 'server');
		const run = async (args: string[]) => {
			const {stdout} = await exec('tmux', ['-S', socket, ...args], {
				env: {...process.env, TMUX: ''},
				timeout: 5000,
			});
			return stdout;
		};
		teardown(async () => {
			try {
				await exec('tmux', ['-S', socket, 'kill-server']);
			} catch {}

			rmSync(dir, {recursive: true, force: true});
		});
		await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'fixture']);
		await run([
			'set-option',
			'-ga',
			'terminal-features',
			',xterm*:SyncSomething,foo*:Sync',
		]);
		const entries = async () => {
			const features = await run(['show-options', '-gqv', 'terminal-features']);
			return features
				.split('\n')
				.filter(line => line.trim() === SYNC_TERMINAL_FEATURE).length;
		};

		expect(await entries()).toBe(0);
		await run(synchronizedOutputArgs());
		expect(await entries()).toBe(1);
		await run(synchronizedOutputArgs());
		expect(await entries()).toBe(1);
	},
);

test('setupPappardellLayout enables synchronized output on both sockets', () => {
	// The option is server-scope and only needs setting once per run, so it
	// piggybacks on layout setup alongside the other tmux set-options. Pinning
	// the call sites keeps them from being dropped in a future refactor of that
	// function, which would bring the flicker back with no test failing.
	const layoutBody = TMUX_SOURCE.slice(
		TMUX_SOURCE.indexOf('export async function setupPappardellLayout'),
	);
	for (const call of [
		'...synchronizedOutputArgs()',
		'enableInnerSynchronizedOutput(viewer.spaces.innerSocket)',
	])
		expect(layoutBody.indexOf(call)).not.toBe(-1);
});
