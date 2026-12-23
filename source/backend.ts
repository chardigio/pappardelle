// Which terminal backend Pappardelle drives.
//
// The choice is made once per process:
//
//   backend: tmux | herdr | herdr-app | rex  in .pappardelle.yml, or
//   PAPPARDELLE_BACKEND                      in the environment (wins, per run).
//
// The default is tmux, so nothing changes for anyone who has not asked. The
// names are exact, with no aliases; any other value is an error, never a
// fallback to tmux. `backends.ts` turns a name into its adapters.
//
// What runs a space's programs, and what shows them:
//
//   tmux        sessions on the inner server; a viewer pane runs
//               `tmux attach`, repointed with `switch-client`
//   herdr       herdr-core (hc) terminals; the herdr server's panes are
//               viewers running `hc attach`, driven over its socket
//   herdr-app   herdr-core (hc) terminals; a Herdr window pane draws one,
//               and `terminal.show` points it at another
//   rex         Rex terminal blocks (`com.superlogical.terminal.shell`);
//               detached blocks are moved into and out of the rail's window

import {CliExit} from './cli-exit.ts';
import {configErrorText, type ConfigError} from './config-errors.ts';

export const BACKEND_NAMES = ['tmux', 'herdr', 'herdr-app', 'rex'] as const;

/** The environment variable that picks the backend for one run, and tells programs which one holds them. */
export const BACKEND_ENV_VAR = 'PAPPARDELLE_BACKEND';

export type TerminalBackendName = (typeof BACKEND_NAMES)[number];

/**
 * The backend a process runs, the value that names none, or the config file
 * that could not be read and may be the one naming it.
 */
export type BackendChoice =
	| {kind: 'chosen'; name: TerminalBackendName}
	| {kind: 'invalid-env'; value: string}
	| {kind: 'invalid-config'; value: string}
	| {kind: 'unreadable-config'; path: string; errors: ConfigError[]};

/** What the config layers say of `backend:`, as `backendSetting` reads them. */
export type BackendSetting =
	| {kind: 'named'; value: string}
	| {kind: 'unnamed'}
	| {kind: 'unreadable'; path: string; errors: ConfigError[]};

export function parseBackendName(
	value: string | undefined,
): TerminalBackendName | null {
	return BACKEND_NAMES.find(name => name === value) ?? null;
}

/**
 * Pick the backend. The environment wins so a single run can try one without
 * editing a repo's config; otherwise the config's `backend:` decides;
 * otherwise tmux. A value that names no backend, or a config file that could
 * not be read, is reported rather than skipped, since skipping it would start
 * a layout the user did not ask for. An empty PAPPARDELLE_BACKEND counts as
 * unset, as the scripts read it.
 */
export function selectBackend({
	env,
	configured,
}: {
	env: NodeJS.ProcessEnv;
	configured: BackendSetting;
}): BackendChoice {
	const fromEnv = env[BACKEND_ENV_VAR];
	if (fromEnv) {
		const name = parseBackendName(fromEnv);
		return name
			? {kind: 'chosen', name}
			: {kind: 'invalid-env', value: fromEnv};
	}

	switch (configured.kind) {
		case 'named': {
			const name = parseBackendName(configured.value);
			return name
				? {kind: 'chosen', name}
				: {kind: 'invalid-config', value: configured.value};
		}

		case 'unreadable': {
			return {
				kind: 'unreadable-config',
				path: configured.path,
				errors: configured.errors,
			};
		}

		case 'unnamed': {
			return {kind: 'chosen', name: 'tmux'};
		}
	}
}

/** Why an invalid choice names no backend, for the user. */
export function invalidBackendMessage(
	choice: Exclude<BackendChoice, {kind: 'chosen'}>,
): string {
	switch (choice.kind) {
		case 'invalid-env': {
			return `${BACKEND_ENV_VAR}=${choice.value} is not a backend. Use one of: ${BACKEND_NAMES.join(', ')}`;
		}

		case 'invalid-config': {
			return `backend: ${choice.value} is not a backend. Use one of: ${BACKEND_NAMES.join(', ')}`;
		}

		case 'unreadable-config': {
			return `The backend is unknown: ${choice.path} could not be read (${choice.errors.map(error => configErrorText(error)).join('; ')}). Fix it, or set ${BACKEND_ENV_VAR}.`;
		}
	}
}

/** The chosen backend's name; an invalid choice ends the CLI with 2. */
export function chosenBackendName(choice: BackendChoice): TerminalBackendName {
	if (choice.kind === 'chosen') return choice.name;
	throw new CliExit(invalidBackendMessage(choice), 2);
}
