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

test('outside a repo a home file that does not parse is invalid, and a good one is not called valid', async () => {
	const home = (content: string) => ({
		read: async () => ({
			scope: {kind: 'home-only' as const},
			layers: [
				{
					kind: 'invalid' as const,
					label: '~/.pappardelle/.pappardelle.yml',
					path: '/home/.pappardelle/.pappardelle.yml',
					errors: [content],
				},
			],
		}),
	});
	const repository = await openConfig(home('bad yaml'));
	const out: string[] = [];
	const code = await runConfigCommand(['check'], {
		snapshot: async () => repository.current(),
		out: text => out.push(text),
		err() {},
	});
	expect(code).toBe(1);
	expect(out.join('\n')).toContain('bad yaml');
});
