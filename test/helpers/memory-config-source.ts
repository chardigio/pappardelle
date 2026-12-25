import {
	HOME_CONFIG_LABEL,
	PROJECT_CONFIG_LABEL,
	parseConfigLayer,
	type ConfigLayerFile,
	type PappardelleConfig,
} from '../../source/config.ts';
import {ConfigValidationError} from '../../source/config-errors.ts';
import type {
	ConfigRead,
	ConfigRepository,
	ConfigSnapshot,
	ConfigSource,
} from '../../source/config-repository.ts';

/**
 * A repository that always holds `config`, already built, for tests of code
 * that only reads the current config. Null is a repo with no config.
 */
export function fixedConfig(
	config: PappardelleConfig | null = null,
): ConfigRepository {
	const snapshot: ConfigSnapshot = {
		scope: {kind: 'repo', projectDir: '/project'},
		layers: [],
		load: config ? {kind: 'valid', config} : {kind: 'missing'},
		config,
	};
	return {
		current: () => snapshot,
		observe: () => () => {},
		refresh: async () => snapshot,
		watch() {},
		close() {},
	};
}

/** The text of each config file a test has; an absent key is a missing file. */
export type ConfigFiles = {home?: string; project?: string; local?: string};

/** A config source whose files a test sets, telling the repository as the file watch would. */
export function memoryConfigSource(initial: ConfigFiles = {}): ConfigSource & {
	set(files: ConfigFiles): void;
	reads: number;
} {
	let files = initial;
	const listeners = new Set<() => void>();
	const source = {
		reads: 0,
		async read(): Promise<ConfigRead> {
			source.reads++;
			return {
				scope: {kind: 'repo', projectDir: '/project'},
				layers: [
					layerFile(
						HOME_CONFIG_LABEL,
						'/home/.pappardelle/.pappardelle.yml',
						files.home,
					),
					layerFile(
						PROJECT_CONFIG_LABEL,
						'/project/.pappardelle.yml',
						files.project,
					),
					layerFile(
						'.pappardelle.local.yml',
						'/project/.pappardelle.local.yml',
						files.local,
					),
				],
			};
		},
		watch(onChange: () => void) {
			listeners.add(onChange);
			return () => {
				listeners.delete(onChange);
			};
		},
		set(next: ConfigFiles) {
			files = next;
			for (const listener of listeners) listener();
		},
	};
	return source;
}

function layerFile(
	label: string,
	path: string,
	content: string | undefined,
): ConfigLayerFile {
	if (content === undefined) return {kind: 'missing', label};
	try {
		return {
			kind: 'read',
			label,
			path,
			content,
			layer: parseConfigLayer(label, content),
		};
	} catch (error) {
		return {
			kind: 'invalid',
			label,
			path,
			errors:
				error instanceof ConfigValidationError
					? error.errors
					: [`${label}: ${String(error)}`],
		};
	}
}
