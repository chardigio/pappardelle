// `pappardelle config check`: whether the config loads, for an agent that
// just edited it. Validation runs on the merged layers, so its errors are
// one list; each file says whether it was there and could be read, and which of
// its keys mean nothing to Pappardelle.

import {parseArgs} from 'node:util';
import {errorMessage} from './error-message.ts';
import {CONFIG_HELP, CONFIG_USAGE} from './cli-args.ts';
import {
	layerErrors,
	partialConfigErrors,
	type ConfigLayerFile,
	type ConfigLoad,
} from './config.ts';
import {
	configErrorText,
	formatConfigErrors,
	type ConfigError,
} from './config-errors.ts';
import {unknownKeys} from './config-keys.ts';
import type {ConfigSnapshot} from './config-repository.ts';

export type ConfigCheckDeps = {
	/** The config as the files hold it now. */
	snapshot: () => Promise<ConfigSnapshot>;
	out: (text: string) => void;
	err: (text: string) => void;
};

type LayerState = 'present' | 'missing' | 'unreadable';

type LayerReport = {
	label: string;
	path: string | null;
	state: LayerState;
	/** The paths of the keys it sets that Pappardelle doesn't read. */
	unknownKeys: string[];
};

function layerReport(file: ConfigLayerFile): LayerReport {
	const {label} = file;
	switch (file.kind) {
		case 'read': {
			return {
				label,
				path: file.path,
				state: 'present',
				unknownKeys: unknownKeys(file),
			};
		}

		case 'invalid': {
			return {
				label,
				path: file.path || null,
				state: 'unreadable',
				unknownKeys: [],
			};
		}

		case 'missing': {
			return {label, path: null, state: 'missing', unknownKeys: []};
		}
	}
}

/**
 * Why the config doesn't load, and what else is wrong in the files that could
 * be read when one couldn't: that file may still settle those, so each says
 * it was checked without it. Outside a repo the home file is never the whole
 * config, so only what no project could settle counts.
 */
function errorsOf({scope, layers, load}: ConfigSnapshot): ConfigError[] {
	const unreadable = layerErrors(layers);
	if (scope.kind === 'home-only')
		return [
			...unreadable,
			...partialConfigErrors(layers, {requiredKeys: false, references: false}),
		];
	if (load.kind !== 'invalid') return [];
	if (unreadable.length === 0) return load.errors;
	const without = layers
		.filter(file => file.kind === 'invalid')
		.map(file => file.label)
		.join(' and ');
	return [
		...load.errors,
		...partialConfigErrors(layers, {requiredKeys: false, references: true}).map(
			error => ({
				...error,
				message: `${error.message} (checked without ${without})`,
			}),
		),
	];
}

function unknownKeyLines(reports: readonly LayerReport[]): string[] {
	const keys = reports.flatMap(({label, unknownKeys}) =>
		unknownKeys.map(key => `  - ${label}: ${key}`),
	);
	return keys.length > 0
		? ["Keys Pappardelle doesn't know and ignores:", ...keys]
		: [];
}

function usage(deps: ConfigCheckDeps, message?: string): number {
	if (message) deps.err(message);
	deps.err(CONFIG_USAGE);
	return 2;
}

/** Exit codes: 0 the config loads or there is none, 1 invalid, 2 usage. */
export async function runConfigCommand(
	argv: string[],
	deps: ConfigCheckDeps,
): Promise<number> {
	if (argv.some(arg => arg === '--help' || arg === '-h')) {
		deps.out(CONFIG_HELP);
		return 0;
	}

	const [verb, ...args] = argv;
	if (verb !== 'check')
		return usage(
			deps,
			verb === undefined ? undefined : `Unknown config command ${verb}`,
		);
	let json: boolean;
	try {
		json =
			parseArgs({args, options: {json: {type: 'boolean'}}}).values.json ??
			false;
	} catch (error) {
		return usage(deps, errorMessage(error));
	}

	const snapshot = await deps.snapshot();
	const {scope, layers, load} = snapshot;
	const outside = scope.kind === 'home-only';
	const errors = errorsOf(snapshot);
	const verdict: ConfigLoad['kind'] = errors.length > 0 ? 'invalid' : load.kind;
	const reports = layers.map(file => layerReport(file));
	if (json) {
		deps.out(
			JSON.stringify(
				{
					config: verdict,
					errors: errors.map(error => configErrorText(error)),
					layers: reports,
				},
				null,
				2,
			),
		);
	} else {
		deps.out(
			[
				...reports.map(
					({label, path, state}) =>
						`${label}: ${state}${path && path !== label ? ` (${path})` : ''}`,
				),
				verdict === 'invalid'
					? formatConfigErrors(errors)
					: outside
						? `Not in a git repository: ${layers.some(file => file.kind !== 'missing') ? 'only the home file was read' : 'no home file either'}. Run this in a repo to check the merged config`
						: verdict === 'valid'
							? 'The config is valid'
							: 'No config file: Pappardelle uses its built-in defaults',
				...unknownKeyLines(reports),
			].join('\n'),
		);
	}

	return verdict === 'invalid' ? 1 : 0;
}
