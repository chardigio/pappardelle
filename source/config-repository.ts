// One process's view of the config files. Everything that reads a config
// setting reads it here, so the files can be read again, watched or, in
// tests, pushed without each reader knowing where its config came from.

import path from 'node:path';
import {atom, createStore, type Atom, type Store} from 'jotai/vanilla';
import {
	selectBackend,
	type BackendChoice,
	type BackendSetting,
} from './backend.ts';
import {
	buildConfigFromLayers,
	getDefaultHomeConfigDir,
	getStateColors,
	layerErrors,
	layerOf,
	mergeConfigLayers,
	readConfigLayers,
	type ConfigLayerFile,
	type ConfigLoad,
	type ConfigPaths,
	type PappardelleConfig,
} from './config.ts';
import {
	ConfigNotFoundError,
	ConfigValidationError,
	NotInGitRepoError,
} from './config-errors.ts';
import {watchConfigFiles, type WatchDeps} from './config-watch.ts';
import type {
	IssueTrackerConfig,
	TrackerProviderName,
	VcsHostConfig,
} from './providers/index.ts';

/**
 * Outside a git repository only the home layer is read, and only the backend
 * setting comes from it: there is no project, so there is no config.
 */
export type ConfigScope =
	| {kind: 'repo'; projectDir: string | undefined}
	| {kind: 'home-only'};

export type ConfigRead = {scope: ConfigScope; layers: ConfigLayerFile[]};

export type ConfigSource = {
	read(): Promise<ConfigRead>;
	/** Calls `onChange` when a layer may have changed, until the returned function is called. */
	watch?(onChange: () => void): () => void;
};

export type ConfigSnapshot = {
	scope: ConfigScope;
	layers: ConfigLayerFile[];
	load: ConfigLoad;
	/** The last config that loaded, kept while the files are invalid; null when there is none. */
	config: PappardelleConfig | null;
};

export type ConfigRepository = {
	current(): ConfigSnapshot;
	/** Calls `listener` with each new snapshot, until the returned function is called. */
	observe(listener: (snapshot: ConfigSnapshot) => void): () => void;
	/** Reads the files again. Reads never overlap: a refresh asked for during one runs once after it. */
	refresh(): Promise<ConfigSnapshot>;
	/** Reads the files again whenever the source says they changed, until closed. For processes that outlive an edit. */
	watch(): void;
	close(): void;
};

const snapshotSlot = atom<ConfigSnapshot | undefined>(undefined);

/**
 * The snapshot, for React and derived atoms. Reading it in a store no
 * repository was opened in throws rather than silently reading another
 * store's config.
 */
export const configSnapshotAtom: Atom<ConfigSnapshot> = atom(get => {
	const snapshot = get(snapshotSlot);
	if (!snapshot)
		throw new Error('No config repository was opened in this store');
	return snapshot;
});

/** The settings readers' config: the last one that loaded. */
export const configAtom: Atom<PappardelleConfig | null> = atom(
	get => get(configSnapshotAtom).config,
);

/** The `state_colors:` of the last good config. */
export const stateColorsAtom: Atom<Record<string, string> | undefined> = atom(
	get => getStateColors(get(configAtom)),
);

/** The snapshot of a repository a process opens on first use. */
export async function currentConfig(
	open: () => Promise<Pick<ConfigRepository, 'current'>>,
): Promise<ConfigSnapshot> {
	const repository = await open();
	return repository.current();
}

/** The config as it is now, for a process that reads it once. */
export async function readConfigOnce(
	source: ConfigSource,
): Promise<ConfigSnapshot> {
	const repository = await openConfig(source);
	return repository.current();
}

export async function openConfig(
	source: ConfigSource,
	store: Store = createStore(),
): Promise<ConfigRepository> {
	let running: Promise<void> | undefined;
	let trailing: Promise<ConfigSnapshot> | undefined;

	const publish = (read: ConfigRead) => {
		const previous = store.get(snapshotSlot);
		if (previous && sameRead(previous, read)) return;
		store.set(snapshotSlot, snapshotOf(read, previous?.config ?? null));
	};

	const readOnce = async () => {
		publish(await readFrom(source));
	};

	const current = () => store.get(configSnapshotAtom);

	const refresh = async (): Promise<ConfigSnapshot> => {
		if (running) {
			trailing ??= running.then(async () => {
				trailing = undefined;
				return refresh();
			});
			return trailing;
		}

		running = readOnce().finally(() => {
			running = undefined;
		});
		await running;
		return current();
	};

	await refresh();
	let stopWatch: (() => void) | undefined;

	return {
		current,
		observe(listener) {
			return store.sub(configSnapshotAtom, () => {
				listener(current());
			});
		},
		refresh,
		watch() {
			stopWatch ??= source.watch?.(() => {
				void refresh();
			});
		},
		close() {
			stopWatch?.();
			stopWatch = undefined;
		},
	};
}

async function readFrom(source: ConfigSource): Promise<ConfigRead> {
	try {
		return await source.read();
	} catch (error) {
		// Resolving where the layers are failed: nothing was read, so the files
		// are reported as unusable rather than as missing.
		return {
			scope: {kind: 'repo', projectDir: undefined},
			layers: [
				{
					kind: 'invalid',
					label: '.pappardelle.yml',
					path: '',
					errors: [error instanceof Error ? error.message : String(error)],
				},
			],
		};
	}
}

function sameRead(previous: ConfigSnapshot, read: ConfigRead): boolean {
	if (previous.scope.kind !== read.scope.kind) return false;
	if (previous.layers.length !== read.layers.length) return false;
	return previous.layers.every((layer, index) =>
		sameLayer(layer, read.layers[index]!),
	);
}

function sameLayer(a: ConfigLayerFile, b: ConfigLayerFile): boolean {
	if (a.kind !== b.kind || a.label !== b.label) return false;
	switch (a.kind) {
		case 'missing': {
			return true;
		}

		case 'read': {
			return b.kind === 'read' && a.path === b.path && a.content === b.content;
		}

		case 'invalid': {
			return (
				b.kind === 'invalid' &&
				a.path === b.path &&
				a.errors.join('\n') === b.errors.join('\n')
			);
		}
	}
}

function snapshotOf(
	read: ConfigRead,
	lastGood: PappardelleConfig | null,
): ConfigSnapshot {
	const load = loadOf(read);
	const config =
		load.kind === 'valid'
			? load.config
			: load.kind === 'missing'
				? null
				: lastGood;
	return {...read, load, config};
}

/** Only a missing config falls back to the built-in defaults: an invalid one would replace the settings the user wrote. */
export function loadOf({scope, layers}: ConfigRead): ConfigLoad {
	if (scope.kind === 'home-only') return {kind: 'missing'};
	const errors = layerErrors(layers);
	if (errors.length > 0) return {kind: 'invalid', errors};
	// The build rewrites deprecated keys in place; the snapshot keeps the
	// layers as the files hold them, for the migration planner.
	const parsed = layers.map(file => ({
		label: file.label,
		layer: structuredClone(layerOf(file)),
	}));
	if (parsed.every(({layer}) => !layer)) return {kind: 'missing'};
	try {
		return {kind: 'valid', config: buildConfigFromLayers(parsed)};
	} catch (error) {
		if (error instanceof ConfigValidationError)
			return {kind: 'invalid', errors: error.errors};
		return {
			kind: 'invalid',
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
}

/** The config files at `paths`, the home layer alone when there are none (outside a checkout). */
export function fileConfigSource(options: {
	paths: ConfigPaths | undefined;
	watchDeps?: WatchDeps;
}): ConfigSource {
	const {paths, watchDeps} = options;
	return {
		async read() {
			if (!paths)
				return {
					scope: {kind: 'home-only'},
					layers: await readConfigLayers({
						homeConfigDir: getDefaultHomeConfigDir(),
					}),
				};
			return {
				scope: {kind: 'repo', projectDir: paths.projectDir},
				layers: await readConfigLayers(paths),
			};
		},
		watch(onChange: () => void) {
			return watchConfigFiles(() => candidatePaths(paths), onChange, watchDeps);
		},
	};
}

/** Every path a layer may be read from: a project file falls back from the worktree to the main checkout. */
function candidatePaths(paths: ConfigPaths | undefined): string[] {
	const home = path.join(
		paths?.homeConfigDir ?? getDefaultHomeConfigDir(),
		'.pappardelle.yml',
	);
	if (!paths) return [home];
	const projectDirs = [paths.projectDir, paths.fallbackProjectDir?.()].filter(
		(dir): dir is string => dir !== undefined && dir !== '',
	);
	return [
		home,
		...projectDirs.flatMap(dir => [
			path.join(dir, '.pappardelle.yml'),
			path.join(dir, '.pappardelle.local.yml'),
		]),
	];
}

/** The config, or the error readers that can't run without one have always thrown. */
export function requireConfig(snapshot: ConfigSnapshot): PappardelleConfig {
	const {scope, load} = snapshot;
	if (scope.kind === 'home-only') throw new NotInGitRepoError();
	switch (load.kind) {
		case 'valid': {
			return load.config;
		}

		case 'missing': {
			throw new ConfigNotFoundError(scope.projectDir ?? '(no project dir)');
		}

		case 'invalid': {
			throw new ConfigValidationError(load.errors);
		}
	}
}

/**
 * Whether a config exists for this repo in any layer: its own files (working
 * tree or main checkout), or the machine-wide home layer, which every repo
 * inherits. The home layer counting is what lets a repo with no
 * `.pappardelle.yml` run on machine-wide defaults instead of refusing to start.
 */
export function configExists(snapshot: ConfigSnapshot): boolean {
	return (
		snapshot.scope.kind === 'repo' &&
		snapshot.layers.some(file => file.kind !== 'missing')
	);
}

/** What the TUI and idow print for a repo with no config in any layer. */
export function missingConfigMessage(repoRoot: string): string {
	return [
		'\x1b[31mError: No .pappardelle.yml found for this repo.\x1b[0m',
		'',
		'\x1b[33mPappardelle requires a configuration file to operate.\x1b[0m',
		'',
		`Create .pappardelle.yml at: ${repoRoot}/.pappardelle.yml`,
		`Or set machine-wide defaults in: ${getDefaultHomeConfigDir()}/.pappardelle.yml`,
		'',
		'See https://github.com/chardigio/pappardelle for the configuration schema.',
	].join('\n');
}

export type ProviderSettings = {
	issue_tracker?: IssueTrackerConfig;
	vcs_host?: VcsHostConfig;
	/** Why a layer that exists was skipped; its providers are missing from the result. */
	layerErrors: string[];
};

/**
 * The tracker and VCS host settings, merged without validating the rest of
 * the config, so providers still work when an unrelated section (profiles,
 * say) has errors. A layer that fails to parse is skipped for the same reason.
 */
export function providerSettings(snapshot: ConfigSnapshot): ProviderSettings {
	if (snapshot.scope.kind === 'home-only') return {layerErrors: []};
	const merged = mergeConfigLayers(snapshot.layers.map(file => layerOf(file)));
	return {
		issue_tracker: merged['issue_tracker'] as IssueTrackerConfig | undefined,
		vcs_host: merged['vcs_host'] as VcsHostConfig | undefined,
		layerErrors: layerErrors(snapshot.layers),
	};
}

/**
 * The `backend:` the layers name, merged as the config merges them but
 * without validating the rest: an unrelated mistake (a missing `profiles:`,
 * say) must not lose the backend and start a layout the user never asked
 * for. A file that could not be read or parsed may be the one naming it, so
 * with none named it makes the backend unknown. Outside a git repo only the
 * home layer counts.
 */
export function backendSetting(snapshot: ConfigSnapshot): BackendSetting {
	const {layers} = snapshot;
	const value = mergeConfigLayers(layers.map(file => layerOf(file)))['backend'];
	if (value !== undefined) return {kind: 'named', value: String(value)};
	const unreadable = layers.find(file => file.kind === 'invalid');
	return unreadable?.kind === 'invalid'
		? {kind: 'unreadable', path: unreadable.path, errors: unreadable.errors}
		: {kind: 'unnamed'};
}

/** The issue tracker the config names, Linear when it names none. */
export function trackerName(snapshot: ConfigSnapshot): TrackerProviderName {
	return providerSettings(snapshot).issue_tracker?.provider ?? 'linear';
}

/** The backend this process runs: the environment's, else the config's, else tmux. */
export function resolveBackend(
	env: NodeJS.ProcessEnv,
	snapshot: ConfigSnapshot,
): BackendChoice {
	return selectBackend({env, configured: backendSetting(snapshot)});
}

/**
 * The config files that define each agent profile, highest priority first so
 * the picker's truncated source column keeps the file whose values win. A
 * profile can be spread over several layers, e.g. a command in the home config
 * with a model overridden in `.pappardelle.local.yml`.
 */
export function agentProfileSources(
	snapshot: ConfigSnapshot,
): Record<string, string[]> {
	const sources: Record<string, string[]> = {};
	if (snapshot.scope.kind === 'home-only') return sources;
	for (const file of snapshot.layers) {
		const agentProfiles = layerOf(file)?.['agent_profiles'];
		if (!agentProfiles || typeof agentProfiles !== 'object') continue;
		for (const name of Object.keys(agentProfiles)) {
			(sources[name] ??= []).unshift(file.label);
		}
	}

	return sources;
}
