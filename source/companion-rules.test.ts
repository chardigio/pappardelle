import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {
	agentRulesFlags,
	companionRules,
	installAgentRules,
} from './companion-rules.ts';
import {buildAgentResumeCommand} from './agent-launch.ts';
import {getNamedAgentProfile} from './config.ts';

/** What a shell hands the agent for a launch-flag string. */
function argv(flags: string): string[] {
	const {stdout} = spawnSync('/bin/bash', ['-c', `printf '%s\\0' ${flags}`], {
		encoding: 'utf8',
	});
	return stdout.split('\0').slice(0, -1);
}

function rulesFlagsFor(command: string, isClaude?: boolean): string {
	const definition = {command, is_claude: isClaude};
	return agentRulesFlags(
		getNamedAgentProfile(testConfig({agent_profiles: {a: definition}}), 'a')
			.rulesArgs,
	);
}

test('the rules survive any shell and a TOML string as they are', () => {
	// Launch lines run in the user's own shell, Nushell and fish included, whose
	// quoting differs for everything except a plain single-quoted string.
	expect(companionRules()).not.toMatch(/['"`$\\]/);
});

test('Codex gets the rules as one -c developer_instructions value', () => {
	const [flag, value, ...rest] = argv(rulesFlagsFor('codex'));
	expect(flag).toBe('-c');
	expect(rest).toStrictEqual([]);
	expect(value!).toMatch(
		/^developer_instructions="[^"\n]*companion_list and companion_read[^"\n]*"$/,
	);
});

test('Pi gets the rules as one --append-system-prompt value', () => {
	const [flag, value, ...rest] = argv(rulesFlagsFor('/opt/bin/pi'));
	expect(flag).toBe('--append-system-prompt');
	expect(rest).toStrictEqual([]);
	expect(value!).not.toMatch(/\n/);
	expect(value!).toMatch(/companion_list and companion_read/);
});

test('agents that get the rules another way get no flags', () => {
	for (const command of ['claude', 'opencode', 'agy', 'aider']) {
		expect(rulesFlagsFor(command)).toBe('');
	}
});

test('an agent gated as claude takes no rules flag, whatever its command', () => {
	expect(rulesFlagsFor('codex', true)).toBe('');
});

const codexProfile = getNamedAgentProfile(
	testConfig({
		agent_profiles: {codex: {command: 'codex', resume_args: 'resume --last'}},
	}),
	'codex',
);

test("Codex's rules come before the resume subcommand, on both launch paths", () => {
	const command = buildAgentResumeCommand(
		'STA-1',
		false,
		codexProfile,
		undefined,
		{rules: true},
	);
	const rules = rulesFlagsFor('codex');
	expect(rules).not.toBe('');
	expect(command).toBe(
		`codex${rules} resume --last || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || codex${rules}`,
	);
});

test('an agent launched without workspace awareness gets no rules', () => {
	expect(buildAgentResumeCommand('STA-1', false, codexProfile)).toBe(
		"codex resume --last || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || codex",
	);
});

function worktree() {
	const root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rules-a&b-')),
	);
	teardown(() => {
		fs.rmSync(root, {recursive: true, force: true});
	});
	const main = path.join(root, 'main');
	const tree = path.join(root, 'tree');
	const git = (cwd: string, ...args: string[]) =>
		spawnSync(
			'git',
			['-c', 'user.email=a@b', '-c', 'user.name=a', '-C', cwd, ...args],
			{encoding: 'utf8'},
		);
	fs.mkdirSync(main);
	git(main, 'init', '--quiet');
	git(main, 'commit', '--quiet', '--allow-empty', '-m', 'init');
	git(main, 'worktree', 'add', '--quiet', tree, '-b', 'tree');
	return {main, tree, git};
}

test('agy gets an always-on rule the worktree stays clean of', async () => {
	const {main, tree, git} = worktree();
	await installAgentRules('agy', tree);
	await installAgentRules('/usr/local/bin/agy --flag', tree);

	const rule = fs.readFileSync(
		path.join(tree, '.agents', 'rules', 'pappardelle.md'),
		'utf8',
	);
	expect(rule.startsWith('---\ntrigger: always_on\n---\n')).toBe(true);
	expect(rule).toMatch(/companion_list and companion_read/);
	expect(git(tree, 'status', '--porcelain').stdout).toBe('');

	const exclude = fs.readFileSync(
		path.join(main, '.git', 'info', 'exclude'),
		'utf8',
	);
	expect(exclude.split('.agents/rules/pappardelle.md').length - 1).toBe(1);
	expect(git(main, 'worktree', 'remove', tree).status).toBe(0);
});

test('other agents get no rule file', async () => {
	const {tree} = worktree();
	await installAgentRules('codex', tree);
	await installAgentRules('env FOO=agy codex', tree);
	await installAgentRules('codex --note agy', tree);
	expect(fs.existsSync(path.join(tree, '.agents'))).toBe(false);
});

test("Codex's project config carries the same rules as its launch flag, and the worktree stays clean of it", async () => {
	const {main, tree, git} = worktree();
	await installAgentRules('codex', tree);
	await installAgentRules('env FOO=1 codex', tree);

	const config = Bun.TOML.parse(
		fs.readFileSync(path.join(tree, '.codex', 'config.toml'), 'utf8'),
	) as {developer_instructions: string};
	expect(config.developer_instructions.trim()).toBe(companionRules());
	expect(git(tree, 'status', '--porcelain').stdout).toBe('');
	const exclude = fs.readFileSync(
		path.join(main, '.git', 'info', 'exclude'),
		'utf8',
	);
	expect(exclude.split('.codex/config.toml').length - 1).toBe(1);
});

test("a Codex project config of the repo's own is left as it is", async () => {
	const {tree} = worktree();
	const file = path.join(tree, '.codex', 'config.toml');
	fs.mkdirSync(path.dirname(file));
	fs.writeFileSync(file, 'model = "gpt"\n');

	await installAgentRules('codex', tree);

	expect(fs.readFileSync(file, 'utf8')).toBe('model = "gpt"\n');
});

test('wrapper commands still detect agy and write space identity and role-appropriate messaging rules', async () => {
	const {tree: workerTree} = worktree();
	await installAgentRules('env FOO=1 agy --flag', workerTree, {
		space: 'STA-42',
		repo: 'pappardelle',
		role: 'worker',
	});
	const workerRule = fs.readFileSync(
		path.join(workerTree, '.agents', 'rules', 'pappardelle.md'),
		'utf8',
	);
	expect(workerRule).toMatch(/space STA-42 \(repo pappardelle\)/);
	expect(workerRule).toMatch(
		/Message them too with `space_message` and the key/,
	);
	expect(workerRule).toMatch(/Update `sous-chef` with `space_message` when/);
	expect(workerRule).not.toMatch(/SendMessage|space_send/);

	const {tree: mainTree} = worktree();
	await installAgentRules('/usr/local/bin/agy', mainTree, {
		space: 'main',
		repo: 'pappardelle',
		role: 'sous-chef',
	});
	const mainRule = fs.readFileSync(
		path.join(mainTree, '.agents', 'rules', 'pappardelle.md'),
		'utf8',
	);
	expect(mainRule).toMatch(
		/space main \(repo pappardelle\), running in sous-chef mode/,
	);
	expect(mainRule).toMatch(/space_watch/);
	expect(mainRule).toMatch(/space_answer/);
	expect(mainRule).toMatch(/Message them too with `space_message` and the key/);
	expect(mainRule).not.toMatch(/Update `sous-chef` with `space_message` when/);
	expect(mainRule).not.toMatch(/SendMessage|space_send/);

	const script = path.join(
		import.meta.dirname,
		'..',
		'scripts',
		'install-agent-rules.sh',
	);
	const missingValue = spawnSync(script, ['agy', workerTree, '--space'], {
		encoding: 'utf8',
	});
	expect(missingValue.status).toBe(2);
	const unknownFlag = spawnSync(script, ['agy', workerTree, '--bogus', '1'], {
		encoding: 'utf8',
	});
	expect(unknownFlag.status).toBe(2);
});

test("agy's rule points a station chef, and no other role, at the STATION-CHEF.md in the main checkout", async () => {
	const {main, tree} = worktree();
	const ruleFor = async (role: 'station-chef' | 'child' | 'worker') => {
		await installAgentRules('agy', tree, {
			space: 'STA-1',
			repo: 'pappardelle',
			role,
			...(role === 'child' ? {parent: 'STA-9'} : {}),
		});
		return fs.readFileSync(
			path.join(tree, '.agents', 'rules', 'pappardelle.md'),
			'utf8',
		);
	};
	fs.writeFileSync(path.join(tree, 'STATION-CHEF.md'), 'a branch copy\n');
	expect(await ruleFor('station-chef')).toContain(
		'follow /station-chef. When sous-chef mode is on:',
	);

	const houseRules = path.join(main, 'STATION-CHEF.md');
	fs.writeFileSync(houseRules, 'ask about the API\n');
	expect(await ruleFor('station-chef')).toContain(
		`follow /station-chef. Read \`${houseRules}\` first: it overrides the skill. When sous-chef mode is on:`,
	);
	for (const role of ['child', 'worker'] as const)
		expect(await ruleFor(role)).not.toContain('STATION-CHEF.md');
});
