import {expect, test} from 'bun:test';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {runConfigCommand} from './config-check-command.ts';
import {openConfig, type ConfigSnapshot} from './config-repository.ts';

const VALID = 'version: 1\nprofiles:\n  default:\n    display_name: D\n';

async function check(
	files: Parameters<typeof memoryConfigSource>[0],
	argv = ['check', '--json'],
) {
	const repository = await openConfig(memoryConfigSource(files));
	const out: string[] = [];
	const code = await runConfigCommand(argv, {
		snapshot: async (): Promise<ConfigSnapshot> => repository.current(),
		out: text => out.push(text),
		err() {},
	});
	return {code, out: out.join('\n')};
}

test('a valid config exits 0 and lists each file as present or missing', async () => {
	const {code, out} = await check({project: VALID});
	expect(code).toBe(0);
	const report = JSON.parse(out) as {
		config: string;
		layers: Array<{label: string; state: string}>;
	};
	expect(report.config).toBe('valid');
	expect(report.layers.map(({label, state}) => [label, state])).toStrictEqual([
		['~/.pappardelle/.pappardelle.yml', 'missing'],
		['.pappardelle.yml', 'present'],
		['.pappardelle.local.yml', 'missing'],
	]);
});

test('a config that fails validation exits 1 with its errors, though each file parsed', async () => {
	const {code, out} = await check({
		project: VALID,
		local: 'agents:\n  bot:\n    agent_profile: nope\n',
	});
	expect(code).toBe(1);
	const report = JSON.parse(out) as {config: string; errors: string[]};
	expect(report.config).toBe('invalid');
	expect(report.errors.join('\n')).toContain('agent profile "nope" not found');
});

test('a file that does not parse is reported unreadable', async () => {
	const {code, out} = await check({project: VALID, local: 'agents: [\n'});
	expect(code).toBe(1);
	expect(
		(JSON.parse(out) as {layers: Array<{state: string}>}).layers[2]!.state,
	).toBe('unreadable');
});

test('no config file at all is no error', async () => {
	const {code, out} = await check({}, ['check']);
	expect(code).toBe(0);
	expect(out).toContain('built-in defaults');
});

test('a key Pappardelle does not know is listed under its file, and the config still loads', async () => {
	const files = {
		project: VALID,
		local: 'bogus_key: 1\nsous_chef:\n  enable: true\n',
	};
	const json = await check(files);
	expect(json.code).toBe(0);
	const report = JSON.parse(json.out) as {
		config: string;
		layers: Array<{unknownKeys: string[]}>;
	};
	expect(report.config).toBe('valid');
	expect(report.layers.map(({unknownKeys}) => unknownKeys)).toStrictEqual([
		[],
		[],
		['bogus_key', 'sous_chef.enable'],
	]);

	const {out} = await check(files, ['check']);
	expect(out).toContain('The config is valid');
	expect(out).toContain('.pappardelle.local.yml: bogus_key');
});

const errorsIn = ({out}: {out: string}) =>
	(JSON.parse(out) as {errors: string[]}).errors;

test('a file that cannot be read does not hide what is wrong in the others', async () => {
	const partner = 'agents:\n  bot:\n    agent_profile: nope\n';
	const [home, local, ...rest] = errorsIn(
		await check({home: '- a list\n', project: VALID, local: partner}),
	);
	expect(home).toContain('the top level must be a map');
	expect(local).toBe(
		'.pappardelle.local.yml: agents.bot.agent_profile: agent profile "nope" not found in agent_profiles (checked without ~/.pappardelle/.pappardelle.yml)',
	);
	expect(rest).toStrictEqual([]);
});

test('a required setting is not called missing while the file that may hold it cannot be read', async () => {
	expect(
		errorsIn(
			await check({
				project: 'agents: [\n',
				local:
					'default_emoji: 1\nagent_profiles: {codex: {model: x}}\nprofiles: {api: {emoji: A}}\n',
			}),
		).slice(1),
	).toStrictEqual([
		'.pappardelle.local.yml: default_emoji: must be a string when specified (checked without .pappardelle.yml)',
	]);
});

async function checkOutside(home: string) {
	const repository = await openConfig({
		async read() {
			const {layers} = await memoryConfigSource({home}).read();
			return {scope: {kind: 'home-only'}, layers: layers.slice(0, 1)};
		},
	});
	const out: string[] = [];
	const code = await runConfigCommand(['check'], {
		snapshot: async () => repository.current(),
		out: text => out.push(text),
		err() {},
	});
	return {code, out: out.join('\n')};
}

test('outside a repo a home file that does not parse, or has a wrong type, is invalid', async () => {
	const unparsed = await checkOutside('agents: [\n');
	expect(unparsed.code).toBe(1);
	const mistyped = await checkOutside('sous_chef:\n  enabled: "yes"\n');
	expect(mistyped.code).toBe(1);
	expect(mistyped.out).toContain(
		'Invalid ~/.pappardelle/.pappardelle.yml configuration:\n  - sous_chef.enabled: must be a boolean',
	);
});

test("outside a repo a home file that leans on a project's settings is neither invalid nor called valid", async () => {
	const {code, out} = await checkOutside(`
default_profile: api
agent_profile: team
sous_chef: {enabled: true}
agent_profiles: {codex: {model: gpt-5.5}, mine: {command: mine, model: x}}
approval_classifier: {model: haiku}
issue_tracker: {base_url: https://x.test}
issue_watchlist: {assignee: me}
agents: {bot: {agent_profile: team, attach: {resize: true}}}
profiles: {web: {agent_profile: team, github: {}}}
`);
	expect(out).toContain('Not in a git repository');
	expect(out).not.toContain('is valid');
	expect(code).toBe(0);
});

test('an empty entry in a command list is reported with the other errors', async () => {
	const {code, out} = await checkOutside(
		'post_workspace_init:\n  -\ndefault_emoji: 1\n',
	);
	expect(code).toBe(1);
	expect(out).toContain('post_workspace_init[0].run: required string field');
	expect(out).toContain('default_emoji: must be a string when specified');
});

test('outside a repo an empty key a project would fill is no error', async () => {
	const {code} = await checkOutside('version: 1\nprofiles:\n');
	expect(code).toBe(0);
});
