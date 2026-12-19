import {test, expect} from 'bun:test';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {
	runAgentProfileCommand,
	type AgentProfileCommandDeps,
} from './agent-profile-command.ts';
import type {PappardelleConfig} from './config.ts';

function deps(loadConfig: () => PappardelleConfig) {
	const out: string[] = [];
	const err: string[] = [];
	const commandDeps: AgentProfileCommandDeps = {
		loadConfig: async () => loadConfig(),
		loadSources: async () => ({
			'codex-sol:high': [
				'.pappardelle.local.yml',
				'~/.pappardelle/.pappardelle.yml',
			],
		}),
		out: text => out.push(text),
		err: text => err.push(text),
	};
	return {commandDeps, out, err};
}

const config = testConfig({
	agent_profiles: {
		'codex-sol:high': {command: 'codex'},
		aider: {command: 'aider'},
	},
});

test('list prints one agent profile name per line, the built-in claude first', async () => {
	const d = deps(() => config);
	expect(await runAgentProfileCommand(['list'], d.commandDeps)).toBe(0);
	expect(d.out).toStrictEqual(['claude\ncodex-sol:high\naider']);
	expect(d.err).toStrictEqual([]);
});

test('list --json gives each name with the files defining it as a list', async () => {
	const d = deps(() => config);
	expect(await runAgentProfileCommand(['list', '--json'], d.commandDeps)).toBe(
		0,
	);
	expect(JSON.parse(d.out[0]!)).toStrictEqual([
		{name: 'claude', sources: []},
		{
			name: 'codex-sol:high',
			sources: ['.pappardelle.local.yml', '~/.pappardelle/.pappardelle.yml'],
		},
		{name: 'aider', sources: []},
	]);
});

test('an unknown verb or flag is a usage error, not a listing', async () => {
	for (const argv of [[], ['ls'], ['list', '--yaml']]) {
		const d = deps(() => config);
		expect(
			await runAgentProfileCommand(argv, d.commandDeps),
			`argv: ${argv.join(' ')}`,
		).toBe(2);
		expect(d.out).toStrictEqual([]);
		expect(d.err.join('\n')).toMatch(/Usage: pappardelle agent-profile list/);
	}
});

test('-h and --help print the help, before or after the verb', async () => {
	for (const argv of [['-h'], ['--help'], ['list', '-h'], ['list', '--help']]) {
		const d = deps(() => config);
		expect(
			await runAgentProfileCommand(argv, d.commandDeps),
			`argv: ${argv.join(' ')}`,
		).toBe(0);
		expect(d.out.join('\n')).toMatch(/agent-profile list/);
		expect(d.err).toStrictEqual([]);
	}
});

test('an unreadable config exits 3 with the reason', async () => {
	const d = deps(() => {
		throw new Error('Not in a git repository');
	});
	expect(await runAgentProfileCommand(['list'], d.commandDeps)).toBe(3);
	expect(d.err).toStrictEqual([
		'Could not read the config: Not in a git repository',
	]);
});

const partners = testConfig({
	agent_profiles: {
		'bot-claude': {command: 'claude', model: 'opus', effort: 'high'},
		strict: {command: 'claude', model: 'sonnet', args: '--strict-mcp-config'},
	},
	agents: {
		trotbot: {
			attach: {socket: 'trotbot', session: 'trotbot'},
			agent_profile: 'bot-claude',
		},
		reviewer: {agent_profile: 'strict'},
		plain: {attach: {socket: 'plain', session: 'plain'}},
	},
});

test("flags prints the model and effort of an attach partner's agent profile", async () => {
	const d = deps(() => partners);
	expect(
		await runAgentProfileCommand(['flags', 'trotbot'], d.commandDeps),
	).toBe(0);
	expect(d.out).toStrictEqual(['--model opus --effort high']);
	expect(d.err).toStrictEqual([]);
});

test("flags puts the profile's args before its model", async () => {
	const d = deps(() => partners);
	expect(
		await runAgentProfileCommand(['flags', 'reviewer'], d.commandDeps),
	).toBe(0);
	expect(d.out).toStrictEqual(['--strict-mcp-config --model sonnet']);
});

test('flags prints an empty line for a partner with no agent profile of its own', async () => {
	const d = deps(() => partners);
	expect(await runAgentProfileCommand(['flags', 'plain'], d.commandDeps)).toBe(
		0,
	);
	expect(d.out).toStrictEqual(['']);
});

test('flags exits 1 for a name that is no partner agent', async () => {
	const d = deps(() => partners);
	expect(await runAgentProfileCommand(['flags', 'nobody'], d.commandDeps)).toBe(
		1,
	);
	expect(d.out).toStrictEqual([]);
	expect(d.err).toStrictEqual([
		'nobody is not a partner agent in agents: in the config',
	]);
});

test('flags without a partner name is a usage error', async () => {
	const d = deps(() => partners);
	expect(await runAgentProfileCommand(['flags'], d.commandDeps)).toBe(2);
	expect(await runAgentProfileCommand(['flags', 'a', 'b'], d.commandDeps)).toBe(
		2,
	);
});
