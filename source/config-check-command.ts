// `pappardelle config check`: whether the config loads, for an agent that
// just edited it. Validation runs on the merged layers, so its errors are
// one list; each file only says whether it was there and could be read.

import {parseArgs} from 'node:util';
import {errorMessage} from './error-message.ts';
import {CONFIG_HELP, CONFIG_USAGE} from './cli-args.ts';
import {layerErrors, type ConfigLayerFile, type ConfigLoad} from './config.ts';
import {formatConfigErrors} from './config-errors.ts';
import type {ConfigSnapshot} from './config-repository.ts';

export type ConfigCheckDeps = {
	/** The config as the files hold it now. */
	snapshot: () => Promise<ConfigSnapshot>;
	out: (text: string) => void;
	err: (text: string) => void;
};

type LayerState = 'present' | 'missing' | 'unreadable';

function layerReport(file: ConfigLayerFile): {
	label: string;
	path: string | null;
	state: LayerState;
} {
	switch (file.kind) {
		case 'read': {
			return {label: file.label, path: file.path, state: 'present'};
		}

		case 'invalid': {
			return {label: file.label, path: file.path || null, state: 'unreadable'};
		}

		case 'missing': {
			return {label: file.label, path: null, state: 'missing'};
		}
	}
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

	const {scope, layers, load} = await deps.snapshot();
	// Outside a repo only the home file is read, and nothing validates it as a
	// whole config, so all that can be said is whether it parses.
	const outside = scope.kind === 'home-only';
	const errors = outside
		? layerErrors(layers)
		: load.kind === 'invalid'
			? load.errors
			: [];
	const verdict: ConfigLoad['kind'] =
		errors.length > 0 ? 'invalid' : outside ? 'missing' : load.kind;
	const reports = layers.map(file => layerReport(file));
	if (json) {
		deps.out(
			JSON.stringify({config: verdict, errors, layers: reports}, null, 2),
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
			].join('\n'),
		);
	}

	return verdict === 'invalid' ? 1 : 0;
}
