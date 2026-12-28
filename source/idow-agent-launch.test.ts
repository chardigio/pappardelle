import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {stringify} from 'yaml';
import {agentRulesFlags} from './companion-rules.ts';
import {BUILTIN_AGENTS} from './builtin-agents.ts';
import {idowSkippedAgentOverride} from './session-routing.ts';
import {setup, writeScript} from '../test/helpers/idow-fixture.ts';
import {idowState} from '../test/helpers/idow-state.ts';

test('idow launches Codex with the companion rules and writes agy its rule file', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			workspace_aware_agents: true,
			agent_profiles: {
				codex: {command: 'codex', model: 'gpt-5.5'},
				agy: {command: 'agy'},
			},
			profiles: {
				cx: {display_name: 'Codex', agent_profile: 'codex'},
				ag: {display_name: 'Agy', agent_profile: 'agy'},
			},
		}),
	);
	const worktree = path.join(fixture.home, '.worktrees/main checkout/test-abc');
	fs.mkdirSync(worktree, {recursive: true});
	const launchFlags = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf('--agent-launch-flags') + 1];
	};

	await fixture.run({profile: 'cx'});
	expect(launchFlags()).toBe(
		`-m gpt-5.5${agentRulesFlags(BUILTIN_AGENTS['codex']!.rules_args!)}`,
	);
	expect(fs.existsSync(path.join(worktree, '.agents'))).toBe(false);

	// The space keeps its last-run agent profile across workspace profiles.
	await fixture.run({profile: 'ag', agentProfile: 'agy'});
	expect(launchFlags()).toBe('');
	expect(
		fs.readFileSync(
			path.join(worktree, '.agents/rules/pappardelle.md'),
			'utf8',
		),
	).toMatch(/companion_list and companion_read/);
});

test('idow passes no companion rules without workspace_aware_agents', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {
				codex: {command: 'codex', model: 'gpt-5.5'},
				agy: {command: 'agy'},
			},
			profiles: {
				cx: {display_name: 'Codex', agent_profile: 'codex'},
				ag: {display_name: 'Agy', agent_profile: 'agy'},
			},
		}),
	);
	const worktree = path.join(fixture.home, '.worktrees/main checkout/test-abc');
	fs.mkdirSync(worktree, {recursive: true});
	const launchFlags = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf('--agent-launch-flags') + 1];
	};

	await fixture.run({profile: 'cx'});
	expect(launchFlags()).toBe('-m gpt-5.5');
	await fixture.run({profile: 'ag', agentProfile: 'agy'});
	expect(fs.existsSync(path.join(worktree, '.agents'))).toBe(false);
});

/** A tmux that answers no session exists, keeping every call's argv in `calls`. */
function recordingTmux(bin: string, calls: string, sessionExists = false) {
	writeScript(
		path.join(bin, 'tmux'),
		`printf '%s\\n' "$@" >> ${JSON.stringify(calls)}
[[ " $* " != *" has-session "* ]] || exit ${sessionExists ? 0 : 1}`,
	);
}

// Under herdr-core the binary starts the space's programs. A tmux session from
// idow as well would be a second agent on the same conversation, and the
// launch must be the one tmux would run, first prompt and resume args alike.
test.each(['herdr', 'herdr-app'])(
	'idow starts the space through the binary under %s, with the command tmux would run',
	async backend => {
		const underTmux = setup(false, {realStartAgentSession: true});
		const tmuxCalls = path.join(underTmux.home, 'tmux-calls');
		recordingTmux(underTmux.bin, tmuxCalls);
		await underTmux.run();
		const tmuxArgs = fs.readFileSync(tmuxCalls, 'utf8').split('\n');

		const fixture = setup(false, {realStartAgentSession: true});
		const offTmuxCalls = path.join(fixture.home, 'tmux-calls');
		const {socket} = await terminalCore();
		const env = {PAPPARDELLE_BACKEND: backend, HC_SOCKET: socket};
		const startSpace = () =>
			fs
				.readFileSync(path.join(fixture.runtimeCalls, 'start-space'), 'utf8')
				.split('\n');

		recordingTmux(fixture.bin, offTmuxCalls);
		const output = await fixture.run({extraEnv: env});
		expect(output).toMatch(
			`Space started: agent started, companion started (backend: ${backend})`,
		);
		const args = startSpace();
		const command = args[args.indexOf('--') + 1]!;
		expect(command).toMatch(/^claude .*--name test-abc/);
		expect(tmuxArgs).toContain(command);
		expect(args.slice(0, 5)).toStrictEqual([
			'--repo',
			'main checkout',
			'--key=test-abc',
			'--worktree',
			fixture.workspace,
		]);

		// The agent runs, and a tmux session of its name would answer too: the
		// space still goes through the binary, which leaves the agent alone.
		fs.rmSync(path.join(fixture.runtimeCalls, 'start-space'));
		recordingTmux(fixture.bin, offTmuxCalls, true);
		await fixture.run({extraEnv: {...env, IDOW_TEST_AGENT_LIVE: '0'}});
		expect(startSpace()).toContain('--');

		expect(fs.existsSync(offTmuxCalls)).toBe(false);
		// Nothing is left behind for the TUI to start the agent from later.
		expect(fs.existsSync(path.join(fixture.home, '.pappardelle/repos'))).toBe(
			false,
		);
	},
);

// beads takes an ID such as -eird-1, which idow could file as a description and
// its commands read as an option. The fixture stands in for create-worktree.sh,
// which refuses it.
test.each([{issueKey: '-eird-1'}, {input: '-eird-1'}])(
	'idow takes a beads key that starts with a dash as the issue, from %p',
	async run => {
		const fixture = setup(false, {realStartAgentSession: true});
		fs.writeFileSync(
			path.join(fixture.main, '.pappardelle.local.yml'),
			stringify({team_prefix: '-eird'}),
		);
		const {socket} = await terminalCore();

		await fixture.run({
			...run,
			extraEnv: {PAPPARDELLE_BACKEND: 'herdr', HC_SOCKET: socket},
		});

		expect(
			fs
				.readFileSync(path.join(fixture.runtimeCalls, 'start-space'), 'utf8')
				.split('\n'),
		).toContain('--key=-eird-1');
		const {daos} = await idowState(fixture);
		expect(daos.spaceState.read('-eird-1')).toMatchObject({
			profile: 'dev',
			agentProfile: {name: 'claude', isClaude: true},
		});
	},
);

test('--base reaches the new worktree and --station-chef marks the space', async () => {
	const fixture = setup();

	await fixture.run({base: 'sd-epic', stationChef: true});

	const worktreeArgs = fs
		.readFileSync(fixture.worktreeArgs, 'utf8')
		.split('\n');
	expect(worktreeArgs[worktreeArgs.indexOf('--base') + 1]).toBe('sd-epic');
	const {daos} = await idowState(fixture);
	expect(daos.spaceState.read('test-abc')?.stationChef).toBe(true);
});

// Claude's --name is what SendMessage addresses, so a station chef keeps its key
// for its children to report to. It picks its epic up from the brief at every
// launch, so a reopened one is prompted too.
test('idow launches a station chef on its skill under its own key, a reopened one too', async () => {
	const fixture = setup(false, {realStartAgentSession: true});
	const tmuxCalls = path.join(fixture.home, 'tmux-calls');
	recordingTmux(fixture.bin, tmuxCalls);
	const launched = () => {
		const command = fs
			.readFileSync(tmuxCalls, 'utf8')
			.split('\n')
			.find(arg => arg.startsWith('claude '));
		fs.rmSync(tmuxCalls);
		return command;
	};

	const onItsSkill = String.raw`claude --model main-model --name test-abc --continue /station-chef\ test-abc || { printf '\033[A\033[2K'; [ ! -t 0 ]; } || claude --model main-model --name test-abc /station-chef\ test-abc`;

	await fixture.run({stationChef: true});
	expect(launched()).toBe(onItsSkill);

	await fixture.run({open: true});
	expect(launched()).toBe(onItsSkill);
});

// The prompt is written for the agent the space's config names, which a real
// worktree's checkout is what resolves.
test("idow writes the skill prefix of a station chef's own agent, and leaves an unmarked space on its configured prompt", async () => {
	const fixture = setup(true);
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profile: 'codex',
			agent_profiles: {codex: {command: 'codex'}},
			profiles: {dev: {vcs: {}, initialization_command: 'plan'}},
		}),
	);
	const initCommand = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf('--init-cmd') + 1];
	};

	await fixture.run();
	expect(initCommand()).toBe('$plan');

	await fixture.run({stationChef: true});
	expect(initCommand()).toBe('$station-chef');
});

// The open picks the agent before the space records it, so the prompt is
// written for the one idow launches.
test('--agent-profile on a station chef writes the skill prefix of the agent profile it launches', async () => {
	const launchedOn = async (
		config: Record<string, unknown>,
		agentProfile: string,
	) => {
		const fixture = setup(true);
		fs.writeFileSync(
			path.join(fixture.main, '.pappardelle.local.yml'),
			stringify({agent_profiles: {codex: {command: 'codex'}}, ...config}),
		);
		await fixture.run({stationChef: true, agentProfile});
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return [
			args[args.indexOf('--agent-command') + 1],
			args[args.indexOf('--init-cmd') + 1],
		];
	};

	expect(
		await launchedOn({station_chef: {agent_profile: 'codex'}}, 'claude'),
	).toStrictEqual(['claude', '/station-chef']);
	expect(await launchedOn({}, 'codex')).toStrictEqual([
		'codex',
		'$station-chef',
	]);
});

test("idow writes agy's rules for what the space is: a station chef its skill, a child its parent", async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			workspace_aware_agents: true,
			agent_profile: 'agy',
			agent_profiles: {agy: {command: 'agy'}},
		}),
	);
	const worktree = path.join(fixture.home, '.worktrees/main checkout/test-abc');
	fs.mkdirSync(worktree, {recursive: true});
	const rules = () =>
		fs.readFileSync(
			path.join(worktree, '.agents/rules/pappardelle.md'),
			'utf8',
		);
	const {daos} = await idowState(fixture);
	await daos.registry.add('test-par');
	await daos.spaceParents.record({
		key: 'test-abc',
		parent: 'test-par',
		kind: 'space',
		baseBranch: 'test-par',
	});

	await fixture.run();
	expect(rules()).toContain('Update `test-par` when blocked');
	expect(rules()).not.toContain('sous-chef');

	await fixture.run({stationChef: true});
	expect(rules()).toContain('follow /station-chef');
});

// The issue a description files has no key until idow creates it, so idow
// records the link, before the agent that reports to the partner launches.
test("a description opened under a partner agent is the partner's child from its first launch", async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			workspace_aware_agents: true,
			agent_profile: 'agy',
			agent_profiles: {agy: {command: 'agy'}},
		}),
	);
	const worktree = path.join(fixture.home, '.worktrees/main checkout/test-abc');
	fs.mkdirSync(worktree, {recursive: true});

	await fixture.run({partnerParent: 'ops', input: 'Build the billing export'});

	const {daos} = await idowState(fixture);
	expect(daos.spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [{key: 'test-abc', parent: 'ops', kind: 'partner'}],
	});
	expect(
		fs.readFileSync(
			path.join(worktree, '.agents/rules/pappardelle.md'),
			'utf8',
		),
	).toContain('Update `ops` when blocked');
});

// codex's `resume --last` is not scoped to the cwd, so resuming in a brand new
// worktree would reopen another workspace's conversation.
test('a recreated worktree launches the agent without resume args not tied to it', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {codex: {command: 'codex', resume_args: 'resume --last'}},
			profiles: {other: {display_name: 'Other', agent_profile: 'codex'}},
		}),
	);
	const resumeArgs = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf('--agent-resume-args') + 1];
	};

	await fixture.run({profile: 'other'});
	expect(resumeArgs()).toBe('');
	// create-worktree.sh is stubbed to build the workspace elsewhere, so idow
	// only sees an existing worktree once its own path exists.
	fs.mkdirSync(path.join(fixture.home, '.worktrees/main checkout/test-abc'), {
		recursive: true,
	});

	await fixture.run({open: true});
	expect(resumeArgs()).toBe('resume --last');
	expect(fs.readFileSync(fixture.launchers, 'utf8')).toMatch(
		/--agent-resume-args resume --last --agent-prompt-args +--agent-is-claude false/,
	);
});

// Claude keys --continue by directory, and a recreated worktree reuses the
// same path, so the space's conversation is still there to continue.
test('a recreated worktree keeps claude resume args without a session id', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {
				claude: {command: 'claude', resume_args: '--continue --fork-session'},
			},
		}),
	);

	await fixture.run();
	const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
	expect(args[args.indexOf('--agent-resume-args') + 1]).toBe(
		'--continue --fork-session',
	);
});

// The TUI renders the rail emoji and picks the agent profile from space-state,
// and a slow post_workspace_init must not leave that window open.
test('the profile is persisted before post_workspace_init runs', async () => {
	const fixture = setup();
	fs.appendFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			post_workspace_init: [
				{
					run: 'pappardelle-state --internal-state space get --repo "main checkout" --field profile test-abc > "$WORKTREE_PATH/profile-during-init"',
				},
			],
		}),
	);

	await fixture.run();
	expect(
		fs.readFileSync(
			path.join(fixture.workspace, 'profile-during-init'),
			'utf8',
		),
	).toBe('dev\n');
});

test('--agent-profile launches another agent profile, and the space keeps it', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {codex: {command: 'codex'}}}),
	);
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};
	const {daos} = await idowState(fixture);
	// The agent's hook records its session id under this.
	const launched = () => daos.spaceState.read('test-abc')?.agentProfile;

	const stdout = await fixture.run({agentProfile: 'codex'});
	expect(launchArg('--agent-command')).toBe('codex');
	expect(launched()).toStrictEqual({name: 'codex', isClaude: false});
	expect(idowSkippedAgentOverride(stdout)).toBe(false);

	await fixture.run();
	expect(launchArg('--agent-command')).toBe('codex');
	expect(launched()).toStrictEqual({name: 'codex', isClaude: false});
});

/** An idow fixture whose station chefs launch on codex, with the agent command its last run launched. */
function stationChefOnCodex() {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {codex: {command: 'codex'}, pi: {command: 'pi'}},
			station_chef: {agent_profile: 'codex'},
		}),
	);
	return {
		fixture,
		agentCommand() {
			const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
			return args[args.indexOf('--agent-command') + 1];
		},
	};
}

test('a station chef first opens on station_chef.agent_profile and keeps it, and an unmarked space opens on its own', async () => {
	const stationChef = stationChefOnCodex();
	await stationChef.fixture.run({stationChef: true});
	expect(stationChef.agentCommand()).toBe('codex');
	const {daos} = await idowState(stationChef.fixture);
	expect(daos.spaceState.read('test-abc')?.agentProfile).toStrictEqual({
		name: 'codex',
		isClaude: false,
	});
	await stationChef.fixture.run({open: true});
	expect(stationChef.agentCommand()).toBe('codex');

	const worker = stationChefOnCodex();
	await worker.fixture.run();
	expect(worker.agentCommand()).toBe('claude');
});

test('--agent-profile beats station_chef.agent_profile, and so does the agent profile a space last ran', async () => {
	const forced = stationChefOnCodex();
	await forced.fixture.run({stationChef: true, agentProfile: 'pi'});
	expect(forced.agentCommand()).toBe('pi');

	const converted = stationChefOnCodex();
	await converted.fixture.run();
	const stdout = await converted.fixture.run({stationChef: true});
	expect(converted.agentCommand()).toBe('claude');
	expect(stdout).toContain(
		"Agent profile: claude (the space's last run; config has codex)",
	);
});

// The key of a description's issue can't own a conversation yet, so what an
// earlier issue with the same key ran is not the station chef's to keep.
test('a description opened as a station chef launches on station_chef.agent_profile', async () => {
	const {fixture, agentCommand} = stationChefOnCodex();
	const {daos} = await idowState(fixture);
	await daos.spaceState.write('test-abc', {
		agentProfile: {name: 'pi', isClaude: false},
	});

	await fixture.run({stationChef: true, input: 'Build the billing export'});

	expect(agentCommand()).toBe('codex');
});

test("the agent profile's env reaches start-agent-session.sh, one --agent-env per variable", async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {
				opus: {command: 'claude', env: {CODE_MODE: '1', SPACED: "a b'c"}},
			},
		}),
	);
	const envArgs = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args.flatMap((arg, i) =>
			arg === '--agent-env' ? [args[i + 1]] : [],
		);
	};

	await fixture.run({agentProfile: 'opus'});
	expect(envArgs()).toStrictEqual(['CODE_MODE=1', "SPACED=a b'c"]);

	await fixture.run({agentProfile: 'claude'});
	expect(envArgs()).toStrictEqual([]);
});

test('--agent-profile on a space whose agent is running says it was not applied', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {codex: {command: 'codex'}}}),
	);
	writeScript(path.join(fixture.bin, 'tmux'), 'exit 0');

	const stdout = await fixture.run({agentProfile: 'codex'});
	expect(stdout).toContain(
		'Agent session already running, so the agent profile override was not applied',
	);
	expect(idowSkippedAgentOverride(stdout)).toBe(true);
	const {daos} = await idowState(fixture);
	expect(daos.spaceState.read('test-abc')).not.toBe(null);
	expect(daos.spaceState.read('test-abc')?.agentProfile).toBe(undefined);
});

// An agent that exited to its shell leaves its tmux session up. idow names
// that session, by id, for start-agent-session.sh to end and make again.
test('idow on tmux relaunches an agent back at its shell, and only that', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {codex: {command: 'codex'}}}),
	);
	writeScript(
		path.join(fixture.bin, 'tmux'),
		`[[ " $* " != *" display-message "* ]] || printf '%s\\n' "\\$7"`,
	);
	const relaunched = () => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		const at = args.indexOf('--relaunch-agent');
		return at === -1 ? null : args[at + 1];
	};

	const atShell = await fixture.run({
		agentProfile: 'codex',
		extraEnv: {IDOW_TEST_AGENT_LIVE: '1'},
	});
	expect(relaunched()).toBe('$7');
	expect(idowSkippedAgentOverride(atShell)).toBe(false);
	const state = await idowState(fixture);
	expect(state.daos.spaceState.read('test-abc')?.agentProfile).toStrictEqual({
		name: 'codex',
		isClaude: false,
	});

	const running = await fixture.run({
		agentProfile: 'codex',
		extraEnv: {IDOW_TEST_AGENT_LIVE: '0'},
	});
	expect(relaunched()).toBe(null);
	expect(idowSkippedAgentOverride(running)).toBe(true);
});

// A running agent is left alone, so it was never handed the station-chef prompt.
test('--station-chef on a space whose agent is running says when that agent takes up the flow', async () => {
	const fixture = setup();
	writeScript(path.join(fixture.bin, 'tmux'), 'exit 0');

	const stdout = await fixture.run({stationChef: true});
	expect(stdout).not.toMatch(/Agent session ready with/);
	expect(stdout).toContain(
		'test-abc is a station chef. Its running agent takes up the flow at its next launch, or when /station-chef is run in it.',
	);
	const {daos} = await idowState(fixture);
	expect(daos.spaceState.read('test-abc')?.stationChef).toBe(true);
});

// An agent profile that takes no first prompt is handed no skill to name.
test('--station-chef on a running agent whose agent profile takes no launch prompt names nothing to run in it', async () => {
	const fixture = setup(true);
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {pi: {command: 'pi'}}, agent_profile: 'pi'}),
	);
	writeScript(path.join(fixture.bin, 'tmux'), 'exit 0');

	expect(await fixture.run({stationChef: true})).toContain(
		'test-abc is a station chef. Its running agent takes up the flow at its next launch.\n',
	);
});

// Nothing launches, so the prompt named is the one the running agent takes.
test("--agent-profile not applied to a running station chef leaves the messages on its own agent's prompt", async () => {
	const running = (config: Record<string, unknown> = {}) => {
		const fixture = setup(true);
		fs.writeFileSync(
			path.join(fixture.main, '.pappardelle.local.yml'),
			stringify({agent_profiles: {codex: {command: 'codex'}}, ...config}),
		);
		writeScript(path.join(fixture.bin, 'tmux'), 'exit 0');
		return fixture;
	};

	const onClaude = running();
	expect(
		await onClaude.run({stationChef: true, agentProfile: 'codex'}),
	).toContain(
		'test-abc is a station chef. Its running agent takes up the flow at its next launch, or when /station-chef is run in it.',
	);

	const onCodex = running({agent_profile: 'codex'});
	expect(
		await onCodex.run({stationChef: true, agentProfile: 'claude'}),
	).toContain(
		'test-abc is a station chef. Its running agent takes up the flow at its next launch, or when $station-chef is run in it.',
	);
});

// It was started on an earlier open and handed nothing by this one.
test('a reopen whose agent is running says so, and names no command', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			initialization_command: 'address-issue',
			agent_profiles: {codex: {command: 'codex'}},
		}),
	);
	writeScript(path.join(fixture.bin, 'tmux'), 'exit 0');

	for (const agentProfile of [undefined, 'codex']) {
		const stdout = await fixture.run({agentProfile});
		expect(stdout).toMatch(/^Agent session already running: agent-/m);
		expect(stdout).not.toContain('address-issue');
	}

	expect(await fixture.run({open: true})).toContain(
		'opened with the agent (already running)',
	);
});

test('--station-chef on a space whose agent this open starts says it is ready with the prompt', async () => {
	const fixture = setup();
	const started = path.join(fixture.home, 'agent-started');
	writeScript(
		path.join(fixture.bin, 'tmux'),
		`[[ " $* " == *" has-session "* ]] || exit 0
[[ ! -e ${JSON.stringify(started)} ]] || exit 0
touch ${JSON.stringify(started)}
exit 1`,
	);

	const stdout = await fixture.run({stationChef: true});
	expect(stdout).toContain('Agent session ready with /station-chef.');
	expect(stdout).not.toMatch(/is a station chef/);
});

test('an unknown --agent-profile stops idow before any setup', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {codex: {command: 'codex'}}}),
	);
	const error = await rejectionOf(fixture.run({agentProfile: 'codx'}));
	expect(String(error)).toMatch(
		/Unknown agent profile "codx"\. Agent profiles: claude, codex/,
	);
	expect(fs.existsSync(fixture.workspace)).toBe(false);
});

test('an invalid agent profile the space does not use still stops idow before any setup', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({agent_profiles: {opus: {command: 'claude', model: 7}}}),
	);
	const error = await rejectionOf(fixture.run());
	expect(String(error)).toMatch(
		/agent_profiles\.opus\.model: must be a string/,
	);
	expect(fs.existsSync(fixture.workspace)).toBe(false);
});

test('a reopened space resumes the session its agent recorded', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {
				codex: {command: 'codex', resume_args: 'resume {session_id}'},
			},
			profiles: {other: {display_name: 'Other', agent_profile: 'codex'}},
		}),
	);
	const state = await idowState(fixture);
	const record = (agentSessions: Record<string, string>) => {
		state.recordSessions('test-abc', agentSessions);
	};
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};

	// An existing issue resumes its conversation even in a recreated worktree.
	record({codex: 'thread-1'});
	await fixture.run({profile: 'other'});
	expect(launchArg('--agent-resume-args')).toBe('resume thread-1');

	fs.mkdirSync(path.join(fixture.home, '.worktrees/main checkout/test-abc'), {
		recursive: true,
	});
	record({codex: 'thread-1'});
	await fixture.run({open: true});
	expect(launchArg('--agent-resume-args')).toBe('resume thread-1');
	expect(launchArg('--agent-command')).toBe('codex');

	// An id recorded by another agent profile is not this one's conversation.
	record({claude: 'thread-2'});
	await fixture.run({open: true});
	expect(launchArg('--agent-resume-args')).toBe('');

	// An override launch resumes its own agent profile's conversation and
	// becomes the space's; another override takes it back.
	record({codex: 'thread-1', claude: 'thread-2'});
	await fixture.run({open: true, agentProfile: 'claude'});
	expect(launchArg('--agent-resume-args')).toBe('--resume thread-2');
	await fixture.run({open: true});
	expect(launchArg('--agent-resume-args')).toBe('--resume thread-2');
	await fixture.run({open: true, agentProfile: 'codex'});
	expect(launchArg('--agent-resume-args')).toBe('resume thread-1');
});

test('a reopened space resumes on the agent profile it last ran after the config switches agents', async () => {
	const fixture = setup();
	const config = (agentProfile?: string) => {
		fs.writeFileSync(
			path.join(fixture.main, '.pappardelle.local.yml'),
			stringify({
				...(agentProfile ? {agent_profile: agentProfile} : {}),
				agent_profiles: {
					codex: {command: 'codex', resume_args: 'resume {session_id}'},
				},
			}),
		);
	};
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};
	const state = await idowState(fixture);

	config();
	await fixture.run();
	expect(launchArg('--agent-command')).toBe('claude');
	state.recordSessions('test-abc', {claude: 'conversation-1'});

	config('codex');
	const stdout = await fixture.run({open: true});
	expect(launchArg('--agent-command')).toBe('claude');
	expect(launchArg('--agent-resume-args')).toBe('--resume conversation-1');
	expect(stdout).toContain(
		"Agent profile: claude (the space's last run; config has codex)",
	);

	// The CLI, space_open and the TUI's picker reopen with --profile.
	await fixture.run({open: true, profile: 'dev'});
	expect(launchArg('--agent-command')).toBe('claude');
	expect(launchArg('--agent-resume-args')).toBe('--resume conversation-1');

	// A new issue under the same key follows the config.
	const created = await fixture.run({input: 'Make workspace startup faster'});
	expect(launchArg('--agent-command')).toBe('codex');
	expect(created).not.toContain("the space's last run");
});

test('a space whose last-run agent profile is gone launches the configured one and says so', async () => {
	const fixture = setup();
	const config = (agentProfiles: Record<string, {command: string}>) => {
		fs.writeFileSync(
			path.join(fixture.main, '.pappardelle.local.yml'),
			stringify({agent_profile: 'codex', agent_profiles: agentProfiles}),
		);
	};
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};

	config({codex: {command: 'codex'}, opus: {command: 'claude'}});
	await fixture.run({agentProfile: 'opus'});
	expect(launchArg('--agent-command')).toBe('claude');

	config({codex: {command: 'codex'}});
	const stdout = await fixture.run({open: true});
	expect(launchArg('--agent-command')).toBe('codex');
	expect(stdout).toContain(
		'The space last ran agent profile "opus", which is no longer in agent_profiles; launching codex, so its conversation won\'t resume',
	);
});

// Taking an unreadable store for a space with no saved profile would launch
// the default agent in a space created with another.
test('a state store that cannot be read stops idow before any session starts', async () => {
	const fixture = setup();
	fs.mkdirSync(path.join(fixture.home, '.pappardelle'));
	fs.writeFileSync(
		path.join(fixture.home, '.pappardelle/state.db'),
		'not a database',
	);

	const error = await rejectionOf(fixture.run());
	expect(String(error)).toMatch(/Could not look up workspace test-abc/);
	expect(fs.existsSync(fixture.launchArgs)).toBe(false);
});

test('a reopened claude space with no recorded session continues its conversation', async () => {
	const fixture = setup();
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};

	// An existing issue continues even in a recreated worktree; only a new
	// issue launches fresh.
	await fixture.run({});
	expect(launchArg('--agent-resume-args')).toBe('--continue');

	fs.mkdirSync(path.join(fixture.home, '.worktrees/main checkout/test-abc'), {
		recursive: true,
	});
	await fixture.run({open: true});
	expect(launchArg('--agent-resume-args')).toBe('--continue');
});

test('a claude space with no recorded session keeps its other resume flags', async () => {
	const fixture = setup();
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			agent_profiles: {
				claude: {
					command: 'claude',
					resume_args: '--resume {session_id} --fork-session',
				},
			},
		}),
	);
	const launchArg = (flag: string) => {
		const args = fs.readFileSync(fixture.launchArgs, 'utf8').split('\n');
		return args[args.indexOf(flag) + 1];
	};

	await fixture.run();
	expect(launchArg('--agent-resume-args')).toBe('--continue --fork-session');
});
