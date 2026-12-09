// `pappardelle companion` over the herdr-core runtime, on a fake core.
import {expect, test} from 'bun:test';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {testState} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {runCompanionCommand} from './companion-command.ts';
import {windowCompanionWidth} from './herdr/host-common.ts';
import {herdrRuntime} from './herdr/runtime.ts';

const SPACE = {repo: 'r', key: 'K-1'};

/** A space whose companion runs under herdr-core, and a TUI that shows every layout request. */
async function herdrCompanion() {
	setTestEnv('SHELL', '/bin/sh');
	const fake = await terminalCore();
	const runtime = herdrRuntime({
		core: fake.core,
		address: {socket: fake.socket, session: 'test', stateHome: '/state'},
		terminalId: null,
		launch: {backend: 'herdr', mainRepoRoot: () => undefined},
		events: () => fake.core,
	});
	await runtime.ensureCompanion(SPACE, {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {
				command: 'sleep 600',
				reportExit: false,
				cwd: tempDir('cc-'),
				env: {},
			},
		}),
	});
	const state = await testState({repo: SPACE.repo});
	await state.daos.tuiMarker.write({
		pid: process.pid,
		cliPath: '',
		sha: '',
		paneId: '',
		startedAt: 0,
		backendEnv: null,
	});
	const requests: string[] = [];
	const {companionRequests} = state.daos;
	teardown(
		companionRequests.watch(request => {
			requests.push(`${request.kind}:${request.space}`);
			void companionRequests.answer({id: request.id, result: 'applied'});
		}),
	);
	const out: string[] = [];
	const err: string[] = [];
	const run = async (argv: string[]) =>
		runCompanionCommand(argv, {
			resolveSpace: async flag => flag ?? SPACE.key,
			runtime: async () => ({
				repo: SPACE.repo,
				backend: 'herdr',
				panes: runtime.companionPanes,
				companionWidth: windowCompanionWidth('herdr'),
			}),
			daos: async () => state.daos,
			readStdin: async () => unreachable('no text on stdin'),
			out: text => out.push(text),
			err: text => err.push(text),
		});
	return {...fake, run, requests, out, err, widths: state.daos.companionWidths};
}

test('restarting main under herdr-core asks the TUI to show the new terminal', async () => {
	const companion = await herdrCompanion();
	expect(await companion.run(['run', '--pane', 'main', '--', 'htop'])).toBe(0);
	expect(companion.requests).toEqual(['layout:K-1']);
	expect(companion.out).toEqual([
		"Restarted main in K-1's companion; the TUI shows it",
	]);
});

test('text without Enter is refused under herdr-core, and nothing is typed', async () => {
	const companion = await herdrCompanion();
	expect(await companion.run(['keys', '--no-enter', '--', 'git status'])).toBe(
		1,
	);
	expect(companion.err).toEqual([
		'Nothing typed: typing into a companion pane without Enter is not supported under backend: herdr',
	]);
	expect(companion.sent).toEqual([]);
});

test('a key hc cannot type is refused, and the keys before it are not pressed', async () => {
	const companion = await herdrCompanion();
	expect(await companion.run(['keys', '--keys', 'q', '--keys', '~'])).toBe(1);
	expect(companion.err).toEqual([
		'Nothing typed: the key ~ is not supported under backend: herdr',
	]);
	expect(companion.pressed).toEqual([]);
});

test('list says herdr-core cannot tell whether a pane is shown, and names no pane id', async () => {
	const companion = await herdrCompanion();
	expect(await companion.run(['list', '--json'])).toBe(0);
	expect(JSON.parse(companion.out[0]!)).toEqual([
		{
			name: 'main',
			split: null,
			size: null,
			command: 'sleep',
			width: null,
			height: null,
			shown: 'unknown',
		},
	]);
});

test('companion width is refused under a herdr backend, and no width is stored', async () => {
	const companion = await herdrCompanion();
	expect(await companion.run(['width', '60'])).toBe(1);
	expect(companion.err).toEqual([
		"Nothing stored: the companion column width is the window's under backend: herdr",
	]);
	expect(companion.widths.get(SPACE.key)).toBe(null);
	expect(companion.requests).toEqual([]);
});
