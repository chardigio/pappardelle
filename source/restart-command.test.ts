import {test, expect} from 'bun:test';
import {
	hardRestart,
	restartRail,
	restartRepo,
	type RestartCommandDeps,
} from './restart-command.ts';
import {
	FAKE_CLI_PATH,
	FAKE_SHA,
	FAST,
	type FakeTuiBehavior,
	REFUSAL,
	fakeTuiTmux,
	tuiStateRoot,
} from '../test/helpers/fake-tui-tmux.ts';
import {RUNNING_AGENT} from '../test/helpers/agent-facts.ts';
import {idowIdentities} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {stateDaosByRepo} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {newSpaceIdentity, type SpaceIdentity} from './space-identity.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {OuterTmuxRunner} from './tmux.ts';
import {tmuxRailTools} from './tmux-rail-tools.ts';

type Harness = {
	deps: RestartCommandDeps;
	// Outer and inner tmux calls in the order they happened, tagged by server.
	calls: string[];
	detached: string[][][];
	attached: string[];
	printed: string[];
	confirmCalls: string[];
	/** What the repo's next TUI would start again. */
	taken: (repo: string) => Promise<string[]>;
};

async function harness(
	options: {
		sessions?: string[];
		behavior?: Record<string, FakeTuiBehavior>;
		repos?: string[];
		innerSessions?: string[] | null;
		currentSession?: string | null;
		onInnerServer?: boolean;
		inTmux?: boolean;
		isTTY?: boolean;
		confirmAnswer?: boolean;
		/** What tmux exits with when the restart attaches to the TUI. */
		attachStatus?: number;
		/** Each repo's open spaces, by repo. */
		spaces?: Record<string, string[]>;
		/** Stands for the identities of `spaces`. */
		identities?: SpaceIdentity[];
		/** The spaces whose agent runs. */
		running?: string[];
	} = {},
): Promise<Harness> {
	const {repoStateRoot, tuiMarker} = await tuiStateRoot(options.repos ?? []);

	const h: Harness = {
		calls: [],
		detached: [],
		attached: [],
		printed: [],
		confirmCalls: [],
		taken: async () => [],
		deps: undefined as unknown as RestartCommandDeps,
	};
	const outer = fakeTuiTmux({
		tuiMarker,
		sessions: options.sessions,
		behavior: options.behavior,
	});
	const tmux: OuterTmuxRunner = args => {
		h.calls.push(`outer ${args.join(' ')}`);
		return outer.tmux(args);
	};

	const innerTmux: OuterTmuxRunner = args => {
		h.calls.push(`inner ${args.join(' ')}`);
		if (args[0] === 'list-sessions') {
			return options.innerSessions === null
				? {status: 1, stdout: ''}
				: {
						status: 0,
						stdout: (options.innerSessions ?? []).join('\n') + '\n',
					};
		}

		return {status: options.innerSessions === null ? 1 : 0, stdout: ''};
	};

	const stateDir = tempDir('restart-state-');
	await prepareStateDb({stateDir});
	const daosFor = stateDaosByRepo({stateDir});
	h.taken = async repo => daosFor(repo).restoredSpaces.take();
	h.deps = {
		tmux,
		innerTmux,
		innerSocket: 'pappardelle_inner',
		repoStateRoot,
		knownRepos: async () => options.repos ?? [],
		tuiMarker,
		identities: repo =>
			options.identities
				? {list: () => ({kind: 'identities', identities: options.identities!})}
				: idowIdentities(repo, () => options.spaces?.[repo] ?? []),
		async agents() {
			h.calls.push('list-agents');
			return {
				kind: 'agents',
				facts: new Map(options.running?.map(key => [key, RUNNING_AGENT])),
			};
		},
		restoredSpaces: repo => ({
			async mark(keys) {
				if (keys.length > 0) h.calls.push(`mark ${repo} ${keys.join(' ')}`);
				await daosFor(repo).restoredSpaces.mark(keys);
			},
		}),
		launchCommand: COMMAND,
		cliPath: FAKE_CLI_PATH,
		timing: FAST,
		currentSession: async () => options.currentSession ?? null,
		onInnerServer: options.onInnerServer ?? false,
		inTmux: options.inTmux ?? true,
		attach(sessionName) {
			h.attached.push(sessionName);
			return options.attachStatus ?? 0;
		},
		runDetached(steps) {
			h.detached.push(steps);
		},
		isTTY: options.isTTY ?? false,
		async confirm(question) {
			h.confirmCalls.push(question);
			return options.confirmAnswer ?? false;
		},
		print(line) {
			h.printed.push(line);
		},
	};
	return h;
}

const COMMAND = "'/node' '/build/dist/cli.js'";

const restartOf = (pane: string) =>
	`outer kill-pane -a -t ${pane} ; respawn-pane -k -t ${pane} -c #{session_path} ${COMMAND}`;

/** `pappardelle restart` for repo `app` on the tmux backend. */
async function restart(h: Harness): Promise<number> {
	const railTools = tmuxRailTools({
		server: h.deps.tmux,
		restart: async () => restartRepo('app', h.deps),
		now: () => new Date(),
		sleep: Bun.sleep,
	});
	return restartRail({name: 'tmux', railTools}, h.deps.print);
}

// Calls that change a tmux server, as opposed to reading from one.
function mutations(h: Harness): string[] {
	return h.calls.filter(call => !/(^| )(list-|display-message)/.test(call));
}

// ============================================================================
// restart
// ============================================================================

test("restart reruns only this repo's TUI, on the build that ran the command", async () => {
	const h = await harness({
		sessions: ['pappardelle-app', 'pappardelle-web'],
		repos: ['app', 'web'],
	});

	expect(await restartRepo('app', h.deps)).toStrictEqual({kind: 'restarted'});
	expect(mutations(h)).toStrictEqual([restartOf('%0')]);
	expect(h.attached).toStrictEqual([]);
	expect(h.printed.at(-1)).toBe(
		`pappardelle-app is running ${FAKE_CLI_PATH} (${FAKE_SHA})`,
	);
});

test('restart never talks to the inner server', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		onInnerServer: true,
	});

	expect(await restartRepo('app', h.deps)).toStrictEqual({kind: 'restarted'});
	expect(h.calls.filter(call => call.startsWith('inner'))).toStrictEqual([]);
	expect(h.detached).toStrictEqual([]);
});

test('restart from a plain terminal attaches to the restarted TUI', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		inTmux: false,
		isTTY: true,
	});

	await restartRepo('app', h.deps);

	expect(h.attached).toStrictEqual(['pappardelle-app']);
});

test('restart fails and says so when attaching to the restarted TUI fails', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		inTmux: false,
		isTTY: true,
		attachStatus: 1,
	});

	expect(await restart(h)).toBe(1);
	expect(h.printed.at(-1)).toBe(
		'Restarted pappardelle-app, but tmux attach exited 1',
	);
});

test('restart without a terminal confirms the TUI and skips attaching', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		inTmux: false,
		isTTY: false,
	});

	expect(await restartRepo('app', h.deps)).toStrictEqual({kind: 'restarted'});
	expect(h.attached).toStrictEqual([]);
});

test('restart with no TUI running launches nothing', async () => {
	const h = await harness({
		sessions: ['pappardelle-web'],
		repos: ['app', 'web'],
		inTmux: false,
	});

	expect(await restartRepo('app', h.deps)).toStrictEqual({kind: 'restarted'});
	expect(mutations(h)).toStrictEqual([]);
	expect(h.attached).toStrictEqual([]);
	expect(
		h.printed.at(-1)!.startsWith('No running Pappardelle TUI for app'),
	).toBe(true);
});

for (const [name, behavior, message] of [
	['tmux refuses', 'refused', `Couldn't restart pappardelle-app: ${REFUSAL}`],
	[
		'the TUI comes up on another build',
		{cliPath: '/old/dist/cli.js'},
		`pappardelle-app is running /old/dist/cli.js, not ${FAKE_CLI_PATH}`,
	],
	[
		'the TUI exits during startup',
		'exits',
		'pappardelle-app exited during startup; see ~/.pappardelle/logs',
	],
	[
		'the TUI never reports ready',
		'silent',
		'pappardelle-app did not report ready within 0s',
	],
] as const) {
	test(`restart fails and says why when ${name}`, async () => {
		const h = await harness({
			sessions: ['pappardelle-app'],
			repos: ['app'],
			behavior: {'pappardelle-app': behavior},
			inTmux: false,
		});

		expect(await restart(h)).toBe(1);
		expect(
			h.printed.filter(line => !line.startsWith('Restarting')),
		).toStrictEqual([message]);
		expect(h.attached).toStrictEqual([]);
	});
}

// ============================================================================
// restart --hard
// ============================================================================

test('--hard --yes kills the inner server before restarting every TUI', async () => {
	const h = await harness({
		sessions: ['pappardelle-app', 'pappardelle-web'],
		repos: ['app', 'web'],
		innerSessions: ['claude-app-STA-1'],
		currentSession: 'pappardelle-app',
	});

	expect(await hardRestart(true, h.deps)).toBe(0);
	expect(mutations(h)).toStrictEqual([
		'inner kill-server',
		restartOf('%1'),
		restartOf('%0'),
	]);
});

test("--hard records the spaces whose sessions it ends, for each repo's next TUI", async () => {
	const sessionsOf = (repo: string, key: string) => {
		const listed = idowIdentities(repo, () => [key]).list();
		if (listed.kind !== 'identities') throw new Error('unreadable');
		return listed.identities[0]!.tmux;
	};
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app', 'web'],
		spaces: {app: ['STA-1', 'STA-2'], web: ['WEB-1']},
		innerSessions: [
			sessionsOf('app', 'STA-1').agentSession,
			sessionsOf('web', 'WEB-1').companionSession,
			'stray',
		],
	});

	expect(await hardRestart(true, h.deps)).toBe(0);
	expect(mutations(h).slice(0, 3)).toStrictEqual([
		'mark app STA-1',
		'mark web WEB-1',
		'inner kill-server',
	]);
	expect(await h.taken('app')).toStrictEqual(['STA-1']);
	expect(await h.taken('web')).toStrictEqual(['WEB-1']);
	expect(await h.taken('app')).toStrictEqual([]);
});

test('--hard records a partner agent that runs and not one that was stopped', async () => {
	const identities = [
		[MAIN_WORKTREE_KEY, '/app'],
		['bot', '/app'],
		['stopped', '/app'],
		['STA-1', '/w/STA-1'],
	].map(([key, worktreePath]) =>
		newSpaceIdentity({
			repo: 'app',
			key: key!,
			worktreePath: worktreePath!,
			socket: 'inner',
		}),
	);
	const h = await harness({
		repos: ['app'],
		identities,
		running: ['bot'],
		innerSessions: identities.map(({tmux}) => tmux.companionSession),
	});

	expect(await hardRestart(true, h.deps)).toBe(0);
	const taken = await h.taken('app');
	expect(taken.sort()).toStrictEqual(['STA-1', 'bot', MAIN_WORKTREE_KEY]);
	// Afterwards every agent would read as stopped.
	expect(h.calls.indexOf('list-agents')).toBeLessThan(
		h.calls.indexOf('inner kill-server'),
	);
});

test('--hard fails when a TUI is not confirmed running afterwards', async () => {
	const h = await harness({
		sessions: ['pappardelle-app', 'pappardelle-web'],
		repos: ['app', 'web'],
		behavior: {'pappardelle-web': 'silent'},
	});

	expect(await hardRestart(true, h.deps)).toBe(1);
	expect(
		h.printed.some(line => line.startsWith('pappardelle-app is running')),
	).toBe(true);
});

test('--hard asks on a TTY and does nothing when declined', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		innerSessions: ['claude-app-STA-1', 'companion-app-STA-1'],
		isTTY: true,
		confirmAnswer: false,
	});

	expect(await hardRestart(false, h.deps)).toBe(0);
	expect(h.confirmCalls[0]!.startsWith('End 2 agent/companion sessions')).toBe(
		true,
	);
	expect(h.confirmCalls[0]!.includes('pappardelle-app')).toBe(true);
	expect(mutations(h)).toStrictEqual([]);
});

test('--hard with no TUIs running only mentions the agent sessions', async () => {
	const h = await harness({innerSessions: ['claude-app-STA-1'], isTTY: true});

	await hardRestart(false, h.deps);

	expect(h.confirmCalls[0]).toBe(
		'End 1 agent/companion session (agents resume their conversations)? [y/N] ',
	);
});

test('--hard without a TTY or --yes refuses', async () => {
	const h = await harness({sessions: ['pappardelle-app'], repos: ['app']});

	expect(await hardRestart(false, h.deps)).toBe(1);
	expect(h.confirmCalls).toStrictEqual([]);
	expect(mutations(h)).toStrictEqual([]);
});

test('--hard from a claude pane hands the kill and restarts to a detached child, kill first', async () => {
	const h = await harness({
		sessions: ['pappardelle-app', 'pappardelle-web'],
		repos: ['app', 'web'],
		onInnerServer: true,
	});

	expect(await hardRestart(true, h.deps)).toBe(0);
	expect(mutations(h)).toStrictEqual([]);
	const restart = (pane: string) => [
		'kill-pane',
		'-a',
		'-t',
		pane,
		';',
		'respawn-pane',
		'-k',
		'-t',
		pane,
		'-c',
		'#{session_path}',
		COMMAND,
	];
	expect(h.detached).toStrictEqual([
		[['-L', 'pappardelle_inner', 'kill-server'], restart('%0'), restart('%1')],
	]);
});

test('--hard with no inner server still restarts the TUIs', async () => {
	const h = await harness({
		sessions: ['pappardelle-app'],
		repos: ['app'],
		innerSessions: null,
	});

	expect(await hardRestart(true, h.deps)).toBe(0);
	expect(mutations(h).includes(restartOf('%0'))).toBe(true);
});

test('pappardelle restart under a backend with no rail tools exits 1 and says why', async () => {
	const printed: string[] = [];
	const status = await restartRail({name: 'herdr-app', railTools: null}, line =>
		printed.push(line),
	);

	expect(status).toBe(1);
	expect(printed).toEqual([
		'pappardelle restart is not supported under backend: herdr-app',
	]);
});
