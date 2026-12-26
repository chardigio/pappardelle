import {test, expect} from 'bun:test';
import {configAt} from '../test/helpers/config-at.ts';
import {providerSettings} from './config-repository.ts';
import {teardown} from '../test/helpers/teardown.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readConfigLayers, type ConfigPaths} from './config.ts';
import {configErrorText, inlineConfigErrors} from './config-errors.ts';

function layers(files: Record<string, string>) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pappardelle-read-'));
	teardown(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});
	for (const [name, content] of Object.entries(files)) {
		const filePath = path.join(dir, name);
		fs.mkdirSync(path.dirname(filePath), {recursive: true});
		fs.writeFileSync(filePath, content, 'utf-8');
	}

	fs.mkdirSync(path.join(dir, 'home'), {recursive: true});
	fs.mkdirSync(path.join(dir, 'project'), {recursive: true});
	return {
		dir,
		paths: {
			homeConfigDir: path.join(dir, 'home'),
			projectDir: path.join(dir, 'project'),
		},
	};
}

async function loadAt(paths: ConfigPaths) {
	const {load} = await configAt(paths);
	return load;
}

test('no config file in any layer is a missing config', async () => {
	const {paths} = layers({});
	expect(await loadAt(paths)).toStrictEqual({kind: 'missing'});
});

test('a config that validates is valid', async () => {
	const {paths} = layers({
		'project/.pappardelle.yml': 'version: 1\nteam_prefix: ABC\nprofiles: {}\n',
	});
	const load = await loadAt(paths);
	expect(load.kind).toBe('valid');
	expect(load.kind === 'valid' ? load.config.team_prefix : undefined).toBe(
		'ABC',
	);
});

test('a validation error in an unused agent profile makes the config invalid', async () => {
	const {paths} = layers({
		'project/.pappardelle.yml':
			'version: 1\nprofiles: {}\nagent_profiles:\n  opus:\n    command: claude\n    model: 7\n',
	});
	const load = await loadAt(paths);
	expect(load.kind).toBe('invalid');
	expect(
		load.kind === 'invalid' &&
			load.errors.some(error =>
				configErrorText(error).includes('agent_profiles.opus.model'),
			),
	).toBe(true);
});

test('a layer that fails to parse makes the config invalid, not missing', async () => {
	const {paths} = layers({
		'project/.pappardelle.yml': 'version: 1\nprofiles: {}\n',
		'project/.pappardelle.local.yml': 'profiles: [unclosed\n',
	});
	const load = await loadAt(paths);
	expect(load.kind).toBe('invalid');
	expect(
		load.kind === 'invalid' &&
			load.errors.some(error =>
				configErrorText(error).includes('.pappardelle.local.yml'),
			),
	).toBe(true);
});

test('a config file is read as it is on disk, a leading byte order mark included', async () => {
	const content = '\uFEFFversion: 1\nprofiles: {}\n';
	const {paths} = layers({'project/.pappardelle.yml': content});
	const [, project] = await readConfigLayers(paths);
	expect(project?.kind === 'read' && project.content).toBe(content);
});

test('a config file that cannot be read makes the config invalid', async () => {
	const {dir, paths} = layers({});
	fs.mkdirSync(path.join(dir, 'project', '.pappardelle.yml'));
	const load = await loadAt(paths);
	expect(load.kind).toBe('invalid');
	expect(
		load.kind === 'invalid' &&
			load.errors[0]!.message.includes('Directories cannot be read like files'),
	).toBe(true);
});

// Root reads a file whatever its mode.
test.skipIf(process.getuid?.() === 0)(
	'a config file without read permission is invalid, with the error the read gave',
	async () => {
		const {dir, paths} = layers({
			'project/.pappardelle.yml': 'version: 1\nprofiles: {}\n',
		});
		const file = path.join(dir, 'project', '.pappardelle.yml');
		fs.chmodSync(file, 0o000);
		expect(await loadAt(paths)).toStrictEqual({
			kind: 'invalid',
			errors: [
				{
					file: '.pappardelle.yml',
					path: [],
					message: `EACCES: permission denied, open '${file}'`,
				},
			],
		});
	},
);

test('every layer that fails to parse is reported, not just the first', async () => {
	const {paths} = layers({
		'project/.pappardelle.yml': 'version: [unclosed\n',
		'project/.pappardelle.local.yml': 'profiles: [unclosed\n',
	});
	const load = await loadAt(paths);
	expect(load.kind).toBe('invalid');
	const errors = load.kind === 'invalid' ? load.errors : [];
	expect(
		errors.some(error =>
			configErrorText(error).startsWith('.pappardelle.yml: '),
		),
	).toBe(true);
	expect(
		errors.some(error =>
			configErrorText(error).startsWith('.pappardelle.local.yml: '),
		),
	).toBe(true);
});

test('a config file that cannot be read is named in its error', async () => {
	const {dir, paths} = layers({});
	fs.mkdirSync(path.join(dir, 'project', '.pappardelle.local.yml'));
	const load = await loadAt(paths);
	expect(
		load.kind === 'invalid' ? load.errors.map(error => error.file) : [],
	).toStrictEqual(['.pappardelle.local.yml']);
});

test('a YAML error fits on one line without its code excerpt', async () => {
	const {paths} = layers({
		'project/.pappardelle.yml': 'version: 1\nprofiles: {}\n',
		'project/.pappardelle.local.yml': 'opus: [unclosed\n',
	});
	const load = await loadAt(paths);
	const inline = load.kind === 'invalid' ? inlineConfigErrors(load.errors) : '';
	expect(inline).toContain('Flow sequence');
	expect(inline.includes('\n')).toBe(false);
	expect(inline.endsWith(':')).toBe(false);
});

const layerFiles = {
	'~/.pappardelle/.pappardelle.yml': 'home/.pappardelle.yml',
	'.pappardelle.yml': 'project/.pappardelle.yml',
	'.pappardelle.local.yml': 'project/.pappardelle.local.yml',
};
const validProject = 'version: 1\nprofiles: {}\n';

for (const [label, file] of Object.entries(layerFiles)) {
	for (const [shape, content] of [
		['scalar', 'just a string\n'],
		['list', '- version: 1\n'],
	]) {
		test(`a ${shape} ${label} is an invalid config naming the file`, async () => {
			const {paths} = layers({
				...(file === 'project/.pappardelle.yml'
					? {}
					: {'project/.pappardelle.yml': validProject}),
				[file]: content!,
			});
			expect(await loadAt(paths)).toStrictEqual({
				kind: 'invalid',
				errors: [
					{file: label, path: [], message: 'the top level must be a map'},
				],
			});
		});
	}
}

for (const [shape, content] of [
	['an empty', ''],
	['a null', '~\n'],
	['a document-marker-only', '---\n'],
]) {
	test(`${shape} layer adds nothing`, async () => {
		const {paths} = layers({
			'home/.pappardelle.yml': content!,
			'project/.pappardelle.yml': validProject,
			'project/.pappardelle.local.yml': content!,
		});
		const load = await loadAt(paths);
		expect(load.kind).toBe('valid');
	});
}

test("loadProviderConfigs reports a scalar layer's error", async () => {
	const {paths} = layers({
		'project/.pappardelle.yml':
			'version: 1\nprofiles: {}\nissue_tracker: {provider: beads}\n',
		'project/.pappardelle.local.yml': 'oops\n',
	});
	const providers = providerSettings(await configAt(paths));
	expect(providers.layerErrors).toStrictEqual([
		{
			file: '.pappardelle.local.yml',
			path: [],
			message: 'the top level must be a map',
		},
	]);
	expect(providers.issue_tracker).toStrictEqual({provider: 'beads'});
});
