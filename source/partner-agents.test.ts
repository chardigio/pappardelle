import {test, expect} from 'bun:test';
import {
	buildAttachCommand,
	buildPartnerLaunchCommand,
	findPartnerAgent,
	heldPartners,
	keptSessionKeys,
	listPartnerAgents,
	partnerAgentProfile,
	partnerAgentRows,
	partnerLaunchKey,
	partnerMemoryDir,
	recordPartnerIdentities,
	resolvePartnerLaunch,
	sharesOpencodeDirectory,
} from './partner-agents.ts';
import type {PappardelleConfig, ResolvedAgentProfile} from './config.ts';
import type {Stations} from './station.ts';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {testState} from '../test/helpers/state.ts';

test('no agents key lists nothing (off by default)', () => {
	expect(listPartnerAgents({})).toEqual([]);
});

test('listPartnerAgents keeps config order', () => {
	const agents = listPartnerAgents({
		agents: {
			trotbot: {emoji: '🐴', attach: {socket: 'trotbot', session: 'trotbot'}},
			reviewer: {agent_profile: 'codex'},
		},
	});
	expect(agents.map(agent => agent.name)).toEqual(['trotbot', 'reviewer']);
	expect(agents[0]!.emoji).toBe('🐴');
});

test('buildAttachCommand attaches a nested client and retries while the bot is down', () => {
	expect(
		buildAttachCommand('trotbot', {socket: 'trotbot', session: 'trotbot'}),
	).toBe(
		"t=tmux; while :; do env -u TMUX \"$t\" -L trotbot attach-session -f ignore-size -t '=trotbot' 2>/dev/null || { printf '\\033[2J\\033[H%s\\n' 'trotbot is not running (tmux -L trotbot has no session trotbot). Retrying every 5s; Ctrl-C stops.'; sleep 5; }; done",
	);
});

test('buildAttachCommand uses -S for a socket path and quotes values', () => {
	const command = buildAttachCommand('bot', {
		socket: '/tmp/my sock',
		session: "it's",
	});
	expect(
		command.includes(
			"\"$t\" -S '/tmp/my sock' attach-session -f ignore-size -t '=it'\\''s'",
		),
	).toBe(true);
});

const CLAUDE: ResolvedAgentProfile = {
	name: 'claude',
	command: 'claude',
	args: '',
	resumeArgs: '--resume {session_id}',
	isClaude: true,
	model: '',
	effort: '',
	modelArgs: '--model {model}',
	effortArgs: '--effort {effort}',
	mode: '',
	extraArgs: [],
	skillPrefix: '/',
	rulesArgs: [],
	env: {},
};

test("buildAttachCommand uses the server's own tmux binary, else the one on PATH", () => {
	const command = buildAttachCommand(
		'bot',
		{socket: 'bot', session: 'bot', tmux: '~/libexec/bot-tmux'},
		'/home/me',
	);
	expect(
		command.startsWith(
			't=\'/home/me/libexec/bot-tmux\'; [ -x "$t" ] || t=tmux; while :;',
		),
	).toBe(true);
});

test('buildAttachCommand lets the viewer size the window only when asked', () => {
	const command = buildAttachCommand('bot', {
		socket: 'bot',
		session: 'bot',
		resize: true,
	});
	expect(command.includes('ignore-size')).toBe(false);
});

test('first launch is fresh, never --continue (main repo root is the sous-chef dir)', () => {
	const command = buildPartnerLaunchCommand('reviewer', CLAUDE, {
		skipPermissions: false,
	});
	expect(command).toBe('claude --name reviewer');
	expect(command.includes('--continue')).toBe(false);
});

test('first launch passes the initialization command as the prompt', () => {
	expect(
		buildPartnerLaunchCommand('reviewer', CLAUDE, {
			skipPermissions: true,
			initializationCommand: 'review-queue',
		}),
	).toBe(
		"claude --dangerously-skip-permissions --name reviewer '/review-queue'",
	);
});

test('a recorded session resumes by id and falls back to a fresh launch', () => {
	expect(
		buildPartnerLaunchCommand('reviewer', CLAUDE, {
			skipPermissions: false,
			sessionId: 'abc-123',
			initializationCommand: '/review-queue',
		}),
	).toBe(
		"claude --name reviewer --resume abc-123 || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || claude --name reviewer '/review-queue'",
	);
});

test('the instructions file is in the prompt of a fresh launch and of a resume', () => {
	const read =
		'Read your standing instructions in agents/reviewer.md before anything else, and follow them.';
	const launch = (options: {
		initializationCommand?: string;
		sessionId?: string;
	}) =>
		buildPartnerLaunchCommand('reviewer', CLAUDE, {
			skipPermissions: false,
			instructionsFile: 'agents/reviewer.md',
			...options,
		});
	expect(launch({})).toBe(`claude --name reviewer '${read}'`);
	const [resume, , fresh] = launch({
		sessionId: 'abc-123',
		initializationCommand: 'review-queue',
	}).split(' || ');
	expect(resume).toBe(`claude --name reviewer --resume abc-123 '${read}'`);
	expect(fresh).toBe(`claude --name reviewer '/review-queue ${read}'`);
});

test('a non-claude agent uses its prompt_args and gets no --name', () => {
	const agy: ResolvedAgentProfile = {
		...CLAUDE,
		name: 'agy',
		command: 'agy',
		isClaude: false,
		resumeArgs: undefined,
		promptArgs: '-i {prompt}',
		skillPrefix: '$',
	};
	expect(
		buildPartnerLaunchCommand('scribe', agy, {
			skipPermissions: true,
			initializationCommand: 'notes',
		}),
	).toBe("agy -i '$notes'");
});

/** Children of partners, by child key, with the spaces that are open and starting. */
const kitchen = (
	children: Record<string, string>,
	open: string[],
	starting: string[] = [],
): Stations => ({
	open: new Set(open),
	starting: new Set(starting),
	parents: new Map(
		Object.entries(children).map(([key, parent]) => [
			key,
			{key, parent, kind: 'partner'},
		]),
	),
});

test('keptSessionKeys keeps partner sessions from the startup reaper', () => {
	const none = kitchen({}, []);
	expect([
		...keptSessionKeys(['STA-1'], {agents: {trotbot: {}}}, none, new Set()),
	]).toEqual(['STA-1', 'trotbot']);
	expect([...keptSessionKeys(['STA-1'], null, none, new Set())]).toEqual([
		'STA-1',
	]);
});

test('keptSessionKeys keeps a removed partner with a child only when its session names are stored', () => {
	const stations = kitchen({'STA-1': 'trotbot'}, ['STA-1']);
	expect([
		...keptSessionKeys(['STA-1'], {agents: {}}, stations, new Set(['trotbot'])),
	]).toEqual(['STA-1', 'trotbot']);
	expect([
		...keptSessionKeys(['STA-1'], {agents: {}}, stations, new Set()),
	]).toEqual(['STA-1']);
});

test('a partner taken out of agents: is held while a child is open or starting', () => {
	expect(
		heldPartners({agents: {}}, kitchen({'STA-1': 'bot'}, ['STA-1'])),
	).toEqual(['bot']);
	expect(
		heldPartners({agents: {}}, kitchen({'STA-1': 'bot'}, [], ['STA-1'])),
	).toEqual(['bot']);
});

test('a removed partner whose children all closed is not held', () => {
	expect(heldPartners({agents: {}}, kitchen({'STA-1': 'bot'}, []))).toEqual([]);
});

test('a configured partner is never held, nor a space parent', () => {
	expect(
		heldPartners({agents: {bot: {}}}, kitchen({'STA-1': 'bot'}, ['STA-1'])),
	).toEqual([]);
	const spaceChild: Stations = {
		open: new Set(['STA-1', 'STA-2']),
		starting: new Set(),
		parents: new Map([
			[
				'STA-2',
				{key: 'STA-2', parent: 'STA-1', kind: 'space', baseBranch: 'b'},
			],
		]),
	};
	expect(heldPartners({agents: {}}, spaceChild)).toEqual([]);
});

const sharing = ({
	agents,
	launched,
	stations = kitchen({}, []),
}: {
	agents?: PappardelleConfig['agents'];
	launched: Record<string, string>;
	stations?: Stations;
}) =>
	sharesOpencodeDirectory(
		testConfig({
			agent_profiles: {
				oc: {command: 'opencode'},
				codex: {command: 'codex'},
				claude: {command: 'claude'},
			},
			agents,
		}),
		stations,
		partner => {
			const name = launched[partner];
			return name ? {name, isClaude: name === 'claude'} : undefined;
		},
	);

test('main shares its directory with a partner launched on OpenCode', () => {
	expect(sharing({agents: {bot: {}}, launched: {bot: 'oc'}})).toBe(true);
});

test('a partner that never launched, runs another CLI or is attached leaves main alone in its directory', () => {
	expect(sharing({launched: {}})).toBe(false);
	expect(sharing({agents: {bot: {}}, launched: {}})).toBe(false);
	for (const cli of ['claude', 'codex'])
		expect(sharing({agents: {bot: {}}, launched: {bot: cli}})).toBe(false);
	const attach = {socket: 'bots', session: 'bot'};
	expect(sharing({agents: {bot: {attach}}, launched: {bot: 'oc'}})).toBe(false);
});

test('a partner counts by what it launched on, not by what the config gives it now', () => {
	expect(
		sharing({
			agents: {bot: {agent_profile: 'claude'}},
			launched: {bot: 'oc'},
		}),
	).toBe(true);
});

test('a held OpenCode partner and main share a directory, even once its agent profile is deleted', () => {
	const stations = kitchen({'STA-1': 'bot'}, ['STA-1']);
	for (const profile of ['oc', 'deleted']) {
		expect(sharing({launched: {bot: profile}, stations})).toBe(true);
	}
	expect(sharing({launched: {bot: 'claude'}, stations})).toBe(false);
});

const launchConfig = (
	agent: Record<string, unknown> = {},
	extra: Partial<PappardelleConfig> = {},
): PappardelleConfig =>
	testConfig({
		agent_profile: 'codex',
		agent_profiles: {
			codex: {command: 'codex'},
			agy: {command: 'agy'},
			envy: {command: 'codex', env: {MODE: 'a'}},
		},
		agents: {bot: agent},
		...extra,
	});
const keyOf = (config: PappardelleConfig) =>
	partnerLaunchKey(config, 'repo', 'bot', '/home');

test("a launched OpenCode partner keeps off the shared service, whose MCP server is the main space's", () => {
	const launched = (args: string | undefined, agent = {}) => {
		const config = launchConfig(
			{agent_profile: 'oc', ...agent},
			{agent_profiles: {oc: {command: 'opencode', ...(args && {args})}}},
		);
		return partnerAgentProfile(config, findPartnerAgent(config, 'bot')!).args;
	};
	expect(launched(undefined)).toBe('--standalone');
	expect(launched('--agent plan')).toBe('--standalone --agent plan');
	expect(launched('--server http://127.0.0.1:4096')).toBe(
		'--server http://127.0.0.1:4096',
	);
	// The program that starts an attach partner reads its profile as written.
	expect(
		launched('--agent plan', {attach: {socket: 'bot', session: 'bot'}}),
	).toBe('--agent plan');
});

test('a partner restarts when what it launches with changes', () => {
	const base = keyOf(launchConfig());
	expect(keyOf(launchConfig({agent_profile: 'agy'}))).not.toBe(base);
	expect(keyOf(launchConfig({}, {agent_profile: 'agy'}))).not.toBe(base);
	expect(keyOf(launchConfig({description: 'reviews PRs'}))).not.toBe(base);
	expect(
		keyOf(launchConfig({attach: {socket: 'bot', session: 'bot'}})),
	).not.toBe(keyOf(launchConfig({attach: {socket: 'bot', session: 'other'}})));
});

test('a partner restarts when it is given another instructions file', () => {
	const withFile = (instructions_file: string) =>
		keyOf(launchConfig({instructions_file}));
	expect(withFile('a.md')).not.toBe(keyOf(launchConfig()));
	expect(withFile('a.md')).not.toBe(withFile('b.md'));
	expect(withFile('~/a.md')).toBe(withFile('/home/a.md'));
});

test("a partner restarts when its profile's env changes", () => {
	const envy = (mode: string) =>
		keyOf(
			testConfig({
				agent_profiles: {envy: {command: 'codex', env: {MODE: mode}}},
				agents: {bot: {agent_profile: 'envy'}},
			}),
		);
	expect(envy('a')).not.toBe(envy('b'));
});

test('an emoji or first-launch prompt edit does not restart a partner', () => {
	const base = keyOf(launchConfig());
	expect(keyOf(launchConfig({emoji: '🐴'}))).toBe(base);
	expect(keyOf(launchConfig({initialization_command: '/review'}))).toBe(base);
});

test('a name that is not a configured partner has no launch key', () => {
	expect(keyOf(launchConfig({}, {agents: {}}))).toBeUndefined();
});

const config = (extra: Partial<PappardelleConfig> = {}): PappardelleConfig =>
	testConfig({
		agents: {
			trotbot: {emoji: '🐴', attach: {socket: 'trotbot', session: 'trotbot'}},
			reviewer: {initialization_command: 'review-queue'},
		},
		...extra,
	});

test('resolvePartnerLaunch ignores a name that is not a partner', () => {
	expect(
		resolvePartnerLaunch(config(), 'repo', 'STA-1', () => undefined),
	).toBeUndefined();
});

test('resolvePartnerLaunch runs an attach partner as the attach loop, with nothing of its own to start', () => {
	const launch = resolvePartnerLaunch(config(), 'repo', 'trotbot', () => 'abc');
	expect(launch?.attached).toBe(true);
	expect(launch?.command()).toBe(
		buildAttachCommand('trotbot', {socket: 'trotbot', session: 'trotbot'}),
	);
});

test('resolvePartnerLaunch launches a partner fresh, then resumes its own recorded session', () => {
	const first = resolvePartnerLaunch(
		config(),
		'repo',
		'reviewer',
		() => undefined,
		'/home/me',
	);
	expect(first?.attached).toBe(false);
	expect(first?.command().includes('--continue')).toBe(false);
	expect(first?.command().includes('--name reviewer')).toBe(true);
	expect(first?.command().includes('/review-queue')).toBe(true);
	const asked: string[] = [];
	const later = resolvePartnerLaunch(
		config(),
		'repo',
		'reviewer',
		profile => {
			asked.push(profile);
			return 'abc-123';
		},
		'/home/me',
	);
	expect(asked).toEqual(['claude']);
	expect(later?.command().includes('--resume abc-123')).toBe(true);
});

test('a launched partner keeps its Claude memory in a folder of its own, outside the repo', () => {
	expect(partnerMemoryDir('repo', 'reviewer', '/home/me')).toBe(
		'/home/me/.pappardelle/repos/repo/agents/reviewer/memory',
	);
	const launch = resolvePartnerLaunch(
		config(),
		'repo',
		'reviewer',
		() => undefined,
		'/home/me',
	);
	expect(
		launch
			?.command()
			.includes(
				'"autoMemoryDirectory":"/home/me/.pappardelle/repos/repo/agents/reviewer/memory"',
			),
	).toBe(true);
});

test("resolvePartnerLaunch uses the partner's agent profile, then the top-level one", () => {
	const withProfiles = config({
		agent_profile: 'codex',
		agent_profiles: {codex: {command: 'codex'}, agy: {command: 'agy'}},
		agents: {a: {}, b: {agent_profile: 'agy'}, c: {agent_profile: ''}},
	});
	const profile = (name: string) =>
		resolvePartnerLaunch(withProfiles, 'repo', name, () => undefined)?.profile
			.name;
	expect(profile('a')).toBe('codex');
	expect(profile('b')).toBe('agy');
	expect(profile('c')).toBe('codex');
});

test('partnerAgentRows gives each agent the main root and the emoji fallback', () => {
	expect(
		partnerAgentRows(
			{agents: {trotbot: {emoji: '🐴'}, reviewer: {}}, default_emoji: '🤖'},
			'/repo',
		),
	).toEqual([
		{name: 'trotbot', worktreePath: '/repo', emoji: '🐴'},
		{name: 'reviewer', worktreePath: '/repo', emoji: '🤖'},
	]);
	expect(partnerAgentRows({agents: {x: {}}}, null)).toEqual([
		{name: 'x', worktreePath: null},
	]);
	expect(partnerAgentRows(null, '/repo')).toEqual([]);
});

test('a held partner keeps its row after the configured ones, marked removed', () => {
	expect(
		partnerAgentRows({agents: {reviewer: {}}, default_emoji: '🤖'}, '/repo', [
			'trotbot',
		]),
	).toEqual([
		{name: 'reviewer', worktreePath: '/repo', emoji: '🤖'},
		{name: 'trotbot', worktreePath: '/repo', removed: true, emoji: '🤖'},
	]);
});

test("each partner is stored at main's stored checkout, not the clone a verb runs in, and keeps its session names", async () => {
	const {
		daos: {spaceIdentities},
	} = await testState();
	const stored = async (key: string, worktreePath: string, session: string) =>
		spaceIdentities.record({
			repo: 'repo',
			key,
			worktreePath,
			tmux: {
				socket: 'sock',
				agentSession: session,
				companionSession: `${session}-companion`,
			},
		});
	await stored('main', '/repo', 'agent-main');
	await stored('reviewer', '/repo-before-it-moved', 'agent-reviewer');

	await recordPartnerIdentities(
		spaceIdentities,
		{agents: {trotbot: {}, reviewer: {}}},
		{repo: 'repo', mainRoot: '/clone/repo', socket: 'clone-sock'},
	);

	expect(spaceIdentities.get('trotbot')).toMatchObject({
		identity: {worktreePath: '/repo', tmux: {socket: 'sock'}},
	});
	expect(spaceIdentities.get('reviewer')).toMatchObject({
		identity: {
			worktreePath: '/repo',
			tmux: {socket: 'sock', agentSession: 'agent-reviewer'},
		},
	});
});

test("an attach partner's harness is its own agent profile's, not the top-level one", () => {
	const withProfiles = testConfig({
		agent_profile: 'codex',
		agent_profiles: {
			codex: {command: 'codex'},
			bot: {command: 'claude', model: 'opus'},
		},
		agents: {
			trotbot: {
				agent_profile: 'bot',
				attach: {socket: 'trotbot', session: 'trotbot'},
			},
			plain: {},
		},
	});
	const commandOf = (name: string) =>
		partnerAgentProfile(withProfiles, findPartnerAgent(withProfiles, name)!)
			.command;
	expect(commandOf('trotbot')).toBe('claude');
	expect(commandOf('plain')).toBe('codex');
});
