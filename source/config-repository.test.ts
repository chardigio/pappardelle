import {test, expect} from 'bun:test';
import {createStore} from 'jotai/vanilla';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {
	agentProfileSources,
	backendSetting,
	configAtom,
	configExists,
	configSnapshotAtom,
	openConfig,
	providerSettings,
	requireConfig,
	readConfigOnce,
} from './config-repository.ts';
import {ConfigNotFoundError, ConfigValidationError} from './config-errors.ts';

const valid = (prefix = 'ABC') =>
	`version: 1\nteam_prefix: ${prefix}\nprofiles: {}\n`;

test('a config that validates is the current config', async () => {
	const repository = await openConfig(memoryConfigSource({project: valid()}));
	const {load, config} = repository.current();
	expect(load.kind).toBe('valid');
	expect(config?.team_prefix).toBe('ABC');
});

test('an invalid edit keeps the last config that loaded and reports why', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	source.set({project: 'version: 1\nteam_prefix: ABC\n'});
	const {load, config} = await repository.refresh();
	expect(load.kind).toBe('invalid');
	expect(config?.team_prefix).toBe('ABC');
});

test('a config that goes missing falls back to the built-in defaults', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	source.set({});
	const {load, config} = await repository.refresh();
	expect(load).toStrictEqual({kind: 'missing'});
	expect(config).toBeNull();
});

test('a TUI started on an invalid config has no config until it loads', async () => {
	const source = memoryConfigSource({project: 'profiles: ['});
	const repository = await openConfig(source);
	expect(repository.current().config).toBeNull();
	source.set({project: valid('XYZ')});
	const refreshed = await repository.refresh();
	expect(refreshed.config?.team_prefix).toBe('XYZ');
});

test('observers hear each change once and nothing for a read that changed nothing', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	const seen: string[] = [];
	repository.observe(snapshot => {
		seen.push(snapshot.config?.team_prefix ?? 'none');
	});
	await repository.refresh();
	source.set({project: valid('XYZ')});
	await repository.refresh();
	await repository.refresh();
	expect(seen).toStrictEqual(['XYZ']);
});

test('a watching repository reads a change the source announces', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	repository.watch();
	const next = new Promise(resolve => {
		repository.observe(resolve);
	});
	source.set({project: valid('XYZ')});
	await next;
	expect(repository.current().config?.team_prefix).toBe('XYZ');
});

test('refreshes asked for during a read run once after it, never alongside it', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	const before = source.reads;
	await Promise.all([
		repository.refresh(),
		repository.refresh(),
		repository.refresh(),
	]);
	expect(source.reads - before).toBe(2);
});

test('a repository that does not watch, or no longer does, reads nothing the source announces', async () => {
	const source = memoryConfigSource({project: valid()});
	const repository = await openConfig(source);
	const before = source.reads;
	source.set({project: valid('XYZ')});
	expect(source.reads).toBe(before);
	repository.watch();
	repository.close();
	source.set({project: valid('ZZZ')});
	expect(source.reads).toBe(before);
});

test('the snapshot keeps a deprecated key as the file holds it', async () => {
	const repository = await openConfig(
		memoryConfigSource({
			project: `${valid()}claude:\n  initialization_command: idow\n`,
		}),
	);
	const project = repository.current().layers[1];
	expect(project?.kind === 'read' && project.layer?.['claude']).toStrictEqual({
		initialization_command: 'idow',
	});
});

test('requireConfig throws what readers without a config have always thrown', async () => {
	const missing = await openConfig(memoryConfigSource({}));
	expect(() => requireConfig(missing.current())).toThrow(ConfigNotFoundError);
	const invalid = await openConfig(
		memoryConfigSource({project: 'profiles: ['}),
	);
	expect(() => requireConfig(invalid.current())).toThrow(ConfigValidationError);
});

test('provider and backend settings survive an unrelated broken section', async () => {
	const repository = await openConfig(
		memoryConfigSource({
			project:
				'version: 1\nbackend: rex\nissue_tracker:\n  provider: beads\nprofiles: 3\n',
		}),
	);
	const snapshot = repository.current();
	expect(snapshot.load.kind).toBe('invalid');
	expect(providerSettings(snapshot).issue_tracker?.provider).toBe('beads');
	expect(backendSetting(snapshot)).toStrictEqual({kind: 'named', value: 'rex'});
});

test('agent profile sources list the winning file first', async () => {
	const repository = await openConfig(
		memoryConfigSource({
			home: 'agent_profiles:\n  fast: {command: claude}\n',
			project: `${valid()}`,
			local: 'agent_profiles:\n  fast: {model: haiku}\n',
		}),
	);
	expect(agentProfileSources(repository.current())['fast']).toStrictEqual([
		'.pappardelle.local.yml',
		'~/.pappardelle/.pappardelle.yml',
	]);
});

test('a config exists when any layer has a file, even an unreadable one', async () => {
	expect(configExists(await readConfigOnce(memoryConfigSource({})))).toBe(
		false,
	);
	expect(
		configExists(
			await readConfigOnce(memoryConfigSource({home: 'profiles: ['})),
		),
	).toBe(true);
});

test('the snapshot atom refuses a store no repository was opened in', async () => {
	const opened = createStore();
	await openConfig(memoryConfigSource({project: valid()}), opened);
	expect(opened.get(configAtom)?.team_prefix).toBe('ABC');
	expect(() => createStore().get(configSnapshotAtom)).toThrow(
		'No config repository was opened in this store',
	);
});
